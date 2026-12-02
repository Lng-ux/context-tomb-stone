/** 多 agent 共用一个代理的自测：12 个客户端同时发请求，各自带不同的 meta 会话标识。
 *  期望：全部 200、上游收到 12 个请求、账本 12 条且会话标识不串、每个响应体里的工具结果都被换成墓碑。 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startProxy } from '../lib/proxy.mjs'
import { openStore } from '../lib/store.mjs'

const seen = []
const upstream = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    seen.push(Buffer.concat(chunks).toString('utf8'))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
})
await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-concurrent-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const proxy = await startProxy({
  port: 0,
  upstream: `http://127.0.0.1:${upPort}`,
  store,
  opts: { keepBytes: 512, minBlockBytes: 200, preserveRecent: 0 },
  log: () => {},
})
const port = proxy.address().port

const big = 'y'.repeat(4000)
const results = await Promise.all(
  Array.from({ length: 12 }, async (_, i) => {
    const body = {
      model: 'm',
      metadata: { user_id: `agent-${i}` },
      messages: [
        { role: 'user', content: '跑一下' },
        { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'bash', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: big }] },
      ],
    }
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: res.status, session: `agent-${i}` }
  }),
)

const rows = store.db.prepare('SELECT session_id, COUNT(*) AS n FROM ledger GROUP BY session_id ORDER BY session_id').all()
const sessions = rows.map((r) => r.session_id)
const expected = Array.from({ length: 12 }, (_, i) => `agent-${i}`)
const okAll200 = results.every((r) => r.status === 200)
const okUpstream = seen.length === 12
const okSessions = expected.every((s) => sessions.includes(s)) && rows.every((r) => r.n === 1)
const okRewritten = seen.every((b) => b.includes('[已归档]'))

console.log(
  JSON.stringify({
    okAll200,
    okUpstream,
    okSessions,
    okRewritten,
    sessions: sessions.length,
    ledgerRows: rows.reduce((a, r) => a + r.n, 0),
  }),
)

proxy.close()
upstream.close()
try { store.db.close() } catch {}
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
process.exit(okAll200 && okUpstream && okSessions && okRewritten ? 0 : 1)
