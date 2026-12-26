/**
 * 会话层折叠闸：判「现在能不能新增墓碑」。
 *
 * 搭便车（bili 在）：bili 每折叠一次（foldCount 涨 1），刷新一次搬运机会，直到用掉
 * （或下次折叠再刷新）。折叠之后老历史已被压成摘要、前缀已经重付过；墓碑在这个窗口里
 * 换掉工具结果，不再自己另开一道断点。判早了会白断一次缓存——搬的钱还没摊平就被折叠吞掉。
 *
 * 独立（bili 不在）：没有折叠可搭，闸直接放行。ctm_compact 本身自足（不联网、不证书、
 * 不碰 baseURL），提醒则由 lib/remind.mjs 按自己的增长步长驱动。墓碑不是 bili 的装饰。
 *
 * bili 折叠口径（docs/configuration.md:1893）：nudge 步长 50000 token（flat，不随窗口缩放），
 * 成长门槛 max(20k, 0.45×step)≈22500，T1 另需 ≥50k 可压质量。22500 只是够格考虑折，
 * 真折要涨约 50k。搭便车直接看 foldCount 这个事实，不猜它何时折，比估算门槛准。
 */

export const DEFAULTS = {
  growthTokens: 16000, // 仅用于展示/独立档说明；独立档的实际口径在 remind.mjs
  minTokens: 50000,
  flex: 0.25,
  cacheMs: 3000,
}

/** bili 的 /__bili/sessions 里挑出我们这个会话。 */
export function pickSession(list, sessionId) {
  if (!Array.isArray(list) || list.length === 0) return null
  if (sessionId && String(sessionId) !== 'proxy') {
    const hit = list.find((s) => s && String(s.id) === String(sessionId))
    // 明确指定了会话 id 却不在 bili 列表里（新 fork/子代理未上报/未走 bili）：返回 null 走独立档，
    // 绝不回退到别人的会话，免得本闸跟着别人的 foldCount/contextTokens 乱跳。
    return hit || null
  }
  const live = list.filter((s) => s && s.live)
  const pool = live.length > 0 ? live : list
  // bili 的真实字段是 ISO 字符串的 lastSeen，不是想当然的 lastSeenAt。
  const seen = (s) => {
    const iso = s?.lastSeen
    if (typeof iso === 'string') {
      const t = Date.parse(iso)
      if (Number.isFinite(t)) return t
    }
    return Number(s?.lastSeenAt ?? s?.last_seen_at ?? 0) || 0
  }
  return pool.reduce((a, b) => (seen(b) > seen(a) ? b : a))
}

export function makeGate() {
  return {
    seenFold: -1,    // 最近一次看到的 foldCount（认 bili 重启）
    nudgedFold: -1,  // 提醒（consume=false）已为哪一次折叠喊过
    movedFold: -1,   // 真搬（consume=true）已为哪一次折叠放行过
    baseline: 0,
  }
}

/**
 * @param {object} gate makeGate() 的结果（会被就地更新）
 * @param {{foldCount?:number, contextTokens?:number}} sess bili 报的会话状态
 * @param {object} [opts]
 * @param opts.consume - 提醒传 false（只问、只推进 nudgedFold）；真搬传 true（推进 movedFold）
 * @param opts.peek - true 时只判不记账（提醒先问路，真开口了再由 foldNudge 记账）
 * @returns {{fire:boolean, mode:'ride'|'standalone', reason:string, first?:boolean, grown:number, needed:number, tokens:number, foldCount:number}}
 */
export function decide(gate, sess, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const tokens = Math.max(0, Math.round(Number(sess?.contextTokens) || 0))
  const foldCount = Number(sess?.foldCount)
  const needed = Math.round(o.growthTokens * (1 + (o.flex * o.minTokens) / Math.max(1, tokens)))

  // 独立档：bili 没给折叠数——没有便车可搭，闸放行；工具照常能用。
  if (!Number.isFinite(foldCount)) {
    return { fire: true, mode: 'standalone', reason: 'no-bili', grown: 0, needed: 0, tokens, foldCount: -1 }
  }

  // 搭便车：第一次见到这个会话，或 bili 重启（foldCount 变小）。只立标记，不搬。
  // 不把「装插件前就折过的那次」当机会，免得一装上就乱搬。
  if (gate.seenFold < 0 || foldCount < gate.seenFold) {
    const first = gate.seenFold < 0
    gate.seenFold = foldCount
    gate.nudgedFold = foldCount
    gate.movedFold = foldCount
    gate.baseline = tokens
    return { fire: false, mode: 'ride', reason: first ? 'first' : 'reset', first: true, grown: 0, needed, tokens, foldCount }
  }

  // 真折了：foldCount 比自己上次记的大。提醒与真搬各记各的账，互不偷额度。
  const consuming = opts.consume !== false
  const marker = consuming ? 'movedFold' : 'nudgedFold'
  const other = consuming ? 'nudgedFold' : 'movedFold'
  let fire = foldCount > gate[marker]
  // 提醒侧多看一眼：这次折叠已经真搬过了就别再喊「现在可以搬」。
  if (!consuming && fire && gate[other] >= foldCount) fire = false
  if (fire && opts.peek !== true) gate[marker] = foldCount
  gate.seenFold = Math.max(gate.seenFold, foldCount)
  gate.baseline = tokens
  return { fire, mode: 'ride', reason: fire ? 'fold' : 'wait-fold', grown: 0, needed, tokens, foldCount }
}

export default { DEFAULTS, makeGate, decide, pickSession }
