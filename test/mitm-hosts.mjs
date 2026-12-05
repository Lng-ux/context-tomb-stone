// --mitm-hosts 是「累加」不是「替换」的回归测试（0.3 #1）。
import assert from 'node:assert/strict'
import { DEFAULT_MITM_HOSTS, resolveMitmHosts } from '../lib/mitm.mjs'

const defaults = DEFAULT_MITM_HOSTS.map((h) => h.toLowerCase())

// 1. 不给参数：就是内置名单，原样
assert.deepEqual(resolveMitmHosts(''), defaults)

// 2. 给一个中转站：内置的还在，中转站加在末尾
const added = resolveMitmHosts('api.relay.example')
assert.equal(added.length, defaults.length + 1)
assert.equal(added.at(-1), 'api.relay.example')
assert.ok(added.includes('api.deepseek.com'), '内置的不能被顶掉')

// 3. --mitm-hosts-only：只用用户给的
assert.deepEqual(resolveMitmHosts('api.relay.example', { only: true }), ['api.relay.example'])

// 4. 大小写、空格、空项都要归一
assert.deepEqual(resolveMitmHosts(' API.Relay.Example ,, '), [...defaults, 'api.relay.example'])

// 5. 重复的（内置里已有的）不重复加
assert.equal(resolveMitmHosts('api.deepseek.com').length, defaults.length)

// 6. 空字符串当没给
assert.deepEqual(resolveMitmHosts(undefined), defaults)

console.log('mitm-hosts: 6 assertions ok')
