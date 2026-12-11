import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore, compress, sha256, decompress } from '../lib/store.mjs'
import { preparePayload, pruneExpired, isPruned, HEADTAIL_BYTES } from '../lib/retention.mjs'

const DAY = 86400000
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-retention-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const { db } = store
const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }

// 1. 头尾保留
const big = `${'A'.repeat(200000)}\nMIDDLE\n${'Z'.repeat(200000)}`
const bigPayload = preparePayload(big, Buffer.byteLength(big))
ok(bigPayload.codec === 'headtail', `>${HEADTAIL_BYTES} 字节应走 headtail，实际 ${bigPayload.codec}`)
ok(bigPayload.text.includes('中间省略'), '应带省略标记')
ok(Buffer.byteLength(bigPayload.text) < Buffer.byteLength(big) / 10, '头尾档应只剩一小截')

const small = 'hello'
ok(preparePayload(small).codec === 'zstd', '小文本应是 zstd')
ok(preparePayload(small).text === small, '小文本应原样')

// 2. 造账本：五种时间组合
const insBlob = db.prepare('INSERT INTO blobs(hash, bytes, raw_size, codec, refcount, first_seen) VALUES (?, ?, ?, ?, 1, ?)')
const insLedger = db.prepare(
  `INSERT INTO ledger(at, session_id, tool, reason, blob_hash, facts, snippet, state, last_read)
   VALUES (?, 's1', 'bash', 'budget', ?, '[]', 'snippet', 'kept', ?)`,
)
const add = (tag, firstSeenAgo, readAgo) => {
  const text = `payload-${tag}`
  const hash = sha256(text)
  insBlob.run(hash, compress(text).bytes, Buffer.byteLength(text), 'zstd', Date.now() - firstSeenAgo * DAY)
  insLedger.run(Date.now() - firstSeenAgo * DAY, hash, readAgo == null ? null : Date.now() - readAgo * DAY)
  return hash
}
const hFresh = add('fresh', 1, null)
const hRead7 = add('read-7d', 10, 2)
const hOldNoRead = add('old-no-read', 10, null)
const hPinned = add('pinned', 40, 35)
const hOld = add('old', 40, null)

const hReadYesterday = add('read-yesterday', 100, 1) // 内容很老，但昨天刚 show 过
const before = db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n
const out = pruneExpired({ store, vacuum: false })
const after = db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n

ok(before === 6, `应有 6 块原文，实际 ${before}`)
ok(out.kept === 4, `应保留 4 块，实际 ${out.kept}`)
ok(out.pruned === 2, `应清理 2 块，实际 ${out.pruned}`)
ok(db.prepare('SELECT 1 FROM blobs WHERE hash = ?').get(hReadYesterday) != null, '昨天读过的老块不该被清')
ok(after === 4, `清理后应剩 4 块，实际 ${after}`)
ok(!isPruned(store, hFresh) && !isPruned(store, hRead7) && !isPruned(store, hPinned), '查过 / 新鲜的应保留')
ok(isPruned(store, hOldNoRead) && isPruned(store, hOld), '没查过的该被清')
ok(db.prepare("SELECT state FROM ledger WHERE blob_hash = ?").get(hOld).state === 'pruned', '被清的应标 pruned')
ok(db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n === 6, '账本行和墓碑不许删')

// 3. 被清的那条，show 时走「只证明档」；再 prune 不改动
const again = pruneExpired({ store })
ok(again.pruned === 0, '第二次清理不应再删东西')

db.close()
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
if (fails.length) {
  console.error('FAIL\n- ' + fails.join('\n- '))
  process.exit(1)
}
console.log(`PASS 保留期 12/12  kept=${out.kept} pruned=${out.pruned} freed=${out.freedBytes}B`)
