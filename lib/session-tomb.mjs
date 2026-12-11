/**
 * 会话层墓碑：DSH 的模型请求是会话记录的纯函数，改请求体那条路（代理/包 fetch）走不通；
 * 能动的只有会话记录本身——把工具结果换成带元数据的墓碑，原文进账本。
 * 与 @deepseek-ai/dsh-compaction-tool-result-pruner 用同一套 surfaceOp 替换协议，
 * 区别是它在原地留墓碑（可回取），不是单纯裁掉。
 */
import { writeLedger } from './transform.mjs'
import { resolveKeepBytes } from './select.mjs'

/** 默认预算：和代理侧同口径（512 B 起搬、总预算 256 KB、最近 6 条不动）。 */
export const DEFAULTS = {
  minChars: 512,
  keepBytes: 262144,
  preserveRecent: 6,
  /** 一次最多搬多少字符：分次搬，改动尽量靠近尾巴，缓存才不痛 */
  maxMoveBytes: 65536,
  /** 净赚门槛：单块省下的字符 ≥ 断前缀代价的这么多倍才搬（显式 keepBytes 时不设限） */
  minNetGain: 1.0,
}

/** 尾巴后面还有消息（assistant 回复、提醒等），算断点代价时给个固定底。 */
const TAIL_FLOOR = 4096

/** 字符/token 的换算口径（这批数据实测约 3.37 字节/token）。 */
export const BYTES_PER_TOKEN = 3.37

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
  let out = ''
  for (const block of blocks ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

/**
 * 给一个会话里最老的那些够格工具结果换墓碑。
 * @param session - DSH 会话对象（surface/eventAt/deriveEventMessage/append）。
 * @param options.store - 账本 store。
 * @param options.opts - 预算覆盖。
 * @param options.log - 日志函数。
 * @returns `{ moved, saved, entries }`。
 */
export function tombstoneSession(session, { store, opts = {}, now = Date.now(), log } = {}) {
  const conf = { ...DEFAULTS, ...opts }
  const surface = session.surface?.nodes
  if (!surface) throw new Error('session-tomb: session has no surface')

  const candidates = []
  for (const seq of [...surface]) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    const text = textOf(event.data.message.content)
    candidates.push({ seq, event, text })
  }
  if (candidates.length === 0) return { moved: 0, saved: 0, entries: [] }

  const totalBytes = candidates.reduce((sum, c) => sum + Buffer.byteLength(c.text, 'utf8'), 0)
  // 预算只认调用方显式给的 keepBytes：conf 合并过 DEFAULTS，直接传会让「窗口×8%」永远失效
  const need = totalBytes - budgetFor(session, { keepBytes: opts.keepBytes })
  if (need <= 0) return { moved: 0, saved: 0, entries: [] }

  const recent = Math.max(0, conf.preserveRecent)
  const keep = new Set(recent > 0 ? candidates.slice(-recent).map(c => c.seq) : [])
  const sessionId = session.header?.id ?? session.id ?? 'dsh'
  const forced = Number.isFinite(opts.keepBytes) && opts.keepBytes > 0
  const cap = forced ? Infinity : conf.maxMoveBytes

  // 断前缀的代价 ≈ 排在它后面的内容量；省得多、断得少的先搬
  const scored = candidates
    .filter((c) => !keep.has(c.seq) && c.text.length >= conf.minChars)
    .map((c, i, arr) => ({
      ...c,
      after: arr.slice(i + 1).reduce((a, x) => a + x.text.length, 0),
    }))
  for (const c of scored) c.score = (c.text.length + 1) / (c.after + TAIL_FLOOR + 1)
  scored.sort((a, b) => b.score - a.score)

  const afterOf = new Map(scored.map((c) => [c.seq, c.after]))
  const afterSeq = (_list, seq) => afterOf.get(seq) ?? 0
  const entries = []
  let saved = 0

  for (const { seq, event, text } of scored) {
    if (saved >= need) break
    const bytes = Buffer.byteLength(text, 'utf8')
    if (!forced && bytes < conf.minNetGain * (afterSeq(scored, seq) + 4096)) continue
    if (saved > 0 && saved + bytes > cap) break
    const original = event.data.message
    const { id, tomb, hash } = writeLedger(store, sessionId, 'dsh-tool', text, now)
    // 只换文本块：图片/附件块原样留着，否则它们既进不了账本，也取不回来
    const keptBlocks = Array.isArray(original.content) ? original.content.filter((b) => b && b.type !== 'text') : []
    const message = { ...original, content: [...keptBlocks, { type: 'text', text: tomb }] }
    const replacement = session.append('tool/result', { ...event.data, message }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })

    const tombBytes = Buffer.byteLength(tomb, 'utf8')
    saved += Math.max(0, bytes - tombBytes)
    entries.push({ originalSeq: seq, replacementSeq: replacement?.seq, id, hash, bytes })
    log?.(`tombstoned #${id} seq=${seq} ${bytes}B → ${tombBytes}B`)
  }

  return { moved: entries.length, saved, entries, capped: !forced && saved < need }
}

/**
 * 量这个会话里还能搬多少：surface 上所有工具结果的正文，减去最近 N 条和太小的。
 * 提醒用——只读，不动任何东西。
 * @param session - DSH 会话对象。
 * @param opts - 预算覆盖（和搬家用同一套口径）。
 * @returns `{ total, movable, over }`，单位是字符。
 */
export function pendingChars(session, opts = {}) {
  const conf = { ...DEFAULTS, ...opts }
  // 调用方多半传的是「DEFAULTS + 用户配置」的合并结果：那里 keepBytes 恒等于默认值，
  // 只有显式给了非默认值才当作「指定预算」，否则按窗口×8% 算。
  const explicitKeep = Number.isFinite(opts.keepBytes) && opts.keepBytes !== DEFAULTS.keepBytes ? opts.keepBytes : undefined
  conf.keepBytes = budgetFor(session, { keepBytes: explicitKeep })
  const surface = session?.surface?.nodes
  if (!surface) return { total: 0, movable: 0, over: 0, keepBytes: conf.keepBytes, windowTokens: contextWindowTokens(session) }

  const texts = []
  for (const seq of [...surface]) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    texts.push(textOf(event.data.message.content))
  }

  const total = texts.reduce((sum, t) => sum + t.length, 0)
  const recent = Math.max(0, conf.preserveRecent)
  const head = texts.slice(0, Math.max(0, texts.length - recent))
  const movable = head.filter(t => t.length >= conf.minChars).reduce((sum, t) => sum + t.length, 0)
  // 够格之外还要「净赚」：省下的至少抵得上它后面那段（与真正搬运同一把尺）
  let after = head.reduce((sum, t) => sum + t.length, 0)
  let gainable = 0
  for (const t of head) {
    after -= t.length
    if (t.length < conf.minChars) continue
    if (t.length >= conf.minNetGain * (after + TAIL_FLOOR)) gainable += t.length
  }

  return { total, movable, gainable, over: total - conf.keepBytes, keepBytes: conf.keepBytes, windowTokens: contextWindowTokens(session) }
}
