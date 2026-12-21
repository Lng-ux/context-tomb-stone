/** 折叠感知：只在该「搭车」的那一轮上新墓碑。
 *
 * 依据 billion-context 的成长闸口径（docs/configuration.md）：
 *   折叠由「上次折叠后的累计新增 token」驱动，步长是平的 50000（与窗口无关），
 *   成长门槛 max(20k, 0.45×step) ≈ 22500；另有一道总量闸（可折叠量要够大）。
 * 我们不去猜它内部状态，每轮把请求体的 token 数出来，跟「上一次折叠时的量」一比：
 * 够了就判这一轮它会折；不够就一字节不动。
 * 判早了只是这一轮不搬（下一轮再来），判晚了等下一轮——误差方向安全。
 * 这三个数是拿 1870 条真实请求体回放定出来的，见 test/foldaware.mjs 的标定注释。
 */

export const DEFAULTS = {
  /** 触发预测的累计新增 token（bili 的成长步长 50000，略收一点，宁可晚一轮）。 */
  growthTokens: 40000,
  /** 可折叠量不足时它不会折，这里也给个下限（对齐 bili 的成长门槛 ≈22500）。 */
  minMassTokens: 22500,
  /** 额外弹性：可折叠量小时把门再抬高一点，别为了蹭它去搬一堆蚊子块。 */
  flex: 1.25,
  /** 字节→token 的经验比例，和提醒口径共用 3.37。 */
  bytesPerToken: 3.37,
  /** bili 会话计数的缓存时间（拉 /__bili/sessions 用）。 */
  cacheMs: 4000,
}

export function tokensOf(bytes, opts = {}) {
  const per = opts.bytesPerToken || DEFAULTS.bytesPerToken
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(n / per)
}

/**
 * 代理侧挑 bili 会话：代理的 sessionId 是 user_id，通常不等于 bili 的会话 id。
 * 只有精确命中，或全场只剩一个 live 会话时才认；多个 live 又没精确命中就放弃，
 * 宁可退回独立档，也绝不拿别人的 foldCount 当自己的。
 */
export function pickSession(list, sid) {
  if (!Array.isArray(list) || list.length === 0) return null
  if (sid && sid !== 'proxy') {
    const hit = list.find((s) => s && String(s.id) === String(sid))
    if (hit) return hit
  }
  const live = list.filter((s) => s && s.live)
  return live.length === 1 ? live[0] : null
}

export function makeState() {
  return {
    lastFoldTokens: null,
    lastBytes: null,
    seenFold: null,
    lastFire: null,
    lastBlockCount: 0,
    sinceBlock: 0,
  }
}

/**
 * 观察一轮请求，判断「这一轮 bili 是否会折叠」。
 * @param {object} state  makeState() 的结果，原地更新
 * @param {{bytes:number, foldCount?:number|null, blockCount?:number}} sample 请求体字节数、bili 折叠计数、工具结果块数
 * @param {object} opts DEFAULTS 覆盖
 * @returns {{fire:boolean, grown:number, tokens:number, sinceFold:number|null, sinceBlock:number}}
 */
export function observeAndPredict(state, sample, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  const tokens = tokensOf(sample?.bytes, o)
  const fold = Number.isFinite(sample?.foldCount) ? Number(sample.foldCount) : null
  const blockCount = Number.isFinite(sample?.blockCount) ? Math.max(0, Math.round(sample.blockCount)) : state.lastBlockCount || 0

  // 先认「上一轮真的折了」：那次发出去的体量就是新的基准线。
  if (fold !== null && state.seenFold !== null && fold > state.seenFold && state.lastBytes !== null) {
    state.lastFoldTokens = state.lastBytes
    state.lastFire = null
    // bili 折过的块再搬也没用（它已经换成摘要块），还改掉内容哈希、把它那条覆盖账弄丢。
    // 记下上一轮（真正触发折叠那一轮）有多少块：这之后的才算「新尾巴」，才准搬。
    state.sinceBlock = Math.max(state.sinceBlock, state.lastBlockCount || 0)
  }
  // bili 不在/不认识这条会话 → 没有边界，回到独立档照常搬，不被旧边界拖死。
  if (fold === null) state.sinceBlock = 0
  if (state.lastFoldTokens === null) state.lastFoldTokens = tokens

  state.lastBytes = tokens
  state.lastBlockCount = blockCount
  if (fold !== null) state.seenFold = fold

  const grown = Math.max(0, tokens - state.lastFoldTokens)
  // 总量闸照它的：可折叠量太小它这一轮不会折；钱包越小，要求的增量越高（弹性项）。
  const mass = Math.max(0, tokens)
  const needed = Math.max(
    1,
    Math.round(o.growthTokens * (1 + (o.flex * o.minMassTokens) / Math.max(1, mass))),
  )
  const fire = mass >= o.minMassTokens && grown >= needed
  if (fire) {
    // 判到就认账：把基准推到当前量。万一是误判（它这轮没折），下一轮不会又判一次；
    // 真折了的话 foldCount 也会把基准校正到同一处。
    state.lastFoldTokens = tokens
    state.lastFire = tokens
  }
  return { fire, grown, tokens, sinceFold: state.lastFoldTokens, needed, sinceBlock: state.sinceBlock }
}
