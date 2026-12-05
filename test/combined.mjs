// 合并根（本机根 + 系统根）的回归测试（0.3 #6）。
// 只在真 Windows + 能跑 powershell 时有意义；其它环境跳过，不假绿。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadOrCreateCA, buildCombinedBundle } from '../lib/ca.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-comb-'))
const ca = loadOrCreateCA(dir)
const out = path.join(dir, 'combined-ca.pem')

const r = buildCombinedBundle(ca, out)
if (!r.ok) {
  console.log(`合并根：跳过（${r.reason}）——这个平台没有系统根导出，属预期`)
  fs.rmSync(dir, { recursive: true, force: true })
  process.exit(0)
}

// 1. 文件里有我们的根
const text = fs.readFileSync(out, 'utf8')
assert.ok(text.includes(ca.certPem.trim()), '本机根必须在里面')

// 2. 至少还有一张系统根（否则「合并」名不副实）
const count = (text.match(/BEGIN CERTIFICATE/g) || []).length
assert.ok(count >= 2, `期望 ≥2 张证书，实际 ${count}`)
assert.ok(r.systemRoots >= 1)

// 3. 缓存：第二次不再重新导出，但路径对
const again = buildCombinedBundle(ca, out)
assert.equal(again.cached, true)
assert.equal(again.path, out)

// 4. refresh 会重新导出（不是直接信缓存）
const refreshed = buildCombinedBundle(ca, out, { refresh: true })
assert.equal(refreshed.cached, undefined)
assert.ok(fs.statSync(out).size > 1024)

fs.rmSync(dir, { recursive: true, force: true })
console.log(`combined: ok（含 ${count - 1} 张系统根）`)
