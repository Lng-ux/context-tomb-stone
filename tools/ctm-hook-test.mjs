/** 原生钩子自测：与 DSH 当场搬共用规则的阈值 / 报错不搬 / 防二次墓碑三闸，Claude / Codex / Gemini 各 harness 差异与 CLI 兜底。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { openStore } from '../lib/store.mjs'
import { handleClaude, handleGemini } from '../lib/hooks.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const big = '报错码 ERR_XYZ 详情：服务连接拒绝\n'.repeat(200) + 'b'.repeat(12000) // ~13KB
const mid = 'm'.repeat(2000) // 2KB：大于旧默认 512，小于新默认 4096
let n = 0
const uniq = (tag) => `${tag}#${++n}\n` + 'x'.repeat(8000)

try {
  // 1) Claude Bash 形状：只换 stdout、带 ctm show 指引、其余字段保留
  const c1 = handleClaude(
    { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'cat big.log' }, tool_response: { stdout: big, stderr: '', interrupted: false, isImage: false } },
    { store },
  )
  const u1 = c1.hookSpecificOutput.updatedToolOutput
  assert.equal(c1.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.ok(u1.stdout.startsWith('[已归档]'))
  assert.match(u1.stdout, /ctm show \d+/)
  assert.equal(u1.stderr, '')
  assert.equal(u1.interrupted, false)
  assert.equal(u1.isImage, false)
  assert.equal(u1.stdout.length < 600, true, '大输出缩成短墓碑')

  // 2) Claude 字符串形状（MCP 工具直接给字符串）
  const c2 = handleClaude({ tool_name: 'mcp__x', tool_response: uniq('str') }, { store })
  assert.ok(typeof c2?.hookSpecificOutput?.updatedToolOutput === 'string')
  assert.ok(c2.hookSpecificOutput.updatedToolOutput.includes('ctm show'))

  // 3) Claude content[] 块数组：只换最大文本块，非文本块保留
  const imgBlock = { type: 'image', source: { type: 'base64', data: 'AAAA' } }
  const c3 = handleClaude({ tool_name: 'Bash', tool_response: { content: [imgBlock, { type: 'text', text: uniq('blk') }] } }, { store })
  const u3 = c3.hookSpecificOutput.updatedToolOutput.content
  assert.equal(u3[0], imgBlock, '图片块原样保留（同一引用）')
  assert.ok(u3[1].text.startsWith('[已归档]'))

  // 3b) Read 按内容判：连续散文长文（100% 全读）不当场搬；代码/日志结构体卡片够用照常当场搬
  const proseBig = ('这是一段需要从头读到尾才能准确理解其中逻辑与情感铺垫的说明性文字，缺少上下文就容易产生误解。' + '很多结论都藏在上下文里，必须逐句读完才能判断作者真正的意思是什么，不能只看首尾两句。\n').repeat(30)
  assert.equal(handleClaude({ tool_name: 'Read', tool_response: { content: [imgBlock, { type: 'text', text: proseBig }] } }, { store }), null)
  assert.notEqual(handleClaude({ tool_name: 'Read', tool_response: { content: [imgBlock, { type: 'text', text: uniq('blk') }] } }, { store }), null)

  // 4) 默认 4096 阈值：2KB 不搬；显式 min=1000 可搬
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: mid } }, { store }), null)
  assert.ok(handleClaude({ tool_name: 'Bash', tool_response: { stdout: mid } }, { store, min: 1000 }) !== null)

  // 5) 报错 / 中断 / 非零退出不搬
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: uniq('e1'), is_error: true } }, { store }), null)
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: uniq('e2'), interrupted: true } }, { store }), null)
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: uniq('e3'), exitCode: 2 } }, { store }), null)
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: uniq('e4'), error: 'boom' } }, { store }), null)

  // 6) 防二次墓碑闸：ctm show 命令不搬 / ctm show 输出不搬；同会话重复原文复用同一编号墓碑（不放回原文也不新建行）
  assert.equal(
    handleClaude({ tool_name: 'Bash', tool_input: { command: 'ctm show 1' }, tool_response: { stdout: uniq('r1') } }, { store }),
    null,
  )
  const showOut = '#12  2026-12-26  tool  seq=42\n墓碑 [已归档] #12 Bash\n' + 'q'.repeat(8000)
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: showOut } }, { store }), null)
  const onceText = uniq('same')
  const once1 = handleClaude({ tool_name: 'Bash', tool_response: { stdout: onceText } }, { store })
  assert.notEqual(once1, null)
  const beforeDup = store.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n
  const once2 = handleClaude({ tool_name: 'Bash', tool_response: { stdout: onceText } }, { store })
  const afterDup = store.db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n
  assert.notEqual(once2, null, '重复读同一原文照样换成墓碑，不把原文放回上下文')
  const textOfOut = (r) => { const u = r.hookSpecificOutput.updatedToolOutput; return typeof u === 'string' ? u : (u.stdout || (u.file && u.file.content) || '') }
  assert.equal(textOfOut(once1).split('\n')[0], textOfOut(once2).split('\n')[0], '同会话同原文复用同一张墓碑编号')
  assert.equal(afterDup, beforeDup, '同会话重复原文不新增账本行');
  // 跨会话读同一文件不能被别的会话或代理层写入堵死：新会话第一次遇到这段原文照常搬
  const crossSess = handleClaude({ session_id: 'other-sess-' + Date.now(), tool_name: 'Bash', tool_response: { stdout: onceText } }, { store })
  assert.notEqual(crossSess, null, '别的会话第一次产生这段原文不能被全局 blobs 堵死')

  // 7) CTM_HOOK=0 关闭钩子自动搬
  process.env.CTM_HOOK = '0'
  assert.equal(handleClaude({ tool_name: 'Bash', tool_response: { stdout: uniq('off') } }, { store }), null)
  delete process.env.CTM_HOOK

  // 8) Gemini 默认不 deny（AfterTool 的 deny 会制造 Tool result blocked 假报错）；显式 legacy 开关才走旧形状
  const proseGem = ('这是一段需要从头读到尾才能准确理解其中逻辑与情感铺垫的说明性文字，必须逐句读完。\n').repeat(80)
  assert.equal(handleGemini({ tool_name: 'read_file', tool_response: { llmContent: proseGem } }, { store }), null)
  assert.equal(handleGemini({ tool_name: 'read_file', tool_response: { llmContent: uniq('gem1') } }, { store }), null)
  process.env.CTM_HOOK_GEMINI_LEGACY_DENY = '1'
  assert.equal(handleGemini({ tool_name: 'read_file', tool_response: { llmContent: proseGem } }, { store }), null) // 散文长文留给兜底
  assert.ok(handleGemini({ tool_name: 'read_file', tool_response: { llmContent: uniq('gem-code') } }, { store })?.decision === 'deny') // 结构体读取代码照常当场搬
  const gLegacy = handleGemini({ tool_name: 'grep_search', tool_response: { llmContent: uniq('gem2') } }, { store })
  delete process.env.CTM_HOOK_GEMINI_LEGACY_DENY
  assert.equal(gLegacy?.decision, 'deny')
  assert.ok(gLegacy.reason.includes('[已归档]'))

  // 9) Codex / 未知 flavor：CLI 不输出替换 JSON（stdout 为空、退出码 0），不触发客户端 unsupported 报错
  const runCodex = spawnSync(process.execPath, [path.resolve('bin/ctm.mjs'), 'hook', 'codex'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_response: { stdout: big } }),
    env: { ...process.env, CTM_HOME: path.join(tmp, 'state-codex') },
    encoding: 'utf8',
  })
  assert.equal(runCodex.status, 0)
  assert.equal(runCodex.stdout ?? '', '')

  // 10) 交叉喂错载荷：一律放行，不抛错
  assert.equal(handleClaude({ tool_name: 'read_file', tool_response: { llmContent: big } }, { store }), null)
  assert.equal(handleGemini({ tool_name: 'Bash', tool_response: { stdout: big } }, { store }), null)

  // 11) CLI：坏账本路径安静退出 0；默认 gemini 载荷输出为空
  const blocker = path.join(tmp, 'blocker')
  fs.writeFileSync(blocker, 'x')
  const cli = path.resolve('bin/ctm.mjs')
  const runBad = spawnSync(process.execPath, [cli, 'hook', 'claude'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_response: { stdout: big } }),
    env: { ...process.env, CTM_HOME: path.join(blocker, 'x') },
    encoding: 'utf8',
  })
  assert.equal(runBad.status, 0)
  assert.equal(runBad.stdout ?? '', '')

  const runGem = spawnSync(process.execPath, [cli, 'hook', 'gemini'], {
    input: JSON.stringify({ session_id: 'gs', tool_name: 'read_file', tool_response: { llmContent: uniq('gemcli') } }),
    env: { ...process.env, CTM_HOME: path.join(tmp, 'state-gem') },
    encoding: 'utf8',
  })
  assert.equal(runGem.status, 0)
  assert.equal(runGem.stdout ?? '', '', 'Gemini 默认不在 stdout 输出 deny')

  console.log('PASS 钩子同步 B：4KB 阈值 / 报错不搬 / 防二次墓碑三闸 / 形状保留 + Gemini 默认不假报错 + Codex 不输出替换')
} finally {
  store.db.close()
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}
