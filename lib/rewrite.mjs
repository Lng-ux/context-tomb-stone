/** 请求侧：从各家请求体里找出「工具结果」块，换成墓碑。纯函数，不碰网络。 */
import { planSelection, isGarbage, contentBytes } from './select.mjs'

/**
 * 抽出请求体里所有工具结果块（支持四种形状）：
 *  - OpenAI chat：messages[].role === 'tool'，content 是字符串
 *  - Anthropic messages：messages[].content[]，type === 'tool_result'
 *  - Responses：input[] 里 type === 'function_call_output'
 *  - Gemini：contents[].parts[] 里的 functionResponse.response.{result|output}
 *    （gemini-cli 现在用 output 放字符串结果，旧版用 result；两个都认）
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
      if (m.role === 'tool') {
        if (typeof m.content === 'string') take(m.name, m.content, (t) => (m.content = t))
        else if (Array.isArray(m.content)) {
          // 有些客户端（qwen-code 等）把工具结果写成 content: [{type:'text',text}]
          for (const c of m.content) {
            if (c && typeof c.text === 'string') take(m.name, c.text, (t) => (c.text = t))
          }
        }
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
        if (r && typeof r === 'object') {
          for (const key of ['result', 'output']) {
            if (typeof r[key] === 'string' && r[key].length > 0) take(fr.name, r[key], (t) => (r[key] = t))
          }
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

/** 请求体里所有会被重发的正文加起来多少字节（别的消息也算断点代价）。 */
function bodyContentBytes(body) {
  let sum = 0
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) sum += contentBytes(m?.content)
  }
  if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (it?.type === 'function_call_output') sum += contentBytes(it.output)
      else sum += contentBytes(it?.content ?? it?.arguments ?? '')
    }
  }
  if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      for (const p of c?.parts ?? []) {
        if (p?.functionResponse?.response) {
          const r = p.functionResponse.response
          sum += contentBytes(r.result ?? '') + contentBytes(r.output ?? '')
        } else if (p?.text !== undefined) sum += contentBytes(p.text)
      }
    }
  }
  return sum
}

/**
 * 给一个请求体算「这次要换哪几块」。不改请求体。
 * 返回 { blocks, plan }：blocks 是原顺序的工具结果块，plan.chosen 是索引数组。
 */
export function planRequestBody(body, opts = {}) {
  const blocks = extractToolResults(body).filter((b) => !isTombstone(b.text))
  const totalContent = bodyContentBytes(body)
  const results = []
  let prefix = 0
  for (let i = 0; i < blocks.length; i++) {
    const bytes = Buffer.byteLength(blocks[i].text, 'utf8')
    results.push({
      index: i,
      bytes,
      garbage: isGarbage(blocks[i].text),
      after: Math.max(0, totalContent - prefix - bytes),
    })
    prefix += bytes
  }
  const plan = planSelection(results, opts)
  return { blocks, plan }
}
