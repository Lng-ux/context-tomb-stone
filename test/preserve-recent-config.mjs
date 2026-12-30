// 全局 preserveRecent（CTM_PRESERVE_RECENT）回归：
// 环境变量可改全局保留条数；ctm_compact（tombstoneSession）、pre-step 提醒（pendingChars）与代理层 planSelection 共用同一口径；
// 显式传参优先于环境变量；非法环境变量回默认 6；工具 schema 不带写死的 default 覆盖全局配置。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store.mjs'
import { tombstoneSession, pendingChars, DEFAULTS } from '../lib/session-tomb.mjs'
import { planSelection, resolvePreserveRecent } from '../lib/select.mjs'
import { PARAMS } from '../lib/dsh-plugin.mjs'

let passed = 0
const ok = (cond, msg) => { assert.ok(cond, msg); passed++ }

const prevEnv = process.env.CTM_PRESERVE_RECENT
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-preserve-cfg-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))

function makeSession(nTools, id = 's-pres') {
  const map = new Map()
  map.set(1, { type: 'request/context', seq: 1, time: 1000, data: { contextWindow: 200_000 } })
  for (let i = 0; i < nTools; i++) {
    map.set(i + 2, { type: 'tool/result', seq: i + 2, time: 2000 + i, data: { message: { role: 'user', content: [{ type: 'text', text: `T${i}:` + 'x'.repeat(5000) }] } } })
  }
  let next = nTools + 2
  const surface = { nodes: [...map.keys()] }
  return {
    header: { id },
    surface,
    eventAt: (seq) => map.get(seq),
    append: (type, data, meta) => {
      const seq = next++
      map.set(seq, { type, seq, time: Date.now(), data })
      if (meta?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = meta.surfaceOp
        for (const k of [...map.keys()]) if (k >= startSeq && k <= endSeq) map.delete(k)
        surface.nodes = [...map.keys()].sort((a, b) => a - b)
      }
      return { seq }
    },
  }
}

try {
  delete process.env.CTM_PRESERVE_RECENT
  ok(resolvePreserveRecent({}) === 6 && DEFAULTS.preserveRecent === 6, '不设环境变量默认保留 6')
  ok(!('default' in (PARAMS.properties?.preserveRecent ?? PARAMS.preserveRecent ?? {})) || (PARAMS.properties?.preserveRecent ?? PARAMS.preserveRecent).default === undefined,
    'ctm_compact 的 preserveRecent schema 不写死 default（避免宿主自动填 6 盖掉全局配置）')

  process.env.CTM_PRESERVE_RECENT = '0'
  ok(resolvePreserveRecent({}) === 0, 'CTM_PRESERVE_RECENT=0 生效')
  {
    const s = makeSession(10)
    const p = pendingChars(s, { preserveRecent: undefined, minChars: 512, since: 1, paybackSteps: 1e9 })
    ok(p.movable === 10 * 5003, `提醒 pendingChars 按全局 0 保留计算可搬量（got ${p.movable}）`)
    const r = tombstoneSession(s, { store, opts: { minChars: 512, since: 1, paybackSteps: 1e9 } })
    ok(r.moved === 10, `tombstoneSession 按全局 0 保留搬走全部 10 条（moved=${r.moved}）`)
  }

  process.env.CTM_PRESERVE_RECENT = '20'
  {
    const s = makeSession(25)
    const r = tombstoneSession(s, { store, opts: { minChars: 512, since: 1, paybackSteps: 1e9 } })
    ok(r.moved === 5, `CTM_PRESERVE_RECENT=20 时 25 条只搬最早的 5 条（moved=${r.moved}）`)

    // pre-step 提醒用同一全局配置（不给 opts.preserveRecent）→ 只算 5 条可搬
    const s2 = makeSession(25, 's-pres-remind')
    const p = pendingChars(s2, { minChars: 512, since: 1, paybackSteps: 1e9 })
    ok(p.movable === 5 * 5003, `pendingChars 与 tombstoneSession 保留口径一致（movable=${p.movable}，期望 ${5 * 5003}）`)

    // 显式传参优先于环境变量
    const rExp = tombstoneSession(makeSession(25, 's-pres-exp'), { store, opts: { preserveRecent: 2, minChars: 512, since: 1, paybackSteps: 1e9 } })
    ok(rExp.moved === 23, `显式 preserveRecent=2 优先于环境变量 20（moved=${rExp.moved}）`)
    const expect23 = Array.from({ length: 23 }, (_, i) => Buffer.byteLength(`T${i}:`, 'utf8') + 5000).reduce((a, b) => a + b, 0)
    ok(pendingChars(makeSession(25, 's-pres-exp2'), { preserveRecent: 2, minChars: 512, since: 1, paybackSteps: 1e9 }).movable === expect23,
      'pendingChars 显式 preserveRecent 同样优先')

    // 代理层 planSelection 也吃同一环境变量
    const results = Array.from({ length: 25 }, (_, i) => ({ index: i, bytes: 5000, garbage: false, after: 0 }))
    const plan = planSelection(results, { keepBytes: 1, minBlockBytes: 512, paybackSteps: 0 })
    ok(plan.chosen.length === 5 && plan.chosen.every((c) => c.index < 5), `代理层 planSelection 按全局 20 保留只挑前 5 块（got ${plan.chosen.length}）`)
  }

  for (const bad of ['abc', '-3', '2.5', '', '   ']) {
    process.env.CTM_PRESERVE_RECENT = bad
    ok(resolvePreserveRecent({}) === 6, `非法环境变量 ${JSON.stringify(bad)} 回默认 6`)
  }
} finally {
  if (prevEnv === undefined) delete process.env.CTM_PRESERVE_RECENT
  else process.env.CTM_PRESERVE_RECENT = prevEnv
  store.db?.close?.()
}

console.log(`PASS 全局 preserveRecent 配置回归 ${passed} 条`)
