// 会话层折叠闸：搭 bili 的折叠便车；bili 不在时独立放行。
import { makeGate, decide, pickSession, DEFAULTS } from '../lib/foldgate.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const sess = (contextTokens, foldCount, extra = {}) => ({ contextTokens, foldCount, live: true, ...extra })

// 1. 会话挑选
{
  const list = [sess(1000, 1, { id: 'a' }), sess(2000, 2, { id: 'b', live: false })]
  ok(pickSession(list, 'b')?.id === 'b', '按 id 挑得到（哪怕不 live）')
  ok(pickSession(list, 'zzz') === null, '指定 sessionId 挑不到时返回 null，不串到别的会话')
  ok(pickSession(list, '')?.id === 'a', '未指定 sessionId 时才回退最近活跃会话')
  ok(pickSession([], 'a') === null && pickSession(null, 'a') === null, '空列表返回 null')
  const iso = [
    { id: 'old', live: true, lastSeen: '2026-12-15T10:00:00.000Z' },
    { id: 'new', live: true, lastSeen: '2026-12-16T10:00:00.000Z' },
  ]
  ok(pickSession(iso, null)?.id === 'new', '未指定 sessionId 时按 ISO lastSeen 挑最近活跃的')
}

// 2. 首见只立基准（不把装上插件前就折过的那次算进来）
{
  const g = makeGate()
  const d = decide(g, sess(100000, 7))
  ok(!d.fire && d.first && g.seenFold === 7, '第一次看到只立基准，不搬')
}

// 3. foldCount 涨 1 后刷新一次机会（搭便车）
{
  const g = makeGate()
  decide(g, sess(100000, 7))
  const d = decide(g, sess(100000, 8), { consume: true })
  ok(d.fire && d.mode === 'ride' && d.reason === 'fold', '折叠数+1 那轮放行')
  ok(!decide(g, sess(100000, 8), { consume: true }).fire, '同一折叠不重复搬')
}

// 4. 没折就不放行，哪怕涨再多
{
  const g = makeGate()
  decide(g, sess(100000, 3))
  ok(!decide(g, sess(260000, 3), { consume: true }).fire, '没折时增长再多也不搬（不在新区重付前缀）')
}

// 5. bili 重启（foldCount 变小）：重立基准，不搬
{
  const g = makeGate()
  decide(g, sess(100000, 7))
  const d = decide(g, sess(30000, 2), { consume: true })
  ok(!d.fire && d.first && g.seenFold === 2, 'foldCount 变小当重启，只重立基准')
}

// 6. bili 不在：独立放行，工具不是装饰
{
  const g = makeGate()
  const d = decide(g, { contextTokens: 500000 }, { consume: true })
  ok(d.fire && d.mode === 'standalone' && d.reason === 'no-bili', '没有 bili 的 foldCount 时闸独立放行')
  ok(d.foldCount === -1 && d.needed === 0, '独立档不依赖 bili 的门槛')
}

// 7. 提醒只读（consume=false）与真搬各记各账
{
  const g = makeGate()
  decide(g, sess(100000, 7))
  const probe1 = decide(g, sess(100000, 8), { consume: false })
  ok(probe1.fire && g.nudgedFold === 8 && g.movedFold === 7, '提醒看到折叠会喊，但不占搬运额度')
  const probe2 = decide(g, sess(100000, 8), { consume: false })
  ok(!probe2.fire, '同一折叠提醒不重复喊')
  const real = decide(g, sess(100000, 8), { consume: true })
  ok(real.fire && g.movedFold === 8, '真搬仍可消费这次折叠')
  const probe3 = decide(g, sess(100000, 8), { consume: false })
  ok(!probe3.fire, '已真搬过的折叠，提醒不再喊可以搬')
  ok(!decide(g, sess(100000, 8), { consume: true }).fire, '真搬也不重复')
}

// 8. 提醒先喊了、没搬；下一次折叠两边都应看新 foldCount
{
  const g = makeGate()
  decide(g, sess(100000, 3))
  decide(g, sess(100000, 4), { consume: false })
  const d = decide(g, sess(100000, 5), { consume: false })
  ok(d.fire, '新一次折叠，提醒又放行')
}

// 9. 门槛字段保留（给文案展示，不再是判据）
{
  const g = makeGate()
  const d = decide(g, sess(137614, 190))
  ok(Number.isFinite(d.needed) && d.needed > 0, 'needed 仍是展示字段')
}

// 10. peek：只问不记账（提醒没开口就不吃掉这次折叠机会）
{
  const g = makeGate()
  decide(g, sess(100000, 7))
  const p1 = decide(g, sess(100000, 8), { consume: false, peek: true })
  const p2 = decide(g, sess(100000, 8), { consume: false, peek: true })
  ok(p1.fire && p2.fire && g.nudgedFold === 7, 'peek 反复问都放行，不推进 nudgedFold')
  const real = decide(g, sess(100000, 8), { consume: false })
  ok(real.fire && g.nudgedFold === 8, '真记账（不 peek）才推进 nudgedFold')
  ok(!decide(g, sess(100000, 8), { consume: false, peek: true }).fire, '记过账后 peek 不再放行')
}

console.log(`\n全部通过（${pass} 条）`)
