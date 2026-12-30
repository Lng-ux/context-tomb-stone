/**
 * 提醒时机（纯函数，便于单测）。
 *
 * 口径借 bili：按「固定增长步长」触发，而不是拿窗口比例当阈值——
 * 窗口比例会随窗口大小漂移，小窗口一有风吹草动就报警，大窗口又太久不响。
 * 再加两道闸：模型轮冷却 + 时间冷却；不新增不提、没东西可搬不提。
 *
 * 另有一条强制通道：工具原文已经贴近上下文上限（默认 60%）时，
 * 哪怕没攒够一档也提醒——这时候再不动手就快溢出了。
 *
 * 还会问折叠闸：闸不放行（bili 还没到折点）时不提醒——这时候喊了 ctm_compact
 * 也会被闸拦，白喊一次。强制通道可以越过闸（真要溢出时不管便车）。
 */

export const DEFAULTS = {
  growthBytes: 60000,       // 一档：约 60KB 新的工具原文（≈17.8k token，压到 bili 折叠门槛 22500 之下）
  cooldownSteps: 20,        // 至少隔 20 个模型轮
  cooldownMs: 10 * 60 * 1000,
  forcePct: 0.6,            // 工具原文占窗口 60% 就强制提醒（窗口未知时按绝对量兜底）
  forceBytes: 8 * 1024 * 1024, // 拿不到窗口时：可搬 ≥8MB 就当「快满了」
  bytesPerToken: 3.37,      // 与搬家口径一致
  minMovable: 65536,        // 强制通道也要求至少 64KB 可搬
  minGainable: 0,           // 普通提醒要求回本可搬量 ≥ 此值（0 = 跟 growthBytes 一档对齐），避免几 KB 也开口
  maxGrown: 8 * 1024 * 1024 // 累计增长上限，防溢出
}

/** 每个会话一份记账：上次看到的总量、自上次提醒以来新增多少。 */
export function makeState(total = 0) {
  return { lastTotal: total, acc: 0 }
}

/** 把这一轮的采样并进记账；总量变少（被压缩/换挂）就把新增清零。 */
export function observe(state, sample, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  // 优先看 live（不含墓碑卡片与报错正文）：报错块永远不搬，不该推着提醒喊「又攒下 N KB」
  const cur = Number.isFinite(sample?.live) ? sample.live : (Number(sample?.total) || 0)
  if (cur < state.lastTotal) state.acc = 0
  else state.acc = Math.min(o.maxGrown, state.acc + cur - state.lastTotal)
  state.lastTotal = cur
  return state
}

/**
 * 这一轮要不要提醒。
 *
 * @param sample - `pendingChars()` 的返回：`{ total, movable, gainable, windowTokens }`
 * @param state - `observe()` 之后的记账
 * @param last - 上一次提醒 `{ step, at }`，没有就传 undefined
 * @param step - 当前模型轮序号
 * @param now - 当前时间戳（毫秒）
 * @param gateAllows - 折叠闸现在放不放行；拿不到状态就传 true（单机兜底）
 * @returns `{ fire, forced, grown, pct, gateBlocked }`
 */
export function decide({ sample, state, last, step, turn, now, gateAllows = true, opts = {} }) {
  const o = { ...DEFAULTS, ...opts }
  const toolTokens = sample.total / o.bytesPerToken
  // 有 bili 报的真实上下文用量就用它：原文总量里含已被折成摘要的，会把占用率高估几倍
  const usedTokens = Number.isFinite(sample.contextTokens) && sample.contextTokens > 0 ? sample.contextTokens : toolTokens
  const windowKnown = Number.isFinite(sample.windowTokens) && sample.windowTokens > 0
  const pct = windowKnown ? usedTokens / sample.windowTokens : 0
  // 真正搬家要过回本步数（paybackSteps，成本口径），所以「能不能搬」看 gainable；
  // 只看 movable 会喊「可搬 0KB」——喊了也搬不动。
  const canMove = Number.isFinite(sample.gainable) ? sample.gainable : sample.movable
  const forced = canMove >= o.minMovable && (
    windowKnown
      ? pct >= o.forcePct
    : canMove >= (o.forceBytes ?? 8 * 1024 * 1024)
  )
  const grown = state.acc
  const minGainable = Number.isFinite(o.minGainable) && o.minGainable > 0 ? o.minGainable : o.growthBytes
  if (!forced && grown < o.growthBytes) return { fire: false, forced, grown, pct }
  if (canMove <= 0) return { fire: false, forced, grown, pct }
  // 回本可搬量连一档都不够时不开口：喊了也搬不下多少，白添一条提醒。
  if (!forced && canMove < minGainable) return { fire: false, forced, grown, pct }
  // 闸没放行又没到强制通道：这一次提醒会白喊，先闭嘴。
  if (!forced && gateAllows === false) return { fire: false, forced, grown, pct, gateBlocked: true }
  if (last) {
    // step 在 DSH 里按 turn 重置：有 turn 就按 turn 判同轮，没有才退回 step 比较；跨轮只看时间冷却
    const sameRun = Number.isFinite(turn) && Number.isFinite(last.turn)
      ? turn === last.turn
      : (Number.isFinite(step) && Number.isFinite(last.step) && step >= last.step)
    if (sameRun && step - last.step < o.cooldownSteps) return { fire: false, forced, grown, pct }
    if (now - last.at < o.cooldownMs) return { fire: false, forced, grown, pct }
    // 上次提醒那批可搬的还没被搬走（或只搬了一点没涨出新的一档）：别每隔十分钟催同一批。
    if (!forced && Number.isFinite(last.canMove) && canMove < last.canMove + o.growthBytes) {
      return { fire: false, forced, grown, pct, noProgress: true }
    }
  }
  return { fire: true, forced, grown, pct }
}

const kb = (n) => `${Math.round(n / 1024)}KB`

/** 提醒正文。三种口气：快满了 / 又攒下 / 单纯可搬；都带明确动作，不邀请忽略。
 *  forced 且 gateBlocked 时必须说清要传 force: true——强制提醒能越闸喊，
 *  但真搬默认还要等折叠闸放行；不写这句，模型照着喊去调会被拦回来。
 */
export function text(grown, movable, forced, gateBlocked = false) {
  const head =
    forced && grown <= 0
      ? `上下文快满了，先把老的搬走：回本可搬 ${kb(movable)}`
      : grown > 0
        ? `又攒下 ${kb(grown)} 新的工具原文（回本可搬 ${kb(movable)}）`
        : `回本可搬 ${kb(movable)} 工具原文`
  // 只有强制提醒且折叠闸没放行时才会走到：普通提醒已被 decide() 拦掉，闸必放行。
  // 再加一层 forced 守卫，免得调用方传错组合时说出「普通提醒也要强搬」的昏话。
  const blocked = forced && gateBlocked
  const action = blocked
    ? '现在就调 ctm_compact 并传 force: true（折叠闸还没放行，不传会被拦下；强搬会多断一次缓存）'
    : '现在就调 ctm_compact'
  return `<system-reminder>上下文墓碑：${head}。${action}：只换工具结果、原文进本地账本，随时 ctm show <id> 取回；若同时看到折叠提醒，先墓碑后折叠。还在用的结果先跳过，别的照搬。</system-reminder>`
}
