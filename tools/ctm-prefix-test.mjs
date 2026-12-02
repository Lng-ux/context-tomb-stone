/** /ctm/ 前缀接入自测：客户端把 baseURL 填成 http://127.0.0.1:<端口>/ctm/https://api.xxx 时能不能改写工具结果。 */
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
    seen.push({ method: req.method, url: req.url, bytes: Buffer.concat(chunks).length, body: Buffer.concat(chunks).toString('utf8') })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
})
await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const upPort = upstream.address().port

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-prefix-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const proxy = await startProxy({ port: 0, upstream: 'http://127.0.0.1:9', store, opts: { keepBytes: 1024, minBlockBytes: 200, preserveRecent: 0 }, log: () => {} })
const port = proxy.address().port

const big = 'x'.repeat(3000)
const body = {
  model: 'm',
  messages: [
    { role: 'user', content: '查一下端口' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'bash', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: big }] },
  ],
}
const res = await fetch(`http://127.0.0.1:${port}/ctm/http://127.0.0.1:${upPort}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const okPost = res.status === 200 && seen.length === 1 && seen[0].url === '/v1/chat/completions' && seen[0].body.includes('[已归档]')

await fetch(`http://127.0.0.1:${port}/ctm/http://127.0.0.1:${upPort}/v1/models`)
const okGet = seen.length === 2 && seen[1].url === '/v1/models'

const bad = await fetch(`http://127.0.0.1:${port}/ctm/not-a-url`, { method: 'POST', body: '{}' })
const okBad = bad.status === 400

console.log(JSON.stringify({ okPost, okGet, okBad, forwardedBytes: seen[0]?.bytes, originalBytes: Buffer.byteLength(JSON.stringify(body)) }))
proxy.close(); upstream.close()
try { store.db.close() } catch {}
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
process.exit(okPost && okGet && okBad ? 0 : 1)
