/**
 * 提醒时机（纯函数，便于单测）。
 *
 * 口径借 bili：按「固定增长步长」触发，而不是拿窗口比例当阈值——
 * 窗口比例会随窗口大小漂移，小窗口一有风吹草动就报警，大窗口又太久不响。
 * 再加两道闸：模型轮冷却 + 时间冷却；不新增不提、没东西可搬不提。
 *
 * 另有一条强制通道：工具原文已经贴近上下文上限（默认 60%）时，
 * 哪怕没攒够一档也提醒——这时候再不动手就快溢出了。
 */

export const DEFAULTS = {
  growthBytes: 131072,      // 一档：128KB 新的工具原文
  cooldownSteps: 20,        // 至少隔 20 个模型轮
  cooldownMs: 10 * 60 * 1000,
  forcePct: 0.6,            // 工具原文占窗口 60% 就强制提醒
  bytesPerToken: 3.37,      // 与搬家口径一致
  minMovable: 65536,        // 强制通道也要求至少 64KB 可搬
  maxGrown: 8 * 1024 * 1024 // 累计增长上限，防溢出
}

/** 每个会话一份记账：上次看到的总量、自上次提醒以来新增多少。 */
export function makeState(total = 0) {
  return { lastTotal: total, acc: 0 }
}

/** 把这一轮的采样并进记账；总量变少（被压缩/换挂）就把新增清零。 */
export function observe(state, sample, opts = {}) {
  const o = { ...DEFAULTS, ...opts }
  if (sample.total < state.lastTotal) state.acc = 0
  else state.acc = Math.min(o.maxGrown, state.acc + sample.total - state.lastTotal)
  state.lastTotal = sample.total
  return state
}

/**
 * 这一轮要不要提醒。
 *
 * @param sample - `pendingChars()` 的返回：`{ total, movable, windowTokens }`
 * @param state - `observe()` 之后的记账
 * @param last - 上一次提醒 `{ step, at }`，没有就传 undefined
 * @param step - 当前模型轮序号
 * @param now - 当前时间戳（毫秒）
 * @returns `{ fire, forced, grown, pct }`
 */
export function decide({ sample, state, last, step, now, opts = {} }) {
  const o = { ...DEFAULTS, ...opts }
  const toolTokens = sample.total / o.bytesPerToken
  const pct = sample.windowTokens > 0 ? toolTokens / sample.windowTokens : 0
  const forced =
    sample.windowTokens > 0 && pct >= o.forcePct && sample.movable >= o.minMovable
  const grown = state.acc
  if (!forced && grown < o.growthBytes) return { fire: false, forced, grown, pct }
  if (sample.movable <= 0) return { fire: false, forced, grown, pct }
  if (last) {
    // step 在 DSH 里按 turn 重置：只有同一轮里继续跑才拿来比；跨轮只看时间冷却
    const sameRun = Number.isFinite(step) && Number.isFinite(last.step) && step >= last.step
    if (sameRun && step - last.step < o.cooldownSteps) return { fire: false, forced, grown, pct }
    if (now - last.at < o.cooldownMs) return { fire: false, forced, grown, pct }
  }
  return { fire: true, forced, grown, pct }
}

const kb = (n) => `${Math.round(n / 1024)}KB`

/** 提醒正文。三种口气：快满了 / 又攒下 / 单纯可搬。 */
export function text(grown, movable, forced) {
  const head =
    forced && grown <= 0
      ? `上下文快满了，先把老的搬走：可搬 ${kb(movable)}`
      : grown > 0
        ? `又攒下 ${kb(grown)} 新的工具原文（共可搬 ${kb(movable)}）`
        : `可搬 ${kb(movable)} 工具原文`
  return `<system-reminder>上下文墓碑：${head}。要搬就调 ctm_compact：只换工具结果、原文进本地账本，随时 ctm show <id> 取回；若同时看到折叠提醒，先墓碑后折叠。不需要就忽略这行。</system-reminder>`
}
