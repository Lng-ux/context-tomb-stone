import { compress, sha256 } from './store.mjs'
import { preparePayload } from './retention.mjs'
import { extractFacts, tombstoneFor } from './select.mjs'

/**
 * 把挑中的块写进账本：原文压进 blobs（同字节只存一份），元信息进 ledger，回一行墓碑。
 * 纯账本动作，不碰请求、不碰会话历史。
 *
 * @param {object} p
 * @param {{db: object}} p.store
 * @param {string} p.sessionId
 * @param {string} p.workspace
 * @param {Array<{index:number,bytes:number,garbage:boolean,text:string,at?:number,turn?:number,step?:number,callId?:string,tool?:string,args?:unknown}>} p.plan.chosen
 */
export function writeLedger({ store, sessionId, workspace, plan, now = Date.now() }) {
  const { db } = store
  db.prepare(
    `INSERT INTO sessions(session_id, workspace, started_at, last_seen, state)
     VALUES (?, ?, ?, ?, 'kept')
     ON CONFLICT(session_id) DO UPDATE SET last_seen = excluded.last_seen, state = 'kept'`,
  ).run(sessionId, workspace ?? '', now, now)

  const getBlob = db.prepare('SELECT hash FROM blobs WHERE hash = ?')
  const insBlob = db.prepare('INSERT INTO blobs(hash, bytes, raw_size, codec, refcount, first_seen) VALUES (?, ?, ?, ?, 1, ?)')
  const bump = db.prepare('UPDATE blobs SET refcount = refcount + 1 WHERE hash = ?')
  const ins = db.prepare(
    `INSERT INTO ledger(at, session_id, turn, step, call_id, tool, args_digest, reason, blob_hash, facts, snippet, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'kept')`,
  )
  const setTomb = db.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?')

  const out = { moved: 0, movedBytes: 0, garbage: 0, garbageBytes: 0, duplicateBytes: 0, tombstones: [] }

  for (const r of plan.chosen) {
    // 规则①：明显垃圾真搬运时直接删掉、不留指针——这里只计数。
    if (r.garbage) {
      out.garbage++
      out.garbageBytes += r.bytes
      continue
    }
    const hash = sha256(r.text)
    let reason = 'budget'
    if (getBlob.get(hash)) {
      bump.run(hash)
      out.duplicateBytes += r.bytes
      reason = 'duplicate'
    } else {
      const payload = preparePayload(r.text, r.bytes)
      const { bytes } = compress(payload.text)
      insBlob.run(hash, bytes, r.bytes, payload.codec, now)
    }
    const facts = extractFacts(r.text)
    const info = ins.run(
      r.at || now,
      sessionId,
      r.turn ?? null,
      r.step ?? null,
      r.callId ?? null,
      r.tool ?? '',
      r.args === undefined ? null : sha256(JSON.stringify(r.args)),
      reason,
      hash,
      JSON.stringify(facts),
      r.text.replace(/\s+/g, ' ').trim().slice(0, 160),
    )
    const id = Number(info.lastInsertRowid)
    const tombstone = tombstoneFor(id, r.tool, facts, hash)
    setTomb.run(tombstone, id)
    out.tombstones.push(tombstone)
    out.moved++
    out.movedBytes += r.bytes
  }
  return out
}
