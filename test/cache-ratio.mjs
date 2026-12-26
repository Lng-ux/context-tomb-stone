import assert from 'node:assert/strict'
import { resolveCacheHitRatio, planSelection, paybackStepsFor, selectProfitableSet, DEFAULTS } from '../lib/select.mjs'
import { PARAMS } from '../lib/dsh-plugin.mjs'

let n = 0
const ok = (cond, msg) => { assert.ok(cond, msg); n++; console.log('ok', msg) }

const savedEnv = process.env.CTM_CACHE_HIT_RATIO
try {
  delete process.env.CTM_CACHE_HIT_RATIO
  ok(resolveCacheHitRatio({}) === 0.1, '默认 cacheHitRatio = 0.1')
  ok(resolveCacheHitRatio({ cacheHitRatio: 0.02 }) === 0.02, '显式参数 cacheHitRatio=0.02 生效')

  process.env.CTM_CACHE_HIT_RATIO = '0.5'
  ok(resolveCacheHitRatio({}) === 0.5, '环境变量 CTM_CACHE_HIT_RATIO=0.5 生效')
  ok(resolveCacheHitRatio({ cacheHitRatio: undefined }) === 0.5, '参数为 undefined 时不覆盖，退回环境变量')
  ok(resolveCacheHitRatio({ cacheHitRatio: 0.25 }) === 0.25, '显式参数优先于环境变量')

  for (const bad of [0, -0.5, 'abc', NaN, 2, Infinity, null, '']) {
    assert.equal(resolveCacheHitRatio({ cacheHitRatio: bad }), 0.5)
  }
  ok(true, '非法参数值回退到环境变量')
  process.env.CTM_CACHE_HIT_RATIO = 'bad'
  assert.equal(resolveCacheHitRatio({}), 0.1)
  ok(true, '非法环境变量回退默认 0.1')
  delete process.env.CTM_CACHE_HIT_RATIO

  // 同一组块：比例 0.1 时能回本，比例 0.01 时回本步数超门槛不搬
  const mk = (afterBase) => Array.from({ length: 6 }, (_, i) => ({ index: i, bytes: 20000, after: (5 - i) * 20000 + 30000 }))
  const base = { windowBytes: 40000, preserveRecent: 0, minBlockBytes: 512 }
  const easy = planSelection(mk(), { ...base, cacheHitRatio: 0.1 })
  const hard = planSelection(mk(), { ...base, cacheHitRatio: 0.01 })
  ok(easy.chosen.length > 0, `cacheHitRatio=0.1 能挑出块（chosen=${easy.chosen.length}，回本 ${easy.paybackSteps?.toFixed(2)} 步）`)
  ok(hard.chosen.length === 0, `cacheHitRatio=0.01 回本步数超 8 步不搬（chosen=${hard.chosen.length}）`)
  ok(!Number.isFinite(hard.paybackSteps) || hard.paybackSteps > 8, '不搬时回本步数记录为超门槛值')

  // 公式口径直接核对：steps = (cost + card) / (net * ratio)
  assert.ok(Math.abs(paybackStepsFor({ saved: 1000, cost: 100, cards: 0, cacheHitRatio: 0.1 }) - 1) < 1e-9)
  assert.ok(Math.abs(paybackStepsFor({ saved: 1000, cost: 100, cards: 0, cacheHitRatio: 0.02 }) - 5) < 1e-9)
  ok(true, '公式口径：命中价比例 0.1 → 1 步，0.02 → 5 步')

  // 多块时卡片成本只能算一次：cost 里不再加卡片，paybackStepsFor 按 cards 统一加
  const multi = [
    { index: 0, bytes: 10000 },
    { index: 1, bytes: 10000 },
  ]
  const afterMap = new Map([[0, 30000], [1, 10000]])
  const picked = selectProfitableSet({
    items: multi,
    keyOf: (it) => it.index,
    afterOf: (it) => afterMap.get(it.index),
    need: 15000,
    paybackSteps: 100,
    cacheHitRatio: 0.1,
    cardBytes: 160,
  })
  const expectedPayback = (20000 + 2 * 160) / ((20000 - 2 * 160) * 0.1)
  ok(Math.abs(picked.payback - expectedPayback) < 1e-9, `多块卡片成本只计一次（回本 ${picked.payback?.toFixed(4)} 步）`)
  ok(picked.picked.length === 2, '多块回本组合能一起选中')

  ok(PARAMS.properties.cacheHitRatio && PARAMS.properties.maximum === 1 || PARAMS.properties.cacheHitRatio.maximum === 1, 'ctm_compact PARAMS 暴露 cacheHitRatio（maximum 1）')
  ok(DEFAULTS.cacheHitRatio === 0.1, 'DEFAULTS.cacheHitRatio 保持 0.1')
} finally {
  if (savedEnv === undefined) delete process.env.CTM_CACHE_HIT_RATIO
  else process.env.CTM_CACHE_HIT_RATIO = savedEnv
}
console.log(`PASS 全部通过（${n} 条）`)
