/** 账本自愈测试：FTS 索引和主表错位时，repairStore / writeLedger 能不能自己爬回来。 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { openStore, repairStore } from '../lib/store.mjs'
import { writeLedger } from '../lib/transform.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-repair-'))
const store = openStore(path.join(dir, 'ledger.sqlite'))
const out = {}

try {
  writeLedger(store, 'repair', 'bash', 'a'.repeat(4000), Date.now())
  writeLedger(store, 'repair', 'bash', 'b'.repeat(4000), Date.now() + 1)
  out.before = store.db.prepare('select count(*) c from ledger_fts').get().c

  // 制造错位：对不存在的 rowid 发 FTS 的 'delete' 指令，索引里就多出幽灵条目。
  try {
    store.db.exec("INSERT INTO ledger_fts(ledger_fts, rowid, snippet, tombstone) VALUES('delete', 999, 'ghost', 'ghost')")
    out.injected = true
  } catch (error) {
    out.injected = String(error?.message ?? error)
  }

  out.repaired = repairStore(store)
  out.after = store.db.prepare('select count(*) c from ledger_fts').get().c

  // 修好之后照常写入；这一步同时验证 writeLedger 的「坏了先修再写」兜底不误伤。
  const row = writeLedger(store, 'repair', 'bash', 'c'.repeat(4000), Date.now() + 2)
  out.writeOk = Number(row.id) > 0
  const fts = store.db.prepare('select count(*) c from ledger_fts').get().c
  const main = store.db.prepare('select count(*) c from ledger').get().c
  out.syncFinal = fts === main
} catch (error) {
  out.error = String(error?.message ?? error)
} finally {
  store.db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

const pass = out.repaired === true && out.after === 2 && out.writeOk === true && out.syncFinal === true
console.log(JSON.stringify(out))
console.log(pass ? 'PASS 账本自愈：幽灵条目清掉、写入恢复、索引与主表同步' : 'FAIL 账本自愈')
process.exit(pass ? 0 : 1)
