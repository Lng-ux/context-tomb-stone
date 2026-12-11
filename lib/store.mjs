import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  workspace  TEXT,
  started_at INTEGER,
  last_seen  INTEGER,
  state      TEXT
);

CREATE TABLE IF NOT EXISTS blobs (
  hash       TEXT PRIMARY KEY,
  bytes      BLOB,
  raw_size   INTEGER NOT NULL,
  codec      TEXT NOT NULL,
  refcount   INTEGER NOT NULL DEFAULT 1,
  first_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  session_id  TEXT NOT NULL,
  turn        INTEGER,
  step        INTEGER,
  call_id     TEXT,
  tool        TEXT,
  args_digest TEXT,
  reason      TEXT NOT NULL,
  blob_hash   TEXT,
  facts       TEXT,
  tombstone   TEXT,
  snippet     TEXT,
  state       TEXT NOT NULL DEFAULT 'kept'
);

CREATE INDEX IF NOT EXISTS idx_ledger_session ON ledger(session_id, at);
CREATE INDEX IF NOT EXISTS idx_ledger_call    ON ledger(call_id);
CREATE INDEX IF NOT EXISTS idx_ledger_hash    ON ledger(blob_hash);
`
// 中文检索要 trigram；老 sqlite 没有就退回不带 FTS 的形态，不阻断记账。
const FTS = `
CREATE VIRTUAL TABLE IF NOT EXISTS ledger_fts USING fts5(
  snippet,
  tombstone,
  content='ledger',
  content_rowid='id',
  tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS ledger_ai AFTER INSERT ON ledger BEGIN
  INSERT INTO ledger_fts(rowid, snippet, tombstone) VALUES (new.id, new.snippet, new.tombstone);
END;
CREATE TRIGGER IF NOT EXISTS ledger_ad AFTER DELETE ON ledger BEGIN
  INSERT INTO ledger_fts(ledger_fts, rowid, snippet, tombstone) VALUES ('delete', old.id, old.snippet, old.tombstone);
END;
`

export function openStore(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  // 兼容 0.1.0 的库：补 last_read 列（保留期要用「这条被查过没有」）。
  const cols = db.prepare('PRAGMA table_info(ledger)').all().map((c) => c.name)
  if (!cols.includes('last_read')) db.exec('ALTER TABLE ledger ADD COLUMN last_read INTEGER')
  let hasFts = true
  try {
    db.exec(FTS)
  } catch {
    hasFts = false
  }
  const store = { db, hasFts }
  // 0.2.0 的教训：进程被杀/并发写会让 FTS5 索引和主表错位，之后每次写都报
  // 「database disk image is malformed」，而只读 integrity_check 还是 ok。
  // 打开时先快速自检，坏了就把索引重建一遍——不删任何原文行。
  try {
    const quick = db.prepare('PRAGMA quick_check(1)').get()
    const verdict = String(Object.values(quick ?? {})[0] ?? 'ok').toLowerCase()
    if (verdict !== 'ok') repairStore(store)
  } catch {
    repairStore(store)
  }
  return store
}

/** 重建 FTS 索引（不碰 ledger/blobs 正文）。返回是否修成。 */
export function repairStore(store) {
  const { db, hasFts } = store
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {}
  if (!hasFts) return false
  try {
    db.exec("INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')")
    return true
  } catch {
    return false
  }
}

export function compress(text) {
  const raw = Buffer.from(text, 'utf8')
  return { rawSize: raw.byteLength, bytes: zlib.zstdCompressSync(raw) }
}

export function decompress(blob) {
  return zlib.zstdDecompressSync(blob).toString('utf8')
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex')
}

export { DatabaseSync }

/** 同一会话里这段原文是否已经进过账本（代理每轮重发历史时用来区分「老墓碑」和「新块」）。 */
export function hasLedger(store, sessionId, hash) {
  try {
    const row = store.db
      .prepare("SELECT 1 AS x FROM ledger WHERE session_id = ? AND blob_hash = ? AND state = 'kept' LIMIT 1")
      .get(sessionId, hash)
    return Boolean(row)
  } catch {
    return false
  }
}
