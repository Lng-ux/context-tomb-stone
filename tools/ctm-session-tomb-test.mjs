/**
 * 会话层墓碑的自测：假会话验证「挑最老的、留最近、换墓碑、写账本、surfaceOp 正确」。
 * 跑法：node tools/ctm-session-tomb-test.mjs
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { openStore } from '../lib/store.mjs'
import { tombstoneSession, textOf } from '../lib/session-tomb.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-session-'))
const store = openStore(path.join(dir, 'ledger.sqlite'))

function makeSession(results) {
  const events = new Map()
  const nodes = []
  let seq = 0
  for (const text of results) {
    seq += 1
    nodes.push(seq)
    events.set(seq, {
      seq,
      type: 'tool/result',
      data: { message: { id: `m${seq}`, role: 'tool', source: { kind: 'tool', callId: `c${seq}` }, content: [{ type: 'text', text }] } },
    })
  }
  const appended = []
  return {
    header: { id: 'test-session' },
    surface: { nodes },
    eventAt: s => events.get(s),
    append(type, data, opts) {
      seq += 1
      appended.push({ type, data, opts })
      return { seq }
    },
    appended,
  }
}

const big = n => `line ${'x'.repeat(40)}\n`.repeat(n)
const session = makeSession([big(30), big(40), big(50), big(60), big(70)])
const res = tombstoneSession(session, { store, opts: { keepBytes: 2000, minChars: 512, preserveRecent: 1 } })

console.log('moved =', res.moved, 'saved =', res.saved, 'appended =', session.appended.length)
const rows = store.db.prepare('SELECT id, tool, length(snippet) AS s, tombstone FROM ledger').all()
console.log('ledger rows =', rows.length, 'first tombstone =', rows[0]?.tombstone)
const ops = session.appended.map(a => a.opts.surfaceOp.op)
console.log('surfaceOps =', ops.join(','))
const replacementTexts = session.appended.map(a => textOf(a.data.message.content).slice(0, 20))
console.log('replacements =', JSON.stringify(replacementTexts))

const ok = res.moved >= 1
  && res.saved > 0
  && rows.length === res.moved
  && ops.every(o => o === 'replace')
  && session.appended.every(a => a.opts.sourceEventSeqs.length === 1)

// 不该搬的：全部太短 / 预算够
const small = makeSession(['a', 'b', 'c'])
const none = tombstoneSession(small, { store, opts: { keepBytes: 1e6 } })
console.log('small moved =', none.moved)

store.db.close()
fs.rmSync(dir, { recursive: true, force: true })
console.log(ok && none.moved === 0 ? 'PASS' : 'FAIL')
process.exit(ok && none.moved === 0 ? 0 : 1)
