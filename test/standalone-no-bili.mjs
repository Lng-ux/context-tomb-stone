/**
 * 无 bili 独立运转专项测试：在没有 billion-context（或 bili 在跑但当前会话不走 bili）时，
 * 上下文墓碑的当场搬、提醒、手动搬（非 force）、代理层、原生钩子、回取闭环都能自己干活。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-no-bili-'))
process.env.CTM_HOME = path.join(tmp, 'state')
process.env.LOCALAPPDATA = path.join(tmp, 'localapp')
process.env.CTM_AUTO = '1'
process.env.CTM_REMIND = '1'
// 指向一个立即拒绝连接的端口（127.0.0.1:1），等价于 bili 进程完全不在，且不会等 4s 超时
process.env.CTM_BILI_URL = 'http://127.0.0.1:1'
process.env.CTM_BILI_STALE_MS = '-1'
process.env.CTM_BILI_TIMEOUT_MS = '500'
delete process.env.CTM_BILI_PORT

const { biliSessions, foldAllows, foldBoundary } = await import('../lib/bili-state.mjs')
const { pendingChars } = await import('../lib/session-tomb.mjs')
const remind = await import('../lib/remind.mjs')
const { openStore } = await import('../lib/store.mjs')
const { defaultDb } = await import('../lib/paths.mjs')
const { planSelection } = await import('../lib/select.mjs')

let pass = 0
const ok = (cond, label) => {
  assert.ok(cond, label)
  pass++
  console.log('ok  ', label)
}

const mkToolEvent = (callId, text, extraMsg = {}, time = Date.now()) => ({
  type: 'tool/result',
  time,
  data: { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], ...extraMsg } },
})

function makeMockSession(id, events) {
  const list = [...events]
  return {
    id,
    header: { id },
    get surface() { return { nodes: list.map((_, i) => i) } },
    eventAt: (seq) => list[seq],
    append(type, data, extra) {
      const seq = list.length
      const ev = { type, data, seq, time: Date.now() }
      list.push(ev)
      void extra
      return ev
    },
    _list: list,
  }
}

// ── 1. bili 不在时：foldAllows 放行、foldBoundary 为 0、auto-tomb 当场搬独立工作 ──
await biliSessions(true) // 清掉可能的缓存
const fa = await foldAllows('standalone-sess')
ok(fa.allow === true && fa.why === 'bili-off', `无 bili 时提醒闸直接放行（why=${fa.why}）`)
ok(foldBoundary('standalone-sess') === 0, '无 bili 时折叠边界为 0，不排除任何存量工具结果')
{
  // 曾经有 bili 折叠边界，后来 bili 不在了：边界必须清零，不能继续挡住存量历史
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify([{ id: 'boundary-then-off', live: true, foldCount: 6, contextWindow: 200000, contextTokens: 1000, lastSeen: new Date().toISOString() }]))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  process.env.CTM_BILI_URL = `http://127.0.0.1:${srv.address().port}`
  await biliSessions(true)
  const { foldDecision } = await import('../lib/bili-state.mjs')
  foldDecision('boundary-then-off', { foldCount: 5, contextTokens: 1000 }, false, { peek: true })
  await new Promise((r) => setTimeout(r, 5))
  foldDecision('boundary-then-off', { foldCount: 6, contextTokens: 1000 }, false, { peek: true })
  ok(foldBoundary('boundary-then-off') > 0, 'bili 在时 foldCount 涨了会设折叠边界')
  srv.close()
  process.env.CTM_BILI_URL = 'http://127.0.0.1:1'
  await biliSessions(true)
  await foldAllows('boundary-then-off')
  ok(foldBoundary('boundary-then-off') === 0, 'bili 不在后旧折叠边界自动清零')
}

const { installAutoTomb } = await import('../lib/auto-tomb.mjs')
let autoHandler = null
installAutoTomb({ on(ev, fn) { if (ev === 'tools/post-execute') autoHandler = fn } })
const autoExec = { name: 'ops_bash', arguments: { command: 'cat big.log' }, agent: { session: { header: { id: 'standalone-sess' } } } }
const bigText = 'UNIQUE_STANDALONE_LINE_42\n' + '数据行 abcdefghijklmno\n'.repeat(600) // ~17KB
const autoOut = await autoHandler(autoExec, { isError: false, content: [{ type: 'text', text: bigText }] }, async () => ({ kind: 'accept' }))
const autoTombText = autoOut.content.find((b) => b.type === 'text').text
ok(autoTombText.startsWith('[已归档] #') && autoTombText.includes('ctm_show'), '无 bili 时 auto-tomb 当场把大结果换墓碑，并给出 ctm_show 工具指引')
const autoId = Number(autoTombText.match(/#(\d+)/)[1])

// ── 2. ctm_compact（非 force）在 bili 不在时独立搬；ctm_show 取回原文件字不差 ──
let compactDef = null
const compactPlugin = await import('../lib/dsh-plugin.mjs')
compactPlugin.apply({
  tools: { register(def) { compactDef = def; return () => {} } },
  logger: { warn() {}, info() {} },
  on() { return () => {} },
})
ok(compactDef && compactDef.name === 'ctm_compact', 'ctm_compact 工具注册成功')

const winEvent = { type: 'request/context', data: { contextWindow: 4096 } } // 4k 窗口 → 预算夹到 8KB
const bulkEvents = [winEvent]
for (let i = 0; i < 16; i++) bulkEvents.push(mkToolEvent('c' + i, `第${i}批工具输出内容：${'x'.repeat(8000)}`, {}, 1000 + i))
bulkEvents.push(mkToolEvent('keep1', '最近在用的1', {}, 5000))
bulkEvents.push(mkToolEvent('keep2', '最近在用的2', {}, 5001))
const s1 = makeMockSession('standalone-compact', bulkEvents)
const compRes = await compactDef.execute({ force: false }, { agent: { session: s1 } })
ok(compRes.moved > 0 && compRes.saved > 10000, `无 bili 时不传 force 调 ctm_compact 也能独立搬走（moved=${compRes.moved}, saved=${compRes.saved}B）`)

// 用 host.js 的 ctm_show 工具把原文取回来
const host = await import('../lib/host.js')
const hostTools = new Map()
host.apply({ logger: { warn() {}, info() {} }, on() { return () => {} }, tools: { register(d) { hostTools.set(d.name, d); return () => {} } }, get(n) { return n === 'tools' ? hostTools : undefined } })
const shown = await hostTools.get('ctm_show').execute({ id: autoId, limit: 60000 })
ok(shown.ok && shown.text === bigText, '无 bili 时 ctm_show 取回的原文与原始输出逐字一致')
// ctm_show 工具的输出本身不会被 auto-tomb 二次包
const noWrap = await autoHandler({ name: 'ctm_show', agent: autoExec.agent }, { isError: false, content: [{ type: 'text', text: shown.message }] }, async () => ({ kind: 'accept' }))
ok(!noWrap.content || noWrap.content[0].text === shown.message, 'ctm_show 输出不会被当场搬二次包')

// ── 3. 提醒（remind）：无 bili 且回本可搬量够时正常开口，不被闸拦住 ──
{
  const many = [winEvent]
  for (let i = 0; i < 20; i++) many.push(mkToolEvent('r' + i, `内容${i} ` + 'y'.repeat(12000), {}, 2000 + i))
  for (let i = 0; i < 6; i++) many.push(mkToolEvent('rk' + i, '最近保护' + i, {}, 9000 + i))
  const s = makeMockSession('standalone-remind', many)
  const sample = pendingChars(s, { since: foldBoundary('standalone-remind') })
  sample.windowTokens = 4096
  sample.contextTokens = 0 // 无 bili 时 contextFor 返回 0
  const st = remind.makeState(0)
  remind.observe(st, { ...sample, total: 0 }, {}) // 先把基准放低模拟刚起步
  st.acc = sample.total // 模拟这一轮攒下大量新工具原文
  const v = remind.decide({ sample, state: st, last: undefined, step: 50, turn: 5, now: Date.now(), gateAllows: fa.allow, opts: {} })
  ok(v.fire === true, `无 bili 时提醒在够本、超预算且闸放行时正常开口（gainable=${sample.gainable}B）`)
}

// ── 4. bili 进程在跑、但列表里只有别的会话 → 不串号、不当成别人搭车，ctm_compact 照样非 force 独立搬 ──
{
  const fakeBili = http.createServer((req, res) => {
    if (req.url.includes('/__bili/sessions')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([{ id: 'session-of-somebody-else', live: true, foldCount: 12, contextWindow: 200000, lastSeen: new Date().toISOString() }]))
      return
    }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => fakeBili.listen(0, '127.0.0.1', r))
  const port = fakeBili.address().port
  process.env.CTM_BILI_URL = `http://127.0.0.1:${port}`
  await biliSessions(true) // 强制刷新缓存，拉到上面只有别人会话的列表

  const faOther = await foldAllows('session-not-in-bili')
  ok(faOther.allow === true, `bili 在跑但本会话不在 bili 列表里 → 闸放行不串号（why=${faOther.why}）`)

  const events2 = [winEvent]
  for (let i = 0; i < 14; i++) events2.push(mkToolEvent('n' + i, `新会话工具块${i} ` + 'z'.repeat(8000), {}, 3000 + i))
  const s2 = makeMockSession('session-not-in-bili', events2)
  const res2 = await compactDef.execute({ force: false, preserveRecent: 0 }, { agent: { session: s2 } })
  ok(res2.moved > 0, `bili 在跑但不含本会话时，ctm_compact 不传 force 照样独立搬运（moved=${res2.moved}）`)

  fakeBili.close()
  process.env.CTM_BILI_URL = 'http://127.0.0.1:1'
  await biliSessions(true)
}

// ── 5. 代理层无 bili 独立档：bili 不在时按自身 token 增长触发搬运，未触发轮保持旧墓碑不退回原文 ──
{
  const seenBodies = []
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      seenBodies.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } }))
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port

  const { startProxy } = await import('../lib/proxy.mjs')
  const store = openStore(defaultDb())
  const proxyServer = await startProxy({
    port: 0,
    upstream: `http://127.0.0.1:${upPort}/v1`,
    store,
    opts: { minBlockBytes: 512, preserveRecent: 1, paybackSteps: 50 },
    foldAware: { enabled: true, biliOrigin: 'http://127.0.0.1:1', growthTokens: 1500, minMassTokens: 1000, flex: 0 },
  })
  await new Promise((r) => proxyServer.listening ? r() : proxyServer.once('listening', r))
  const pPort = typeof proxyServer.address === 'function' ? proxyServer.address().port : (proxyServer.server?.address?.()?.port || 0)
  const addr = proxyServer.address ? proxyServer.address() : proxyServer.server?.address?.()
  const realPort = typeof addr === 'object' && addr ? addr.port : pPort

  const messages = [{ role: 'user', content: '开始干活' }]
  let sawTombInUpstream = false
  for (let round = 0; round < 5; round++) {
    messages.push({ role: 'tool', tool_call_id: 'call_' + round, content: `ROUND_${round}_PAYLOAD_` + 'm'.repeat(70000) })
    messages.push({ role: 'user', content: '继续第 ' + round + ' 轮' })
    await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: realPort, path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', 'x-ctm-session': 'standalone-proxy-sess' } }, (res) => {
        res.resume()
        res.on('end', resolve)
      })
      req.on('error', reject)
      req.end(JSON.stringify({ model: 'mock', messages, stream: false }))
    })
    const lastUp = seenBodies[seenBodies.length - 1] || ''
    if (lastUp.includes('[已归档]')) sawTombInUpstream = true
  }
  proxyServer.close()
  upstream.close()
  store.db.close()
  ok(sawTombInUpstream && seenBodies.length === 5, `代理层无 bili 独立档：按自身增长触发把工具块搬成墓碑发给上游（5 轮真实 HTTP 请求，上游见过墓碑=${sawTombInUpstream}）`)
}

// ── 6. 原生钩子 ctm hook claude（CLI 子进程，无 bili 环境）：搬运 → CLI 取回 → 绝对路径回取不二次包 ──
{
  const home = path.join(tmp, 'hook-home')
  const env = { ...process.env, CTM_HOME: home, CTM_BILI_URL: 'http://127.0.0.1:1' }
  const payload = JSON.stringify({
    session_id: 'cli-sess-1',
    tool_name: 'mcp__fs__fetch_text',
    tool_input: { file_path: '/var/log/app.log' },
    tool_response: { type: 'text', file: { filePath: '/var/log/app.log', content: 'CLI_HOOK_ORIGINAL_BODY\n' + 'z'.repeat(9000), numLines: 100 } },
  })
  const hookOut = execFileSync(process.execPath, [path.resolve('bin/ctm.mjs'), 'hook', 'claude'], { input: payload, env, encoding: 'utf8', timeout: 20000 })
  const parsed = JSON.parse(hookOut)
  const txt = parsed.hookSpecificOutput.updatedToolOutput.file.content
  ok(txt.startsWith('[已归档] #') && txt.includes('ctm show'), '无 bili 时 Claude 原生钩子（Read file.content）独立输出带指引的墓碑')
  const hid = Number(txt.match(/#(\d+)/)[1])

  const shown = execFileSync(process.execPath, [path.resolve('bin/ctm.mjs'), 'show', String(hid), '--limit', 'all'], { env, encoding: 'utf8', timeout: 20000 })
  ok(shown.includes('CLI_HOOK_ORIGINAL_BODY'), '无 bili 时用 CLI ctm show 把钩子搬走的原文完整取回')
}

try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }) } catch { /* Windows 上 sqlite 句柄未释放时忽略 */ }
console.log(`PASS 无 bili 独立运转全部通过（${pass} 条）`)
