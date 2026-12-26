// bili 折叠边界：有折叠时只搬「摘要块之后」的工具结果原文（之前的已被摘要替换）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store.mjs'
import { tombstoneSession, pendingChars } from '../lib/session-tomb.mjs'
import { foldDecision, foldBoundary } from '../lib/bili-state.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boundary-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))

const ctx = (tokens) => ({ type: 'request/context', data: { contextWindow: tokens } })
const tool = (chars, time) => ({
  type: 'tool/result',
  time,
  data: { message: { content: [{ type: 'text', text: 'x'.repeat(chars) }] } },
})

function sessionOf(events) {
  const map = new Map(events.map((e, i) => [i, e]))
  let next = events.length
  const appended = []
  return {
    header: { id: 'session-boundary-test' },
    surface: { nodes: [...map.keys()] },
    eventAt: (seq) => map.get(seq),
    append: (type, data, meta) => {
      const seq = next++
      map.set(seq, { type, seq, time: Date.now(), data })
      appended.push({ type, seq, meta })
      return { seq }
    },
    appended,
  }
}

// 1. since：边界之前的块不参与（就算很大、很老）
{
  const s = sessionOf([ctx(100000), tool(4000, 1000), tool(4000, 2000), tool(4000, 3000)])
  const r = tombstoneSession(s, { store, opts: { keepBytes: 1000, preserveRecent: 0, minChars: 512, since: 2000 } })
  assert.equal(r.moved, 2, '只搬边界之后的 2 条，实际 ' + r.moved)
  assert.deepEqual(r.entries.map((e) => e.originalSeq).sort((a, b) => a - b), [2, 3])
}

// 2. since=0（没有 bili 折叠）：全部照搬，和原来一样
{
  const s = sessionOf([ctx(100000), tool(4000, 1000), tool(4000, 2000), tool(4000, 3000)])
  const r = tombstoneSession(s, { store, opts: { keepBytes: 1000, preserveRecent: 0, minChars: 512, since: 0 } })
  assert.equal(r.moved, 3, '没有边界时全部照搬，实际 ' + r.moved)
}

// 3. 边界之后没有够格的块 → 一条不搬
{
  const s = sessionOf([ctx(100000), tool(4000, 1000), tool(4000, 2000), tool(50, 3000)])
  const r = tombstoneSession(s, { store, opts: { keepBytes: 1000, preserveRecent: 0, minChars: 512, since: 3000 } })
  assert.equal(r.moved, 0, '边界之后只有小块 → 不搬')
}

// 4. pendingChars 也认边界：gainable 只算边界之后
{
  const s = sessionOf([ctx(100000), tool(4000, 1000), tool(4000, 2000), tool(4000, 3000)])
  const all = pendingChars(s, { keepBytes: 1000, preserveRecent: 0, minChars: 512 })
  const tail = pendingChars(s, { keepBytes: 1000, preserveRecent: 0, minChars: 512, since: 2000 })
  assert.equal(all.gainable, 12000, '无边界时 gainable 12000，实际 ' + all.gainable)
  assert.equal(tail.gainable, 8000, '边界之后 gainable 8000，实际 ' + tail.gainable)
}

// 5. foldBoundary：首见/从未折叠不设边界（不排存量）；真实观测到 foldCount 递增才立边界；计数回退清零
{
  const sid = 'session-boundary-test'
  assert.equal(foldBoundary(sid), 0, '还没观测过 → 边界为 0')
  foldDecision(sid, { foldCount: 10, contextTokens: 100000 }, true, { peek: true })
  assert.equal(foldBoundary(sid), 0, '首见（含装插件前已折过的 foldCount=10）只立基准不设边界，不误排存量')
  foldDecision(sid, { foldCount: 10, contextTokens: 120000 }, true, { peek: true })
  assert.equal(foldBoundary(sid), 0, '折叠数没变 → 仍无边界')
  foldDecision(sid, { foldCount: 11, contextTokens: 120000 }, true, { peek: true })
  const b1 = foldBoundary(sid)
  assert.ok(b1 > 0, '两次观测之间折叠数真涨了 → 立边界')
  foldDecision(sid, { foldCount: 11, contextTokens: 130000 }, true, { peek: true })
  assert.equal(foldBoundary(sid), b1, '折叠数不再变 → 边界不动')
  foldDecision('session-zero-fold', { foldCount: 0, contextTokens: 5000 }, false, { peek: true })
  assert.equal(foldBoundary('session-zero-fold'), 0, 'foldCount=0 从未折叠 → 边界必须为 0（审计 #6）')
  foldDecision(sid, { foldCount: 2, contextTokens: 5000 }, true, { peek: true })
  assert.equal(foldBoundary(sid), 0, 'bili 重启 foldCount 回退 → 清掉旧边界')
  foldDecision('session-no-bili', {}, true, { peek: true })
  assert.equal(foldBoundary('session-no-bili'), 0, '没有折叠数 → 没有边界')
}

// 6. 代理层：sinceBlock 让只挑边界之后的工具块
{
  const { planSelection } = await import('../lib/select.mjs')
  const p = planSelection([
    { index: 0, bytes: 2000, garbage: false },
    { index: 1, bytes: 2000, garbage: false },
  ], { minBlockBytes: 100, keepBytes: 100, preserveRecent: 0, maxAfterBytes: 1048576, paybackSteps: 8, sinceBlock: 1 })
  assert.equal(p.chosen.length, 1, '代理层 sinceBlock=1 只挑到 index 1')
  assert.equal(p.chosen[0].index, 1)
}

// 7. 代理层：已经在账本里的旧块，每轮都得重新贴回墓碑，否则退回原文断缓存
{
  const { applyTombstones } = await import('../lib/transform.mjs')
  const body = () => ({ messages: [
    { role: 'system', content: 'S'.repeat(100) },
    { role: 'user', content: 'U'.repeat(100) },
    { role: 'tool', tool_call_id: 'old', content: 'O'.repeat(2000) },
    { role: 'assistant', content: 'A'.repeat(3000) },
    { role: 'tool', tool_call_id: 'new', content: 'N'.repeat(2000) },
  ] })
  const base = { minBlockBytes: 100, keepBytes: 100, preserveRecent: 0, maxAfterBytes: 1048576, paybackSteps: 8 }
  const r1 = applyTombstones(body(), { store, sessionId: 'proxy-boundary', opts: { ...base, sinceBlock: 0, allowNew: true } })
  assert.equal(r1.moved, 2, '第一轮无边界时两块都搬')
  const r2 = applyTombstones(body(), { store, sessionId: 'proxy-boundary', opts: { ...base, sinceBlock: 1, allowNew: false } })
  assert.ok(r2.body.messages[2].content.includes('[已归档]'), '边界前的旧块仍贴着墓碑，没退回原文')
}

// 8. 代理层无 bili：foldCount 缺失时 foldaware 清掉边界，独立档照常搬
{
  const { makeState, observeAndPredict } = await import('../lib/foldaware.mjs')
  const s = makeState()
  observeAndPredict(s, { bytes: 4 * 1024 * 1024, foldCount: 10, blockCount: 40 })
  observeAndPredict(s, { bytes: 5 * 1024 * 1024, foldCount: 11, blockCount: 45 })
  assert.equal(s.sinceBlock, 0, '代理层不再用折前历史块数当绝对下标，避免折后数组缩短卡死新块')
  const p = observeAndPredict(s, { bytes: 6 * 1024 * 1024, foldCount: null, blockCount: 50 })
  assert.equal(p.sinceBlock, 0, '没 bili 时边界清零，回到独立档全搬')
}

// 9. 端到端不变量（主人钉死的那条）：代理层每轮现改请求体，旧墓碑必须每轮重贴，绝不退回原文。
//    这里走完整 applyTombstones，模拟客户端每轮都重发原文、allowNew 与折叠边界来回切换。
{
  const { applyTombstones } = await import('../lib/transform.mjs')
  const e2eSid = 'proxy-boundary-e2e'
  const base = { minBlockBytes: 100, keepBytes: 100, preserveRecent: 0, maxAfterBytes: 1048576, paybackSteps: 8 }
  const hist = []
  const add = (...xs) => xs.forEach((x) => hist.push(x.repeat(2000)))
  const turn = ({ allowNew, sinceBlock }) => {
    const b = { messages: [
      { role: 'system', content: 'S'.repeat(100) },
      ...hist.map((text, i) => ({ role: 'tool', tool_call_id: 'c' + i, content: text })),
      { role: 'user', content: 'Q'.repeat(50) },
    ] }
    const out = applyTombstones(b, { store, sessionId: e2eSid, opts: { ...base, allowNew, sinceBlock } })
    return out.body.messages.filter((m) => m.role === 'tool').map((m) => m.content.startsWith('[已归档]') ? 'T' : 'R').join('')
  }
  add('A', 'B')
  assert.equal(turn({ allowNew: true, sinceBlock: 0 }), 'TT', '无折叠：两块都搬')
  assert.equal(turn({ allowNew: false, sinceBlock: 0 }), 'TT', 'allowNew=false 时旧墓碑不退回原文')
  add('C')
  assert.equal(turn({ allowNew: true, sinceBlock: 0 }), 'TTT', '新块搬、旧块重贴')
  assert.equal(turn({ allowNew: false, sinceBlock: 0 }), 'TTT', '全保持墓碑')
  add('D')
  assert.equal(turn({ allowNew: true, sinceBlock: 3 }), 'TTTT', '折叠边界后：新块能搬、边界前重贴')
  assert.equal(turn({ allowNew: false, sinceBlock: 3 }), 'TTTT', '折叠边界 + allowNew=false：全保持')
  add('E')
  assert.equal(turn({ allowNew: true, sinceBlock: 3 }), 'TTTTT', '新尾巴搬、旧块重贴')
  assert.equal(turn({ allowNew: false, sinceBlock: 3 }), 'TTTTT', '全保持墓碑')
}

// 10. 下标错位风险：请求体里混入会话层已改好的墓碑（extractToolResults 数它、planRequestBody 滤它），
//     两套下标不一致时，边界前的旧块仍须重贴，不能误伤成原文。
{
  const { applyTombstones } = await import('../lib/transform.mjs')
  const mixSid = 'proxy-boundary-mixed'
  const base = { minBlockBytes: 100, keepBytes: 100, preserveRecent: 0, maxAfterBytes: 1048576, paybackSteps: 8 }
  const tomb = '[已归档] #999 tool — 关键词：xx · sha256:abc'
  const texts = [tomb, 'M'.repeat(2000), 'N'.repeat(2000)]
  const turn = ({ allowNew, sinceBlock }) => {
    const b = { messages: [
      { role: 'system', content: 'S'.repeat(100) },
      ...texts.map((text, i) => ({ role: 'tool', tool_call_id: 'm' + i, content: text })),
      { role: 'user', content: 'Q'.repeat(50) },
    ] }
    const out = applyTombstones(b, { store, sessionId: mixSid, opts: { ...base, allowNew, sinceBlock } })
    return out.body.messages.filter((m) => m.role === 'tool').map((m) => m.content.startsWith('[已归档]') ? 'T' : 'R').join('')
  }
  assert.equal(turn({ allowNew: true, sinceBlock: 0 }), 'TTT', '已有墓碑保留、后两块搬')
  assert.equal(turn({ allowNew: false, sinceBlock: 0 }), 'TTT', '全保持')
  assert.equal(turn({ allowNew: true, sinceBlock: 3 }), 'TTT', '边界=3（含墓碑计数）不误伤')
  assert.equal(turn({ allowNew: false, sinceBlock: 3 }), 'TTT', '全保持')
}

console.log('全部通过（boundary 10 组）')
