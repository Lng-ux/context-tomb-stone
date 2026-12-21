/** 纯判定逻辑：垃圾识别、值钱字段抽取、按预算挑块。不碰磁盘、不碰日志。 */

export const DEFAULTS = {
  /** 参与搬运的最小单块（字节）：比墓碑还小的块，搬了没意义 */
  minBlockBytes: 512,
  /** 拿不到窗口大小时的固定预算（字节）：这个会话的工具结果原文最多留这么多 */
  keepBytes: 262144,
  /** 最近 N 条工具结果永远不搬（正在用的就是它们） */
  preserveRecent: 6,
  /** 回本期：断点之后的重付，要在这么多轮里被省下的量抵回来（省下的 × (1 + 回本期) ≥ 断点后全部重付） */
  paybackTurns: 6,
  /** 只看最近这一段：断点代价（after）超过这个字节数的块不参与（断点太靠上重付远大于净赚） */
  maxAfterBytes: 1048576,
  /** 能拿到窗口时按窗口比例留（8%），再用下面两条夹住 */
  keepRatio: 0.08,
  minKeepBytes: 8192,
  maxKeepBytes: 524288,
}

/**
 * 决定这个会话留多少字节：能拿到窗口就按比例夹逼，拿不到退回固定值。
 * windowBytes 是这个会话的窗口大小（字节，= token ÷ 每字节约 token 数）。
 */
export function resolveKeepBytes({ windowBytes, opts = {} } = {}) {
  const { keepBytes, keepRatio, minKeepBytes, maxKeepBytes } = { ...DEFAULTS, ...opts }
  if (!Number.isFinite(windowBytes) || windowBytes <= 0) return keepBytes
  return Math.min(maxKeepBytes, Math.max(minKeepBytes, Math.round(windowBytes * keepRatio)))
}

/** 明显过程垃圾：进度条、空结果、纯状态词、一次性试跑。 */
export function isGarbage(text) {
  const t = text.trim()
  if (t.length === 0) return true
  if (t.length < 400 && /^(ok|done|true|false|\[\]|\{\}|success|已成功|完成)\s*$/i.test(t)) return true
  const lines = t.split('\n')
  // 只认真正的进度条：百分比+条、二十个以上重复符号。日期（12/25）、分数、页码不再算进度。
  const progress = lines.filter((l) => /(\d{1,3}%\s*[|#=]|[|#=]{20,})/.test(l)).length
  return progress > 0 && progress >= lines.length * 0.85
}

/** 从原文里抄「值钱的」：错误行、端口、路径+数字、版本号。抄原文片段，不做概括。 */
export function extractFacts(text, limit = 4) {
  const cands = []
  const seen = new Set()
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (!t || t.length > 200 || seen.has(t)) continue
    let p = -1
    if (/Traceback|Error\b|ERROR|error:|失败|退出码|exit code|ENOENT|EACCES|Cannot /.test(t)) p = 0
    else if (/\b(port|端口)\b\s*[:=]|127\.0\.0\.1:\d+|\b\d{1,3}(\.\d{1,3}){3}:\d+\b|listening on/i.test(t)) p = 1
    else if (/[A-Za-z]:\\[^\s"']{3,}|\/[\w.-]+\/[\w./-]{3,}/.test(t) && /\d/.test(t)) p = 2
    else if (/\bv?\d+\.\d+\.\d+\b/.test(t) && /\b(node|python|pnpm|npm|version|版)\b/i.test(t)) p = 3
    if (p < 0) continue
    seen.add(t)
    cands.push({ p, i, t })
  }
  cands.sort((a, b) => a.p - b.p || a.i - b.i)
  return cands.slice(0, limit).map((c) => c.t)
}

export function tombstoneFor(id, tool, facts, hash) {
  const briefText = facts.length ? `— 关键：${facts.slice(0, 2).join(' / ')}` : '— 原文在账本'
  const brief = [...briefText].slice(0, 120).join('') // 按码点切，别把 emoji 劈成半个
  return `[已归档] #${id} ${tool || 'tool'} ${brief} · sha256:${hash.slice(0, 8)}`
}

/**
 * 选块：看这个会话工具结果原文的总量，不看单条多大。
 * 超预算就从够格的块里按「效率序」（省得多、断点靠后的先搬）挑，够 need 就停，不设单次上限。
 * 缓存断点只认最早那一块，分几次搬不会更便宜，只会多断几次。
 * results: [{ index, bytes, garbage, after? }]
 *   after = 断点之后请求里所有要重付的字节（别的消息 + 保留区 + 后面的工具结果）；
 *   不给就退回「后面的工具结果之和」。
 * opts.sinceBlock: 本轮之前 bili 已折过的块数；这些块再搬也没用，只搬这之后的。
 */
export function planSelection(results, opts = {}) {
  const { minBlockBytes, preserveRecent, paybackTurns, maxAfterBytes } = { ...DEFAULTS, ...opts }
  const keepBytes = resolveKeepBytes({ windowBytes: opts.windowBytes, opts })
  const total = results.reduce((a, r) => a + r.bytes, 0)
  const need = Math.max(0, total - keepBytes)
  const cutoff = Math.max(0, results.length - preserveRecent)
  // 显式给 keepBytes = 用户要按自己给的预算搬，不受净赚门槛约束
  const forced = Number.isFinite(opts.keepBytes) && opts.keepBytes > 0

  const sinceBlock = Number.isFinite(opts.sinceBlock) ? Math.max(0, Math.round(opts.sinceBlock)) : 0
  const eligibleAll = results.filter(
    (r) => r.index < cutoff && r.index >= sinceBlock && r.bytes >= minBlockBytes,
  )

  // 断前缀的代价 = 断点之后所有要重付的字节（真实口径优先，没有就按后面的工具结果估）
  const afterOf = new Map()
  for (const r of eligibleAll) {
    if (Number.isFinite(r.after)) { afterOf.set(r, r.after); continue }
    let after = 0
    for (const x of results) if (x.index > r.index) after += x.bytes
    afterOf.set(r, after)
  }
  const scoreOf = (r) => (r.bytes + 1) / (afterOf.get(r) + 1)
  // 只看最近这一段：after 超过 maxAfterBytes 的块（断点太靠上）不参与
  const eligible = forced ? eligibleAll : eligibleAll.filter((r) => afterOf.get(r) <= maxAfterBytes)

  // 垃圾没有特例：换掉它一样会断缓存。所有块走同一套——效率序挑，够 need 且整组回本才停
  const chosen = []
  let saved = 0
  const byIndex = new Map(eligible.map((r) => [r.index, r]))
  let earliest = Infinity
  const costNow = () => (earliest === Infinity ? 0 : afterOf.get(byIndex.get(earliest)) ?? 0)
  // 整组回本：省下的量 × (1 + 回本期) ≥ 断点之后所有要重付的字节
  const paysBack = () => forced || saved * (1 + paybackTurns) >= costNow()
  const rest = need > 0 ? [...eligible].sort((a, b) => scoreOf(b) - scoreOf(a)) : []
  for (const r of rest) {
    if (saved >= need && paysBack()) break
    chosen.push(r)
    saved += r.bytes
    earliest = Math.min(earliest, r.index)
  }
  // 整组回不了本就不搬
  if (!paysBack()) {
    chosen.length = 0
    saved = 0
  }
  return {
    total,
    keepBytes,
    need,
    preserved: results.length - cutoff,
    eligible: eligible.length,
    capped: saved < need,
    chosen,
    saved,
    overBudgetAfter: total - saved - keepBytes,
  }
}

/** 把 content（字符串或块数组）里的正文拼出来：别的消息也算断点代价。 */
function collectText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(collectText).join('')
  if (!content || typeof content !== 'object') return ''
  if (typeof content.text === 'string') return content.text
  if (content.content !== undefined) return collectText(content.content)
  if (content.input !== undefined || content.arguments !== undefined) return JSON.stringify(content.input ?? content.arguments)
  return JSON.stringify(content)
}

/** 一段 content 的正文有多少字符。 */
export function contentChars(content) {
  return collectText(content).length
}

/** 同上，按 UTF-8 字节算。 */
export function contentBytes(content) {
  return Buffer.byteLength(collectText(content), 'utf8')
}
