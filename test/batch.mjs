// 效率序 + 净赚门槛（断点之后所有要重付的都算）+ 一次补齐 need 就停
import { planSelection } from '../lib/select.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error('FAIL: ' + label)
  pass++
  console.log('ok   ' + label)
}

// 1. 效率序：先挑「省得多、断点靠后」的块，够 need 就停，不受 64KB 上限
{
  const sizes = [640000, 320000, 160000, 80000, 40000, 20000, 10000, 5000]
  const results = sizes.map((bytes, index) => ({ index, bytes, garbage: false }))
  for (let i = 0; i < 2; i++) results.push({ index: 8 + i, bytes: 4000, garbage: false })
  const p = planSelection(results, { windowBytes: 0, preserveRecent: 2 })
  ok(p.chosen.length === 3, `够 need 就停，挑 3 块，实际 ${p.chosen.length}`)
  ok(p.saved === 1120000, `省下 1120000，实际 ${p.saved}`)
  ok(p.saved > 65536, '超过旧 64KB 上限：一次搬完')
  ok(!p.capped, '够格的全搬完，落进预算 → 不 capped')
}

// 2. 回本期门槛：断点后未搬内容（保留区+卡片）重付的口径——0 步不回本不搬，真实回本约 2~3 步在默认 8 步内照搬，门槛卡到 1 步外则拒绝
{
  const results = []
  for (let i = 0; i < 10; i++) results.push({ index: i, bytes: 8000, garbage: false })
  const p = planSelection(results, { windowBytes: 100000, preserveRecent: 2, paybackSteps: 0 })
  ok(p.chosen.length === 0, `回本步数 0 时拒绝重付断点尾巴 → 不搬，实际 ${p.chosen.length}`)
  ok(p.capped, `不搬时 capped`)
  const pDefault = planSelection(results, { windowBytes: 100000, preserveRecent: 2 })
  ok(pDefault.chosen.length === 8, `默认 8 步回本：同批搬走的块不再重复计入断点重付，真实回本步数 ${pDefault.paybackSteps.toFixed(2)} ≤ 8 → 搬 8 块`)
  const pStrict = planSelection(results, { windowBytes: 100000, preserveRecent: 2, paybackSteps: 1 })
  ok(pStrict.chosen.length === 0, `门槛收紧到 1 步（真实需 ${pDefault.paybackSteps.toFixed(2)} 步）→ 超门槛不搬`)
}

// 3. 预算内不动
{
  const results = []
  for (let i = 0; i < 20; i++) results.push({ index: i, bytes: 4000, garbage: false })
  const p = planSelection(results, { keepBytes: 10_000_000, windowBytes: 0 })
  ok(p.chosen.length === 0, '总量在预算内时不搬')
}

// 4. 垃圾没有特例：净赚不够就一块不搬
{
  const g = []
  for (let i = 0; i < 8; i++) g.push({ index: i, bytes: 3000, garbage: i === 1 })
  const p = planSelection(g, { windowBytes: 100000, paybackSteps: 0 })
  ok(p.chosen.length === 0, `垃圾不再无条件进选择，实际 ${p.chosen.length}`)
}

// 5. 显式 keepBytes 不受净赚门槛约束
{
  const results = []
  for (let i = 0; i < 10; i++) results.push({ index: i, bytes: 8000, garbage: false })
  const p = planSelection(results, { keepBytes: 1024, windowBytes: 0, preserveRecent: 2 })
  ok(p.chosen.length === 8, `显式 keepBytes 时够格的 8 条全搬，实际 ${p.chosen.length}`)
}

// 6. 最近几条太大、搬完仍超预算 → capped（回本期 0 时不够本就不搬）
{
  const r = []
  for (let i = 0; i < 10; i++) r.push({ index: i, bytes: 5000, garbage: false })
  const p = planSelection(r, { windowBytes: 10000, preserveRecent: 6, minBlockBytes: 512, paybackSteps: 0 })
  ok(p.chosen.length === 0, `整组不够本 → 不搬，实际 ${p.chosen.length}`)
  ok(p.capped, '最近 6 条太大时搬完仍超预算，capped=true')
}

// 7. after 由调用方按真实请求给（别的消息 + 保留区都算），优先于「后面的工具结果之和」
{
  const r = [
    { index: 0, bytes: 10000, garbage: false, after: 40000 },
    { index: 1, bytes: 10000, garbage: false, after: 30000 },
    { index: 2, bytes: 10000, garbage: false, after: 20000 },
  ]
  const p = planSelection(r, { windowBytes: 100000, preserveRecent: 0, paybackSteps: 0 })
  ok(p.chosen.length === 0, `真实 after 把别的消息也算进去 → 整组不够本，实际 ${p.chosen.length}`)
  ok(p.saved === 0, `一块也不搬，实际 ${p.saved}`)
}

// 8. 只看最近这一段：断点代价（after）超过 maxAfterBytes 的块不参与
{
  const r = []
  for (let i = 0; i < 12; i++) r.push({ index: i, bytes: 20000, garbage: false })
  const all = planSelection(r, { windowBytes: 100000, preserveRecent: 2, paybackSteps: 20 })
  const win = planSelection(r, { windowBytes: 100000, preserveRecent: 2, paybackSteps: 20, maxAfterBytes: 60000 })
  ok(all.chosen.length > 0, `不设窗口时能搬，实际 ${all.chosen.length}`)
  ok(win.chosen.every((c) => all.chosen.some((a) => a.index === c.index)), '设窗口时选的块是全量选择的子集')
  ok(win.saved < all.saved, `设窗口后省得更少（只动最近一段），实际 ${win.saved} < ${all.saved}`)
}

console.log('\n全部通过（' + pass + ' 条）')
