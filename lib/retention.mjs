import fs from 'node:fs'
import path from 'node:path'
import { stateHome } from './paths.mjs'

const DAY = 86400000

/** >256KB 走 headtail 的完整原文落盘备份目录（auto-tomb 在会话日志落盘前替换，日志里只有墓碑，必须自己留全文）。 */
export function archiveDir() {
  return path.join(stateHome(), 'archive')
}
export function archivePathFor(hash) {
  return path.join(archiveDir(), String(hash) + '.zst')
}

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
  const del = db.prepare('DELETE FROM blobs WHERE hash = ?')
  const markOne = db.prepare("UPDATE ledger SET state = 'pruned', snippet = NULL, facts = NULL WHERE id = ? AND state = 'kept'")
  const out = { kept: 0, pruned: 0, freedBytes: 0, freedRawBytes: 0, orphans: 0, orphanBytes: 0 }
  const removedHashes = []
  const stagedArchives = []

  db.exec('BEGIN IMMEDIATE')
  try {
    // 逐行判保留、按 id 标记：新写入的行按自己的 l.at 算新鲜度（不会被共享老 blob 的 first_seen 拖死），
    // blob 只在「没有任何仍为 kept 的 ledger 行引用它」时才删除。
    // 查询也放在写事务里，避免在事务外拿到的旧快照漏掉/误删刚被读取或刚写入的行。
    const rows = db
      .prepare(
        `SELECT l.id AS id, l.blob_hash AS hash, l.at AS row_at, l.last_read AS last_read, b.first_seen AS first_seen, b.raw_size AS raw_size, LENGTH(b.bytes) AS stored_size
         FROM ledger l JOIN blobs b ON b.hash = l.blob_hash
         WHERE l.state = 'kept'`,
      )
      .all()
    const byHash = new Map()
    for (const r of rows) {
      let g = byHash.get(r.hash)
      if (!g) {
        g = { lastRead: 0, rows: [], rawSize: Number(r.raw_size) || 0, storedSize: Number(r.stored_size) || 0 }
        byHash.set(r.hash, g)
      }
      const lastRead = Number(r.last_read) || 0
      if (lastRead > g.lastRead) g.lastRead = lastRead
      g.rows.push({ id: Number(r.id), rowAt: Number(r.row_at) || Number(r.first_seen) || now, lastRead })
    }
    const stageArchive = (hash) => {
      const fp = archivePathFor(hash)
      if (!fs.existsSync(fp)) return
      const tmp = `${fp}.prune-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
      try {
        fs.renameSync(fp, tmp)
        stagedArchives.push({ tmp, restore: fp })
      } catch {
        // 改名失败不阻断账本清理；提交后再尽力删一次（正常路径都在事务内先改名）
      }
    }
    for (const [hash, info] of byHash) {
      // 共享同一原文的行：读过的时间取该原文最近一次被读的时间（查过的内容继续留）
      const readAge = info.lastRead > 0 ? now - info.lastRead : Infinity
      const queriedRecently = info.lastRead > 0 && readAge <= keepDays * DAY
      const pinned = info.lastRead > 0 && readAge <= keepDays * pinFactor * DAY
      let survivors = 0
      for (const r of info.rows) {
        const freshEnough = now - r.rowAt <= fullDays * DAY
        // 行本身刚被查过（last_read）也保它
        const rowReadAge = r.lastRead > 0 ? now - r.lastRead : Infinity
        const rowQueried = r.lastRead > 0 && rowReadAge <= keepDays * pinFactor * DAY
        if (freshEnough || queriedRecently || pinned || rowQueried) survivors++
        else markOne.run(r.id)
      }
      if (survivors > 0) {
        out.kept++
      } else {
        // 确认已经没有 kept 行引用这个 blob 才删字节
        const still = db.prepare("SELECT 1 AS x FROM ledger WHERE blob_hash = ? AND state = 'kept' LIMIT 1").get(hash)
        if (!still) {
          stageArchive(hash)
          del.run(hash)
          out.pruned++
          removedHashes.push({ hash, rawSize: info.rawSize, stored: info.storedSize })
        } else {
          out.kept++
        }
      }
    }
    // 孤儿 blob：完全没有任何 ledger 行引用的历史残留，一并清掉（不误伤还挂在任何账本行上的 blob）
    const orphans = db
      .prepare('SELECT b.hash AS hash, b.raw_size AS raw_size, LENGTH(b.bytes) AS stored FROM blobs b WHERE NOT EXISTS (SELECT 1 FROM ledger l WHERE l.blob_hash = b.hash)')
      .all()
    for (const o of orphans) {
      stageArchive(o.hash)
      del.run(o.hash)
      out.orphans++
      out.orphanBytes += Number(o.stored) || 0
      removedHashes.push({ hash: o.hash, rawSize: Number(o.raw_size) || 0, stored: Number(o.stored) || 0, isOrphan: true })
    }
    // refcount 校准到实际 kept 引用数
    db.exec(
      `UPDATE blobs SET refcount = (SELECT COUNT(*) FROM ledger WHERE ledger.blob_hash = blobs.hash AND ledger.state = 'kept')
       WHERE refcount <> (SELECT COUNT(*) FROM ledger WHERE ledger.blob_hash = blobs.hash AND ledger.state = 'kept')`,
    )
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    // 回滚时把改名藏起来的存档恢复，别让事务失败把全文备份也弄丢
    for (const s of stagedArchives) {
      try { if (fs.existsSync(s.tmp)) fs.renameSync(s.tmp, s.restore) } catch {}
    }
    throw err
  }
  // 事务已提交：删除在事务内改名的存档临时文件。新写入同名 hash 的存档走另一个文件，不会被误删。
  for (const s of stagedArchives) {
    try { fs.unlinkSync(s.tmp) } catch {}
  }
  // freedBytes 用真实磁盘存储字节（压缩后 LENGTH(bytes)），freedRawBytes 另记原文未压缩大小，不再虚报
  for (const item of removedHashes) {
    if (!item.isOrphan) {
      out.freedRawBytes += item.rawSize
      out.freedBytes += Number(item.stored ?? 0)
    } else {
      out.freedBytes += Number(item.stored) || 0
    }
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
