// 折叠感知的判定口径：DEFAULTS 的三个数是拿 1870 条真实请求体回放标出来的——
// growth 50000 / minMass 22500 / flex 1.5 时平均每 1.36 轮搬一次、单轮最多 709k tok；
// 收到 40000 / 22500 / 1.25 后是 0.95 轮一次、平均 21.7k tok、最多 319k tok。
// 判早了只是这一轮不搬，下一轮再来；判晚了等下一轮。误差方向安全。
import { observeAndPredict, makeState, tokensOf, pickSession, DEFAULTS } from '../lib/foldaware.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}
const MB = 1024 * 1024
const TOK = DEFAULTS.bytesPerToken

// 1. 第一次看见：只记基准，不判
{
  const s = makeState()
  const p = observeAndPredict(s, { bytes: 4 * MB })
  ok(!p.fire && p.grown === 0, '第一次看见只立基准，不判折叠')
}

// 2. 涨得不够：不动
{
  const s = makeState()
  observeAndPredict(s, { bytes: 4 * MB })
  const p = observeAndPredict(s, { bytes: 4 * MB + 0.1 * MB })
  ok(!p.fire, `新增 0.1MB（≈${Math.round(0.1 * MB / TOK)} tok）不够一档`)
}

// 3. 涨够了：判这轮折
{
  const s = makeState()
  observeAndPredict(s, { bytes: 4 * MB })
  const p = observeAndPredict(s, { bytes: 4 * MB + 1 * MB })
  ok(p.fire && p.grown > 40000, '新增约 30 万 tok 时判折叠')
}

// 4. 真折了：foldCount 变化后基准前移到那轮的体量
{
  const s = makeState()
  observeAndPredict(s, { bytes: 4 * MB, foldCount: 10 })
  const p2 = observeAndPredict(s, { bytes: 5 * MB, foldCount: 10 })
  ok(p2.fire, '第一档先判一次')
  const p3 = observeAndPredict(s, { bytes: 5 * MB, foldCount: 11 })
  ok(!p3.fire && p3.grown === 0, 'bili 真折了（foldCount+1）后基准跟着走，不重复判')
}

// 5. 体量太小：它不会折，我们也别动
{
  const s = makeState()
  observeAndPredict(s, { bytes: 60000 }) // ≈17.8k tok，低于 22500
  const p = observeAndPredict(s, { bytes: 160000 }) // ≈47.5k tok，涨了但总量仍小
  ok(!p.fire, '总量不到成长门槛时不判')
}

// 6. 总量够大但涨得少：不判
{
  const s = makeState()
  observeAndPredict(s, { bytes: 20 * MB })
  const p = observeAndPredict(s, { bytes: 20.1 * MB })
  ok(!p.fire, '体量大，但新增不够一档也不判')
}

// 7. 判过一次之后，同样体量不会每轮都判
{
  const s = makeState()
  observeAndPredict(s, { bytes: 2 * MB })
  const p1 = observeAndPredict(s, { bytes: 3 * MB })
  const p2 = observeAndPredict(s, { bytes: 3 * MB })
  ok(p1.fire && !p2.fire, '判过之后基准前移，下一轮同体量不再判')
}

// 8. tokensOf 的基本换算
{
  ok(tokensOf(33700) === 10000, '33700 字节 ≈ 10000 token（3.37 字节/token）')
  ok(tokensOf(0) === 0 && tokensOf(-5) === 0 && tokensOf(NaN) === 0, '非法字节数按 0 处理')
}

// 9. foldCount 缺失时也能工作（不崩溃、只按增量判）
{
  const s = makeState()
  observeAndPredict(s, { bytes: 2 * MB, foldCount: null })
  const p = observeAndPredict(s, { bytes: 3 * MB, foldCount: null })
  ok(p.fire, '拿不到 foldCount 时仍按增量判定')
}

// 10. 会话挑选：精确命中 > 唯一 live > 放弃（绝不串会话）
{
  const list = [
    { id: 'a', live: true, foldCount: 3 },
    { id: 'b', live: true, foldCount: 9 },
    { id: 'c', live: false, foldCount: 1 },
  ]
  ok(pickSession(list, 'b')?.id === 'b', '多个 live 时按 id 精确挑，不串会话')
  ok(pickSession([list[1]], 'whatever')?.id === 'b', '只有一个 live 时才允许兜底')
  ok(pickSession(list, 'unknown') === null, '多个 live 又没精确命中就放弃')
  ok(pickSession(list, 'c')?.id === 'c', '显式点名非 live 会话也认（可能是刚结束的）')
}

console.log(`\n全部通过（${pass} 条）`)
