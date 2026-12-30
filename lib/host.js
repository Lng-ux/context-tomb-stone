/**
 * context-tomb-stone × DSH 宿主插件。
 *
 * 这个包有两张脸：
 *   · bin/ctm.mjs —— 独立 CLI（npm i -g context-tomb-stone）
 *   · 本文件 —— DSH 宿主插件
 *
 * 插件在这里只做三件事：在 DSH 里起停本地代理、报状态、看账本。
 * 真正改请求的是 lib/proxy.mjs，和 CLI 用的是同一份代码、同一个账本。
 *
 * 不自动启动：上游地址是你自己的（DeepSeek、OpenAI 或别的），
 * 我不该替你猜。要开就一句 ctm_start。
 */

import { openStore, decompress, sha256 } from './store.mjs'
import { defaultDb } from './paths.mjs'
import { archivePathFor } from './retention.mjs'
import zlib from 'node:zlib'
import { pendingChars } from './session-tomb.mjs'
import { DEFAULTS as REMIND, makeState, observe, decide, text as remindText } from './remind.mjs'
import { foldAllows, foldNudge, windowFor, contextFor, foldBoundary } from './bili-state.mjs'
import { installAutoTomb } from './auto-tomb.mjs'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export const name = 'context-tomb-stone'
export const inject = ['tools']

const state = {
  server: null,
  store: null,
  port: null,
  upstream: null,
  startedAt: null,
  requests: 0,
  replaced: 0,
}

let startPromise = null

const objectSchema = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})

function statusObject() {
  const dbFile = defaultDb()
  let store = null
  try {
    store = openStore(dbFile)
    const rows = Number(store.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n || 0)
    const blobs = Number(store.db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n || 0)
    const bytes = Number(store.db.prepare('SELECT COALESCE(SUM(raw_size),0) AS n FROM blobs').get().n || 0)
    return {
      running: Boolean(state.server),
      port: state.port,
      upstream: state.upstream,
      startedAt: state.startedAt,
      requests: state.requests,
      replaced: state.replaced,
      ledger: { path: dbFile, rows, blobs, rawBytes: bytes },
      inprocess: globalThis.__ctmInproc ?? null,
    }
  } catch {
    return {
      running: Boolean(state.server), port: state.port, upstream: state.upstream, startedAt: state.startedAt,
      requests: state.requests, replaced: state.replaced,
      ledger: { path: dbFile, rows: 0, blobs: 0, rawBytes: 0 }, inprocess: globalThis.__ctmInproc ?? null,
    }
  } finally {
    // 临时打开的连接用完必须关：长驻 DSH 进程每调一次 ctm_status 不关就会漏一个 SQLite 句柄
    try { store?.db.close() } catch {}
  }
}

/** 只读取回账本原文（供 DSH 的 ctm_show 工具使用）：blobs → 全文存档 archive → 会话日志，按 offset/limit 分页。 */
async function readLedgerText(id, offset = 0, limit = 12000) {
  let store = null
  try {
    store = openStore(defaultDb())
    const row = store.db.prepare('SELECT id, blob_hash, state, log_path, session_id, tombstone FROM ledger WHERE id = ?').get(Number(id))
    if (!row) return { ok: false, message: `账本里没有 #${id} 这条记录。` }
    const text = await loadFullText(store.db, row)
    if (text === null) {
      return { ok: true, id: row.id, state: row.state, text: '', message: `#${row.id} 原文已不在账本（保留期清理），本地存档和会话日志里也没找到。墓碑：${row.tombstone}` }
    }
    // 取回也算「用过」：更新 last_read；如果之前被 prune 过，原文既然找回来了就恢复 kept。
    // 只改账本，不动会话历史。
    try {
      store.db.prepare(
        "UPDATE ledger SET last_read = ?, state = CASE WHEN state = 'pruned' THEN 'kept' ELSE state END, snippet = COALESCE(snippet, ?), facts = COALESCE(facts, '[]') WHERE id = ?",
      ).run(Date.now(), text.replace(/\s+/g, ' ').slice(0, 160), row.id)
    } catch {}
    const from = Math.min(text.length, Math.max(0, Number(offset) || 0))
    const win = Math.max(1, Math.min(60000, Number(limit) || 12000))
    const part = text.slice(from, from + win)
    const rest = text.length - (from + part.length)
    const tip = rest > 0 ? `（还有 ${rest} 字符，接着看加 offset=${from + part.length}）` : '（已到末尾）'
    return {
      ok: true, id: row.id, totalChars: text.length, offset: from, shown: part.length,
      text: part,
      message: `#${row.id} 共 ${text.length} 字符，本次第 ${from} 起 ${part.length} 字符 ${tip}\n\n${part}`,
    }
  } catch (err) {
    return { ok: false, message: `读取失败：${err?.message ?? err}` }
  } finally {
    try { store?.db.close() } catch {}
  }
}

async function loadFullText(db, row) {
  const hash = row.blob_hash
  // 1) blobs 全文（非 headtail）
  const blob = hash ? db.prepare('SELECT bytes, codec FROM blobs WHERE hash = ?').get(hash) : null
  if (blob && blob.codec !== 'headtail') return decompress(blob.bytes)
  // 2) 本地全文存档（headtail 与找回共用，哈希校验一致才用）
  if (hash) {
    const ap = archivePathFor(hash)
    try {
      if (fs.existsSync(ap)) {
        const txt = zlib.zstdDecompressSync(fs.readFileSync(ap), { maxOutputLength: 512 * 1024 * 1024 }).toString('utf8')
        if (sha256(txt) === hash) return txt
      }
    } catch {}
  }
  // 3) 会话日志兜底（只读）
  try {
    const { recoverByHash } = await import('./logs.mjs')
    const found = await recoverByHash({ hash, sessionId: row.session_id, logPath: row.log_path || '' })
    if (found) {
      // 从日志找回来的大原文也落一份本地全文存档，下次取回不用再扫日志。
      try {
        if (hash && Buffer.byteLength(found.text, 'utf8') > 262144) {
          const ap = archivePathFor(hash)
          if (!fs.existsSync(ap)) {
            fs.mkdirSync(path.dirname(ap), { recursive: true })
            const tmp = ap + '.' + process.pid + '.tmp'
            fs.writeFileSync(tmp, zlib.zstdCompressSync(Buffer.from(found.text, 'utf8')))
            fs.renameSync(tmp, ap)
          }
        }
      } catch {}
      return found.text
    }
  } catch {}
  if (blob && blob.codec === 'headtail') return decompress(blob.bytes)
  return null
}
async function start({ upstream, port }) {
  if (state.server) return { ok: false, message: `已经起在 127.0.0.1:${state.port} → ${state.upstream}，先 ctm_stop 再换。` }
  if (startPromise) return startPromise
  const realPort = Number(port) || 18789
  const realUpstream = String(upstream || process.env.CTM_UPSTREAM || '').trim()
  if (!/^https?:\/\//.test(realUpstream)) {
    return { ok: false, message: '要一个上游地址，比如 https://api.deepseek.com（也可以先设 CTM_UPSTREAM）。' }
  }
  startPromise = (async () => {
    const store = openStore(defaultDb())
    try {
      const { startProxy } = await import('./proxy.mjs')
      const server = await startProxy({
        port: realPort,
        upstream: realUpstream,
        store,
        log: () => {},
      })
      state.server = server
      state.store = store
      state.port = realPort
      state.upstream = realUpstream
      state.startedAt = new Date().toISOString()
      state.requests = 0
      state.replaced = 0
      return {
        ok: true,
        message: `代理起好了：http://127.0.0.1:${realPort} → ${realUpstream}\n把这个地址填进客户端的 baseURL（多数客户端认 OPENAI_BASE_URL / ANTHROPIC_BASE_URL）。`,
      }
    } catch (error) {
      try { store.db.close() } catch {}
      throw error
    }
  })()
  try {
    return await startPromise
  } finally {
    startPromise = null
  }
}

async function stop() {
  if (!state.server) return { ok: false, message: '现在没在跑。' }
  const server = state.server
  const store = state.store
  const port = state.port
  try {
    server.closeAllConnections?.()
    await new Promise((resolve) => {
      let done = false
      const finish = () => { if (!done) { done = true; resolve() } }
      try { server.close(finish) } catch { finish() }
      const timer = setTimeout(finish, 2000)
      timer.unref?.()
    })
  } catch {
    /* 已经关了 */
  }
  try { store?.db?.close() } catch {}
  state.server = null
  state.store = null
  state.port = null
  state.upstream = null
  state.startedAt = null
  return { ok: true, message: `已经停了（原端口 ${port}）。` }
}

function messageFor(s) {
  const lines = [
    s.running ? `代理在跑：http://127.0.0.1:${s.port} → ${s.upstream}` : '代理没在跑。',
    `账本：${s.ledger.path}`,
    `账本里 ${s.ledger.rows} 行、${s.ledger.blobs} 份原文（原始 ${(s.ledger.rawBytes / 1048576).toFixed(1)} MB，zstd 压过）。`,
  ]
  if (s.running) {
    lines.push('把客户端 baseURL 指到 `http://127.0.0.1:' + s.port + '` 就能用。')
  } else {
    lines.push('要开就 ctm_start（上游地址传进来，或先设 CTM_UPSTREAM）。')
  }
  if (s.inprocess) {
    lines.push(`会话层墓碑插件：已装（pid ${s.inprocess.pid}）· 工具 ctm_compact / ctm_show / ctm_status / ctm_start / ctm_stop`)
  } else {
    lines.push('会话层墓碑插件：这个进程里没装上（检查 profile 的 ctm-inprocess 条目）。')
  }
  return lines.join('\n')
}

function registerWhenReady(ctx, label, fn) {
  let tries = 0
  const attempt = () => {
    try {
      fn()
    } catch (e) {
      if (++tries < 40) setTimeout(attempt, 1000)
      else ctx?.logger?.warn?.(`[${name}] 注册 ${label} 失败：${e && e.message}`)
    }
  }
  attempt()
}

/**
 * 提醒（不是搬）：工具结果攒到预算之外时，在下一轮请求尾巴塞一句话。
 * 只提醒，搬不搬由模型自己按 ctm_compact。
 */
const REMIND_LOG = path.join(process.env.LOCALAPPDATA ?? process.env.HOME ?? '.', 'context-tomb-stone', 'ctm-inprocess.log')
const lastNudge = new Map()
const stats = new Map()  // 按会话 id 记，agent 包装换了也能续上冷却

function reminderLog(line) {
  try {
    fs.mkdirSync(path.dirname(REMIND_LOG), { recursive: true })
    fs.appendFileSync(REMIND_LOG, `${new Date().toISOString()} info ${line}\n`, 'utf8')
  } catch {}
}

function installReminder(ctx) {
  if (process.env.CTM_REMIND === '0') return
  if (typeof ctx?.on !== 'function') return
  const opts = {
    growthBytes: Number(process.env.CTM_REMIND_GROWTH_BYTES ?? process.env.CTM_REMIND_MIN_BYTES ?? REMIND.growthBytes) || REMIND.growthBytes,
    cooldownSteps: Number(process.env.CTM_REMIND_COOLDOWN ?? REMIND.cooldownSteps),
    cooldownMs: Number(process.env.CTM_REMIND_COOLDOWN_MS ?? REMIND.cooldownMs),
    forcePct: Number(process.env.CTM_REMIND_FORCE_PCT ?? REMIND.forcePct),
    minGainable: Number(process.env.CTM_REMIND_MIN_GAINABLE ?? REMIND.minGainable),
  }
  ctx.on('agent/pre-step', async ({ agent, step, turn }, next) => {
    const decision = await next()
    try {
      if (decision.kind !== 'enter' || !agent?.session?.surface) return decision
      // 只追加新提醒，不动历史里的旧提醒——删/改中间的消息会断缓存前缀。
      const key = agent.session.header?.id ?? agent.session.id ?? 'unknown'
      const now = Date.now()
      // 窗口兜底 + 折叠闸：与 ctm_compact 看同一份 bili 状态；
      // 闸只问不记账（peek），提醒真开口了才 foldNudge 记下这次折叠；真搬由工具自己再判。
      // 先问闸再取边界：bili 刚折完时 foldBoundary 已被刷新，摘要块之前的不算。
      const g = await foldAllows(key)
      const sample = pendingChars(agent.session, { since: foldBoundary(key) })
      sample.windowTokens = await windowFor(key, sample.windowTokens)
      sample.contextTokens = await contextFor(key)
      const gateAllows = g.allow
      const gateWhy = g.why
      const state = observe(stats.get(key) ?? makeState(sample.live ?? sample.total), sample, opts)
      stats.set(key, state)
      const verdict = decide({ sample, state, last: lastNudge.get(key), step, turn, now, gateAllows, opts })
      if (!verdict.fire) return decision
      foldNudge(key) // 真喊了才记账（同一折叠不再重复喊）
      const grown = state.acc
      state.acc = 0
      lastNudge.set(key, { step, turn, at: now, canMove: sample.gainable ?? sample.movable })
      if (lastNudge.size > 64) lastNudge.delete(lastNudge.keys().next().value)
      if (stats.size > 64) stats.delete(stats.keys().next().value)
      const message = Object.freeze({
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: remindText(grown, sample.gainable ?? sample.movable, verdict.forced, verdict.forced && !gateAllows) }],
        source: { kind: 'context-tomb-stone' },
      })
      reminderLog(`reminder · step=${step} · grown=${grown}B · totalMovable=${sample.movable}B · gainable=${sample.gainable ?? sample.movable}B · total=${sample.total}B · window=${sample.windowTokens} · pct=${verdict.pct.toFixed(3)}${verdict.forced ? ' · forced' : ''} · gate=${gateWhy || 'allow'}`)
      return { ...decision, messages: [...decision.messages, message] }
    } catch (error) {
      reminderLog(`reminder-failed · ${error?.message ?? error}`)
      return decision
    }
  })
}

export function apply(ctx) {
  installReminder(ctx)
  installAutoTomb(ctx)
  // 想让它跟着 DSH 一起起：设 CTM_UPSTREAM（上游地址）+ CTM_AUTOSTART=1。
  // 没设就不动——上游是你自己的，不替你猜。
  if (process.env.CTM_AUTOSTART === '1' && process.env.CTM_UPSTREAM) {
    try {
      start({ upstream: process.env.CTM_UPSTREAM, port: process.env.CTM_PORT })
        .then((r) => ctx?.logger?.info?.(`[${name}] ${r.message}`))
        .catch((e) => ctx?.logger?.warn?.(`[${name}] 自动启动失败：${e && e.message}`))
    } catch (e) {
      ctx?.logger?.warn?.(`[${name}] 自动启动失败：${e && e.message}`)
    }
  }

  const tools = ctx?.tools
  if (!tools || typeof tools.register !== 'function') {
    ctx?.logger?.warn?.('[context-tomb-stone] 这个宿主没有 tools 服务，插件只做登记。')
    return
  }

  registerWhenReady(ctx, 'ctm_status', () =>
    tools.register({
      name: 'ctm_status',
      description: '看上下文墓碑的本地代理在不在跑、端口和上游是什么，以及账本里搬了多少块。想确认「现在到底有没有在省 token」时用。',
      parameters: objectSchema({}),
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.message }] },
      execute() {
        const s = statusObject()
        return { ok: true, ...s, message: messageFor(s) }
      },
    }),
  )

  registerWhenReady(ctx, 'ctm_start', () =>
    tools.register({
      name: 'ctm_start',
      description: '在 DSH 里起上下文墓碑代理（本机回环）。上游填客户端的真实地址，例如 https://api.deepseek.com 或 https://api.openai.com。只影响把 baseURL 指过来的客户端，不影响 DSH 自己的对话。',
      parameters: objectSchema({
        upstream: { type: 'string', description: '上游地址，带协议头，例如 https://api.deepseek.com' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: '本机端口，默认 18789' },
      }, ['upstream']),
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.message }] },
      execute(args) {
        return start({ upstream: args && args.upstream, port: args && args.port })
      },
    }),
  )

  registerWhenReady(ctx, 'ctm_stop', () =>
    tools.register({
      name: 'ctm_stop',
      description: '停掉在 DSH 里起的上下文墓碑代理。账本和墓碑都不动，只是不再接新请求。',
      parameters: objectSchema({}),
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.message }] },
      execute() {
        return stop()
      },
    }),
  )
  registerWhenReady(ctx, 'ctm_show', () =>
    tools.register({
      name: 'ctm_show',
      description: '只读取回上下文墓碑的原文：给墓碑上的编号 id（# 后面的数字），就能拿回被搬走的工具结果原文。不改会话历史，只在账本里记下这次取回。',
      parameters: objectSchema({
        id: { type: 'integer', minimum: 1, description: '墓碑编号，例如墓碑 [已归档] #8893 里的 8893' },
        offset: { type: 'integer', minimum: 0, description: '从第几个字符开始读，默认 0' },
        limit: { type: 'integer', minimum: 1, maximum: 60000, description: '这次最多读多少个字符，默认 12000（最大 60000）' },
      }, ['id']),
      output: { schema: { type: 'object', additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: v.message }] },
      async execute(args) {
        if (!args || args.id === undefined || args.id === null || !Number.isFinite(Number(args.id))) {
          return { ok: false, message: '请给一个墓碑编号 id（例如墓碑 [已归档] #8893 里的数字 8893）。' }
        }
        return readLedgerText(Number(args.id), Number(args?.offset || 0), Number(args?.limit || 12000))
      },
    }),
  )

}
