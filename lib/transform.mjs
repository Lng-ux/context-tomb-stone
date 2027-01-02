/** 把「换墓碑」这段从代理里抽出来：代理和进程内插件共用，纯数据不碰网络。 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { compress, sha256, repairStore, hasLedger } from './store.mjs'
import { preparePayload, archivePathFor, HEADTAIL_BYTES } from './retention.mjs'
import { planRequestBody } from './rewrite.mjs'
import { extractFacts, tombstoneFor, withRetrieveHint } from './select.mjs'

/** 多 agent 同机时怎么区分：优先客户端自带的会话标识，实在没有才记成 proxy。 */
export function inferSessionId(body, headerValue) {
  const h = headerValue === undefined || headerValue === null ? '' : String(headerValue).trim()
  if (h) return h
  const uid = body?.metadata?.user_id ?? body?.metadata?.user ?? body?.user
  if (typeof uid === 'string' && uid.trim()) return uid.trim().slice(0, 120)
  return 'proxy'
}

/** FTS 索引错位时 SQLite 的报错文案不统一，认这几个词就够。 */
function isCorrupt(error) {
  return /malformed|corrupt|disk image/i.test(String(error?.message ?? ''))
}

export function writeLedger(store, sessionId, tool, text, now, source = null) {
  try {
    return writeOnce(store, sessionId, tool, text, now, source)
  } catch (error) {
    // 索引坏了就重建一次再写；正文一行不丢。重建也失败就把原错误抛出去。
    if (!isCorrupt(error) || !repairStore(store)) throw error
    return writeOnce(store, sessionId, tool, text, now, source)
  }
}

function writeOnce(store, sessionId, tool, text, now, source = null) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return writeOnceTx(store, sessionId, tool, text, now, source)
    } catch (error) {
      lastErr = error
      const msg = String(error?.message || error)
      if (!/SQLITE_BUSY|UNIQUE constraint|database is locked/i.test(msg)) throw error
      // 真休眠等待，不空转烧 CPU（同步函数里用 Atomics.wait 挂起当前线程 40ms 级）
      const ms = 40 * (attempt + 1)
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { const until = Date.now() + ms; while (Date.now() < until) {} }
    }
  }
  throw lastErr
}

/**
 * headtail（>256KB）或会话日志尚未持久化原文的搬运，额外在 archive/<hash>.zst 落盘完整原文：
 * auto-tomb 的 post-execute 跑在 DSH 会话 append 之前，会话 JSONL 里只会有墓碑——不额外留全文，中段就永久丢了。
 */
function saveFullArchiveIfNeeded(hash, text) {
  try {
    if (Buffer.byteLength(text, 'utf8') <= HEADTAIL_BYTES) return
    const fp = archivePathFor(hash)
    if (fs.existsSync(fp)) return
    fs.mkdirSync(path.dirname(fp), { recursive: true })
    const tmp = fp + '.' + process.pid + '.tmp'
    fs.writeFileSync(tmp, zlib.zstdCompressSync(Buffer.from(text, 'utf8')))
    fs.renameSync(tmp, fp)
  } catch {
    // 存档失败不阻断记账本身
  }
}

/** 一次写入放在一个事务里：blob + ledger + 墓碑要么全落，要么全不落。 */
function writeOnceTx(store, sessionId, tool, text, now, source = null) {
  const { db } = store
  const hash = sha256(text)
  const harness = source?.harness ?? null
  const logPath = source?.logPath ?? null
  const seq = Number.isFinite(source?.seq) ? Number(source.seq) : null
  // 拿不到写锁（SQLITE_BUSY）直接抛出，由外层休眠重试；绝不退回裸写造成 blob/ledger/tombstone 撕裂。
  db.exec('BEGIN IMMEDIATE')
  const tx = true
  try {
    // 同一个会话里同一段原文只记一次：代理每轮都要重发历史，重发时直接复用上次的编号与墓碑，
    // 这样发出的字节逐轮不变（前缀缓存不会被我们自己打断），账本也不会被重复行撑大。
    const reused = db
      .prepare("SELECT id, tombstone FROM ledger WHERE session_id = ? AND blob_hash = ? AND state = 'kept' ORDER BY id LIMIT 1")
      .get(sessionId, hash)
    if (reused) {
      const id = Number(reused.id)
      // 崩溃可能留下 tombstone = NULL 的行：这种行绝不能直接复用，否则请求里会写出 content: null
      const tomb = typeof reused.tombstone === 'string' && reused.tombstone
        ? reused.tombstone
        : tombstoneFor(id, tool, extractFacts(text, source?.factLimit || 8, { query: source?.query, toolName: tool }), hash, source?.fileHint ?? '', text, { query: source?.query, profile: source?.profile })
      if (tomb !== reused.tombstone) {
        db.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?').run(tomb, id)
      }
      if (harness || logPath || seq !== null) {
        db.prepare('UPDATE ledger SET harness = COALESCE(harness, ?), log_path = COALESCE(log_path, ?), seq = COALESCE(seq, ?) WHERE id = ?').run(
          harness,
          logPath,
          seq,
          id,
        )
      }
      if (tx) db.exec('COMMIT')
      return { id, tomb, hash }
    }
    const row = db.prepare('SELECT hash FROM blobs WHERE hash = ?').get(hash)
    if (!row) {
      const payload = preparePayload(text)
      const { bytes } = compress(payload.text)
      db.prepare('INSERT OR IGNORE INTO blobs(hash, bytes, raw_size, codec, refcount, first_seen) VALUES (?,?,?,?,1,?)').run(
        hash,
        bytes,
        Buffer.byteLength(text, 'utf8'),
        payload.codec,
        now,
      )
    } else {
      db.prepare('UPDATE blobs SET refcount = refcount + 1 WHERE hash = ?').run(hash)
    }
    saveFullArchiveIfNeeded(hash, text)
    // 先 INSERT 拿真实自增 id，再同事务 UPDATE tombstone：ledger_au 触发器负责把 tombstone 同步进两张 FTS
    db.prepare(
      `INSERT INTO ledger(at, session_id, turn, step, call_id, tool, args_digest, reason, blob_hash, facts, snippet, state, harness, log_path, seq)
       VALUES (?,?,?,?,?,?,?,'budget',?,?,?,'kept',?,?,?)`,
    ).run(
      now, sessionId, null, null, null, tool, null, hash,
      JSON.stringify(extractFacts(text, source?.factLimit || 8, { query: source?.query, toolName: tool })), text.replace(/\s+/g, ' ').slice(0, 160), harness, logPath, seq,
    )
    const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id)
    const tomb = tombstoneFor(id, tool, extractFacts(text, source?.factLimit || 8, { query: source?.query, toolName: tool }), hash, source?.fileHint ?? '', text, { query: source?.query, profile: source?.profile })
    db.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?').run(tomb, id)
    if (tx) db.exec('COMMIT')
    return { id, tomb, hash }
  } catch (err) {
    if (tx) { try { db.exec('ROLLBACK') } catch { /* 已经回滚 */ } }
    throw err
  }
}

/**
 * 就地改一个请求体：挑中的工具结果换成墓碑（垃圾也是块，没有特例）。
 * 返回 { moved, body }；moved 为 0 时 body 与入参同一个对象，调用方不必重新序列化。
 */
export function applyTombstones(body, { store, sessionId = 'unknown', opts = {}, now = Date.now(), source = null } = {}) {
  if (!body || typeof body !== 'object') return { moved: 0, body }
  const { blocks, plan } = planRequestBody(body, opts)
  let moved = 0
  const handled = new Set()
  // 已经进过账本的原文，无论这一轮计划挑没挑中、折叠边界之前之后，都要继续贴回墓碑。
  // 否则只要预算变化/折叠边界移动，之前搬过的块就会退回原文，前缀缓存又自己断一次。
  for (const block of blocks) {
    if (!block || handled.has(block)) continue
    if (!hasLedger(store, sessionId, sha256(block.text))) continue
    try {
      const { id, tomb } = writeLedger(store, sessionId, block.tool, block.text, now, source)
      if (typeof tomb !== 'string' || !tomb) continue // 库里有半截行：这轮跳过，别写出 null
      block.set(withRetrieveHint(id, tomb, 'cli'))
      handled.add(block)
      moved++
    } catch { /* 单个块写失败就跳过它，整个请求照常转发 */ }
  }
  // 折叠感知（opts.allowNew === false）：只把旧墓碑贴回去，新块这一轮不碰。
  if (opts.allowNew !== false) {
    for (const r of plan.chosen) {
      const block = blocks[r.index]
      if (!block || handled.has(block)) continue
      try {
        const { id, tomb } = writeLedger(store, sessionId, block.tool, block.text, now, source)
        if (typeof tomb !== 'string' || !tomb) continue
        block.set(withRetrieveHint(id, tomb, 'cli'))
        handled.add(block)
        moved++
      } catch { /* 保持原样转发，不让单个块拖垮整轮 */ }
    }
  }
  return { moved, body }
}
