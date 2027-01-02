// P2.1/P2.2/P2.3：taskType/intent 规则、证据契约与 profile 槽位。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../lib/store.mjs'
import { decideTomb } from '../lib/tomb-core.mjs'
import { extractTaskIntent } from '../lib/salience.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-intent-'))
const prevSource = process.env.CTM_DEFER_FULL_SOURCE
const prevDiff = process.env.CTM_DEFER_FULL_DIFF
// 本专项测卡片槽位与 taskType，源码/diff 默认 defer 闸另由 auto-tomb-fallback.mjs 验收
process.env.CTM_DEFER_FULL_SOURCE = '0'
process.env.CTM_DEFER_FULL_DIFF = '0'
const store = openStore(path.join(tmp, 'ledger.sqlite'))
let passed = 0
const ok = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1) } passed++ }

const codeText = [
  'export function alpha(x) {',
  '  if (x > 1.2) return x',
  '  return 0',
  '}',
  ...Array.from({ length: 80 }, (_, i) => `const pad${i} = ${i} // filler line for size`),
].join('\n')
const d1 = decideTomb(store, {
  sessionId: 'intent-code',
  name: 'ops_inspect_local_file',
  toolInput: { file_path: 'lib/select.mjs' },
  text: codeText,
  minBytes: 100,
  taskText: '读 lib/select.mjs 的函数实现',
})
ok(d1.ok, '代码读取应能当场搬')
ok(d1.full.includes('文件:lib/select.mjs'), '卡片应带 fileHint 文件槽')
ok(d1.full.includes('符号:alpha'), '代码卡应带符号槽')
ok(!d1.full.includes('缺槽'), '证据齐全时不应标缺槽')

const diffText = [
  'diff --git a/lib/a.mjs b/lib/a.mjs',
  '--- a/lib/a.mjs',
  '+++ b/lib/a.mjs',
  '@@ -1,2 +1,2 @@',
  '-const oldValue = 1',
  '+const newValue = 2',
  ...Array.from({ length: 70 }, (_, i) => ` unchanged line ${i} padding padding padding`),
].join('\n')
const d2 = decideTomb(store, {
  sessionId: 'intent-diff',
  name: 'ops_bash',
  toolInput: { command: 'git diff' },
  text: diffText,
  minBytes: 100,
  taskText: 'git diff 看一下改了什么',
})
ok(d2.ok, 'diff 应能当场搬')
ok(d2.full.includes('文件:lib/a.mjs'), 'diff 卡应带文件槽')
ok(d2.full.includes('位置:') && d2.full.includes('改动:'), 'diff 卡应带位置与改动槽')

const d3 = decideTomb(store, {
  sessionId: 'intent-test',
  name: 'ops_bash',
  toolInput: { command: 'npm test' },
  text: [...Array.from({ length: 80 }, (_, i) => `test log line ${i} padding padding`), '1 passed', '0 failed'].join('\n'),
  minBytes: 100,
  taskText: '运行 npm test 看测试是否通过',
})
ok(d3.ok, '测试输出应能当场搬')
ok(d3.full.includes('1 passed') && !d3.full.includes('缺槽:结果'), '测试卡应带结果事实且不标缺槽')

ok(extractTaskIntent('', { pattern: 'foo' }).type === 'generic', '没有任务文本时退化为 generic')
ok(extractTaskIntent('读 lib/select.mjs 的函数实现', {}).type === 'code_read', '读代码任务识别')
ok(extractTaskIntent('git diff 看一下改了什么', {}).profile === 'diff', 'diff 任务 profile')
ok(extractTaskIntent('运行 npm test 看测试是否通过', {}).profile === 'diagnostic', '测试任务 profile')

console.log(`task-intent: ${passed} passed`)
if (prevSource === undefined) delete process.env.CTM_DEFER_FULL_SOURCE
else process.env.CTM_DEFER_FULL_SOURCE = prevSource
if (prevDiff === undefined) delete process.env.CTM_DEFER_FULL_DIFF
else process.env.CTM_DEFER_FULL_DIFF = prevDiff
