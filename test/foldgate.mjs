/** 折叠感知的「粘性」：新块只在搭车那一轮搬；搬过的块下一轮照旧替换，不能退回原文。 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../lib/store.mjs'
import { applyTombstones } from '../lib/transform.mjs'

let pass = 0
const ok = (cond, label) => {
  if (!cond) throw new Error(`FAIL: ${label}`)
  pass++
  console.log('ok   ' + label)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-foldgate-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
const big = Array.from({ length: 400 }, (_, i) => `line ${i}: padding padding padding padding`).join('\n')
const makeBody = () => ({
  model: 'x',
  messages: [
    { role: 'user', content: 'run it' },
    { role: 'tool', tool_call_id: 'c1', name: 'bash', content: big },
  ],
})
const opts = { minBlockBytes: 512, keepBytes: 4096, preserveRecent: 0 }

// 1. 不许新增：一个字都不动
{
  const body = makeBody()
  const r = applyTombstones(body, { store, sessionId: 's1', opts: { ...opts, allowNew: false } })
  ok(r.moved === 0, 'allowNew:false 时不新增墓碑')
  ok(body.messages[1].content === big, '正文原样，没有墓碑')
}

// 2. 允许：换成墓碑
let tombed
{
  const body = makeBody()
  const r = applyTombstones(body, { store, sessionId: 's1', opts: { ...opts, allowNew: true } })
  tombed = body.messages[1].content
  ok(r.moved === 1 && tombed !== big, 'allowNew:true 时换成墓碑')
}

// 3. 已经搬过的块：下一轮即使不许新增，也要继续替换（否则退回原文 = 又断一次缓存）
{
  const body = makeBody()
  const r = applyTombstones(body, { store, sessionId: 's1', opts: { ...opts, allowNew: false } })
  ok(r.moved === 1, '搬过的块在 allowNew:false 时仍然替换')
  ok(body.messages[1].content === tombed, '墓碑字节和上一轮完全一致（同编号同内容）')
}

console.log(`\n全部通过（${pass} 条）`)
