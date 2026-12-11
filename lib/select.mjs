/** 纯判定逻辑：垃圾识别、值钱字段抽取、按预算挑块。不碰磁盘、不碰日志。 */

export const DEFAULTS = {
  /** 参与搬运的最小单块（字节）：比墓碑还小的块，搬了没意义 */
  minBlockBytes: 512,
  /** 拿不到窗口大小时的固定预算（字节）：这个会话的工具结果原文最多留这么多 */
  keepBytes: 262144,
  /** 最近 N 条工具结果永远不搬（正在用的就是它们） */
  preserveRecent: 6,
  /** 一次性最多搬多少字节：分次搬，每次的改动都尽量靠近尾巴，缓存账单才小 */
  maxMoveBytes: 65536,
  /** 净赚门槛：单块省下的字节至少要 ≥ 断前缀代价的这么多倍，否则搬了不划算 */
  minNetGain: 1.0,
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
 * 超预算就从最老的、够格的块搬起；垃圾优先；最近 preserveRecent 条不动。
 * results: [{ index, bytes, garbage }]
 */
export function planSelection(results, opts = {}) {
  const { minBlockBytes, preserveRecent, maxMoveBytes, minNetGain } = { ...DEFAULTS, ...opts }
  const keepBytes = resolveKeepBytes({ windowBytes: opts.windowBytes, opts })
  const total = results.reduce((a, r) => a + r.bytes, 0)
  const need = Math.max(0, total - keepBytes)
  const cutoff = Math.max(0, results.length - preserveRecent)
  // 显式给 keepBytes = 用户要一次搬完，不设上限；否则一次只搬一小段
  const forced = Number.isFinite(opts.keepBytes) && opts.keepBytes > 0
  const cap = forced ? Infinity : maxMoveBytes

  const eligible = results.filter((r) => r.index < cutoff && (r.bytes >= minBlockBytes || r.garbage))

  // 断前缀的代价 ≈ 排在它后面的工具结果总量；省得多、断得少的先搬
  const afterOf = new Map()
  for (const r of eligible) {
    let after = 0
    for (const x of eligible) if (x.index > r.index) after += x.bytes
    afterOf.set(r, after)
  }
  // 尾巴后面还有消息（assistant 回复、提醒等），给一个固定底，免得贴着尾巴的小块把值钱大块挤掉
  const TAIL_FLOOR = 4096
  const scoreOf = (r) => (r.bytes + 1) / (afterOf.get(r) + TAIL_FLOOR + 1)

  // 垃圾无论预算多少都清掉（规则①：真删，不留指针）；其余按「净收益」挑
  const garbage = eligible.filter((r) => r.garbage)
  const chosen = [...garbage]
  let saved = garbage.reduce((a, r) => a + r.bytes, 0)
  const rest = eligible.filter((r) => !r.garbage).sort((a, b) => scoreOf(b) - scoreOf(a))
  for (const r of rest) {
    if (saved >= need) break
    // 搬了不划算：付的前缀账单比它省下的还大（显式 keepBytes 时不算这个）
    if (!forced && r.bytes < minNetGain * (afterOf.get(r) + TAIL_FLOOR)) continue
    // 一条就超上限也认（否则永远搬不动最大的那条）
    if (saved > 0 && saved + r.bytes > cap) break
    chosen.push(r)
    saved += r.bytes
    if (saved >= cap) break
  }
  return {
    total,
    keepBytes,
    need,
    preserved: results.length - cutoff,
    eligible: eligible.length,
    capped: !forced && saved < need,
    chosen,
    saved,
    overBudgetAfter: total - saved - keepBytes,
  }
}

