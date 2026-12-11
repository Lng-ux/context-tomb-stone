// 分批搬运的单测：一次只搬一段、先搬「省得多、断得少」的、显式 keepBytes 才算要搬完。
import { planSelection, DEFAULTS } from '../lib/select.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error('FAIL: ' + label)
  pass++
  console.log('ok   ' + label)
}

// 20 条工具结果：第 3 条巨大（旧），其余 4KB（新）
const results = []
for (let i = 0; i < 20; i++) results.push({ index: i, bytes: i === 3 ? 200000 : 4000, garbage: false })

// 1. 默认不设 keepBytes：单次搬运被 maxMoveBytes 限制（超一条最大块除外）
{
  const p = planSelection(results, { windowBytes: 0 })
  const biggest = Math.max(...results.map((r) => r.bytes))
  ok(p.saved <= DEFAULTS.maxMoveBytes + biggest, '一次搬的量不超过上限 + 最大块')
  ok(p.saved > 0, '默认也会搬')
  ok(!p.chosen.some((r) => r.index >= 14), '最近 6 条不动')
}

// 2. 省得多优先：旧巨大块的比值最高，先被选中
{
  const p = planSelection(results, { windowBytes: 0 })
  ok(p.chosen[0].index === 3, '巨大块先搬')
}

// 3. 同样大小时靠后优先（断前缀更便宜）
{
  const even = []
  for (let i = 0; i < 20; i++) even.push({ index: i, bytes: 4000, garbage: false })
  const p = planSelection(even, { windowBytes: 0, keepBytes: undefined })
  ok(p.chosen[0].index === 13, '同样大小时先搬最靠后的一条')
}

// 4. 显式 keepBytes = 强制搬完，不设上限
{
  const p = planSelection(results, { keepBytes: 1024, windowBytes: 0 })
  ok(!p.capped, '显式 keepBytes 时不被上限卡住')
}

// 5. 垃圾永远进选择
{
  const g = []
  for (let i = 0; i < 8; i++) g.push({ index: i, bytes: 3000, garbage: i === 1 })
  const p = planSelection(g, { keepBytes: 1, maxMoveBytes: 1, windowBytes: 0 })
  ok(p.chosen.some((r) => r.index === 1), '垃圾条目始终进选择')
}

console.log('\n全部通过（' + pass + ' 条）')
