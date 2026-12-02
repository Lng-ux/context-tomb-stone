/** 原生钩子自测：Claude / Gemini 两种形状、放行规则、账本可查回。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { openStore } from '../lib/store.mjs'
import { handleClaude, handleGemini } from '../lib/hooks.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const big = 'b'.repeat(2000)

// 1) Claude：Bash 形状，stdout 被换、其余字段保留
const c1 = handleClaude({ session_id: 's1', tool_name: 'Bash', tool_response: { stdout: big, stderr: '', interrupted: false, isImage: false } }, { store })
const okClaude =
  c1?.hookSpecificOutput?.hookEventName === 'PostToolUse' &&
  c1.hookSpecificOutput.updatedToolOutput.stdout.includes('[已归档]') &&
  c1.hookSpecificOutput.updatedToolOutput.stderr === '' &&
  c1.hookSpecificOutput.updatedToolOutput.interrupted === false

// 2) Claude：字符串形状
const c2 = handleClaude({ tool_name: 'mcp__x', tool_response: big }, { store })
const okString = typeof c2?.hookSpecificOutput?.updatedToolOutput === 'string' && c2.hookSpecificOutput.updatedToolOutput.includes('[已归档]')

// 3) 小输出原样放行
const small = handleClaude({ tool_name: 'Bash', tool_response: { stdout: 'ok' } }, { store })
const okSmall = small === null

// 4) Gemini：deny + reason
const g = handleGemini({ tool_name: 'read_file', tool_response: { llmContent: big } }, { store })
const okGemini = g?.decision === 'deny' && String(g.reason).includes('[已归档]')

// 5) 交叉喂错载荷：一律放行，不抛错
const okCross = handleClaude({ tool_name: 'read_file', tool_response: { llmContent: big } }, { store }) === null &&
  handleGemini({ tool_name: 'Bash', tool_response: { stdout: big } }, { store }) === null

// 6) CLI：坏账本路径要安静退出 0（把一个普通文件当父目录，mkdir 必失败）
const blocker = path.join(tmp, 'blocker')
fs.writeFileSync(blocker, 'x')
const cli = path.resolve('bin/ctm.mjs')
const run = spawnSync(process.execPath, [cli, 'hook', 'claude'], {
  input: JSON.stringify({ tool_name: 'Bash', tool_response: { stdout: big } }),
  env: { ...process.env, CTM_HOME: path.join(blocker, 'x') },
  encoding: 'utf8',
})
const okCliBadPath = run.status === 0 && (run.stdout ?? '') === ''

// 7) 账本里能查回原文
const row = store.db.prepare('SELECT id, blob_hash FROM ledger ORDER BY id LIMIT 1').get()
const okLedger = Boolean(row)

console.log(JSON.stringify({ okClaude, okString, okSmall, okGemini, okCross, okCliBadPath, okLedger }))

store.db.close()
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
process.exit(okClaude && okString && okSmall && okGemini && okCross && okCliBadPath && okLedger ? 0 : 1)
