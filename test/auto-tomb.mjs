// 当场换墓碑：tools/post-execute 钩子（不等下一轮提醒）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-'))
process.env.CTM_HOME = path.join(home, 'state')
process.env.LOCALAPPDATA = home
process.env.CTM_AUTO = '1'
process.env.CTM_AUTO_MIN_BYTES = '1000'

const { installAutoTomb } = await import('../lib/auto-tomb.mjs')
const { openStore } = await import('../lib/store.mjs')
const { defaultDb } = await import('../lib/paths.mjs')

let handler = null
installAutoTomb({ on(event, fn) { if (event === 'tools/post-execute') handler = fn } })
assert.ok(handler, '注册了 tools/post-execute 钩子')

const big = 'x'.repeat(5000)
const exec = { name: 'bash', agent: { session: { header: { id: 'auto-sess' } } } }
const result = { isError: false, content: [{ type: 'text', text: big }] }
const decision = await handler(exec, result, async () => ({ kind: 'accept' }))
assert.equal(decision.kind, 'accept')
assert.ok(decision.content?.[0]?.text?.startsWith('[已归档]'), '大结果当场换成墓碑')

const store = openStore(defaultDb())
const row = store.db.prepare("SELECT id, harness, blob_hash FROM ledger WHERE session_id = 'auto-sess' ORDER BY id DESC LIMIT 1").get()
assert.ok(row, '原文进了账本')
assert.equal(row.harness, 'dsh')
const blob = store.db.prepare('SELECT raw_size FROM blobs WHERE hash = ?').get(row.blob_hash)
assert.equal(blob.raw_size, 5000, '账本里存的是完整原文')

const big2 = 'y'.repeat(5000)
const small = await handler(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }))
assert.equal(small.content, undefined, '小结果不碰')
const err = await handler(exec, { isError: true, content: [{ type: 'text', text: big2 }] }, async () => ({ kind: 'accept' }))
assert.equal(err.content, undefined, '报错结果不碰')
const already = await handler(exec, { isError: false, content: [{ type: 'text', text: '[已归档] #1 tool — 原文在账本' }] }, async () => ({ kind: 'accept' }))
assert.equal(already.content, undefined, '已经是墓碑的不碰')
const own = await handler({ name: 'ctm_compact', agent: exec.agent }, { isError: false, content: [{ type: 'text', text: big2 }] }, async () => ({ kind: 'accept' }))
assert.equal(own.content, undefined, 'ctm 自己的工具不碰')
const blocked = await handler(exec, { isError: false, content: [{ type: 'text', text: 'z'.repeat(5000) }] }, async () => ({ kind: 'block', feedback: [] }))
assert.equal(blocked.kind, 'block', 'block 决策原样传回')

store.db.close()
try { fs.rmSync(home, { recursive: true, force: true }) } catch { /* Windows 上目录偶尔还占着，临时目录留着无妨 */ }
console.log('PASS 当场墓碑：大结果换 / 账本记原文 / 小结果·错误·墓碑·ctm 不碰 / block 透传')
