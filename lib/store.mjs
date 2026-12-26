import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 1500;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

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
  state       TEXT NOT NULL DEFAULT 'kept',
  harness     TEXT,
  log_path    TEXT,
  seq         INTEGER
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
CREATE TRIGGER IF NOT EXISTS ledger_au AFTER UPDATE OF snippet, tombstone ON ledger BEGIN
  INSERT INTO ledger_fts(ledger_fts, rowid, snippet, tombstone) VALUES ('delete', old.id, old.snippet, old.tombstone);
  INSERT INTO ledger_fts(rowid, snippet, tombstone) VALUES (new.id, new.snippet, new.tombstone);
END;
`
// 英文/数字检索用 porter 词干表（caching / cache / cached 互相命中）；中文继续走 trigram 表。
// 两张表各自独立，搜索时用 RRF 融合排序。
const FTS_WORD = `
CREATE VIRTUAL TABLE IF NOT EXISTS ledger_fts_word USING fts5(
  snippet,
  tombstone,
  content='ledger',
  content_rowid='id',
  tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS ledger_ai_word AFTER INSERT ON ledger BEGIN
  INSERT INTO ledger_fts_word(rowid, snippet, tombstone) VALUES (new.id, new.snippet, new.tombstone);
END;
CREATE TRIGGER IF NOT EXISTS ledger_ad_word AFTER DELETE ON ledger BEGIN
  INSERT INTO ledger_fts_word(ledger_fts_word, rowid, snippet, tombstone) VALUES ('delete', old.id, old.snippet, old.tombstone);
END;
CREATE TRIGGER IF NOT EXISTS ledger_au_word AFTER UPDATE OF snippet, tombstone ON ledger BEGIN
  INSERT INTO ledger_fts_word(ledger_fts_word, rowid, snippet, tombstone) VALUES ('delete', old.id, old.snippet, old.tombstone);
  INSERT INTO ledger_fts_word(rowid, snippet, tombstone) VALUES (new.id, new.snippet, new.tombstone);
END;
`

export function openStore(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  // 兼容 0.1.0 的库：补 last_read 列（保留期要用「这条被查过没有」）。
  const cols = db.prepare('PRAGMA table_info(ledger)').all().map((c) => c.name)
  if (!cols.includes('last_read')) db.exec('ALTER TABLE ledger ADD COLUMN last_read INTEGER')
  if (!cols.includes('harness')) db.exec('ALTER TABLE ledger ADD COLUMN harness TEXT')
  if (!cols.includes('log_path')) db.exec('ALTER TABLE ledger ADD COLUMN log_path TEXT')
  if (!cols.includes('seq')) db.exec('ALTER TABLE ledger ADD COLUMN seq INTEGER')
  db.exec('CREATE INDEX IF NOT EXISTS idx_ledger_seq ON ledger(session_id, seq)')
  const hadFtsTable = Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='ledger_fts'").get())
  const hadAuTrigger = Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='trigger' AND name='ledger_au'").get())
  const hadWordTable = Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='ledger_fts_word'").get())
  const hadAuWordTrigger = Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='trigger' AND name='ledger_au_word'").get())
  let hasFts = true
  try {
    db.exec(FTS)
    // 两种必须立刻全量 rebuild 的情况：
    //  1) 老库从来没有 trigram 表（!hadFtsTable）→ 新建成空索引，历史行不在里面；
    //  2) 本次首次新增 ledger_au 触发器（!hadAuTrigger）→ 历史行 tombstone 列没进索引，不先 rebuild 对齐，
    //     之后 DELETE/UPDATE 触发器拿 old.tombstone 去发 'delete' 会因索引里没这个词而报 malformed。
    if (!hadFtsTable || !hadAuTrigger) {
      db.exec("INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')")
    } else {
      // 兜底计数校验：FTS 真实索引文档数（docsize 影子表）必须与主表一致
      const want = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n)
      const got = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_fts_docsize').get().n)
      if (want !== got) db.exec("INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')")
    }
  } catch {
    hasFts = false
  }
  let hasWordFts = true
  try {
    db.exec(FTS_WORD)
    const want = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n)
    const got = Number(db.prepare('SELECT COUNT(*) AS n FROM ledger_fts_word_docsize').get().n)
    // 首次建表 / 首次补 UPDATE 触发器 / 计数不一致 / 上次重建半途失败留下的残缺，一律重建（不静默吞掉当完成）
    if (!hadWordTable || !hadAuWordTrigger || want !== got) {
      try {
        db.exec("INSERT INTO ledger_fts_word(ledger_fts_word) VALUES('rebuild')")
      } catch {
        hasWordFts = false // 本次禁用残缺词干表，下次 openStore 还会因计数不一致再重试
      }
    }
  } catch {
    hasWordFts = false
  }
  const store = { db, hasFts, hasWordFts }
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
  // quick_check 只查 B 树不查外部内容 FTS 与主表是否同步：单独用 FTS5 integrity-check(rank=1) 抽检（实测 <20ms）。
  // 老库 prune 只改主表没同步 FTS 留下的错位就在这里自愈，不用等手工 rebuild。
  for (const [table, flag] of [['ledger_fts', hasFts], ['ledger_fts_word', hasWordFts]]) {
    if (!flag) continue
    try {
      db.exec(`INSERT INTO ${table}(${table}, rank) VALUES('integrity-check', 1)`)
    } catch {
      try { db.exec(`INSERT INTO ${table}(${table}) VALUES('rebuild')`) } catch {}
    }
  }
  return store
}

/** 重建 FTS 索引（不碰 ledger/blobs 正文）。返回是否修成。 */
export function repairStore(store) {
  const { db, hasFts } = store
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } catch {}
  let ok = false
  if (hasFts) {
    try {
      db.exec("INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')")
      ok = true
    } catch {}
  }
  if (store.hasWordFts) {
    try {
      db.exec("INSERT INTO ledger_fts_word(ledger_fts_word) VALUES('rebuild')")
      ok = true
    } catch {}
  }
  return ok
}

export function compress(text) {
  const raw = Buffer.from(text, 'utf8')
  return { rawSize: raw.byteLength, bytes: zlib.zstdCompressSync(raw) }
}

export function decompress(blob) {
  return zlib.zstdDecompressSync(blob, { maxOutputLength: 128 * 1024 * 1024 }).toString('utf8')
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
