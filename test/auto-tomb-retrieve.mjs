// 防二次墓碑：回取原文（ctm show 命令 / ctm show 输出头 / 账本已有的相同原文）绝不二次包成新墓碑
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-auto-retrieve-'))
process.env.CTM_HOME = path.join(home, 'state')
process.env.LOCALAPPDATA = home
process.env.CTM_AUTO = '1'
process.env.CTM_AUTO_MIN_BYTES = '1000'

const { installAutoTomb } = await import('../lib/auto-tomb.mjs')
const { openStore } = await import('../lib/store.mjs')
const { defaultDb } = await import('../lib/paths.mjs')

let handler = null
installAutoTomb({ on(event, fn) { if (event === 'tools/post-execute') handler = fn } })
const agent = { session: { header: { id: 'retrieve-sess' } } }
const run = (name, args, text) => handler(
  { name, arguments: args, agent },
  { isError: false, content: [{ type: 'text', text }] },
  async () => ({ kind: 'accept', content: [{ type: 'text', text }] }),
)

const store = openStore(defaultDb())
const countRows = () => store.db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE session_id = 'retrieve-sess'").get().n

// 1. 普通 8KB 大文本照常当场换墓碑，并存进账本
const big = '第一行配置 port = 18789\n' + '数据行 abcdefghij\n'.repeat(900)
const before1 = countRows()
const first = await run('ops_bash', { command: 'cat big.txt' }, big)
assert.ok(first.content[0].text.startsWith('[已归档] #'), '普通大结果照常搬')
const firstId = Number(first.content[0].text.match(/^#(\d+)/)?.[1] ?? first.content[0].text.match(/#(\d+)/)?.[1])
assert.equal(countRows(), before1 + 1, '搬一次记一条账本')

// 2. 用 shell 跑 ctm show 取回这段原文：模型必须拿到原文，不能再被包成墓碑，也不能多记一条账本
const showOut = `ctm show ${firstId} 回显：\n` + big
const r2 = await run('ops_bash', { command: `node bin/ctm.mjs show ${firstId}` }, showOut)
assert.equal(r2.content[0].text, showOut, 'shell 里 ctm.mjs show 的输出原样给模型')
assert.equal(countRows(), before1 + 1, 'ctm show 不新增账本记录')

// 3. python 列表参数间接调 ctm show
const r3 = await run('ops_bash', { command: `python -c "subprocess.run(['ctm', 'show', '${firstId}'])"` }, showOut)
assert.equal(r3.content[0].text, showOut, 'python 列表参数 ctm show 也豁免')

// 4. 选项写在子命令前面也认
const r4 = await run('bash', { command: 'ctm --no-hint show 123' }, '全新内容' + 'k'.repeat(4000))
assert.equal(r4.content[0].text.startsWith('全新内容'), true, '带全局选项的 ctm show 豁免')

// 5. 伪装/间接 wrapper 打印 ctm show 标准抬头（即使不含 ctm show 字样）
const fakeShow = `#${firstId}  2026/12/25 20:00:00  ops_bash  seq=42\n会话 retrieve-sess  turn 3 step 9  call abc\n墓碑 ${first.content[0].text}\nfacts a\n` + big
const r5 = await run('ops_bash', { command: 'python print_ledger.py' }, fakeShow)
assert.equal(r5.content[0].text, fakeShow, '识别 ctm show 输出抬头，不二次包')

// 6. 同一会话重读同一段原文 → 照样换成同一张墓碑（原文不再堆回上下文，也不新增账本行）；
//    但换一个没读过它的会话重读 → 不能被全局 blobs 堵死，照样搬
const r6 = await run('ops_bash', { command: 'cat big.txt' }, big)
assert.ok(r6.content[0].text.startsWith(first.content[0].text.split('\n')[0]), '同会话重读复用同一编号墓碑，不把原文放回上下文')
assert.equal(countRows(), before1 + 1, '同会话重复原文不重复记账')
const r6b = await handler({ name: 'ops_bash', arguments: { command: 'cat big.txt' }, agent: { session: { header: { id: 'retrieve-sess-2' } } } }, { isError: false, content: [{ type: 'text', text: big }] }, async () => ({ kind: 'accept' }))
assert.ok(r6b.content?.[0]?.text?.startsWith('[已归档] #'), '另一个会话第一次读到该原文不能被全局 blobs 放行原文')

// 7. 普通新大文本（非回取）仍然照常搬，没被误伤
const fresh = '全新的接口返回' + '7'.repeat(5000)
const r7 = await run('ops_bash', { command: 'curl http://localhost/api' }, fresh)
assert.ok(r7.content[0].text.startsWith('[已归档] #'), '非回取的新大结果照常换墓碑')
assert.equal(countRows(), before1 + 2)

store.db.close()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('PASS 防二次墓碑 7 组全部通过（ctm show 命令 / 输出抬头豁免，同会话重读复用同编号墓碑，跨会话不误拦）')
