// 代理每轮重发历史时，同一段原文必须得到同一个墓碑（字节稳定、账本不膨胀）。
import { openStore } from '../lib/store.mjs'
import { applyTombstones } from '../lib/transform.mjs'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = join(tmpdir(), 'ctm-idem-' + process.pid)
rmSync(home, { recursive: true, force: true })
const store = openStore(home)
const big = 'Y'.repeat(9000)
const body = () => ({ messages: [
  { role: 'user', content: 'go' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: big }] },
]})
const opts = { keepBytes: 1024, minBlock: 512, preserveRecent: 0 }
const first = applyTombstones(body(), { store, sessionId: 's1', opts }).body
const second = applyTombstones(body(), { store, sessionId: 's1', opts }).body
const rows = store.db.prepare('SELECT COUNT(*) n FROM ledger').get().n
const same = JSON.stringify(first) === JSON.stringify(second)
console.log(JSON.stringify({ okSameBytes: same, ledgerRows: rows }))
if (!same || rows !== 1) process.exitCode = 1
