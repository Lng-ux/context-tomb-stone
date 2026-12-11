/** 把「换墓碑」这段从代理里抽出来：代理和进程内插件共用，纯数据不碰网络。 */
import { compress, sha256, repairStore, hasLedger } from './store.mjs'
import { planRequestBody } from './rewrite.mjs'
import { extractFacts, tombstoneFor } from './select.mjs'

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

export function writeLedger(store, sessionId, tool, text, now) {
  try {
    return writeOnce(store, sessionId, tool, text, now)
  } catch (error) {
    // 索引坏了就重建一次再写；正文一行不丢。重建也失败就把原错误抛出去。
    if (!isCorrupt(error) || !repairStore(store)) throw error
    return writeOnce(store, sessionId, tool, text, now)
  }
}

function writeOnce(store, sessionId, tool, text, now) {
  const { db } = store
  const hash = sha256(text)
  // 同一个会话里同一段原文只记一次：代理每轮都要重发历史，重发时直接复用上次的编号与墓碑，
  // 这样发出的字节逐轮不变（前缀缓存不会被我们自己打断），账本也不会被重复行撑大。
  const reused = db
    .prepare("SELECT id, tombstone FROM ledger WHERE session_id = ? AND blob_hash = ? AND state = 'kept' ORDER BY id LIMIT 1")
    .get(sessionId, hash)
  if (reused) return { id: Number(reused.id), tomb: reused.tombstone, hash }
  const row = db.prepare('SELECT hash FROM blobs WHERE hash = ?').get(hash)
  if (!row) {
    const { bytes } = compress(text)
    db.prepare('INSERT INTO blobs(hash, bytes, raw_size, codec, refcount, first_seen) VALUES (?,?,?,?,1,?)').run(
      hash,
      bytes,
      Buffer.byteLength(text, 'utf8'),
      'zstd',
      now,
    )
  } else {
    db.prepare('UPDATE blobs SET refcount = refcount + 1 WHERE hash = ?').run(hash)
  }
  db.prepare(
    `INSERT INTO ledger(at, session_id, turn, step, call_id, tool, args_digest, reason, blob_hash, facts, snippet, state)
     VALUES (?,?,?,?,?,?,?,'budget',?,?,?,'kept')`,
  ).run(now, sessionId, null, null, null, tool, null, hash, JSON.stringify(extractFacts(text)), text.replace(/\s+/g, ' ').slice(0, 160))
  const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id)
  const tomb = tombstoneFor(id, tool, extractFacts(text), hash)
  db.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?').run(tomb, id)
  return { id, tomb, hash }
}

/**
 * 就地改一个请求体：挑中的工具结果换成墓碑，过程垃圾换成丢弃标记。
 * 返回 { moved, body }；moved 为 0 时 body 与入参同一个对象，调用方不必重新序列化。
 */
export function applyTombstones(body, { store, sessionId = 'unknown', opts = {}, now = Date.now() } = {}) {
  if (!body || typeof body !== 'object') return { moved: 0, body }
  const { blocks, plan } = planRequestBody(body, opts)
  let moved = 0
  for (const r of plan.chosen) {
    const block = blocks[r.index]
    if (!block) continue
    if (r.garbage) {
      block.set('[已丢弃：过程垃圾]')
      moved++
      continue
    }
    // 折叠感知（opts.allowNew === false）：只保留「已经当过墓碑」的块继续替换，
    // 新块这一轮不碰——否则下一轮退回原文，等于又自己断一次缓存。
    if (opts.allowNew === false && !hasLedger(store, sessionId, sha256(block.text))) continue
    const { tomb } = writeLedger(store, sessionId, block.tool, block.text, now)
    block.set(tomb)
    moved++
  }
  return { moved, body }
}
