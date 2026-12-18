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

/**
 * 按请求体顺序走一遍：记下每个工具结果块「前面已经有多少字节」，并累出总字节。
 * 断点代价必须是真正的后缀——只算块后面的；别把断点前的 system/user 也算进去。
 */
function bodyLayout(body) {
  let total = 0
  const before = []
  const add = (n) => { total += n }
  const block = (text) => {
    before.push(total)
    total += contentBytes(text)
  }
  if (!body || typeof body !== 'object') return { total, before }

  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      if (!m || typeof m !== 'object') continue
      if (m.role === 'tool') {
        if (typeof m.content === 'string') {
          if (m.content.length > 0) block(m.content)
        } else if (Array.isArray(m.content)) {
          for (const c of m.content) {
            if (c && typeof c.text === 'string' && c.text.length > 0) block(c.text)
            else add(contentBytes(c))
          }
        } else add(contentBytes(m.content))
        continue
      }
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!b || b.type !== 'tool_result') { add(contentBytes(b)); continue }
          if (typeof b.content === 'string') {
            if (b.content.length > 0) block(b.content)
          } else if (Array.isArray(b.content)) {
            for (const c of b.content) {
              if (c && c.type === 'text' && typeof c.text === 'string' && c.text.length > 0) block(c.text)
              else add(contentBytes(c))
            }
          } else add(contentBytes(b.content))
        }
      } else add(contentBytes(m.content))
    }
  }

  if (Array.isArray(body.input)) {
    for (const it of body.input) {
      if (!it || it.type !== 'function_call_output') {
        add(contentBytes(it?.content ?? it?.arguments ?? ''))
        continue
      }
      if (typeof it.output === 'string') {
        if (it.output.length > 0) block(it.output)
      } else if (Array.isArray(it.output)) {
        for (const c of it.output) {
          if (c && c.type === 'text' && typeof c.text === 'string' && c.text.length > 0) block(c.text)
          else add(contentBytes(c))
        }
      } else add(contentBytes(it.output))
    }
  }

  if (Array.isArray(body.contents)) {
    for (const c of body.contents) {
      for (const p of c?.parts ?? []) {
        if (p?.functionResponse?.response) {
          const r = p.functionResponse.response
          for (const key of ['result', 'output']) {
            const v = r[key]
            if (typeof v === 'string' && v.length > 0) block(v)
            else add(contentBytes(v ?? ''))
          }
        } else if (p?.text !== undefined) add(contentBytes(p.text))
      }
    }
  }

  return { total, before }
}

/**
 * 给一个请求体算「这次要换哪几块」。不改请求体。
 * 返回 { blocks, plan }：blocks 是原顺序的工具结果块，plan.chosen 是索引数组。
 */
export function planRequestBody(body, opts = {}) {
  const all = extractToolResults(body)
  const { total, before } = bodyLayout(body)
  const blocks = []
  const starts = []
  for (let k = 0; k < all.length; k++) {
    if (isTombstone(all[k].text)) continue
    blocks.push(all[k])
    starts.push(before[k] ?? 0)
  }
  const results = []
  for (let i = 0; i < blocks.length; i++) {
    const bytes = Buffer.byteLength(blocks[i].text, 'utf8')
    results.push({
      index: i,
      bytes,
      garbage: isGarbage(blocks[i].text),
      after: Math.max(0, total - starts[i] - bytes),
    })
  }
  const plan = planSelection(results, opts)
  return { blocks, plan }
}
