/**
 * DSH 进程内壳：会话层墓碑。
 *
 * 为什么不是代理/包 fetch：DSH 的模型请求是会话记录的纯函数，loop 组装的请求深冻结，
 * 插件改不了请求体（`llm/stream` 注释写死）。能改的只有会话记录本身——
 * 用 surfaceOp 替换协议把工具结果换成墓碑，原文进本地账本，可原样取回。
 */
import fs from 'node:fs'
import path from 'node:path'
import { openStore } from './store.mjs'
import { defaultDb } from './paths.mjs'
import { tombstoneSession, DEFAULTS, taskTextOf } from './session-tomb.mjs'
import { pickSession } from './foldgate.mjs'
import { biliSessions as sharedBiliSessions, biliError, foldDecision, foldBoundary, clearFoldBoundary } from './bili-state.mjs'

const LOG_DIR = path.join(process.env.LOCALAPPDATA ?? process.env.HOME ?? '.', 'context-tomb-stone')
const LOG_FILE = path.join(LOG_DIR, 'ctm-inprocess.log')
let logReady = false

function log(line) {
  try {
    if (!logReady) {
      fs.mkdirSync(LOG_DIR, { recursive: true })
      logReady = true
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} info ${line}\n`, 'utf8')
  } catch {}
}

export const PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keepBytes: { type: 'integer', minimum: 1024, description: '整个会话工具结果保留多少字节；不给就按窗口算（窗口×8%，夹在 8KB–512KB，拿不到窗口用 262144）' },
    minChars: { type: 'integer', minimum: 128, description: '单条至少多大才搬，默认 512' },
    preserveRecent: { type: 'integer', minimum: 0, description: '最近多少条工具结果不动；不给时跟全局配置 CTM_PRESERVE_RECENT 走（默认 6）' },
    cacheHitRatio: { type: 'number', minimum: 0.001, maximum: 1, description: '缓存命中价占全价的比例（0–1，默认 0.1，也可用环境变量 CTM_CACHE_HIT_RATIO 配）；越小代表命中越便宜、越难回本，如 DeepSeek 官方命中价约为 0.02' },
    force: { type: 'boolean', description: '不等 bili 折叠、立刻搬（会多断一次缓存，默认 false）' },
  },
}

export const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['moved', 'saved'],
  properties: {
    moved: { type: 'integer' },
    saved: { type: 'integer' },
    note: { type: 'string' },
    capped: { type: 'boolean' },
  },
}

export const name = 'context-tomb-stone/inprocess'
export const inject = ['tools']

let biliLastError = null

/** 拉 bili 的 /__bili/sessions（与提醒共用缓存；拿不到返回 null）。 */
async function biliSessions() {
  const list = await sharedBiliSessions()
  biliLastError = list ? null : biliError()
  return list
}

/**
 * 折叠感知：判「bili 这一轮会不会折」。
 * 判到才允许新增墓碑；bili 不在或读不到状态时放行（单机也能用）。
 */
async function foldGate(session) {
  const sid = String(session?.id ?? '')
  const sidKey = String(session?.header?.id ?? sid)
  if (process.env.CTM_FOLD_AWARE === '0') {
    clearFoldBoundary(sidKey)
    return { allow: true, why: 'off' }
  }
  const list = await biliSessions()
  if (!list) {
    clearFoldBoundary(sidKey)
    return { allow: true, why: `bili 不在（${biliLastError ?? 'no list'}），放行` }
  }
  const hit = pickSession(list, sidKey)
  if (!hit) {
    clearFoldBoundary(sidKey)
    return { allow: true, why: 'bili 里没有这个会话，放行' }
  }
  // 只问不记账：真搬了才把这次折叠记成已用（搬 0 条不该白丢一次机会）
  const d = foldDecision(sidKey, hit, true, { peek: true })
  const commit = () => foldDecision(sidKey, hit, true)
  if (d.first) return { allow: false, first: true, why: `刚立基准：等 bili 下一次折叠再搬（bili 现在折过 ${d.foldCount} 次）`, d }
  if (d.mode === 'standalone') return { allow: true, why: 'bili 没给折叠数（独立档），放行', d, commit }
  if (d.mode === 'ride' && d.reason === 'fold') return { allow: true, why: `bili 刚折过第 ${d.foldCount} 次：搭便车搬一次`, d, commit }
  return { allow: d.fire, why: `上次折叠 ${d.foldCount} 次后还没搬过`, d, commit }
}

/**
 * 注册会话层墓碑工具。
 * @param ctx - cordis 上下文。
 */
export function apply(ctx) {
  const dbPath = defaultDb()
  let store
  try {
    store = openStore(dbPath)
  } catch (error) {
    log(`store-failed · ${error?.message ?? error}`)
    return
  }

  const compactTool = {
    name: 'ctm_compact',
    description: '会话层墓碑：把这个 DSH 会话里最老、最大的工具结果换成一行墓碑，原文存进本地账本（用 ctm_show 工具传 id 即可取回）。只动工具结果，不动对话。',
    parameters: PARAMS,
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.moved === 0
          ? (value.note && /^(先不搬|刚立基准|这次回本不够|边界内暂时)/.test(value.note) ? value.note : `没有需要搬的（${value.note ?? '工具结果总量在预算内'}）`)
          : `搬走 ${value.moved} 条工具结果，省下 ${value.saved} 字节${value.capped ? '（还超预算：剩下的都在最近几条或太小的块里）' : ''}；原文在账本，调 ctm_show 工具按编号即可取回`,
      }],
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (!session) return { moved: 0, saved: 0, note: '这个调用没有绑到会话' }
      const sidKey = String(session?.header?.id ?? session?.id ?? '')
      const opts = {
        keepBytes: args?.keepBytes, // 不给就按窗口算（8% 夹 8KB–512KB）
        minChars: args?.minChars ?? DEFAULTS.minChars,
        preserveRecent: args?.preserveRecent,
        cacheHitRatio: args?.cacheHitRatio, // 不给走 resolveCacheHitRatio（环境变量 CTM_CACHE_HIT_RATIO → 默认 0.1）
        force: Boolean(args?.force), // 强搬时不再被回本步数/断点距离门槛拦住（报错结果仍不搬）
      }
      let gate = null
      if (!args?.force) {
        try {
          gate = await foldGate(session)
        } catch (error) {
          gate = { allow: true, why: `判折叠出错，放行：${error?.message ?? error}` }
        }
        if (!gate.allow) {
          log(`fold-gate · wait · sid=${String(session?.id ?? '-')} · ${gate.why}`)
          const head = gate.first ? '先不搬' : '先不搬：等 bili 折了刷新机会'
          return { moved: 0, saved: 0, note: `${head}（${gate.why}）。要强搬就传 force: true` }
        }
        log(`fold-gate · allow · sid=${String(session?.id ?? '-')} · ${gate.why}`)
      }
      // 先问闸再取边界：foldGate 可能刚刷新了 bili 折叠边界，不能提前读旧值。
      opts.since = args?.force ? 0 : foldBoundary(sidKey)
      let result
      try {
        result = tombstoneSession(session, { store, opts, log, taskText: taskTextOf(session) })
      } catch (error) {
        log(`compact-failed · ${error?.message ?? error}`)
        return { moved: 0, saved: 0, note: `这次没搬：${error?.message ?? error}` }
      }
      log(`ctm_compact · pid=${process.pid} · moved=${result.moved} · saved=${result.saved}`)
      // 只返回 JSON 能无损表示的值：带 undefined 的键会让宿主判成「不是无损 JSON」。
      if (result.moved === 0) {
        const note = result.reason === 'payback' || (result.reason === undefined && result.capped)
          ? '这次回本不够，没搬（搬了反而多断一次缓存）'
          : result.reason === 'no-candidates'
            ? '边界内暂时没有够格可搬的旧工具结果（都在最近保留区，或太小/属于报错）'
            : '工具结果总量在预算内'
        return { moved: 0, saved: 0, note }
      }
      // 真搬了才记账：把这次折叠记成已用
      try {
        gate?.commit?.()
      } catch (error) {
        log(`fold-commit-failed · ${error?.message ?? error}`)
      }
      return { moved: result.moved, saved: result.saved, capped: !!result.capped }
    },
  }

  // ctx.tools 在部分启动时序下还没就绪（曾报 reading 'register' 后整局丢掉 ctm_compact）：
  // 第一次立即同步尝试（mock/正常时序下行为不变），失败后有界重试 40 次（每秒一次）。
  let lastRegisterError = ''
  const attemptRegister = () => {
    try {
      if (!ctx?.tools || typeof ctx.tools.register !== 'function') throw new Error('ctx.tools 尚未就绪')
      ctx.tools.register(compactTool)
      log(`installed · pid=${process.pid} · db=${dbPath}`)
      globalThis.__ctmInproc = { pid: process.pid, at: Date.now(), mode: 'session', db: dbPath }
      return true
    } catch (error) {
      lastRegisterError = String(error?.message ?? error)
      return false
    }
  }
  if (!attemptRegister()) {
    log(`register-retry · ${lastRegisterError}（每秒重试，最多 40 次）`)
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (attemptRegister()) {
        clearInterval(timer)
        return
      }
      if (tries >= 40) {
        clearInterval(timer)
        log(`register-failed · ${lastRegisterError}（已重试 40 次）`)
      }
    }, 1000)
    timer.unref?.()
  }
}

export default { name, inject, apply }
