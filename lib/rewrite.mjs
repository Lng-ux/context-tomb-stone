/** 请求侧：从各家请求体里找出「工具结果」块，换成墓碑。纯函数，不碰网络。 */
import { planSelection, isGarbage } from './select.mjs'

/**
 * 抽出请求体里所有工具结果块（支持四种形状）：
 *  - OpenAI chat：messages[].role === 'tool'，content 是字符串
 *  - Anthropic messages：messages[].content[]，type === 'tool_result'
 *  - Responses：input[] 里 type === 'function_call_output'
 *  - Gemini：contents[].parts[] 里的 functionResponse.response.result
 */
export function extractToolResults(body) {
  const out = []
  if (!body || typeof body !== 'object') return out
  const take = (tool, text, set) => {
    if (typeof text === 'string' && text.length > 0) out.push({ tool: tool || 'tool', text, set })
  }

  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (!m || typeof m !== 'object') continue
      if (m.role === 'tool' && typeof m.content === 'string') {
        take(m.name, m.content, (t) => (m.content = t))
        continue
      }
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!b || b.type !== 'tool_result') continue
          if (typeof b.content === 'string') take(b.name, b.content, (t) => (b.content = t))
          else if (Array.isArray(b.content)) {
            for (const c of b.content) {
              if (c && c.type === 'text' && typeof c.text === 'string') take(b.name, c.text, (t) => (c.text = t))
            }
          }
        }
      }
    }
  }

  if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (!it || it.type !== 'function_call_output') continue
      if (typeof it.output === 'string') take(it.name, it.output, (t) => (it.output = t))
      else if (Array.isArray(it.output)) {
        for (const c of it.output) {
          if (c && c.type === 'text' && typeof c.text === 'string') take(it.name, c.text, (t) => (c.text = t))
        }
      }
    }
  }

  if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      if (!c || !Array.isArray(c.parts)) continue
      for (const p of c.parts) {
        const fr = p && p.functionResponse
        const r = fr && fr.response
        if (r && typeof r === 'object' && typeof r.result === 'string') {
          take(fr.name, r.result, (t) => (r.result = t))
        }
      }
    }
  }

  return out
}

/** 这些前缀是我们自己写的墓碑，别二次处理 */
export const TOMBSTONE_PREFIX = '[已归档]'

export function isTombstone(text) {
  return typeof text === 'string' && text.startsWith(TOMBSTONE_PREFIX)
}

/**
 * 给一个请求体算「这次要换哪几块」。不改请求体。
 * 返回 { blocks, plan }：blocks 是原顺序的工具结果块，plan.chosen 是索引数组。
 */
export function planRequestBody(body, opts = {}) {
  const blocks = extractToolResults(body).filter((b) => !isTombstone(b.text))
  const results = blocks.map((b, i) => ({
    index: i,
    bytes: Buffer.byteLength(b.text, 'utf8'),
    garbage: isGarbage(b.text),
  }))
  const plan = planSelection(results, opts)
  return { blocks, plan }
}
