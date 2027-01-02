// 当场搬与「按内容判豁免」的读取分工（2026-12-30 主人拍板）：
// 代码/配置/结构体读取结果照常当场换富元信息墓碑（卡片代表得了关键内容）；
// 只有 100% 要逐字通读的连续散文/长说明不当场搬，留给会话层兜底 ctm_compact / tombstoneSession 收。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store.mjs'
import { installAutoTomb } from '../lib/auto-tomb.mjs'
import { tombstoneSession } from '../lib/session-tomb.mjs'
import { DEFAULT_MIN_BYTES, isReadExemptTool, shouldDeferReadToFallback } from '../lib/tomb-core.mjs'
import { isFullReadProse } from '../lib/select.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fallback-'))
process.env.CTM_HOME = path.join(tmp, 'home')
fs.mkdirSync(process.env.CTM_HOME, { recursive: true })
delete process.env.CTM_AUTO
delete process.env.CTM_AUTO_MIN_BYTES
delete process.env.CTM_AUTO_READ_EXEMPT
delete process.env.CTM_AUTO_READ_TOOLS
process.env.CTM_DEFER_FULL_SOURCE = '0'
process.env.CTM_DEFER_FULL_DIFF = '0'

const store = openStore(path.join(tmp, 'test-ledger.sqlite'))
let handler = null
installAutoTomb({ on: (ev, fn) => { if (ev === 'tools/post-execute') handler = fn } }, { store, log: () => {} })
assert.ok(typeof handler === 'function', 'auto-tomb 钩子已注册')
assert.equal(DEFAULT_MIN_BYTES, 4096, '当场阈值保持 4KB 不变')

const textOf = (r) => (r?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
let n = 0
const call = (name, text, args = {}) => handler(
  { name, arguments: args, agent: { session: { header: { id: 'sess-fb' } } } },
  { isError: false, content: [{ type: 'text', text }] },
  async () => ({ kind: 'accept', content: [{ type: 'text', text }] }),
)
let passed = 0
const ok = (cond, msg) => { assert.ok(cond, msg); passed++ }

const codeText = Array.from({ length: 70 }, (_, i) =>
  `export function handler${i}(req, res) { const port = ${8000 + i}; if (req) return res.send(port); return null }`).join('\n')
const proseText = Array.from({ length: 40 }, (_, i) =>
  `第${i + 1}节我们在这一章里讨论这座城市的记忆与时间的流逝方式，因为每一段关于老街的叙述都依赖读者从头到尾慢慢体会其中的语气与情感转折，缺少任何一段铺垫都很难准确理解作者真正想表达的意思。`).join('\n')

ok(!isFullReadProse(codeText) && isFullReadProse(proseText), 'isFullReadProse 区分代码结构与纯散文长文')

// 1. 普通命令输出（ops_bash）>=4KB 第一轮当场换带元信息的墓碑
const bashOut = await call('ops_bash', '测试命令输出\n' + 'pattern match line 1\n'.repeat(260), { command: 'grep -r pattern .' })
ok(textOf(bashOut).startsWith('[已归档] #'), 'ops_bash 大结果第一轮当场换墓碑（不断缓存）')
ok(textOf(bashOut).length < 900, '墓碑本身短，上下文立刻省下来')

// 2. 读取代码：关掉源码 defer 闸后，墓碑元信息够代表关键内容 → 照常当场搬，不再一刀切豁免
const readCodeOut = await call('ops_inspect_local_file', codeText, { path: 'lib/a.mjs' })
ok(textOf(readCodeOut).startsWith('[已归档] #'), '读取代码文件：元信息卡够用，照常当场换墓碑减少上下文')
ok(!textOf(readCodeOut).includes('handler34'), '模型当下看到的是精简墓碑而不是整块代码，细节需要可 ctm_show')

// 3. 读取连续散文长文：卡片摘几句代表不了全文 → 100% 要全读，当场不搬
const readProseOut = await call('read', proseText, { path: 'essay.md' })
ok(textOf(readProseOut) === proseText, '读取纯散文/说明长文：100% 要通读，当场原样给模型读')
ok(shouldDeferReadToFallback('read', proseText) && !shouldDeferReadToFallback('ops_bash', proseText), 'shouldDeferReadToFallback 只对名单内读取工具且散文内容生效')
ok(isReadExemptTool('Read') && isReadExemptTool('read_file') && !isReadExemptTool('ops_bash'), 'isReadExemptTool 大小写不敏感且只匹配名单内工具')

// 4. 非名单命令哪怕输出是散文也照常当场搬；bash 的 cat（2026-12-30 主人拍板纳入）按读文件逻辑判长散文
const bashLsProse = await call('ops_bash', proseText, { command: 'ls -la' })
ok(textOf(bashLsProse).startsWith('[已归档] #'), 'ops_bash ls 等名单外命令输出散文仍照常当场搬')
const bashCatProse = await call('ops_bash', proseText, { command: 'cat essay.md' })
ok(textOf(bashCatProse) === proseText, 'ops_bash cat 读长散文留原文不抽卡（主人 2026-12-30 口径）')
const bashCatJson = await call('ops_bash', codeText, { command: 'cat config.json' })
ok(textOf(bashCatJson).startsWith('[已归档] #'), 'ops_bash cat 读非散文代码/JSON 仍照常当场搬成卡')

// 5. 被放过的散文原文进入会话 surface，模型读后退出保留区，由会话层兜底收走
{
  const events = []
  const bigProse = proseText
  for (let i = 0; i < 10; i++) {
    const text = i === 0 ? bigProse : `后面工具结果第 ${i} 条 ${'x'.repeat(1200)}`
    events.push({ type: 'tool/result', time: 1000 + i, data: { message: { role: 'user', content: [{ type: 'text', text }], ...(i === 0 ? { toolCallId: 'call_read_1' } : {}) } } })
  }
  const map = new Map(events.map((e, i) => [i + 1, { ...e, seq: i + 1 }]))
  let nextSeq = events.length + 1
  const session = {
    header: { id: 'sess-fb-tomb' },
    surface: { nodes: [...map.keys()] },
    eventAt: (seq) => map.get(seq),
    append: (type, data, meta) => {
      const seq = nextSeq++
      map.set(seq, { type, seq, data, time: Date.now() })
      if (meta?.surfaceOp?.op === 'replace') {
        const { startSeq, endSeq } = meta.surfaceOp
        for (const k of [...map.keys()]) if (k >= startSeq && k <= endSeq && k !== seq) map.delete(k)
        session.surface.nodes = [...map.keys()].sort((a, b) => a - b)
      }
      return { seq }
    },
  }
  const r = tombstoneSession(session, { store, opts: { preserveRecent: 4, minChars: 512, keepBytes: 8192 } })
  ok(r.moved >= 1 && r.entries.some((e) => e.originalSeq === 1), '被放过的散文原文退出保留区后被会话层兜底搬走')
  const entry = r.entries.find((e) => e.originalSeq === 1)
  ok(entry && entry.id > 0, '兜底搬走同样入账本给编号墓碑')
}

// 6. 读取工具报错结果即使像散文也绝不搬
const errRes = await handler(
  { name: 'ops_inspect_local_file', arguments: { path: '/none' }, agent: { session: { header: { id: 'sess-fb' } } } },
  { isError: true, content: [{ type: 'text', text: 'file not found\n'.repeat(600) }] },
  async () => ({ kind: 'accept', content: [{ type: 'text', text: 'file not found\n'.repeat(600) }] }),
)
ok(!textOf(errRes).startsWith('[已归档]'), '读取工具报错结果保持原文不搬')

// 7. 开关：=0 全不豁免；=all 一刀切豁免名单内读取工具；CTM_AUTO_READ_TOOLS 自定义名单
process.env.CTM_AUTO_READ_EXEMPT = '0'
const allMove = await call('read', proseText, { path: 'essay.md' })
ok(textOf(allMove).startsWith('[已归档] #'), 'CTM_AUTO_READ_EXEMPT=0 时散文也当场搬')

process.env.CTM_AUTO_READ_EXEMPT = 'all'
const forceAll = await call('ops_inspect_local_file', codeText, { path: 'lib/a.mjs' })
ok(textOf(forceAll) === codeText, 'CTM_AUTO_READ_EXEMPT=all 时读取代码也全部当场豁免')

delete process.env.CTM_AUTO_READ_EXEMPT
process.env.CTM_AUTO_READ_TOOLS = 'my_reader'
const customProse = await call('my_reader', proseText, {})
const nonListedCode = await call('ops_inspect_local_file', codeText, { path: 'lib/a.mjs' })
ok(textOf(customProse) === proseText && textOf(nonListedCode).startsWith('[已归档] #'), 'CTM_AUTO_READ_TOOLS 自定义名单生效')
delete process.env.CTM_AUTO_READ_TOOLS

// 8. 机制层闸：完整源码/完整 diff 默认不当场搬；=0 可各自关掉
delete process.env.CTM_DEFER_FULL_SOURCE
delete process.env.CTM_DEFER_FULL_DIFF
const deferredCode = await call('ops_inspect_local_file', codeText, { path: 'lib/a.mjs' })
ok(textOf(deferredCode) === codeText, '默认完整源码留给模型直接读')
process.env.CTM_DEFER_FULL_SOURCE = '0'
const movedCode = await call('ops_inspect_local_file', codeText, { path: 'lib/a.mjs' })
ok(textOf(movedCode).startsWith('[已归档] #'), 'CTM_DEFER_FULL_SOURCE=0 时完整源码恢复当场搬')
delete process.env.CTM_DEFER_FULL_SOURCE

const diffText = [
  'diff --git a/lib/a.mjs b/lib/a.mjs',
  '--- a/lib/a.mjs',
  '+++ b/lib/a.mjs',
  '@@ -1,120 +1,120 @@',
  ...Array.from({ length: 120 }, (_, i) => `-const old${i} = ${i}`),
  ...Array.from({ length: 120 }, (_, i) => `+const new${i} = ${i + 1}`),
].join('\n')
const deferredDiff = await call('ops_bash', diffText, { command: 'git diff' })
ok(textOf(deferredDiff) === diffText, '默认完整 diff 留给模型直接读')
process.env.CTM_DEFER_FULL_DIFF = '0'
const movedDiff = await call('ops_bash', diffText, { command: 'git diff' })
ok(textOf(movedDiff).startsWith('[已归档] #'), 'CTM_DEFER_FULL_DIFF=0 时完整 diff 恢复当场搬')
delete process.env.CTM_DEFER_FULL_DIFF

store.db?.close?.()
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }) } catch { /* ignore */ }
console.log(`PASS 当场搬与读取兜底分工 ${passed} 条`)
