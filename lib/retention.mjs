const DAY = 86400000

/** 单条超过这个字节数，只存头尾（原文太大，账本不替它兜底全文）。 */
export const HEADTAIL_BYTES = 262144
export const HEAD_BYTES = 8192
export const TAIL_BYTES = 8192

/**
 * 把一条原文变成要存进 blobs 的字符串。
 * 小：原样；大：头 8 KB + 中段省略标记 + 尾 8 KB（仍然可读、能认出是哪份）。
 * @returns {{text: string, codec: 'zstd'|'headtail'}}
 */
export function preparePayload(text, bytes = Buffer.byteLength(text, 'utf8')) {
  if (bytes <= HEADTAIL_BYTES) return { text, codec: 'zstd' }
  const buf = Buffer.from(text, 'utf8')
  const head = buf.subarray(0, HEAD_BYTES).toString('utf8')
  const tail = buf.subarray(Math.max(0, buf.length - TAIL_BYTES)).toString('utf8')
  const omitted = buf.length - HEAD_BYTES - TAIL_BYTES
  const lines = text.split('\n').length
  return {
    text: `${head}\n…[原文 ${buf.length} 字节 / 约 ${lines} 行，中间省略 ${omitted} 字节]…\n${tail}`,
    codec: 'headtail',
  }
}

/**
 * 保留期清理：把太老、又没人查过的原文从账本里删掉，只留墓碑和哈希。
 * 规则（他 2026-11-30 拍板）：
 *  - 7 天内：全量保留；
 *  - 7–30 天：查过的留，没查过的删；
 *  - 30 天后：默认都删；查过的按 pinFactor 倍保留期（默认 ×3）继续留；
 *  - 删 = 删 blobs 里的字节，ledger 行和墓碑永远留，state 标 pruned。
 */
export function pruneExpired({ store, now = Date.now(), fullDays = 7, keepDays = 30, pinFactor = 3, vacuum = false }) {
  const { db } = store
  const rows = db
    .prepare(
      `SELECT l.blob_hash AS hash, l.last_read AS last_read, b.first_seen AS first_seen, b.raw_size AS raw_size
       FROM ledger l JOIN blobs b ON b.hash = l.blob_hash`,
    )
    .all()

  const byHash = new Map()
  for (const r of rows) {
    const cur = byHash.get(r.hash) ?? { lastRead: 0, firstSeen: Number(r.first_seen) || 0, rawSize: Number(r.raw_size) || 0 }
    cur.lastRead = Math.max(cur.lastRead, Number(r.last_read) || 0)
    byHash.set(r.hash, cur)
  }

  const del = db.prepare('DELETE FROM blobs WHERE hash = ?')
  const mark = db.prepare("UPDATE ledger SET state = 'pruned', snippet = NULL, facts = NULL WHERE blob_hash = ?")
  const out = { kept: 0, pruned: 0, freedBytes: 0 }

  db.exec('BEGIN')
  try {
    for (const [hash, info] of byHash) {
      const age = now - info.firstSeen
      const readAge = info.lastRead > 0 ? now - info.lastRead : Infinity
      const freshEnough = age <= fullDays * DAY
      // 保留看「最近一次读」，不看内容多老：昨天刚 show 过的一定留
      const queriedRecently = info.lastRead > 0 && readAge <= keepDays * DAY
      const pinned = info.lastRead > 0 && readAge <= keepDays * pinFactor * DAY
      if (freshEnough || queriedRecently || pinned) {
        out.kept++
        continue
      }
      del.run(hash)
      mark.run(hash)
      out.pruned++
      out.freedBytes += info.rawSize
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  if (vacuum) db.exec('VACUUM')
  return out
}

/** 只证明档：blobs 里已经没有这条，只剩墓碑 + 哈希。 */
export function isPruned(store, hash) {
  if (!hash) return true
  const row = store.db.prepare('SELECT 1 AS x FROM blobs WHERE hash = ?').get(hash)
  return !row
}
