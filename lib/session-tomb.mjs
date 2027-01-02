/**
 * 会话层墓碑：DSH 的模型请求是会话记录的纯函数，改请求体那条路（代理/包 fetch）走不通；
 * 能动的只有会话记录本身——把工具结果换成带元数据的墓碑，原文进账本。
 * 与 @deepseek-ai/dsh-compaction-tool-result-pruner 用同一套 surfaceOp 替换协议，
 * 区别是它在原地留墓碑（可回取），不是单纯裁掉。
 */
import { writeLedger } from './transform.mjs'
import { extractToolQuery, extractTaskIntent } from './salience.mjs'
import { resolveKeepBytes, contentBytes, contentChars, paybackStepsFor, resolveCacheHitRatio, resolvePreserveRecent, selectProfitableSet, withRetrieveHint } from './select.mjs'
import { hasErrorMarker, replaceTextBlocksWithTomb } from './tomb-core.mjs'
import { sessionsRoot } from './paths.mjs'
import { listSessionLogFiles } from './logs.mjs'

/** 默认预算：和代理侧同口径（512 B 起搬、总预算 256 KB、最近 6 条不动）。 */
export const DEFAULTS = {
  minChars: 512,
  keepBytes: 262144,
  preserveRecent: 6,
  /** 回本步数门槛（成本口径，推荐 8 步；显式 keepBytes 时不设限） */
  paybackSteps: 8,
  /** 缓存命中价 / 未命中输入价 */
  cacheHitRatio: 0.1,
  /** 每块墓碑卡片估算字节数（与 select.mjs 同口径，按 42 张实测卡偏保守取 768B） */
  cardBytes: 768,
  /** 字节/token 换算口径 */
  bytesPerToken: 3.37,
  /** 只看最近这一段：断点代价（after）超过这个字节数的块不参与 */
  maxAfterBytes: 1048576,
  /** 只看这条时间之后的工具结果（bili 最近一次折叠的边界；0 = 不过滤） */
  since: 0,
}

/** 字符/token 的换算口径（这批数据实测约 3.37 字节/token）。 */
export const BYTES_PER_TOKEN = 3.37

// 统一走 select.mjs 的 withRetrieveHint（'dsh' 模式），与 DSH auto-tomb 的墓碑后缀完全一致

/** 每个 surface 节点后面还有多少要重付的正文（别的消息 + 保留区 + 后面的工具结果）。 */
function afterBySeq(session, seqs, measure) {
  const map = new Map()
  let acc = 0
  for (let i = seqs.length - 1; i >= 0; i--) {
    map.set(seqs[i], acc)
    const event = typeof session.eventAt === 'function' ? session.eventAt(seqs[i]) : undefined
    acc += measure(event?.data?.message?.content)
  }
  return map
}

/**
 * 按效率序挑块：够预算缺口就停，整组还要「回本」——
 * 成本口径：(断点后重写 + 卡片成本) / (净收益 × 缓存命中价比例) ≤ paybackSteps。
 * items 已按效率序排好：[{ seq, bytes, after }]。
 */
function pickProfitable(items, { need, forced = false, paybackSteps, cacheHitRatio, cardBytes, bytesPerToken }) {
  const { picked, saved, payback } = selectProfitableSet({
    items,
    keyOf: (it) => it.seq,
    afterOf: (it) => it.after,
    need,
    forced,
    paybackSteps,
    cacheHitRatio,
    cardBytes,
    bytesPerToken,
  })
  return { picked, saved, paybackSteps: payback }
}

/** 会话里最近一次 request/context 记下的窗口大小（token）；拿不到返回 0。 */
export function contextWindowTokens(session) {
  const surface = session?.surface?.nodes
  if (!surface) return 0
  const seqs = [...surface]
  for (let i = seqs.length - 1; i >= 0; i--) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seqs[i]) : undefined
    const window = event?.type === 'request/context' ? event.data?.contextWindow : undefined
    if (Number.isFinite(window) && window > 0) return window
  }
  return 0
}

/** 预算只由窗口决定：窗口×8% 夹在 8KB–512KB；拿不到窗口才退回 256KB。 */
export function budgetFor(session, opts = {}) {
  if (Number.isFinite(opts.keepBytes) && opts.keepBytes > 0) return opts.keepBytes
  const tokens = contextWindowTokens(session)
  const keep = resolveKeepBytes({ windowBytes: tokens > 0 ? tokens * BYTES_PER_TOKEN : 0 })
  return Number.isFinite(keep) && keep > 0 ? keep : DEFAULTS.keepBytes
}

/**
 * 量一段内容里的纯文本长度。
 * @param blocks - 工具结果的内容块。
 * @returns 字符数。
 */
export function textOf(blocks) {
  if (typeof blocks === 'string') return blocks
  let out = ''
  for (const block of blocks ?? []) {
    if (typeof block === 'string') out += block
    else if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

function fileHintFromInput(raw) {
  let input = raw
  if (typeof raw === 'string') { try { input = JSON.parse(raw) } catch { return '' } }
  if (!input || typeof input !== 'object') return ''
  for (const k of ['file_path', 'path', 'notebook_path', 'target_file', 'absolute_path']) {
    const v = input[k]
    if (typeof v === 'string' && v.trim()) {
      const clean = v.trim().replace(/[\\/]+$/, '')
      const parts = clean.split(/[\\/]/)
      return parts.slice(-2).join('/') || clean
    }
  }
  return ''
}

/** 建会话索引：callId → 工具名与文件提示，以及 PTC 子调用的 subCallId 集合（子调用结果不进会话层墓碑）。 */
function buildSessionIndex(session, seqs, taskText = '') {
  const callMap = new Map()
  const subCallIds = new Set()
  const noteCall = (id, name, input) => {
    if (id === undefined || id === null || id === '') return
    const key = String(id)
    if (!name && callMap.has(key)) return
    const intent = extractTaskIntent(taskText, input)
    callMap.set(key, {
      name: name || 'dsh-tool',
      fileHint: fileHintFromInput(input),
      query: intent.keywords.length ? intent.keywords : extractToolQuery(input),
      profile: intent.profile,
    })
  }
  for (const seq of seqs) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (!event) continue
    if (event.type === 'tool/ptc-dispatch' || event.type === 'tool/ptc-dispatch-start') {
      const sub = event.data?.subCallId
      if (sub !== undefined && sub !== null && sub !== '') subCallIds.add(String(sub))
      continue
    }
    if (event.type === 'tool/call') {
      noteCall(event.data?.callId ?? event.data?.id, event.data?.name ?? event.data?.toolName, event.data?.arguments ?? event.data?.input)
      continue
    }
    const content = event.data?.message?.content
    if (Array.isArray(content)) {
      for (const b of content) {
        if (b && (b.type === 'tool_use' || b.type === 'tool_call')) noteCall(b.id ?? b.toolCallId, b.name, b.input ?? b.arguments)
      }
    }
  }
  return { callMap, subCallIds }
}

function resultMeta(msg) {
  const isError = Boolean(msg?.isError || msg?.is_error)
  const callId = msg?.toolCallId ?? msg?.tool_call_id ?? ''
  return { isError, callId: callId !== '' && callId != null ? String(callId) : '' }
}

/** 取当前会话最近一条用户请求 + 最近一条助手文字，供 taskType/intent 规则识别；拿不到就返回空串。 */
export function taskTextOf(session) {
  try {
    const lists = [session?.messages, session?.history, session?.surface?.nodes]
    for (const list of lists) {
      if (!Array.isArray(list) || !list.length) continue
      let user = ''
      let assistant = ''
      for (const entry of list.slice(-12)) {
        const m = entry && typeof entry === 'object' && entry.data?.message ? entry.data.message : entry
        const role = String(m?.role ?? m?.type ?? '').toLowerCase()
        const body = typeof m?.content === 'string' ? m.content : textOf(m?.content)
        if (!body) continue
        if (role === 'user') user = body
        else if (role === 'assistant') assistant = body
      }
      const combined = [user, assistant].filter(Boolean).join('\n')
      if (combined) return combined.slice(0, 4000)
    }
  } catch {}
  return ''
}

/**
 * 给一个会话里最老的那些够格工具结果换墓碑。
 * @param session - DSH 会话对象（surface/eventAt/deriveEventMessage/append）。
 * @param options.taskText - 当前用户请求文本，参与 taskType/profile/query 分型（拿不到时退回工具入参）。
 * @param options.store - 账本 store。
 * @param options.opts - 预算覆盖。
 * @param options.log - 日志函数。
 * @returns `{ moved, saved, entries }`。
 */
export function tombstoneSession(session, { store, opts = {}, now = Date.now(), log, taskText = '' } = {}) {
  const conf = { ...DEFAULTS, ...opts, preserveRecent: resolvePreserveRecent(opts), cacheHitRatio: resolveCacheHitRatio(opts) }
  const surface = session.surface?.nodes
  if (!surface) throw new Error('session-tomb: session has no surface')
  const seqs = [...surface]
  const afterOf = afterBySeq(session, seqs, contentBytes)
  const { callMap, subCallIds } = buildSessionIndex(session, seqs, taskText)

  const candidates = []
  for (const seq of seqs) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    const msg = event.data.message
    const text = textOf(msg.content)
    const { isError, callId } = resultMeta(msg)
    const isSubcall = (callId && subCallIds.has(callId)) || msg.subCallId != null
    candidates.push({ seq, event, msg, text, isError, callId, isSubcall, time: Number(event.time) || 0, isTomb: text.startsWith('[已归档]') })
  }
  if (candidates.length === 0) return { moved: 0, saved: 0, entries: [], reason: 'no-candidates' }

  // PTC 子调用的结果不是给模型直接读的顶层输出（外层 run_code 已经聚合了），不搬；
  // bili 摘要块替换掉的历史已经被压成摘要，只看边界之后的。
  const pool = candidates.filter((c) => !c.isSubcall && !(conf.since > 0 && c.time < conf.since))
  if (pool.length === 0) return { moved: 0, saved: 0, entries: [], reason: 'no-candidates' }

  // 墓碑卡片本身不算积压原文（否则换过的墓碑越多，假「预算缺口」越大）
  const totalBytes = pool.reduce((sum, c) => sum + (c.isTomb ? 0 : Buffer.byteLength(c.text, 'utf8')), 0)
  const forced = opts.force === true || (Number.isFinite(opts.keepBytes) && opts.keepBytes > 0)
  // 预算只认调用方显式给的 keepBytes；有 bili 折叠边界时没有「预算缺口」可言，由回本步数管着
  const need = forced || conf.since > 0 ? Infinity : totalBytes - budgetFor(session, { keepBytes: opts.keepBytes })
  if (need <= 0) return { moved: 0, saved: 0, entries: [], capped: false, reason: 'budget' }

  const recent = Math.max(0, conf.preserveRecent)
  const keep = new Set(recent > 0 ? pool.slice(-recent).map(c => c.seq) : [])
  const sessionId = session.header?.id ?? session.id ?? 'dsh'

  // 报错工具结果永远不搬（模型要直接读到报错原因）；按效率序挑可回本的子集
  const scored = pool
    .filter((c) => !keep.has(c.seq) && !c.isError && !c.text.startsWith('[已归档]') && !hasErrorMarker(c.text) && Buffer.byteLength(c.text, 'utf8') >= conf.minChars)
    .map((c) => ({
      ...c,
      bytes: Buffer.byteLength(c.text, 'utf8'),
      after: afterOf.get(c.seq) ?? 0,
    }))
    .filter((c) => forced || c.after <= conf.maxAfterBytes)
    .sort((a, b) => (b.bytes + 1) / (b.after + 1) - (a.bytes + 1) / (a.after + 1))

  const { picked, paybackSteps } = pickProfitable(scored, {
    need, forced,
    paybackSteps: conf.paybackSteps,
    cacheHitRatio: conf.cacheHitRatio,
    cardBytes: conf.cardBytes,
    bytesPerToken: conf.bytesPerToken,
  })
  if (picked.length === 0) {
    return { moved: 0, saved: 0, entries: [], capped: conf.since > 0 ? false : true, reason: 'payback' }
  }
  let saved = 0

  const entries = []
  let logPath // 惰性求值：真要写账本才去找会话日志路径
  for (const { seq, event, text, bytes, callId } of picked) {
    if (logPath === undefined) logPath = listSessionLogFiles([sessionsRoot()], sessionId, { maxFiles: 5, maxDepth: 4 })[0] ?? null
    const info = (callId && callMap.get(callId)) || null
    const toolName = info?.name || event.data?.toolName || event.data?.name || 'dsh-tool'
    const original = event.data.message
    const { id, tomb, hash } = writeLedger(store, sessionId, toolName, text, now, { harness: 'dsh', logPath, seq, fileHint: info?.fileHint || '', query: info?.query, profile: info?.profile })
    // 文本原位换墓碑（第一个文本块位置），图片/附件块原样原位保留，附 DSH 可直接执行的取回指引
    const newContent = replaceTextBlocksWithTomb(original.content, withRetrieveHint(id, tomb, 'dsh'))
    const message = { ...original, content: newContent }
    const replacement = session.append('tool/result', { ...event.data, message }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })

    // 实际写入的是 tombWithHint(...)，不是裸 tomb；按真正发出去的 content 算，capped/日志才不虚报。
    const afterBytes = contentBytes(newContent)
    saved += Math.max(0, bytes - afterBytes)
    entries.push({ originalSeq: seq, replacementSeq: replacement?.seq, id, hash, bytes })
    log?.(`tombstoned #${id} seq=${seq} tool=${toolName} ${bytes}B → ${afterBytes}B${Number.isFinite(paybackSteps) ? ` · 回本 ${paybackSteps.toFixed(1)} 步` : ''}`)
  }

  return { moved: entries.length, saved, entries, capped: conf.since > 0 ? false : saved < need, paybackSteps, reason: entries.length ? 'moved' : 'no-candidates' }
}

/**
 * 量这个会话里还能搬多少：surface 上所有工具结果的正文，减去最近 N 条和太小的。
 * 提醒用——只读，不动任何东西。
 * @param session - DSH 会话对象。
 * @param opts - 预算覆盖（和搬家用同一套口径）。
 * @returns `{ total, movable, gainable, over }`，单位是字符。
 */
export function pendingChars(session, opts = {}) {
  const conf = { ...DEFAULTS, ...opts, preserveRecent: resolvePreserveRecent(opts), cacheHitRatio: resolveCacheHitRatio(opts) }
  const explicitKeep = Number.isFinite(opts.keepBytes) && opts.keepBytes > 0 ? opts.keepBytes : undefined
  conf.keepBytes = budgetFor(session, { keepBytes: explicitKeep })
  const surface = session?.surface?.nodes
  if (!surface) return { total: 0, live: 0, movable: 0, gainable: 0, over: 0, keepBytes: conf.keepBytes, windowTokens: contextWindowTokens(session) }
  const seqs = [...surface]
  // 全部按 UTF-8 字节统计（after、total、need、keepBytes、maxAfterBytes 同单位），消除中文「字符减字节」混算
  const afterOf = afterBySeq(session, seqs, contentBytes)
  const { subCallIds } = buildSessionIndex(session, seqs)

  const pool = []
  for (const seq of seqs) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    const msg = event.data.message
    const { isError, callId } = resultMeta(msg)
    if ((callId && subCallIds.has(callId)) || msg.subCallId != null) continue // PTC 子调用不进会话层可搬量
    const time = Number(event.time) || 0
    if (conf.since > 0 && time < conf.since) continue // 与真搬一致只算折叠边界之后
    const t = textOf(msg.content)
    pool.push({ seq, text: t, bytes: Buffer.byteLength(t, 'utf8'), err: isError || hasErrorMarker(t) || t.startsWith('[已归档]'), tomb: t.startsWith('[已归档]') })
  }

  // total 只算还没换过墓碑的正文；live 再排除永远不该搬的报错正文（供提醒量新增）
  const total = pool.reduce((sum, it) => sum + (it.tomb ? 0 : it.bytes), 0)
  const live = pool.reduce((sum, it) => sum + (it.err ? 0 : it.bytes), 0)
  const recent = Math.max(0, conf.preserveRecent)
  const keep = new Set(recent > 0 ? pool.slice(-recent).map((c) => c.seq) : [])
  const head = pool.filter((it) => !keep.has(it.seq))
  const movable = head.filter((it) => !it.err && it.bytes >= conf.minChars).reduce((sum, it) => sum + it.bytes, 0)
  const forced = opts.force === true || explicitKeep !== undefined
  const need = forced || conf.since > 0 ? Infinity : Math.max(0, total - conf.keepBytes)
  const items = head
    .filter((it) => !it.err && it.bytes >= conf.minChars)
    .map((it) => ({ seq: it.seq, bytes: it.bytes, after: afterOf.get(it.seq) ?? 0 }))
    .filter((it) => forced || it.after <= conf.maxAfterBytes)
    .sort((a, b) => (b.bytes + 1) / (b.after + 1) - (a.bytes + 1) / (a.after + 1))

  const { saved: gainable } = pickProfitable(items, {
    need,
    forced,
    paybackSteps: conf.paybackSteps,
    cacheHitRatio: conf.cacheHitRatio,
    cardBytes: conf.cardBytes,
    bytesPerToken: conf.bytesPerToken,
  })

  return { total, live, movable, gainable, over: Math.max(0, total - conf.keepBytes), keepBytes: conf.keepBytes, windowTokens: contextWindowTokens(session) }
}
