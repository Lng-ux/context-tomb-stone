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
const base = { step: 1, now: 1_000_000 }

// 1. 老账本很厚、但没有新增：不提（这是原来的毛病）
{
  const s = observe(makeState(600 * KB), sample(600 * KB, 600 * KB))
  const d = decide({ sample: sample(600 * KB, 600 * KB), state: s, last: undefined, ...base })
  ok(!d.fire, '首轮没有新增时不再开口')
}

// 2. 新增不到一档：不提
{
  const s = observe(makeState(600 * KB), sample(664 * KB, 664 * KB))
  const d = decide({ sample: sample(664 * KB, 664 * KB), state: s, last: undefined, ...base })
  ok(!d.fire, '新增 64KB（不足一档）不提')
}

// 3. 新增够一档：提
{
  const s = observe(makeState(600 * KB), sample(600 * KB + 128 * KB, 700 * KB))
  const d = decide({ sample: sample(600 * KB + 128 * KB, 700 * KB), state: s, last: undefined, ...base })
  ok(d.fire && d.grown >= 128 * KB, '新增 128KB 提一次')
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

console.log(`\n全部通过（${pass} 条）`)
