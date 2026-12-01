/** 端到端：起一个假上游 + 真代理，验证「请求被改写、原文进账本、响应透传」 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../lib/store.mjs'
import { startProxy } from '../lib/proxy.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-e2e-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))

const big = Array.from({ length: 200 }, (_, i) => `line ${i}: padding padding padding padding`).join('\n')
let seen = null

const upstream = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    seen = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, toolText: seen.messages[1].content.slice(0, 40) }))
  })
})
await new Promise((r) => upstream.listen(18790, '127.0.0.1', r))

const proxy = await startProxy({
  port: 18791,
  upstream: 'http://127.0.0.1:18790',
  store,
  opts: { minBlockBytes: 512, keepBytes: 4096, preserveRecent: 0 },
})

const body = {
  model: 'x',
  messages: [
    { role: 'user', content: 'run it' },
    { role: 'tool', tool_call_id: 'c1', name: 'bash', content: big },
  ],
}

const r = await fetch('http://127.0.0.1:18791/v1/chat', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-ctm-session': 'e2e' },
  body: JSON.stringify(body),
})
const out = await r.json()

const rows = store.db.prepare('SELECT id, tool, tombstone, snippet FROM ledger').all()
const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }
ok(r.status === 200, `代理应回 200，实际 ${r.status}`)
ok(rows.length === 1, `账本应有 1 行，实际 ${rows.length}`)
ok(seen && seen.messages[1].content.startsWith('[已归档]'), `上游收到的应是墓碑，实际 ${seen?.messages[1].content?.slice(0, 20)}`)
ok(out.toolText.startsWith('[已归档]'), '响应里的回显应是墓碑')
ok(rows[0]?.snippet?.includes('line 0'), '账本里存的是原文')

const text = store.db.prepare('SELECT bytes FROM blobs').get().bytes
const { decompress } = await import('../lib/store.mjs')
ok(decompress(text) === big, '账本能逐字节取回原文')

proxy.close()
upstream.close()
try { store.db.close() } catch {}
if (fails.length) {
  console.error('FAIL\n- ' + fails.join('\n- '))
  process.exit(1)
}
console.log('PASS 端到端：改写 / 记账 / 透传 / 取回')
