// 2026-12-30 审视回归：墓碑字节不占预算、报错不推高提醒增长、提醒最低可搬量与防催同一批、
// force: true 真强搬、ctm_compact 在 ctx.tools 未就绪时有界重试注册。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store.mjs'
import { tombstoneSession, pendingChars } from '../lib/session-tomb.mjs'
import { makeState, observe, decide } from '../lib/remind.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-audit3-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
let passed = 0
const ok = (cond, msg) => { assert.ok(cond, msg); passed++ }

const ctxWin = (tokens) => ({ type: 'request/context', data: { contextWindow: tokens } })
const toolEv = (text, extra = {}, time = 1000) => ({
  type: 'tool/result',
  time,
  data: { message: { role: 'user', content: [{ type: 'text', text }], ...extra } },
})

function makeSession(events, id = 's-audit3') {
  const map = new Map(events.map((e, i) => [i + 1, { ...e, seq: i + 1 }]))
  let next = events.length + 1
  const appended = []
  const surface = { get nodes() { return [...map.keys()].sort((a, b) => a - b) } }
  return {
    header: { id },
    surface,
    eventAt: (seq) => map.get(seq),
    append: (type, data, meta) => {
      const seq = next++
      if (meta?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = meta.surfaceOp
        for (const k of [...map.keys()]) if (k >= startSeq && k <= endSeq) map.delete(k)
      }
      map.set(seq, { type, seq, time: Date.now(), data })
      appended.push({ seq, meta })
      return { seq }
    },
    appended,
  }
}

// 1. 墓碑卡片与报错不混入 total，也不造假的预算缺口
{
  const events = [ctxWin(200_000)]
  for (let i = 0; i < 10; i++) events.push(toolEv('a'.repeat(4000), {}, 2000 + i))
  for (let i = 0; i < 30; i++) events.push(toolEv(`[已归档] #${i} ops_bash — 假墓碑卡片`, {}, 3000 + i))
  for (let i = 0; i < 3; i++) events.push(toolEv('E'.repeat(8000) + '\n[exit code: 1]', { isError: true }, 4000 + i))
  const s = makeSession(events)
  const p = pendingChars(s, { preserveRecent: 0, minChars: 512 })
  ok(p.total === 10 * 4000 + 3 * Buffer.byteLength('E'.repeat(8000) + '\n[exit code: 1]'), `total 不含墓碑卡片字节（got ${p.total}）`)
  ok(p.live === 10 * 4000, `live 只算非墓碑非报错正文（got ${p.live}）`)

  // 非墓碑正文只有 4 万字节 < 窗口预算（200k*3.37*8%≈53.9KB），即便加墓碑/报错超过预算也不该误搬
  const small = [ctxWin(200_000)]
  for (let i = 0; i < 10; i++) small.push(toolEv('b'.repeat(4000), {}, 5000 + i))
  for (let i = 0; i < 40; i++) small.push(toolEv(`[已归档] #${i} 墓碑正文很长`.repeat(5), {}, 6000 + i))
  const s2 = makeSession(small, 's-budget')
  const r = tombstoneSession(s2, { store, opts: { preserveRecent: 0, minChars: 512 } })
  ok(r.moved === 0 && r.reason === 'budget', '墓碑卡片堆叠不触发假预算缺口')
}

// 2. observe 用 live 算增长：报错块突增不推高提醒 acc
{
  const st = makeState(10_000)
  observe(st, { total: 200_000, live: 15_000 })
  ok(st.acc === 5_000, `报错块不推高提醒增长（acc=${st.acc}）`)
}

// 3. 普通提醒最低回本可搬量门槛（默认一档 growthBytes）
{
  const now = Date.now()
  const base = { state: { lastTotal: 0, acc: 200_000 }, last: undefined, step: 100, turn: 5, now, gateAllows: true, opts: {} }
  const small = decide({ ...base, sample: { total: 300_000, live: 300_000, movable: 300_000, gainable: 10_000, windowTokens: 1_000_000 } })
  ok(!small.fire, 'gainable 只有 10KB（不足一档）不开口')
  const big = decide({ ...base, sample: { total: 300_000, live: 300_000, movable: 300_000, gainable: 80_000, windowTokens: 1_000_000 } })
  ok(big.fire, 'gainable 80KB（够一档）正常开口')
}

// 4. 上次提醒那批还没搬走（没新增够一档）不反复催
{
  const now = Date.now()
  const last = { step: 10, turn: 1, at: now - 30 * 60 * 1000, canMove: 80_000 }
  const state = { lastTotal: 0, acc: 200_000 }
  const stuck = decide({ sample: { total: 300_000, live: 300_000, movable: 300_000, gainable: 95_000, windowTokens: 1_000_000 }, state, last, step: 200, turn: 9, now, gateAllows: true, opts: {} })
  ok(!stuck.fire && stuck.noProgress === true, '上次催的还没搬走时不重复催同一批')
  const more = decide({ sample: { total: 360_000, live: 360_000, movable: 360_000, gainable: 150_000, windowTokens: 1_000_000 }, state, last, step: 200, turn: 9, now, gateAllows: true, opts: {} })
  ok(more.fire, '又新增够一档回本可搬量后正常开口')
}

// 5. force: true 真的强搬（越过回本步数与 maxAfterBytes，但保留区/报错仍不动）
{
  const events = [ctxWin(10_000_000)]
  for (let i = 0; i < 8; i++) events.push(toolEv('z'.repeat(10_000), {}, 10_000 + i))
  events.push(toolEv('bad'.repeat(4000) + '\n[exit code: 2]', { isError: true }, 20_000))
  events.push(toolEv('最近保留1', {}, 20_001))
  events.push(toolEv('最近保留2', {}, 20_002))
  // 塞一条 2MB 正文消息在后面，让断点后 after 超过 maxAfterBytes(1MB)、回本步数远超 8
  events.push({ type: 'user/message', time: 21_000, data: { message: { content: [{ type: 'text', text: 'M'.repeat(2_200_000) }] } } })
  const s = makeSession(events, 's-force')
  const rNormal = tombstoneSession(s, { store, opts: { since: 1, preserveRecent: 2, minChars: 512, maxAfterBytes: 1_048_576 } })
  ok(rNormal.moved === 0, `强搬前普通模式被回本/断点距离拦住（moved=${rNormal.moved}）`)

  const sF = makeSession(events, 's-force-real')
  const rForce = tombstoneSession(sF, { store, opts: { force: true, preserveRecent: 2, minChars: 512 } })
  ok(rForce.moved === 8, `force: true 搬走 8 条旧可搬块（moved=${rForce.moved}）`)
  const texts = [...sF.surface.nodes].map((seq) => sF.eventAt(seq)).filter((e) => e?.type === 'tool/result').map((e) => e.data.message.content[0].text)
  ok(texts.some((t) => t.includes('[exit code: 2]')) && texts.includes('最近保留1') && texts.includes('最近保留2'), 'force 仍保护报错结果与最近保留区')
}

// 6. ctx.tools 未就绪时 ctm_compact 有界重试注册（第一次同步失败也不抛）
{
  const prevHome = process.env.CTM_HOME
  process.env.CTM_HOME = path.join(tmp, 'home-retry')
  fs.mkdirSync(process.env.CTM_HOME, { recursive: true })
  const { apply } = await import('../lib/dsh-plugin.mjs')
  const ctx = { logger: { warn() {}, info() {} } }
  apply(ctx) // 此刻没有 ctx.tools，不能抛错
  ok(true, 'ctx.tools 缺失时 apply 不抛异常')
  const registered = []
  await new Promise((r) => setTimeout(r, 150))
  ctx.tools = { register(def) { registered.push(def); return () => {} } }
  await new Promise((r) => setTimeout(r, 1300))
  ok(registered.some((t) => t?.name === 'ctm_compact'), `ctx.tools 稍后就绪后 ctm_compact 注册成功（got ${registered.map((t) => t?.name).join(',')}）`)
  ok(globalThis.__ctmInproc?.mode === 'session', '注册成功后写入 __ctmInproc 标记')
  if (prevHome === undefined) delete process.env.CTM_HOME
  else process.env.CTM_HOME = prevHome
}

store.db?.close?.()
console.log(`PASS 审视第三轮回归 ${passed} 条`)
