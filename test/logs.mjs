import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sha256 } from '../lib/store.mjs'
import { candidateRoots, listLogFiles, recoverByHash, extractTexts } from '../lib/logs.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-logs-'))
const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }

const original = Array.from({ length: 80 }, (_, i) => `line ${i}: padding padding padding`).join('\n')
const hash = sha256(original)

// 一条 DSH 形状、一条 Claude 形状、一条无关
const dsh = { type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: original }] } } }
const claude = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: original }] } }
const other = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'not it' }] } }

fs.mkdirSync(path.join(tmp, 'proj', 'session-1'), { recursive: true })
fs.writeFileSync(path.join(tmp, 'proj', 'session-1', 'session.v4.jsonl'), [other, dsh].map((o) => JSON.stringify(o)).join('\n') + '\n')
fs.writeFileSync(path.join(tmp, 'proj', 'claude.jsonl'), JSON.stringify(claude) + '\n')

ok(extractTexts(dsh).includes(original), 'extractTexts 应能从 DSH 形状里抽到原文')
ok(extractTexts(claude).includes(original), 'extractTexts 应能从 Claude 形状里抽到原文')

const files = listLogFiles([tmp])
ok(files.length === 2, `应列出 2 个日志文件，实际 ${files.length}`)

const found = recoverByHash({ hash, roots: [tmp] })
ok(Boolean(found), '应按 sha256 命中原文')
ok(found && found.text === original, '取回的内容应与原文一致')
ok(found && fs.existsSync(found.file), '来源文件应存在')

const missing = recoverByHash({ hash: sha256('nothing like this'), roots: [tmp] })
ok(missing === null, '找不到时应返回 null')

// 只读：原文件字节数不变
const before = fs.statSync(path.join(tmp, 'proj', 'session-1', 'session.v4.jsonl')).size
recoverByHash({ hash, roots: [tmp] })
const after = fs.statSync(path.join(tmp, 'proj', 'session-1', 'session.v4.jsonl')).size
ok(before === after, '只读：文件大小不应变化')

// 真实环境探测（本机有 .dsh）
ok(Array.isArray(candidateRoots()), 'candidateRoots 应返回数组')

fs.rmSync(tmp, { recursive: true, force: true })
if (fails.length) {
  console.error('FAIL\n- ' + fails.join('\n- '))
  process.exit(1)
}
console.log(`PASS 日志兜底 8/8  来源 ${path.basename(found.file)}`)
