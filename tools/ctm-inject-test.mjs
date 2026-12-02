/** 自测：进程内插件能不能把大块工具结果换成墓碑，请求仍照常发出去。 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { apply } from '../lib/dsh-plugin.mjs'
import { openStore } from '../lib/store.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-inject-'))
const db = path.join(tmp, 'ledger.sqlite')
const logFile = path.join(tmp, 'inprocess.log')

const captured = []
const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  captured.push({ url: typeof input === 'string' ? input : input.url, init })
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
}

apply({ logger: console }, { db, logFile, minBlockBytes: 512, keepBytes: 1000, preserveRecent: 0 })

const big = 'x'.repeat(3000)
const body = {
  model: 'deepseek-chat',
  messages: [
    { role: 'tool', tool_call_id: 'call_1', name: 'bash', content: big },
    { role: 'user', content: 'continue' },
  ],
}

const res = await fetch('https://api.deepseek.com/chat/completions', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const sent = captured[0]
const parsed = JSON.parse(typeof sent.init.body === 'string' ? sent.init.body : Buffer.from(sent.init.body).toString('utf8'))
const block = parsed.messages[0].content
const store = openStore(db)
const rows = store.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n
const nonModel = captured.length

console.log('status            :', res.status)
console.log('url               :', sent.url)
console.log('tool result 已换墓碑:', block.startsWith('[已归档]'), '·', block.slice(0, 80).replace(/\n/g, ' '))
console.log('原始 3000B →       :', Buffer.byteLength(JSON.stringify(parsed)), 'B')
console.log('user 消息未动      :', parsed.messages[1].content === 'continue')
console.log('账本行数           :', rows)
console.log('只拦了模型请求     :', nonModel === 1)

globalThis.fetch = realFetch
const ok = block.startsWith('[已归档]') && parsed.messages[1].content === 'continue' && rows === 1 && nonModel === 1
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL')
process.exitCode = ok ? 0 : 1
