import assert from 'node:assert/strict'
import { extractFacts, tombstoneFor } from '../lib/select.mjs'

let n = 0
const ok = (cond, msg) => { assert.ok(cond, msg); n++ }
const briefOf = (text) => tombstoneFor(7, 'ops_bash', extractFacts(text), 'abcdef1234567890')

// 1 包装器模板废行一律不抄：[cwd:] / [exit code: 0] / [Notice:] / === FILE === 外框
const wrapped = [
  '[cwd: resolvedFrom="D:\\小鱼的办公区"; cwdSource="workingDirectory"]',
  '=== FILE: D:\\a\\b.mjs (Lines 1-5 of 5) ===',
  '[Notice: revision=abc123; bytes=100.]',
  '普通输出第一行没有特殊关键词',
  '端口 18787 正在监听',
  '[exit code: 0]',
].join('\n')
const wFacts = extractFacts(wrapped)
ok(wFacts.every((f) => !f.startsWith('[cwd:') && !f.startsWith('[exit code: 0]') && !f.startsWith('[Notice:') && !f.startsWith('=== FILE')), `包装废行不该进 facts：${wFacts}`)
ok(wFacts.some((f) => f.includes('18787')), '包装里真正的端口事实应保留')

// 2 源码里的 error 变量 / throw new Error 不冒充真报错
const codeSrc = [
  '101 |   if (!row) throw new Error(`没有 #${id}`)',
  '111 |     } catch (error) {',
  '-  const x = error.message',
  '55 |     if (/必须|不要|禁止/.test(s)) return true',
  '37 | export function extractFacts(text, limit = 4) {',
  '[exit code: 0]',
].join('\n')
const cBrief = briefOf(codeSrc)
ok(!cBrief.includes('[exit code: 0]') && !cBrief.includes('catch (error)'), `源码误抄：${cBrief}`)
ok(cBrief.includes('export function extractFacts'), `纯代码应优先抄函数签名：${cBrief}`)

// 3 代码字符串里的 failed / 报错 字样不算报错（log('...failed')、assert 消息）
const codeStr = [
  '112 | log(`auto-tomb-failed · ${error?.message}`)',
  "assert.equal(err.content, undefined, '报错结果不碰')",
  'export function helper(a, b) { return a + b }',
].join('\n')
const csFacts = extractFacts(codeStr)
ok(csFacts[0]?.includes('export function helper'), `函数签名应排在代码字符串之前（没拿报错高分）：${csFacts}`)
const withRealErr = extractFacts(`${codeStr}\nError: real boom in production`)
const logIdx = withRealErr.findIndex((f) => f.startsWith('112 |'))
ok(withRealErr[0]?.includes('Error: real boom') && (logIdx === -1 || logIdx > 0), `真报错必须压过代码字符串：${withRealErr}`)

// 4 真报错优先，且报错原因排在非零退出码与堆栈之前
const nodeErr = [
  'Starting server on 127.0.0.1:3000 ...',
  'TypeError: Cannot read properties of undefined (reading "map")',
  '    at buildRows (D:\\app\\src\\table.mjs:41:18)',
  '    at main (D:\\app\\src\\index.mjs:12:3)',
  '    at boot (D:\\app\\src\\index.mjs:20:1)',
  '',
  '[exit code: 1]',
].join('\n')
const nBrief = briefOf(nodeErr)
ok(nBrief.includes('TypeError: Cannot read properties of undefined'), `应抄到 TypeError：${nBrief}`)
ok(nBrief.includes('at buildRows') && !nBrief.includes('at boot'), `堆栈最多留靠前 2 帧：${nBrief}`)
ok(nBrief.indexOf('TypeError') < nBrief.indexOf('at buildRows'), '报错原因应在堆栈前面')
ok(extractFacts(nodeErr).filter((f) => /^\s*at\s/.test(f)).length === 2, 'extractFacts 堆栈帧限 2 条')

// 5 Python Traceback：要抄 ValueError 那行和出错的 File 行，不能光抄个 Traceback 标题
const pyErr = [
  'Traceback (most recent call last):',
  '  File "E:\\work\\script.py", line 88, in <module>',
  '    run()',
  'ValueError: invalid literal for int() with base 10: "abc"',
  '[exit code: 1]',
].join('\n')
const pBrief = briefOf(pyErr)
ok(pBrief.includes('ValueError: invalid literal') && pBrief.includes('line 88'), `Python 重点缺失：${pBrief}`)

// 6 非零退出码是有效信息（没别的报错文字时入选）；普通散文 not a failure 不算报错
const exitOnly = ['task step one', 'task step two', '[exit code: 3]'].join('\n')
ok(extractFacts(exitOnly).some((f) => f.includes('[exit code: 3]')), '非零退出码应入选')
const prose = ['22 sample(s) settled: Expected cost, not a failure.', 'Web UI: http://127.0.0.1:18787/__bili/'].join('\n')
const prFacts = extractFacts(prose)
ok(!prFacts[0]?.includes('not a failure'), `散文里的 not a failure 不该当报错：${prFacts}`)
ok(prFacts.some((f) => f.includes('127.0.0.1:18787')), 'Web UI 地址应被抄到')

// 7 长报错不劈碎：保留行首、带省略号；整条码点长度不超上限
const longErr = 'Error: ECONNREFUSED connect ECONNREFUSED 10.20.30.40:5432 ' + 'x'.repeat(200)
const lBrief = briefOf(longErr)
ok(lBrief.includes('Error: ECONNREFUSED connect ECONNREFUSED') && lBrief.includes('…'), `长报错截断难看：${lBrief}`)
const cpCount = [...lBrief.split('— ')[1].split(' · sha256:')[0]].length
ok(cpCount <= 120, `卡片关键段码点超长：${cpCount}`)
const emojiTomb = tombstoneFor(8, 't', ['😀'.repeat(90)], 'abcdef123456')
ok(!emojiTomb.includes('\uFFFD'), 'emoji 不应被劈成半个')

// 8 测试通过行里的「失败/failed」是用例名，不算报错；真正失败的断言行算
const tap = ['ok 11 - 正常写入', 'ok 12 - 失败时返回 null 且不崩', 'not ok 13 - 超时后仍应放行', 'npm ERR! code ELIFECYCLE'].join('\n')
const tapBrief = briefOf(tap)
ok(tapBrief.includes('not ok 13') || tapBrief.includes('npm ERR!'), `真失败没抄到：${tapBrief}`)
ok(!extractFacts('ok 12 - 失败时返回 null 且不崩').length, 'ok 通过行不该进报错 facts')

console.log(`card.mjs: ${n} passed`)
