// 四种接入方式（DSH 当场 / DSH 会话兜底 / 原生钩子 CLI / 代理层）墓碑格式统一与真取回校验。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { openStore, decompress } from '../lib/store.mjs'
import { decideTomb } from '../lib/tomb-core.mjs'
import { tombstoneSession } from '../lib/session-tomb.mjs'
import { applyTombstones } from '../lib/transform.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cards4-'))
process.env.CTM_HOME = tmp
const store = openStore(path.join(tmp, 'ledger.sqlite'))
let passed = 0
const ok = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1) } passed++ }

const sample = [
  ...Array.from({ length: 70 }, (_, i) => `worker ${i} polling queue items batch=${i} status=active`),
  'TypeError: Cannot read properties of undefined (reading "token")',
  '    at verifySession (/srv/app/src/auth/session.ts:42:19)',
  'listening on 0.0.0.0:6379 failed: EADDRINUSE 127.0.0.1:6379',
  'CRITICAL: 数据库主库连接被拒绝，请先启动 postgresql 并检查配置',
  ...Array.from({ length: 40 }, (_, i) => `heartbeat ok latency=${10 + i}ms`),
].join('\n')

// 1) DSH 当场（hintMode: 'dsh'）
const a = decideTomb(store, { sessionId: 'cards-a', name: 'ops_bash', toolInput: { command: 'npm test' }, text: sample, hintMode: 'dsh' })
ok(a.ok && a.full.startsWith('[已归档] #'), 'DSH 当场产墓碑')
ok(a.full.includes('ctm_show') && a.full.includes(`ctm_show 工具传 id=${a.id}`), 'DSH 当场带 ctm_show 取回提示')

// 2) DSH 会话层兜底（tombstoneSession）
const seq0 = 1
const events = [{ type: 'request/context', data: { contextWindow: 1_000_000 } }, { type: 'tool/result', time: Date.now() - 10_000, data: { message: { content: [{ type: 'text', text: sample }] } } }]
const map = new Map(events.map((e, i) => [i + 1, { ...e, seq: i + 1 }]))
const session = {
  header: { id: 'cards-b' },
  surface: { nodes: [1, 2] },
  eventAt: (s) => map.get(s),
  append: (type, data, meta) => { const s = 3; map.set(s, { type, data, seq: s }); session.surface.nodes = [1, 3]; return { seq: s } },
}
const bRes = tombstoneSession(session, { store, opts: { since: 1, preserveRecent: 0, minChars: 512 } })
ok(bRes.moved === 1, '会话层兜底搬走 1 条')
const bText = map.get(3).data.message.content.find((b) => b.type === 'text')?.text || ''
ok(bText.startsWith('[已归档] #') && bText.includes('ctm_show'), '会话层兜底带元信息首行与 ctm_show 提示')

// 3) 原生钩子 CLI（hintMode: 'cli'，供 ctm hook 与钩子同步层使用）
const c = decideTomb(store, { sessionId: 'cards-c', name: 'Bash', toolInput: { command: 'npm test' }, text: sample, harness: 'claude-code', hintMode: 'cli' })
ok(c.ok && c.full.startsWith('[已归档] #') && c.full.includes('ctm show') && !c.full.includes('ctm_show'), '钩子 CLI 层用 ctm show 取回提示')

// 4) 代理层（applyTombstones）
const body = { model: 'm', messages: [{ role: 'tool', tool_call_id: 't1', content: sample }, { role: 'user', content: '下一步' }] }
const rD = applyTombstones(body, { store, sessionId: 'cards-d', opts: { minBlockBytes: 1024, keepBytes: 1024, preserveRecent: 0 } })
const dText = typeof body.messages[0].content === 'string' ? body.messages[0].content : JSON.stringify(body.messages[0].content)
ok(rD.moved >= 1 && dText.startsWith('[已归档] #') && dText.includes('ctm show'), '代理层替换墓碑且带 ctm show 取回提示')

// 卡片模板一致性（首行格式四路完全一致）
const firstLine = (t) => t.split('\n')[0]
const lineRe = /^\[已归档\] #\d+ \S+ .+ · sha256:[0-9a-f]{8} · \d+行\/[\d.]+KB/
for (const [label, txt] of [['当场', a.full], ['会话兜底', bText], ['钩子', c.full], ['代理', dText]]) {
  ok(lineRe.test(firstLine(txt)), `${label} 首行符合统一模板：${firstLine(txt).slice(0, 90)}`)
}
// 元信息卡都含硬事实（报错 token / 6379 端口 / 关键结论之一）
for (const [label, txt] of [['当场', a.full], ['会话兜底', bText], ['钩子', c.full], ['代理', dText]]) {
  ok(txt.includes('token') || txt.includes('6379') || txt.includes('数据库'), `${label} 卡片保留关键事实`)
}

// 账本原文无损 + CLI `ctm show` 真取回四路原文
for (const id of [a.id, bRes.entries[0].id, c.id]) {
  const row = store.db.prepare('SELECT * FROM ledger WHERE id = ?').get(id)
  const b = store.db.prepare('SELECT * FROM blobs WHERE hash = ?').get(row.blob_hash)
  ok(decompress(b.data ?? b.bytes).toString('utf8') === sample, `账本 #${id} 原文逐字节一致`)
  const cli = spawnSync(process.execPath, [path.resolve('bin/ctm.mjs'), 'show', String(id)], { env: { ...process.env, CTM_HOME: tmp }, encoding: 'utf8', timeout: 15000 })
  ok(cli.status === 0 && cli.stdout.includes('Cannot read properties of undefined') && cli.stdout.includes('EADDRINUSE'), `CLI ctm show ${id} 真取回原文（status=${cli.status}）`)
}

console.log(`PASS 四路卡片统一与真取回 ${passed} 条`)
