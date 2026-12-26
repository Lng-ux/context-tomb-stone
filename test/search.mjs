// 账本检索：trigram（中文/子串）+ porter 词干（英文词形）+ RRF + LIKE 兜底 + seq
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../lib/store.mjs'
import { writeLedger } from '../lib/transform.mjs'
import { searchLedger } from '../lib/search.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-search-'))
const dbPath = path.join(dir, 'l.sqlite')
let store = openStore(dbPath)
const sid = 'search-sess'
const a = writeLedger(store, sid, 'bash', 'caching cache cached 缓存命中 alpha_beta', 1, { harness: 'dsh', seq: 42 })
const b = writeLedger(store, sid, 'bash', 'unrelated zzz text', 2, { harness: 'dsh', seq: 43 })
const opts = { hasFts: store.hasFts, hasWordFts: store.hasWordFts }

let rows = searchLedger(store.db, 'cache', opts)
assert.ok(rows.some((r) => r.id === a.id), 'porter 词干：cache 命中 caching/cached')
assert.ok(rows.every((r) => r.id === a.id), '不误命中无关块')

rows = searchLedger(store.db, '缓存命中', opts)
assert.ok(rows.some((r) => r.id === a.id), 'trigram：中文子串命中')
assert.equal(rows.find((r) => r.id === a.id).seq, 42, 'seq 写进账本并能读回')

rows = searchLedger(store.db, 'caching', opts)
assert.ok(rows.some((r) => r.id === a.id && r.via.includes('porter')), 'RRF 结果带命中路径')

rows = searchLedger(store.db, 'zz', opts)
assert.ok(rows.some((r) => r.id === b.id && r.via === 'like'), 'FTS 都没命中时 LIKE 子串兜底')

store.db.close()
store = openStore(dbPath)
rows = searchLedger(store.db, 'cached', { hasFts: store.hasFts, hasWordFts: store.hasWordFts })
assert.ok(rows.some((r) => r.id === a.id), '重开账本后词干表仍可搜')
store.db.close()

// 老库升级：ledger 还没有 seq / harness / log_path 列时，openStore 必须先补列再建索引
{
  const { DatabaseSync } = await import('node:sqlite')
  const oldPath = path.join(dir, 'old.sqlite')
  const old = new DatabaseSync(oldPath)
  old.exec("CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, session_id TEXT NOT NULL, turn INTEGER, step INTEGER, call_id TEXT, tool TEXT, args_digest TEXT, reason TEXT NOT NULL, blob_hash TEXT, facts TEXT, tombstone TEXT, snippet TEXT, state TEXT NOT NULL DEFAULT 'kept')")
  old.exec("INSERT INTO ledger (at, session_id, reason, snippet) VALUES (1, 'old', 'budget', 'old row')")
  old.close()
  const migrated = openStore(oldPath)
  const cols = migrated.db.prepare('PRAGMA table_info(ledger)').all().map((c) => c.name)
  assert.ok(cols.includes('seq') && cols.includes('harness') && cols.includes('log_path'), '老库自动补列')
  const idx = migrated.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='idx_ledger_seq'").get()
  assert.ok(idx, 'seq 索引在补列之后建立')
  migrated.db.close()
}
fs.rmSync(dir, { recursive: true, force: true })

console.log('PASS 检索：porter / trigram / RRF / seq / LIKE 兜底 / 重开 / 老库升级')
