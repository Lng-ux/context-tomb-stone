import assert from 'node:assert/strict'
import { budgetFor, contextWindowTokens, pendingChars } from '../lib/session-tomb.mjs'

const ctx = (tokens) => ({ type: 'request/context', data: { contextWindow: tokens } })
const toolResult = (chars) => ({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'x'.repeat(chars) }] } } })

function sessionOf(events) {
  const map = new Map(events.map((e, i) => [i, e]))
  return { surface: { nodes: [...map.keys()] }, eventAt: (seq) => map.get(seq) }
}

// 1M 窗口 → 窗口×8%，夹在 8KB–512KB 之间
assert.equal(contextWindowTokens(sessionOf([ctx(1048576)])), 1048576)
assert.equal(budgetFor(sessionOf([ctx(1048576)])), 282696)

// 小窗口被夹到 8KB，大窗口封顶 512KB
assert.equal(budgetFor(sessionOf([ctx(1000)])), 8192)
assert.equal(budgetFor(sessionOf([ctx(10_000_000)])), 524288)

// 拿不到窗口退回 256KB
assert.equal(budgetFor(sessionOf([])), 262144)

// 显式给 keepBytes 优先
assert.equal(budgetFor(sessionOf([ctx(1048576)]), { keepBytes: 65536 }), 65536)

// pendingChars：最近 N 条不动、< minChars 的不算、预算跟着窗口走
const s = sessionOf([ctx(1048576), toolResult(4000), toolResult(4000), toolResult(20), toolResult(400)])
const p = pendingChars(s, { preserveRecent: 2, minChars: 512 })
assert.equal(p.keepBytes, 282696)
assert.equal(p.windowTokens, 1048576)
assert.equal(p.total, 8420)
assert.equal(p.movable, 8000) // 前两条各 4000 都够格；后两条在 recent 里，不参与
assert.equal(p.gainable, 0) // 总量在预算内（need=0）→ 没什么可搬

// 超出预算时按效率序挑、整组回本（省下的 ×(1+回本期) ≥ 断点后全部重付）
const p2 = pendingChars(s, { preserveRecent: 2, minChars: 512, keepBytes: 1000 })
assert.equal(p2.keepBytes, 1000)
assert.equal(p2.gainable, 8000) // need 7420 → 两条都挑上，省 8000，断点后 4420 字，回本期 2 够本

// 只有真给了 keepBytes 才算显式覆盖；没给（或 undefined）时按窗口×8% 算。
import { DEFAULTS } from '../lib/session-tomb.mjs'
assert.equal(pendingChars(sessionOf([ctx(1048576)]), { ...DEFAULTS, keepBytes: undefined }).keepBytes, 282696)
assert.equal(pendingChars(sessionOf([ctx(1048576)]), { keepBytes: 262144 }).keepBytes, 262144)

console.log('PASS 预算 8/8：窗口换算 / 上下夹逼 / 无窗口兜底 / 显式覆盖 / DEFAULTS 合并 / pendingChars')
