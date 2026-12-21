/**
 * 会话层墓碑：DSH 的模型请求是会话记录的纯函数，改请求体那条路（代理/包 fetch）走不通；
 * 能动的只有会话记录本身——把工具结果换成带元数据的墓碑，原文进账本。
 * 与 @deepseek-ai/dsh-compaction-tool-result-pruner 用同一套 surfaceOp 替换协议，
 * 区别是它在原地留墓碑（可回取），不是单纯裁掉。
 */
import { writeLedger } from './transform.mjs'
import { resolveKeepBytes, contentBytes, contentChars } from './select.mjs'

/** 默认预算：和代理侧同口径（512 B 起搬、总预算 256 KB、最近 6 条不动）。 */
export const DEFAULTS = {
  minChars: 512,
  keepBytes: 262144,
  preserveRecent: 6,
  /** 回本期：断点之后的重付要在这么多轮里被省下的量抵回来（显式 keepBytes 时不设限） */
  paybackTurns: 6,
  /** 只看最近这一段：断点代价（after）超过这个字节数的块不参与 */
  maxAfterBytes: 1048576,
  /** 只看这条时间之后的工具结果（bili 最近一次折叠的边界；0 = 不过滤） */
  since: 0,
}

/** 字符/token 的换算口径（这批数据实测约 3.37 字节/token）。 */
export const BYTES_PER_TOKEN = 3.37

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
 * 省下的量 × (1 + paybackTurns) ≥ 断点之后要重付的全部字节（after）。
 * items 已按效率序排好：[{ seq, bytes, after }]。
 */
function pickProfitable(items, { need, forced = false, paybackTurns }) {
  const picked = []
  let saved = 0
  let earliest = Infinity
  const afterOf = new Map(items.map((it) => [it.seq, it.after]))
  const costNow = () => (earliest === Infinity ? 0 : afterOf.get(earliest) ?? 0)
  const paysBack = () => forced || saved * (1 + paybackTurns) >= costNow()
  for (const it of items) {
    if (saved >= need && paysBack()) break
    picked.push(it)
    saved += it.bytes
    earliest = Math.min(earliest, it.seq)
  }
  if (!paysBack()) {
    picked.length = 0
    saved = 0
  }
  return { picked, saved }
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
  const seqs = [...surface]
  const afterOf = afterBySeq(session, seqs, contentBytes)

  const candidates = []
  for (const seq of seqs) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    const text = textOf(event.data.message.content)
    candidates.push({ seq, event, text, time: Number(event.time) || 0 })
  }
  if (candidates.length === 0) return { moved: 0, saved: 0, entries: [] }

  // bili 摘要块替换掉的历史已经被压成摘要，再搬它之前的工具结果等于没搬——只看边界之后的
  const pool = conf.since > 0 ? candidates.filter((c) => c.time >= conf.since) : candidates
  if (pool.length === 0) return { moved: 0, saved: 0, entries: [] }

  const totalBytes = pool.reduce((sum, c) => sum + Buffer.byteLength(c.text, 'utf8'), 0)
  // 预算只认调用方显式给的 keepBytes：conf 合并过 DEFAULTS，直接传会让「窗口×8%」永远失效
  // 有 bili 折叠边界时没有「预算缺口」可言——摘要块之前不归我们管，尾巴上够本的照搬（回本期管着）
  const need = conf.since > 0 ? Infinity : totalBytes - budgetFor(session, { keepBytes: opts.keepBytes })
  if (need <= 0) return { moved: 0, saved: 0, entries: [] }

  const recent = Math.max(0, conf.preserveRecent)
  const keep = new Set(recent > 0 ? pool.slice(-recent).map(c => c.seq) : [])
  const sessionId = session.header?.id ?? session.id ?? 'dsh'
  const forced = Number.isFinite(opts.keepBytes) && opts.keepBytes > 0

  // 断前缀的代价 = 断点之后所有要重付的字节（与 planSelection 同一把尺），按效率序挑
  const scored = pool
    .filter((c) => !keep.has(c.seq) && c.text.length >= conf.minChars)
    .map((c) => ({
      ...c,
      bytes: Buffer.byteLength(c.text, 'utf8'),
      after: afterOf.get(c.seq) ?? 0,
    }))
    .filter((c) => forced || c.after <= conf.maxAfterBytes)
    .sort((a, b) => (b.bytes + 1) / (b.after + 1) - (a.bytes + 1) / (a.after + 1))

  // 整组「回本」看的是断点之后那一段：最早搬的那块后面所有的内容
  const { picked } = pickProfitable(scored, { need, forced, paybackTurns: conf.paybackTurns })
  // 上面 saved 只是挑块用的计划值；真搬完按实际省下的（原文 - 墓碑）重算
  let saved = 0

  const entries = []
  for (const { seq, event, text, bytes } of picked) {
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

  return { moved: entries.length, saved, entries, capped: conf.since > 0 ? false : saved < need }
}

/**
 * 量这个会话里还能搬多少：surface 上所有工具结果的正文，减去最近 N 条和太小的。
 * 提醒用——只读，不动任何东西。
 * @param session - DSH 会话对象。
 * @param opts - 预算覆盖（和搬家用同一套口径）。
 * @returns `{ total, movable, gainable, over }`，单位是字符。
 */
export function pendingChars(session, opts = {}) {
  const conf = { ...DEFAULTS, ...opts }
  // 调用方多半传的是「DEFAULTS + 用户配置」的合并结果：那里 keepBytes 恒等于默认值，
  // 只有显式给了非默认值才当作「指定预算」，否则按窗口×8% 算。
  const explicitKeep = Number.isFinite(opts.keepBytes) && opts.keepBytes !== DEFAULTS.keepBytes ? opts.keepBytes : undefined
  conf.keepBytes = budgetFor(session, { keepBytes: explicitKeep })
  const surface = session?.surface?.nodes
  if (!surface) return { total: 0, movable: 0, gainable: 0, over: 0, keepBytes: conf.keepBytes, windowTokens: contextWindowTokens(session) }
  const seqs = [...surface]
  const afterOf = afterBySeq(session, seqs, contentChars)

  const texts = []
  const seqsOfTexts = []
  const times = []
  for (const seq of seqs) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    texts.push(textOf(event.data.message.content))
    seqsOfTexts.push(seq)
    times.push(Number(event.time) || 0)
  }

  const total = texts.reduce((sum, t) => sum + t.length, 0)
  const recent = Math.max(0, conf.preserveRecent)
  const head = texts.slice(0, Math.max(0, texts.length - recent))
  const movable = head.filter(t => t.length >= conf.minChars).reduce((sum, t) => sum + t.length, 0)
  // 够格之外还要「回本」：和真正搬运同一把尺（效率序挑、够 need 且整组回本）
  const need = conf.since > 0 ? Infinity : Math.max(0, total - conf.keepBytes)
  const items = []
  for (let i = 0; i < head.length; i++) {
    const t = head[i]
    if (t.length < conf.minChars) continue
    if (conf.since > 0 && times[i] < conf.since) continue
    const it = { seq: seqsOfTexts[i], bytes: t.length, after: afterOf.get(seqsOfTexts[i]) ?? 0 }
    if (it.after > conf.maxAfterBytes) continue
    items.push(it)
  }
  items.sort((a, b) => (b.bytes + 1) / (b.after + 1) - (a.bytes + 1) / (a.after + 1))
  const { saved: gainable } = pickProfitable(items, { need, paybackTurns: conf.paybackTurns })

  return { total, movable, gainable, over: total - conf.keepBytes, keepBytes: conf.keepBytes, windowTokens: contextWindowTokens(session) }
}
