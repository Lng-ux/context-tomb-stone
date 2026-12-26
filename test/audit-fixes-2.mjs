/**
 * 第二轮审计修复回归：核心/接入层/CLI 的边界问题。
 * 独立临时账本，不碰主账本。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-audit-fix-2-'))
const home = path.join(tmpRoot, 'home')
fs.mkdirSync(home, { recursive: true })
process.env.CTM_HOME = home
process.env.CTM_AUTO = '0'

const { openStore, sha256 } = await import('../lib/store.mjs')
const { writeLedger, applyTombstones } = await import('../lib/transform.mjs')
const { selectProfitableSet } = await import('../lib/select.mjs')
const { hasErrorMarker } = await import('../lib/tomb-core.mjs')
const { defaultDb } = await import('../lib/paths.mjs')
const cliPath = path.resolve('bin/ctm.mjs')

let pass = 0
const ok = (cond, msg) => { if (!cond) throw new Error(msg); pass++; console.log('ok  ' + msg) }

// 1) 报错标记容忍末尾换行/CRLF
ok(hasErrorMarker('output\n[exit code: 1]\n') === true, 'hasErrorMarker：末尾换行时仍识别 [exit code: 1]')
ok(hasErrorMarker('output\r\n[exit code: 1]\r\n') === true, 'hasErrorMarker：CRLF 结尾仍识别报错')
ok(hasErrorMarker('output\n[exit code: 0]\n') === false, 'hasErrorMarker：exit code 0 不误判')

// 2) selectProfitableSet：不能只评估最小前缀，回本组合在更后面也要能找到
{
  const items = Array.from({ length: 20 }, (_, i) => ({ key: i, bytes: 1000 }))
  const r = selectProfitableSet({
    items, keyOf: (x) => x.key, afterOf: () => 24000, need: 5000, forced: false,
    paybackSteps: 8, cacheHitRatio: 0.1, cardBytes: 160, bytesPerToken: 3.37,
  })
  ok(r.picked.length === 17 && r.saved === 17000, 'selectProfitableSet：need 5000 时找到回本的 17 块组合（不提前截断，且超出 need 最少）')
}
{
  const items = [
    { key: 0, bytes: 5000 }, { key: 1, bytes: 3000 }, { key: 2, bytes: 2100 },
  ]
  const r = selectProfitableSet({
    items, keyOf: (x) => x.key, afterOf: () => 0, need: 6000, forced: false,
    paybackSteps: 8, cacheHitRatio: 0.1, cardBytes: 160, bytesPerToken: 3.37,
  })
  ok(r.saved === 7100, 'selectProfitableSet：need 6000 时选 5000+2100=7100，不选超出更多的 8000')
}

// 3) allowNew=false：旧块即使不在本轮计划里也要贴回墓碑，新块不碰
{
  const store = openStore(defaultDb())
  const textA = 'A'.repeat(700)
  const textB = 'B'.repeat(700)
  writeLedger(store, 'sess-transform', 'ops_read', textA, Date.now())
  const body = {
    messages: [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: textA }] }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [{ type: 'text', text: textB }] }] },
    ],
  }
  const r = applyTombstones(body, { store, sessionId: 'sess-transform', opts: { allowNew: false, minBlockBytes: 1, keepBytes: 1, preserveRecent: 0 } })
  const a = body.messages[0].content[0].content[0].text
  const b = body.messages[1].content[0].content[0].text
  ok(r.moved === 1 && a.startsWith('[已归档]') && b === textB, 'applyTombstones：allowNew=false 时旧账本块继续换墓碑，新块保持原文')
  store.db.close()
}

// 4) CLI：--no-hint 不再吃掉位置参数；prune 没有 --yes 不会真删
{
  let cliErr = null
  try {
    execFileSync(process.execPath, [cliPath, 'show', '--no-hint', '123'], { env: { ...process.env, CTM_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    cliErr = err
  }
  ok(cliErr && String(cliErr.stderr || '').includes('没有 #123'), 'CLI：--no-hint 不再吃掉 id（能报出 没有 #123）')
}
{
  const store = openStore(defaultDb())
  const text = 'OLD_FOR_PRUNE_'.repeat(80)
  const r = writeLedger(store, 'sess-prune', 'ops_read', text, 1)
  store.db.prepare('UPDATE ledger SET at = 0 WHERE id = ?').run(r.id)
  store.db.close()
  execFileSync(process.execPath, [cliPath, 'prune'], { env: { ...process.env, CTM_HOME: home }, encoding: 'utf8' })
  let st = openStore(defaultDb()).db.prepare('SELECT state FROM ledger WHERE id = ?').get(r.id).state
  ok(st === 'kept', 'CLI：ctm prune 没带 --yes 不真删')
  execFileSync(process.execPath, [cliPath, 'prune', '--yes'], { env: { ...process.env, CTM_HOME: home }, encoding: 'utf8' })
  const s2 = openStore(defaultDb())
  st = s2.db.prepare('SELECT state FROM ledger WHERE id = ?').get(r.id).state
  ok(st === 'pruned', 'CLI：ctm prune --yes 才会真清')
  s2.db.close()
}

// 5) host ctm_show：取回会更新 last_read（账本里记一笔，不改会话）
{
  const store = openStore(defaultDb())
  const r = writeLedger(store, 'sess-host-show', 'ops_read', 'HOST_SHOW_TEXT_'.repeat(80), Date.now())
  store.db.prepare('UPDATE ledger SET last_read = NULL WHERE id = ?').run(r.id)
  store.db.close()
  const registered = new Map()
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    on() { return () => {} },
    tools: { register(def) { registered.set(def.name, def); return () => {} } },
    get(n) { return n === 'tools' ? ctx.tools : undefined },
  }
  const host = await import('../lib/host.js')
  host.apply(ctx)
  const res = await registered.get('ctm_show').execute({ id: r.id })
  const s = openStore(defaultDb())
  const row = s.db.prepare('SELECT last_read FROM ledger WHERE id = ?').get(r.id)
  ok(res.ok && row.last_read != null, 'host ctm_show：取回后更新 last_read')
  s.db.close()
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch {}
console.log(`PASS 第二轮审计修复回归通过（${pass} 条）`)
