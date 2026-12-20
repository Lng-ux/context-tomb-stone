// 提醒时机的单测：口径见 lib/remind.mjs（borrow bili 的「固定增长步长 + 模型轮冷却」）。
import { makeState, observe, decide, text, DEFAULTS } from '../lib/remind.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const KB = 1024
const sample = (total, movable, windowTokens = 0) => ({ total, movable, windowTokens })
const sampleG = (total, movable, gainable, windowTokens = 0) => ({ total, movable, gainable, windowTokens })
const base = { step: 1, now: 1_000_000 }

// 1. 老账本很厚、但没有新增：不提（这是原来的毛病）
{
  const s = observe(makeState(600 * KB), sample(600 * KB, 600 * KB))
  const d = decide({ sample: sample(600 * KB, 600 * KB), state: s, last: undefined, ...base })
  ok(!d.fire, '首轮没有新增时不再开口')
}

// 2. 新增不到一档：不提
{
  const half = Math.floor(DEFAULTS.growthBytes / 2)
  const s = observe(makeState(600 * KB), sample(600 * KB + half, 664 * KB))
  const d = decide({ sample: sample(600 * KB + half, 664 * KB), state: s, last: undefined, ...base })
  ok(!d.fire, '新增半档（不足一档）不提')
}

// 3. 新增够一档：提
{
  const one = DEFAULTS.growthBytes
  const s = observe(makeState(600 * KB), sample(600 * KB + one, 700 * KB))
  const d = decide({ sample: sample(600 * KB + one, 700 * KB), state: s, last: undefined, ...base })
  ok(d.fire && d.grown >= one, '新增一档提一次')
}

// 4. 刚提过、轮次没到：不提（哪怕又攒了不少）
{
  const s = observe(makeState(800 * KB), sample(1000 * KB, 1000 * KB))
  const last = { step: 100, at: 1_000_000 }
  const d = decide({ sample: sample(1000 * KB, 1000 * KB), state: s, last, step: 105, now: 1_000_000 + 30 * 60 * 1000 })
  ok(!d.fire, '冷却期内（轮次不够）不提')
}

// 5. 轮次够了、时间没到：不提
{
  const s = observe(makeState(800 * KB), sample(1000 * KB, 1000 * KB))
  const last = { step: 100, at: 1_000_000 }
  const d = decide({ sample: sample(1000 * KB, 1000 * KB), state: s, last, step: 130, now: 1_000_000 + 60 * 1000 })
  ok(!d.fire, '时间冷却没过不提')
}

// 6. 轮次和时间都过了：再提
{
  const s = observe(makeState(800 * KB), sample(1000 * KB, 1000 * KB))
  const last = { step: 100, at: 1_000_000 }
  const d = decide({ sample: sample(1000 * KB, 1000 * KB), state: s, last, step: 130, now: 1_000_000 + 11 * 60 * 1000 })
  ok(d.fire, '冷却过了、又有新增，再提')
}

// 7. 贴近上限：没攒够也强制提
{
  const window = 1_000_000
  const total = Math.round(0.7 * window * DEFAULTS.bytesPerToken) // 70%
  const s = observe(makeState(total), sample(total, 200 * KB, window))
  const d = decide({ sample: sample(total, 200 * KB, window), state: s, last: undefined, ...base })
  ok(d.fire && d.forced, '工具原文占窗口 70% 时强制提醒')
}

// 7b. 有 bili 报的真实上下文用量时，强制通道按它算（别拿原文总量高估）
{
  const window = 1_000_000
  const total = Math.round(0.7 * window * DEFAULTS.bytesPerToken) // 原文 70%
  const s = observe(makeState(total), sample(total, 200 * KB, window))
  const d = decide({ sample: { ...sample(total, 200 * KB, window), contextTokens: 240_000 }, state: s, last: undefined, ...base })
  ok(!d.forced, 'bili 说真实占用只有 24% → 不强制')
}

// 8. 总量变少（被压缩）：新增清零，不立刻再提
{
  const s = observe(makeState(900 * KB), sample(300 * KB, 300 * KB))
  ok(s.acc === 0, '总量变少时新增清零')
  const d = decide({ sample: sample(300 * KB, 300 * KB), state: s, last: undefined, ...base })
  ok(!d.fire, '压缩后不立刻再提')
}

// 9. 没东西可搬：不提
{
  const window = 1_000_000
  const total = Math.round(0.8 * window * DEFAULTS.bytesPerToken)
  const s = observe(makeState(total), sample(total, 0, window))
  const d = decide({ sample: sample(total, 0, window), state: s, last: undefined, ...base })
  ok(!d.fire, 'movable 为 0 时不提')
}

// 10. 文案三种口气
ok(text(0, 600 * KB, true).includes('上下文快满了'), '强制时文案说快满了')
ok(text(128 * KB, 700 * KB, false).includes('又攒下'), '有新增时说又攒下')
ok(text(0, 300 * KB, false).includes('可搬 300KB'), '没有新增时说可搬多少')
ok(!text(0, 300 * KB, false).includes('这一轮没有新增'), '去掉「这一轮没有新增」这种口吻')
ok(!text(0, 300 * KB, false).includes('忽略'), '文案不再邀请「忽略这行」')
ok(text(0, 300 * KB, false).includes('还在用的结果先跳过'), '跳过条件说对了：还在用的才跳过，其余照搬')
ok(text(0, 600 * KB, true, true).includes('force: true'), '强制提醒且闸没放行时说清要传 force: true')
ok(!text(0, 600 * KB, true, false).includes('force: true'), '闸放行时不提 force，免得白白多断缓存')
ok(!text(0, 300 * KB, false, true).includes('force: true'), '普通提醒不带 force')

// 11. 闸没放行：普通提醒先闭嘴，强制通道照样提醒
{
  const s = observe(makeState(600 * KB), sample(600 * KB + DEFAULTS.growthBytes, 700 * KB))
  const d = decide({ sample: sample(600 * KB + DEFAULTS.growthBytes, 700 * KB), state: s, last: undefined, ...base, gateAllows: false })
  ok(!d.fire && d.gateBlocked, '折叠闸没放行时，普通提醒不喊（免得白喊一次）')
}
{
  const window = 1_000_000
  const total = Math.round(0.7 * window * DEFAULTS.bytesPerToken)
  const s = observe(makeState(total), sample(total, 200 * KB, window))
  const d = decide({ sample: sample(total, 200 * KB, window), state: s, last: undefined, ...base, gateAllows: false })
  ok(d.fire && d.forced, '快满了（强制通道）时即使闸没放行也提醒')
}

// 12. 窗口拿不到时，按绝对可搬量兜底强制
{
  const s = observe(makeState(9 * 1024 * KB), sample(9 * 1024 * KB, 9 * 1024 * KB, 0))
  const d = decide({ sample: sample(9 * 1024 * KB, 9 * 1024 * KB, 0), state: s, last: undefined, ...base })
  ok(d.fire && d.forced, 'window=0 时可搬量超过绝对阈值也强制提醒')
}

// 13. 净赚可搬口径：gainable 为 0 时不喊（哪怕 movable 很大）
{
  const grown = DEFAULTS.growthBytes
  const total = 600 * KB + grown
  const s = observe(makeState(600 * KB), sampleG(total, 200 * KB, 0))
  const d = decide({ sample: sampleG(total, 200 * KB, 0), state: s, last: undefined, ...base })
  ok(!d.fire, '净赚可搬为 0 时不喊（movable 再大也不喊）')
}
{
  const grown = DEFAULTS.growthBytes
  const total = 600 * KB + grown
  const s = observe(makeState(600 * KB), sampleG(total, 200 * KB, 100 * KB))
  const d = decide({ sample: sampleG(total, 200 * KB, 100 * KB), state: s, last: undefined, ...base })
  ok(d.fire, '净赚可搬为正时照常提醒')
}
{
  // 强制通道：占满窗口但净赚可搬 0，搬不动就不喊
  const window = 1_000_000
  const total = Math.round(0.8 * window * DEFAULTS.bytesPerToken)
  const s = observe(makeState(total), sampleG(total, 0, 0, window))
  const d = decide({ sample: sampleG(total, 0, 0, window), state: s, last: undefined, ...base })
  ok(!d.fire, '强制通道下净赚可搬为 0 也不喊')
}

// 14. 跨轮按 turn 判：新的一轮不拿旧 step 比（只认时间冷却）
{
  const s = observe(makeState(800 * KB), sample(1000 * KB, 1000 * KB))
  const last = { step: 100, turn: 1, at: 1_000_000 }
  const sameTurn = decide({ sample: sample(1000 * KB, 1000 * KB), state: s, last, step: 105, turn: 1, now: 1_000_000 + 30 * 60 * 1000 })
  ok(!sameTurn.fire, '同一 turn 里轮次不够，不提')
  const newTurn = decide({ sample: sample(1000 * KB, 1000 * KB), state: s, last, step: 105, turn: 2, now: 1_000_000 + 11 * 60 * 1000 })
  ok(newTurn.fire, '换了 turn，step 数字碰巧大于上次也不算同轮')
}

console.log(`\n全部通过（${pass} 条）`)
