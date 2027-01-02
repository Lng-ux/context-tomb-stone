// 墓碑关键元信息契约（2026-12-30）：当场搬一贴定终身（缓存不断），卡片本身就要带够关键元信息，
// 让模型多数情况下不用回取原文也能知道「命中有哪些、哪条测试挂了、改了哪几个文件什么行、这段代码有哪些符号」。
import assert from 'node:assert/strict'
import { extractFacts, tombstoneFor, DEFAULTS } from '../lib/select.mjs'
import { writeLedger } from '../lib/transform.mjs'
import { openStore, decompress } from '../lib/store.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let n = 0
const ok = (cond, msg) => { assert.ok(cond, msg); n++ }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cardmeta-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const make = (text, tool = 'ops_bash', fileHint = '') => {
  const { id, tomb } = writeLedger(store, 'card-meta-sess', tool, text, Date.now(), { harness: 'test', fileHint })
  return { id, tomb }
}

// 1. grep 命中列表：除了总命中数，还要均匀采样到前、中、后不同位置的命中行
const grepText = [
  'src/first.mjs:10:alpha pattern',
  'src/second.mjs:20:beta pattern',
  ...Array.from({ length: 40 }, (_, i) => `src/mid${i}.mjs:${100 + i}:pattern #${i}`),
  'src/late.mjs:500:omega pattern',
  'src/last.mjs:600:final pattern',
  '共命中 44 处',
].join('\n')
const g = make(grepText)
ok(g.tomb.startsWith(`[已归档] #${g.id} ops_bash — `), `保留墓碑基本格式：${g.tomb}`)
ok(g.tomb.includes('共命中 44 处'), '尾行总命中数在卡片上')
ok(g.tomb.includes('mid20.mjs:120') || g.tomb.includes('mid19.mjs:119') || /mid\d+\.mjs:/.test(g.tomb), `有中段命中采样：${g.tomb}`)
ok(g.tomb.includes('sha256:'), '保留 sha256 指纹')

// 2. 测试失败：TAP not ok 与 npm ERR! 都要抄到卡片上
const failText = ['ok 1 - 正常写入', ...Array.from({ length: 20 }, (_, i) => `ok ${i + 2} - 用例${i}`), 'not ok 13 - 超时后仍应放行', 'npm ERR! code ELIFECYCLE'].join('\n')
const f = make(failText)
ok(f.tomb.includes('not ok 13') && f.tomb.includes('npm ERR!'), `失败断言行和 npm 错误都在墓碑上：${f.tomb}`)

// 3. diff：文件清单、改动统计、函数上下文、关键增删行都在墓碑上，且不拿 diff 框架行当唯一信息
const diffText = [
  'diff --git a/lib/server.mjs b/lib/server.mjs',
  '--- a/lib/server.mjs',
  '+++ b/lib/server.mjs',
  '@@ -20,6 +20,8 @@ export function startServer() {',
  '-  const port = 3000',
  '+  const port = 18789',
  ...Array.from({ length: 200 }, () => ' unchanged context'),
  'diff --git a/test/server.mjs b/test/server.mjs',
  ' 2 files changed, 8 insertions(+), 4 deletions(-)',
].join('\n')
const d = make(diffText)
ok(d.tomb.includes('lib/server.mjs') && d.tomb.includes('test/server.mjs'), `改动文件清单齐全：${d.tomb}`)
ok(d.tomb.includes('2 files changed'), `改动统计在卡片上：${d.tomb}`)
ok(d.tomb.includes('startServer') || d.tomb.includes('18789'), `函数上下文或关键改动行在卡片上：${d.tomb}`)

// 4. 代码块：符号索引 + 文件 hint 一起保留，便于判断是不是要找的那段
const codeText = [
  'export function resolvePort(env) { return Number(env.PORT || 18789) }',
  'export async function loadConfig(dir) { return read(dir) }',
  'class ConfigError extends Error {}',
  ...Array.from({ length: 120 }, (_, i) => `  const local${i} = ${i}`),
  '// EOF',
].join('\n')
const c = make(codeText, 'ops_inspect_local_file', 'D:/app/config.mjs')
ok(c.tomb.includes('符号:') && c.tomb.includes('resolvePort') && c.tomb.includes('loadConfig'), `代码符号清单在墓碑上：${c.tomb}`)
ok(c.tomb.includes('D:/app/config.mjs'), '文件路径 hint 保留在墓碑上')

// 5. 卡片比原文省得多（至少省一半以上），同时账本取回原文一字不差
for (const [raw, card] of [[grepText, g], [failText, f], [diffText, d], [codeText, c]]) {
  ok(Buffer.byteLength(card.tomb, 'utf8') < Buffer.byteLength(raw, 'utf8') * 0.6, `卡片体积显著小于原文（${Buffer.byteLength(card.tomb)} vs ${Buffer.byteLength(raw)}）`)
}
// 直接按 hash 从 blobs 表读回解压，验证原文一字不差
const led = store.db.prepare('SELECT blob_hash AS hash FROM ledger WHERE blob_hash IS NOT NULL ORDER BY id DESC LIMIT 4').all()
const found = led.some((r) => {
  const b = store.db.prepare('SELECT bytes FROM blobs WHERE hash = ?').get(r.hash)
  return b && decompress(b.bytes) === codeText
})
ok(found, '元信息增强不影响账本原文完整取回')

// 6. 卡片成本估算已按真实卡片大小校准，不再用 320B 的低估值
ok(DEFAULTS.cardBytes >= 700, `cardBytes 按真实卡片校准（当前 ${DEFAULTS.cardBytes}）`)

// 7. query 从 writeLedger 传到墓碑：diff 里命中查询词的改动行优先保留
const queryDiff = [
  'diff --git a/lib/q.mjs b/lib/q.mjs',
  '--- a/lib/q.mjs',
  '+++ b/lib/q.mjs',
  '@@ -1,4 +1,4 @@',
  '-const alpha = 1',
  '+const alpha = 2',
  '-const beta = 3',
  '+const beta = 4',
].join('\n')
const q = tombstoneFor(99, 'ops_bash', extractFacts(queryDiff, 8, { query: ['alpha'] }), 'deadbeef', '', queryDiff, { query: ['alpha'] })
ok(q.includes('alpha'), `查询词对应的 diff 改动行保留在卡上：${q}`)

// 8. 负结果锚点：无测试 / 0 命中必须显式留一行
const neg = make('No tests found\n0 matches\n')
ok(neg.tomb.includes('No tests found') || neg.tomb.includes('0 matches'), `负结果显式保留：${neg.tomb}`)

// 9. 硬事实保护：expected/actual 两侧数字都不能被截掉
const hard = make('AssertionError: expected 18789 but received 3000\n    at test/port.mjs:7:9\n')
ok(hard.tomb.includes('18789') && hard.tomb.includes('3000'), `断言两侧数字都保留：${hard.tomb}`)

// 10. 正面覆盖回执（只列槽位，不承诺可答）
ok(d.tomb.includes('覆盖:') || g.tomb.includes('覆盖:'), `卡片带正面覆盖回执：${d.tomb}`)

// 11. 回执可关，且关掉后不再出现「覆盖/缺槽」元信息
const off = tombstoneFor(99, 'ops_bash', extractFacts(queryDiff, 8, { query: ['alpha'] }), 'deadbeef', '', queryDiff, { query: ['alpha'], cardReceipt: false })
ok(!/覆盖:|缺槽:/.test(off), `cardReceipt:false 关掉回执：${off}`)

console.log(`PASS 墓碑关键元信息卡片 ${n} 条`)
