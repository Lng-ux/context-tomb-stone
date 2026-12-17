// bili 状态取数：超时放宽 + 失败沿用上一份好数据（真离线才 off）。
import http from 'node:http'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const srv = http.createServer((req, res) => {
  if (srv.fail) { res.writeHead(500); res.end('no'); return }
  setTimeout(() => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ sessions: [{ id: 's1', live: true, foldCount: 7, contextTokens: 100 }] }))
  }, srv.delay ?? 0)
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))

process.env.CTM_BILI_URL = `http://127.0.0.1:${srv.address().port}`
process.env.CTM_BILI_CACHE_MS = '0'
process.env.CTM_BILI_TIMEOUT_MS = '400'
process.env.CTM_BILI_STALE_MS = '1000'

const mod = await import('../lib/bili-state.mjs')

// 1. 正常
srv.delay = 0
let list = await mod.biliSessions(true)
ok(list?.length === 1 && list[0].id === 's1', '正常取到会话列表')

// 2. 慢但在超时内（原来 1.5s 超时会把它判成 bili 不在）
srv.delay = 250
list = await mod.biliSessions(true)
ok(list?.length === 1, '慢 250ms（超时 400ms）仍取到，不误判 bili 不在')

// 3. 失败沿用上一份好数据
srv.fail = true
list = await mod.biliSessions(true)
ok(list?.length === 1 && mod.biliError() === 'HTTP 500', '失败时沿用上一份好数据（记下错误）')

// 4. 超过沿用窗口才算 off
await new Promise((r) => setTimeout(r, 1100))
list = await mod.biliSessions(true)
ok(list === null, '超过沿用窗口后失败 → null（bili-off）')

// 5. 真超时（没有好数据可沿用）
srv.fail = false
srv.delay = 700
list = await mod.biliSessions(true)
ok(list === null && /abort/i.test(mod.biliError() ?? ''), '超时且无好数据 → null')

srv.closeAllConnections?.()
srv.close()
console.log(`\n全部通过（${pass} 条）`)
