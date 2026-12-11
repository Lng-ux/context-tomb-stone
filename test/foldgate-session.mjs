// 会话层折叠感知单测：口径见 lib/foldgate.mjs。
import { makeGate, decide, pickSession, DEFAULTS } from '../lib/foldgate.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const sess = (contextTokens, foldCount, extra = {}) => ({ contextTokens, foldCount, live: true, ...extra })

// 1. 按会话 id 挑
{
  const list = [sess(1000, 1, { id: 'a' }), sess(2000, 2, { id: 'b', live: false })]
  ok(pickSession(list, 'b')?.id === 'b', '按 id 挑得到（哪怕不 live）')
  ok(pickSession(list, 'zzz')?.id === 'a', '挑不到就给最近活跃的')
  ok(pickSession([], 'a') === null && pickSession(null, 'a') === null, '空列表返回 null')
}

// 2. 首见只立基准
{
  const g = makeGate()
  const d = decide(g, sess(100000, 7))
  ok(!d.fire && d.grown === 0, '第一次看到只立基准，不判折')
}

// 3. 真折了 foldCount+1：基准前移到折后的量
{
  const g = makeGate()
  decide(g, sess(100000, 7))
  const d = decide(g, sess(80000, 8))
  ok(!d.fire && g.baseline === 80000, '折叠数+1 时把基准挪到折后总量')
}

// 4. 长得不够：不判
{
  const g = makeGate()
  decide(g, sess(100000, 3))
  const d = decide(g, sess(120000, 3))
  ok(!d.fire, '涨 2 万（不到门槛）不判折')
}

// 5. 长够了：判折，并回写基准
{
  const g = makeGate()
  decide(g, sess(100000, 3))
  const d = decide(g, sess(160000, 3))
  ok(d.fire && g.baseline === 160000, '涨 6 万判折，判过把基准前移')
  const again = decide(g, sess(160000, 3))
  ok(!again.fire, '同一位置不重复判')
}

// 6. 总量太小（不够可压质量）：不判
{
  const g = makeGate()
  const d = decide(g, sess(DEFAULTS.minTokens - 1, 1), { growthTokens: 1 })
  ok(!d.fire, '总量不到可压质量闸不判')
}

// 7. bili 没报折叠数：不判
{
  const g = makeGate()
  const d = decide(g, { contextTokens: 500000 })
  ok(!d.fire && d.foldCount === -1, '没有 foldCount 时不做增量推断')
}

// 8. 门槛随总量收紧（越大越不敏感）
{
  const g2 = makeGate()
  decide(g2, sess(60000, 1))
  const big = decide(g2, sess(260000, 1))
  const g3 = makeGate()
  decide(g3, sess(120000, 1))
  const mid = decide(g3, sess(220000, 1))
  ok(big.needed < mid.needed, '会话越大，增量门槛越低（flex 收敛）')
}

console.log(`\n全部通过（${pass} 条）`)
