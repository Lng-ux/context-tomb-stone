/**
 * 会话层折叠感知：判「bili 这一轮会不会折叠」。
 *
 * bili（billion-context 0.1.219）的折叠口径在 docs/configuration.md：
 *   · nudge.growthFloor == nudge.growthCap == 50000 token（成长步长）
 *   · 成长门槛 max(20k, 0.45×step) ≈ 22500，另有 T1 的「可压质量 ≥ 50k」闸
 * 它看的是「最近这段历史涨了多少」。会话层拿不到它的内部状态，
 * 但 bili 自己在 /__bili/sessions 里报 contextTokens 与 foldCount：
 * 每次真折了 foldCount+1、contextTokens 落到摊薄后的量；
 * 从那以后每轮涨多少，就是我们要的「成长量」。
 *
 * 判到「这一轮要折」才允许新增墓碑：那一轮的缓存断点由折叠的重付一起承担，
 * 墓碑就搭了便车。判早了会白断一次缓存，判晚了要等下一次折叠，都不致命。
 */

export const DEFAULTS = {
  growthTokens: 45000, // 比 bili 的 50000 留一点余量：判的是「下一轮」
  minTokens: 50000, // T1 的可压质量闸
  flex: 1.0, // 门槛随总量收紧：needed = growth * (1 + flex * minTokens / max(1, tokens))
  cacheMs: 3000,
}

/** bili 的 /__bili/sessions 里挑出我们这个会话。 */
export function pickSession(list, sessionId) {
  if (!Array.isArray(list) || list.length === 0) return null
  if (sessionId) {
    const hit = list.find((s) => s && String(s.id) === String(sessionId))
    if (hit) return hit
  }
  const live = list.filter((s) => s && s.live)
  const pool = live.length > 0 ? live : list
  return pool.reduce((a, b) => (Number(b?.lastSeenAt ?? 0) > Number(a?.lastSeenAt ?? 0) ? b : a))
}

export function makeGate() {
  return { seenFold: -1, baseline: 0, lastFire: 0 }
}

/**
 * @param {object} gate makeGate() 的结果（会被就地更新）
 * @param {{foldCount?:number, contextTokens?:number}} sess bili 报的会话状态
 * @param {object} [opts]
 * @returns {{fire:boolean, grown:number, needed:number, tokens:number, foldCount:number}}
 */
export function decide(gate, sess, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const tokens = Math.max(0, Math.round(Number(sess?.contextTokens) || 0))
  const foldCount = Number(sess?.foldCount)

  if (!Number.isFinite(foldCount)) {
    // bili 没给折叠数：只按总量兜底，不做增量推断
    return { fire: false, grown: 0, needed: 0, tokens, foldCount: -1 }
  }
  const needed = Math.round(o.growthTokens * (1 + (o.flex * o.minTokens) / Math.max(1, tokens)))
  if (gate.seenFold < 0) {
    gate.seenFold = foldCount
    gate.baseline = tokens
    return { fire: false, grown: 0, needed, tokens, foldCount, first: true }
  }
  if (foldCount > gate.seenFold) {
    // 真的折了：基准前移到折后的量
    gate.seenFold = foldCount
    gate.baseline = tokens
    return { fire: false, grown: 0, needed, tokens, foldCount }
  }
  if (foldCount < gate.seenFold) {
    // bili 重启过，foldCount 归零：重新立基准，否则之后增长永远够不到门槛
    gate.seenFold = foldCount
    gate.baseline = tokens
    return { fire: false, grown: 0, needed, tokens, foldCount, reset: true }
  }

  const grown = tokens - gate.baseline
  if (tokens < o.minTokens) return { fire: false, grown, needed, tokens, foldCount }
  if (grown <= 0) return { fire: false, grown, needed, tokens, foldCount }
  if (grown < needed) return { fire: false, grown, needed, tokens, foldCount }

  // 判过就前移，不重复判；真折了下一次观察会自己对齐
  gate.baseline = tokens
  gate.lastFire = tokens
  return { fire: true, grown, needed, tokens, foldCount }
}

export default { DEFAULTS, makeGate, decide, pickSession }
