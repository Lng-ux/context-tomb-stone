/** 请求侧代理：在本机回环起一个 HTTP 端口，把工具结果换成墓碑后再转发给上游。 */
import http from 'node:http'
import { compress, sha256 } from './store.mjs'
import { planRequestBody } from './rewrite.mjs'
import { extractFacts, tombstoneFor } from './select.mjs'

const SKIP_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding'])

function writeLedger(store, sessionId, tool, text, now) {
  const { db } = store
  const hash = sha256(text)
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

function respondJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

export function startProxy({ port, upstream, store, opts = {}, log = console.log }) {
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') return respondJson(res, 200, { ok: true, name: 'context-tomb-stone', port, upstream })
    if (req.method !== 'POST') return respondJson(res, 405, { error: 'method not allowed' })

    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    let body = null
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      body = null
    }

    let forwarded = raw
    let moved = 0
    if (body && typeof body === 'object') {
      const sessionId = String(req.headers['x-ctm-session'] ?? 'proxy')
      const now = Date.now()
      const { blocks, plan } = planRequestBody(body, opts)
      for (const r of plan.chosen) {
        const block = blocks[r.index]
        if (!block) continue
        if (r.garbage) {
          block.set('[已丢弃：过程垃圾]')
          moved++
          continue
        }
        const { tomb } = writeLedger(store, sessionId, block.tool, block.text, now)
        block.set(tomb)
        moved++
      }
      if (moved > 0) forwarded = Buffer.from(JSON.stringify(body), 'utf8')
    }

    const target = new URL(upstream)
    const path = req.url && req.url !== '/' ? req.url : target.pathname + target.search
    const url = `${target.origin}${path.startsWith('/') ? path : '/' + path}`

    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) if (!SKIP_HEADERS.has(k.toLowerCase())) headers[k] = v
    headers['content-length'] = String(forwarded.length)

    let upstreamRes
    try {
      upstreamRes = await fetch(url, { method: 'POST', headers, body: forwarded })
    } catch (err) {
      return respondJson(res, 502, { error: `upstream unreachable: ${err.message}` })
    }

    const outHeaders = {}
    upstreamRes.headers.forEach((v, k) => {
      if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k.toLowerCase())) outHeaders[k] = v
    })
    res.writeHead(upstreamRes.status, outHeaders)
    if (moved > 0) log(`[ctm] 换掉 ${moved} 块 · ${req.headers['x-ctm-session'] ?? 'proxy'}`)
    if (upstreamRes.body) {
      const reader = upstreamRes.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
      }
    }
    res.end()
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}
