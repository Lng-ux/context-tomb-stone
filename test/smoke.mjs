import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../lib/store.mjs'
import { planSelection, isGarbage, extractFacts, tombstoneFor } from '../lib/select.mjs'
import { writeLedger } from '../lib/ledger.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-smoke-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))

const fails = []
const ok = (cond, msg) => { if (!cond) fails.push(msg) }

const filler = (tag) =>
  Array.from({ length: 200 }, (_, i) => `${tag} line ${i}: padding padding padding padding padding padding`).join('\n')
const bigPort = `${filler('port')}\nlistening on 127.0.0.1:18787\nnode v24.22.1`
const bigPlain = filler('plain')

const mk = (index, text, extra = {}) => ({
  index,
  at: 1000 + index,
  turn: 1,
  step: index + 1,
  callId: `c${index}`,
  tool: 'ops_bash',
  args: { command: `cmd-${index}` },
  text,
  bytes: Buffer.byteLength(text, 'utf8'),
  garbage: isGarbage(text),
  ...extra,
})

// 0 带端口、1 是小垃圾、2 普通大块、3 与 2 字节相同、4 最新（永远不动）
const results = [mk(0, bigPort), mk(1, 'ok'), mk(2, bigPlain), mk(3, bigPlain), mk(4, `${bigPlain}\nnewest`)]

ok(isGarbage('ok') === true, '「ok」应算垃圾')
ok(isGarbage(bigPlain) === false, '大段文本不该算垃圾')
ok(extractFacts(bigPort).some((f) => f.includes('18787')), '端口应被抄进 facts')
ok(tombstoneFor(7, 'pwsh', ['127.0.0.1:18787'], 'abcdef1234567890').includes('#7'), '墓碑应带条目号')

const bPlain = Buffer.byteLength(bigPlain)
// 预算卡在「刚好还需要一块重复块」的位置，逼出 4 块
const opts = { minBlockBytes: 2048, keepBytes: bPlain - 1, preserveRecent: 1 }
const plan = planSelection(results, opts)

ok(plan.preserved === 1, `最近 1 条应保留，实际 ${plan.preserved}`)
ok(!plan.chosen.some((r) => r.index === 4), '最新那条不该被挑')
ok(plan.chosen.some((r) => r.index === 3), `重复块也应被挑，实际 ${JSON.stringify(plan.chosen.map((r) => r.index))}`)
ok(plan.chosen.some((r) => r.index === 1), '垃圾应优先被挑')

const ledger = writeLedger({ store, sessionId: 'smoke', workspace: '--smoke--', plan })
const { db, hasFts } = store

ok(hasFts, 'FTS5 应可用')
ok(ledger.moved === 3, `moved 应为 3（垃圾不记账），实际 ${ledger.moved}`)
ok(ledger.garbage === 1, `垃圾应为 1，实际 ${ledger.garbage}`)
ok(ledger.duplicateBytes > 0, '重复块应记 duplicateBytes')
ok(ledger.tombstones.length === 3, '墓碑应 3 条')

const rows = db.prepare('SELECT id, blob_hash, facts, tombstone, reason FROM ledger ORDER BY id').all()
ok(rows.length === 3, `ledger 应有 3 行，实际 ${rows.length}`)
ok(db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n === 2, '正文块应为 2 份（port/plain）')

const portRow = rows.find((r) => String(r.facts).includes('18787'))
ok(Boolean(portRow), `应抄出端口 18787，得到 ${JSON.stringify(rows.map((r) => r.facts))}`)
ok(portRow && portRow.tombstone.includes('18787'), '墓碑里应带端口')
ok(portRow && /sha256:[0-9a-f]{8}/.test(portRow.tombstone), '墓碑应带 sha256 前缀')
ok(rows.filter((r) => r.reason === 'duplicate').length === 1, '重复块应标 duplicate')

// 幂等：再写一遍，账本追加同样的 3 条，正文不重复存
writeLedger({ store, sessionId: 'smoke', workspace: '--smoke--', plan })
ok(db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n === 6, '再写应追加 3 行')
ok(db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n === 2, '再写不应新增正文块')

if (fails.length) {
  console.error('FAIL\n- ' + fails.join('\n- '))
  process.exit(1)
}
console.log(`PASS 16/16  hasFts=${hasFts}  plan=${plan.chosen.length} moved=${ledger.moved} dup=${ledger.duplicateBytes}B`)

try {
  db.close()
} catch {}
try {
  fs.rmSync(tmp, { recursive: true, force: true })
} catch {
  console.log(`（临时目录留着没删：${tmp}）`)
}
