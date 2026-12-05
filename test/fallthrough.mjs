// MITM 黑名单的过期重试 + 学到的域名（0.3 #3/#4 的回归测试）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  RETRY_MINUTES,
  nextBlockDelay,
  readFallthrough,
  writeFallthrough,
  clearFallthrough,
  forgetFallthrough,
  readLearnedHosts,
  learnHost,
} from '../lib/mitm.mjs'

// 1. 退避：15 / 30 / 60，封顶 60
assert.deepEqual(RETRY_MINUTES, [15, 30, 60])
assert.deepEqual([1, 2, 3, 4, 99].map((t) => nextBlockDelay(t) / 60000), [15, 30, 60, 60, 60])
assert.equal(nextBlockDelay(0) / 60000, 15, 'tries=0 当第一次处理')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ft-'))
const file = path.join(dir, 'mitm-fallthrough.json')

// 2. 旧格式（纯字符串数组）读进来＝已过期，下次失败重新排
fs.writeFileSync(file, JSON.stringify(['old.example.com']))
let map = readFallthrough(file)
assert.deepEqual(map.get('old.example.com'), { until: 0, tries: 1 })

// 3. 新格式往返
const until = Date.now() + 15 * 60000
writeFallthrough(file, new Map([['a.example.com', { until, tries: 2 }]]))
assert.deepEqual(readFallthrough(file).get('a.example.com'), { until, tries: 2 })

// 4. forget 只删一个；clear 全删
forgetFallthrough(file, 'a.example.com')
assert.equal(readFallthrough(file).size, 0)
writeFallthrough(file, new Map([['b.example.com', { until, tries: 1 }]]))
forgetFallthrough(file, null)
assert.equal(fs.existsSync(file), false, '全清应该把文件也删掉')

// 5. clearFallthrough 幂等（文件不存在也不炸）
clearFallthrough(file)

// 6. 学到的域名：去重、排序、持久
const learned = path.join(dir, 'mitm-hosts.json')
assert.deepEqual(readLearnedHosts(learned), [])
learnHost(learned, 'api.relay.example')
learnHost(learned, 'API.Relay.Example')
learnHost(learned, 'z.example')
assert.deepEqual(readLearnedHosts(learned), ['api.relay.example', 'z.example'])

fs.rmSync(dir, { recursive: true, force: true })
console.log('fallthrough: 6 assertions ok')
