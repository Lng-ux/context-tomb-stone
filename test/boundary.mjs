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

// 5. foldBoundary：bili 折叠数涨了才更新边界；没涨/没 bili 不更新
{
  const sid = 'session-boundary-fold'
  foldDecision(sid, { foldCount: 10, contextTokens: 100000 }, true, { peek: true })
  const b1 = foldBoundary(sid)
  assert.ok(b1 > 0, '首次见到折叠数 → 立边界')
  foldDecision(sid, { foldCount: 10, contextTokens: 120000 }, true, { peek: true })
  assert.equal(foldBoundary(sid), b1, '折叠数没变 → 边界不动')
  await new Promise((r) => setTimeout(r, 5))
  foldDecision(sid, { foldCount: 11, contextTokens: 120000 }, true, { peek: true })
  assert.ok(foldBoundary(sid) > b1, '折叠数涨了 → 边界往后挪')
  foldDecision('session-no-bili', {}, true, { peek: true })
  assert.equal(foldBoundary('session-no-bili'), 0, '没有折叠数 → 没有边界')
}

console.log('全部通过（boundary 5 组）')
