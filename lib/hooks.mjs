/** 原生钩子接入：不碰网络、不装证书，直接在客户端自己的钩子里把大块工具结果换成墓碑。
 *
 *  规则与 DSH 当场搬（lib/auto-tomb.mjs）共用 lib/tomb-core.mjs：
 *   - 默认 ≥4KB 才搬（CTM_AUTO_MIN_BYTES 或调用参数 min 覆盖），小于阈值原样放行
 *   - 报错 / 中断 / 非零退出结果不搬；已经是墓碑的不搬
 *   - 防二次墓碑：ctm show 等回取命令不搬、ctm show 输出不搬、账本里已有的相同原文不搬
 *
 *  各 harness 原生钩子实测能力（2026-12 对照安装版本源码核实）：
 *   - Claude Code 2.1.x   PostToolUse → hookSpecificOutput.updatedToolOutput（官方支持替换所有工具输出；
 *     须匹配原输出形状：Bash 是 {stdout,stderr,interrupted,isImage}，形状不符会被忽略用原值，所以只换最大文本字段/块）
 *   - Gemini CLI 0.72     AfterTool → **不支持替换原文**。decision:'deny' 实测会产出 `Tool result blocked: …`
 *     且把工具标记为 `error.type='execution_failed'`（假报错）。因此默认不输出（返回 null）；
 *     确需旧行为须显式设 CTM_HOOK_GEMINI_LEGACY_DENY=1。
 *   - Codex / Qwen        PostToolUse → 调度器不替换工具输出（Codex 对 updatedMCPToolOutput 报 unsupported；
 *     Qwen 无 updatedToolOutput 字段），不建议接原生钩子搬结果，改用代理层接入。
 *
 *  开关：CTM_HOOK=0 关闭原生钩子自动搬（不影响 DSH 会话层）。
 *  认不出的形状一律原样放行（返回 null），绝不因为墓碑让客户端报错。
 */
import { decideTomb, resolveMinBytes, hasErrorMarker } from './tomb-core.mjs'

const bytes = (s) => (typeof s === 'string' ? Buffer.byteLength(s, 'utf8') : 0)

function hookSource(input, harness) {
  const logPath = input?.transcript_path || input?.transcriptPath || null
  return { harness, logPath: typeof logPath === 'string' && logPath ? logPath : null }
}

function hookDisabled() {
  return process.env.CTM_HOOK === '0'
}

/** Claude / Codex tool_response 是否代表报错或中断（报错原文要留给模型当场读）。 */
function isErrorResponse(resp) {
  if (typeof resp === 'string') return hasErrorMarker(resp)
  if (!resp || typeof resp !== 'object') return false
  if (resp.isError === true || resp.is_error === true || resp.interrupted === true || resp.status === 'error') return true
  for (const code of [resp.exitCode, resp.exit_code, resp.returnCode]) {
    if (code !== undefined && code !== null && code !== '' && code !== false && code !== true) {
      const n = Number(code)
      if (!Number.isFinite(n) || n !== 0) return true // 字符串 "1" 或非数字退出码也算异常退出
    }
  }
  if (resp.error !== undefined && resp.error !== null && resp.error !== false && resp.error !== '') {
    if (!(typeof resp.error === 'string' && resp.error.trim() === '')) return true
  }
  return false
}

function isBig(s, minBytes) {
  return typeof s === 'string' && bytes(s) >= minBytes
}

/** 把一段候选文本交给共用判定 decideTomb（报错/回取/已归档/太小都会自动跳过），换成功返回 full。 */
function tryTomb(input, store, minBytes, text) {
  if (!store || typeof text !== 'string' || !text) return null
  const src = hookSource(input, 'claude-code')
  const d = decideTomb(store, {
    sessionId: input?.session_id || input?.sessionId || 'claude-hook',
    name: input?.tool_name || 'tool',
    toolInput: input?.tool_input ?? input?.tool_args,
    text,
    isError: false,
    minBytes,
    harness: src.harness,
    logPath: src.logPath,
  })
  return d.ok ? d.full : null
}

/**
 * Claude Code：PostToolUse → hookSpecificOutput.updatedToolOutput。
 * 把所有够格的文本位点都换掉（不再只换最长的一段，也不漏 Read 的 file.content 和 MCP 数组），
 * 保持返回对象/数组的原形状（Bash 是 {stdout,stderr,interrupted,isImage}，Read 带 file 对象）。
 */
export function handleClaude(input, { store, min } = {}) {
  if (hookDisabled()) return null
  const minBytes = resolveMinBytes(min)
  const resp = input?.tool_response
  if (input?.is_error === true || input?.isError === true) return null
  if (resp === undefined || resp === null || isErrorResponse(resp)) return null

  // 1) 直接是字符串
  if (typeof resp === 'string') {
    if (!isBig(resp, minBytes)) return null
    const full = tryTomb(input, store, minBytes, resp)
    return full ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: full } } : null
  }

  // 2) 直接是块数组（部分 MCP 工具直接返回 [{type:'text', text:...}]）
  if (Array.isArray(resp)) {
    let changed = false
    const out = resp.map((b) => {
      if (!b || typeof b !== 'object' || typeof b.text !== 'string' || !isBig(b.text, minBytes)) return b
      const full = tryTomb(input, store, minBytes, b.text)
      if (!full) return b
      changed = true
      return { ...b, text: full }
    })
    return changed ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: out } } : null
  }

  if (typeof resp !== 'object') return null

  // 3) 对象：收集所有够格文本位点，逐个交给 decideTomb 判定，保留非文本块与其他字段
  const fields = ['stdout', 'stderr', 'output', 'text', 'result', 'content']
  let updated = null
  const ensureUpdated = () => { if (!updated) updated = { ...resp } }
  let changed = false

  for (const f of fields) {
    if (typeof resp[f] === 'string' && isBig(resp[f], minBytes)) {
      const full = tryTomb(input, store, minBytes, resp[f])
      if (full) { ensureUpdated(); updated[f] = full; changed = true }
    }
  }
  if (Array.isArray(resp.content)) {
    let nextContent = null
    resp.content.forEach((blk, i) => {
      if (!blk || typeof blk !== 'object' || typeof blk.text !== 'string' || !isBig(blk.text, minBytes)) return
      const full = tryTomb(input, store, minBytes, blk.text)
      if (!full) return
      if (!nextContent) nextContent = [...resp.content]
      nextContent[i] = { ...blk, text: full }
      changed = true
    })
    if (nextContent) { ensureUpdated(); updated.content = nextContent }
  }
  // Claude Code Read 工具：{ type:'text', file: { filePath, content, ... } }
  if (resp.file && typeof resp.file === 'object' && typeof resp.file.content === 'string' && isBig(resp.file.content, minBytes)) {
    const full = tryTomb(input, store, minBytes, resp.file.content)
    if (full) { ensureUpdated(); updated.file = { ...resp.file, content: full }; changed = true }
  }

  return changed ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: updated } } : null
}

function textOfGemini(llmContent) {
  if (typeof llmContent === 'string') return llmContent
  if (Array.isArray(llmContent)) {
    return llmContent
      .map((p) => (typeof p === 'string' ? p : p?.text || ''))
      .join('\n')
      .trim()
  }
  return ''
}

/** Gemini CLI：AfterTool 不支持替换原文，decision:'deny' 会制造「Tool result blocked」假报错。
 *  因此默认返回 null（不搬、不报错）；Gemini 请改用代理层接入。 */
export function handleGemini(input, { store, min } = {}) {
  if (process.env.CTM_HOOK_GEMINI_LEGACY_DENY !== '1') return null
  if (process.env.CTM_HOOK === '0') return null
  const minBytes = resolveMinBytes(min)
  if (!store || isErrorResponse(input?.tool_response)) return null
  const text = textOfGemini(input?.tool_response?.llmContent)
  if (!isBig(text, minBytes)) return null
  const src = hookSource(input, 'gemini-cli')
  const d = decideTomb(store, {
    sessionId: input?.session_id || input?.sessionId || 'gemini-hook',
    name: input?.tool_name || 'tool',
    toolInput: input?.tool_input ?? input?.tool_args,
    text,
    isError: false,
    minBytes,
    harness: src.harness,
    logPath: src.logPath,
  })
  if (!d.ok) return null
  return { decision: 'deny', reason: d.full }
}
