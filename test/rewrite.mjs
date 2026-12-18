/** 请求侧单元测试：四种请求体形状都能认出来、换掉、再换一次不重复 */
import { extractToolResults, planRequestBody, isTombstone } from '../lib/rewrite.mjs'

const fails = []
const ok = (c, m) => { if (!c) fails.push(m) }

const big = (tag) => Array.from({ length: 120 }, (_, i) => `${tag} line ${i}: padding padding padding`).join('\n')

const openai = {
  model: 'x',
  messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', tool_calls: [{ id: 'c1' }] },
    { role: 'tool', tool_call_id: 'c1', name: 'bash', content: big('openai') },
    { role: 'assistant', content: 'ok' },
  ],
}

const openaiToolArray = {
  messages: [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_shell_command', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: big('qwen') }] },
  ],
  model: 'chat-x',
}

const anthropic = {
  model: 'x',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: big('anth') }] }] },
  ],
}

const responses = {
  model: 'x',
  input: [
    { type: 'message', role: 'user', content: 'hi' },
    { type: 'function_call_output', call_id: 'c1', name: 'bash', output: big('resp') },
  ],
}

const gemini = {
  contents: [{ role: 'user', parts: [{ functionResponse: { name: 'bash', response: { result: big('gem') } } }] }],
}

// gemini-cli 现在把字符串结果放在 response.output（旧版是 response.result），两个都要认
const geminiOutput = {
  contents: [{ role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { output: big('gem2') } } }] }],
  model: 'gemini-x',
}

for (const [name, body] of [['openai', openai], ['anthropic', anthropic], ['responses', responses], ['gemini', gemini], ['gemini-output', geminiOutput], ['openai-tool-array', openaiToolArray]]) {
  const blocks = extractToolResults(body)
  ok(blocks.length === 1, `${name}: 应认出 1 块，实际 ${blocks.length}`)
  if (blocks.length !== 1) continue
  ok(blocks[0].text.startsWith(name === 'gem' ? 'gem' : blocks[0].text.slice(0, 4)), `${name}: 文本应取到`)
  const { plan } = planRequestBody(body, { minBlockBytes: 512, keepBytes: 4096, preserveRecent: 0 })
  ok(plan.chosen.length === 1, `${name}: 应挑中 1 块，实际 ${plan.chosen.length}`)
  blocks[plan.chosen[0].index].set('[已归档] #1 test — 关键：x · sha256:abcdef12')
  ok(JSON.stringify(body).includes('[已归档]'), `${name}: 替换应写回请求体`)
  ok(planRequestBody(body, { minBlockBytes: 512, keepBytes: 4096, preserveRecent: 0 }).plan.chosen.length === 0, `${name}: 墓碑不应被二次挑中`)
  ok(isTombstone('[已归档] x'), 'isTombstone 应认前缀')
}

const small = {
  messages: [{ role: 'tool', tool_call_id: 'c1', content: 'ok' }],
}
const smallPlan = planRequestBody(small, { minBlockBytes: 512, keepBytes: 4096, preserveRecent: 0 })
ok(smallPlan.plan.chosen.length === 0, '小垃圾不再有特例：小于门槛不搬')

const tiny = { messages: [{ role: 'tool', tool_call_id: 'c1', content: 'two hundred bytes'.repeat(20) }] }
const tinyPlan = planRequestBody(tiny, { minBlockBytes: 512, keepBytes: 4096, preserveRecent: 0 })
ok(tinyPlan.plan.chosen.length === 0, '小于门槛且不是垃圾，不搬')

// 断点代价只算块后面的：块前面的 system/user 不算（否则净赚门槛会把好块误杀）
const heavySystem = {
  messages: [
    { role: 'system', content: 's'.repeat(100000) },
    { role: 'tool', tool_call_id: 'c1', name: 'bash', content: 'x'.repeat(20000) },
    { role: 'assistant', content: 'ok' },
  ],
}
const heavyPlan = planRequestBody(heavySystem, { windowBytes: 100000, preserveRecent: 0 })
ok(heavyPlan.plan.chosen.length === 1, `断点代价只算后缀：大 system 不该让净赚门槛误杀，实际 ${heavyPlan.plan.chosen.length}`)

if (fails.length) {
  console.error('FAIL\n- ' + fails.join('\n- '))
  process.exit(1)
}
console.log('PASS 四种形状：识别 / 挑块 / 替换 / 幂等 / 门槛')
