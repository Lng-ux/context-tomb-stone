/** 原生钩子接入：不碰网络、不装证书，直接在客户端自己的钩子里把大块工具结果换成墓碑。
 *
 *  已确认支持的形状：
 *   - Claude Code  PostToolUse → hookSpecificOutput.updatedToolOutput（须匹配工具的输出形状，
 *     Bash 是 {stdout,stderr,interrupted,isImage}；不匹配会被忽略，所以按原形状只换字段）
 *   - Gemini CLI   AfterTool  → decision:"deny" + reason（reason 会替换掉工具结果）
 *
 *  认不出的形状一律原样放行（退出码 0、stdout 不输出），绝不因为墓碑让客户端报错。
 */
import { writeLedger } from './transform.mjs'

const DEFAULT_MIN = 512

const bytes = (s) => (typeof s === 'string' ? Buffer.byteLength(s, 'utf8') : 0)

function pointer(id) {
  return `\n…（原文在本地账本，需要时运行：ctm show ${id}）`
}

function isBig(s, min) {
  return bytes(s) >= min
}

/** Claude Code：把 tool_response 里最大的一段文字换掉，形状保持不变。 */
export function handleClaude(input, { store, min = DEFAULT_MIN } = {}) {
  const name = input?.tool_name || 'tool'
  const resp = input?.tool_response
  if (!resp) return null

  // 有些工具（MCP）直接给字符串
  if (typeof resp === 'string') {
    if (!isBig(resp, min)) return null
    const { id, tomb } = writeLedger(store, input.session_id || 'claude-hook', name, resp, Date.now())
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: `${tomb}${pointer(id)}` } }
  }

  if (typeof resp !== 'object') return null

  // 内置工具是结构化对象：找最长的一个字符串字段换掉（Bash 的 stdout 是典型）
  const fields = ['stdout', 'content', 'output', 'text', 'result']
  let best = null
  for (const f of fields) if (isBig(resp[f], min) && (!best || bytes(resp[f]) > bytes(resp[best]))) best = f

  if (best) {
    const { id, tomb } = writeLedger(store, input.session_id || 'claude-hook', name, resp[best], Date.now())
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: { ...resp, [best]: `${tomb}${pointer(id)}` },
      },
    }
  }

  // 内容块数组：换掉最大的文本块
  if (Array.isArray(resp.content)) {
    let pick = -1
    resp.content.forEach((b, i) => {
      if (b && typeof b === 'object' && isBig(b.text, min) && (pick < 0 || bytes(b.text) > bytes(resp.content[pick].text))) pick = i
    })
    if (pick >= 0) {
      const { id, tomb } = writeLedger(store, input.session_id || 'claude-hook', name, resp.content[pick].text, Date.now())
      const content = resp.content.map((b, i) => (i === pick ? { ...b, text: `${tomb}${pointer(id)}` } : b))
      return { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { ...resp, content } } }
    }
  }

  return null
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

/** Gemini CLI：decision:deny + reason 会把工具结果换掉。 */
export function handleGemini(input, { store, min = DEFAULT_MIN } = {}) {
  const name = input?.tool_name || 'tool'
  const text = textOfGemini(input?.tool_response?.llmContent)
  if (!isBig(text, min)) return null
  const { id, tomb } = writeLedger(store, input.session_id || 'gemini-hook', name, text, Date.now())
  return { decision: 'deny', reason: `${tomb}${pointer(id)}` }
}
