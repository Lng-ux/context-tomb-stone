/**
 * 当场换墓碑：在工具结果刚执行完、还没进下一轮请求之前，就把够大的工具结果换成墓碑。
 * 参考 context-mode 的 PostToolUse 思路——零模型决策、不漏搬，原文进本地账本可回取。
 * 关闭：CTM_AUTO=0；最小字节：CTM_AUTO_MIN_BYTES（默认 4096）。
 * 分工：当场阈值与当场替换保持不动（首轮即墓碑、不断缓存前缀）；唯独「100% 当场要看内容」的纯读文件工具（
 * isReadExemptTool）不在这里抽走，留给会话层兜底 ctm_compact 按保留区与折叠便车收，避免模型读啥都得先回取。
 * 判定规则与各客户端原生钩子共用 lib/tomb-core.mjs（一套口径，不会两边走样）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { openStore } from './store.mjs'
import { defaultDb } from './paths.mjs'
import {
  decideTomb,
  resolveMinBytes,
  commandTextOf,
  isRetrieveCall,
  isRetrieveOutput,
  alreadyInLedger,
  replaceTextBlocksWithTomb,
} from './tomb-core.mjs'

export { commandTextOf, isRetrieveCall, isRetrieveOutput, alreadyInLedger }

const LOG = path.join(process.env.LOCALAPPDATA ?? process.env.HOME ?? '.', 'context-tomb-stone', 'ctm-inprocess.log')

function log(line) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true })
    fs.appendFileSync(LOG, `${new Date().toISOString()} info ${line}\n`, 'utf8')
  } catch {}
}

function textOf(blocks) {
  let out = ''
  for (const b of blocks ?? []) {
    if (b && b.type === 'text' && typeof b.text === 'string') out += b.text
  }
  return out
}

/** 取当前会话最近一条用户请求 + 最近一条助手文字，供 taskType/intent 规则识别；拿不到就返回空串。 */
function taskTextOf(exec) {
  try {
    const s = exec?.agent?.session
    const lists = [s?.messages, s?.history, exec?.agent?.messages, exec?.messages]
    for (const list of lists) {
      if (!Array.isArray(list) || !list.length) continue
      let user = ''
      let assistant = ''
      for (const m of list.slice(-12)) {
        const role = String(m?.role ?? m?.type ?? '').toLowerCase()
        const body = typeof m?.content === 'string' ? m.content : textOf(m?.content)
        if (!body) continue
        if (role === 'user') user = body
        else if (role === 'assistant') assistant = body
      }
      const combined = [user, assistant].filter(Boolean).join('\n')
      if (combined) return combined.slice(0, 4000)
    }
  } catch {}
  return ''
}

/** 是不是 PTC（run_code）派生出来的子工具调用：它的结果要交给外层代码处理，不能换成墓碑。 */
export function isPtcSubcall(exec) {
  if (!exec || typeof exec !== 'object') return false
  // DSH 官方 spill-policy 判据：exec.parent 非 undefined 即 PTC 派生出来的子工具调用。
  // 子调用结果不进模型历史（只供外层代码消费并写进重建日志），搬它既省不了模型 token，又会污染重建日志。
  if (exec.parent !== undefined && exec.parent !== null) return true
  if (exec.subCallId !== undefined && exec.subCallId !== null && exec.subCallId !== '') return true
  if (exec.rootCallId != null && exec.callId != null && String(exec.rootCallId) !== String(exec.callId)) return true
  return false
}

export function installAutoTomb(ctx) {
  if (process.env.CTM_AUTO === '0') return
  if (typeof ctx?.on !== 'function') return
  const minBytes = resolveMinBytes()
  let store = null
  const getStore = () => {
    if (!store) store = openStore(defaultDb())
    return store
  }
  log(`auto-tomb · pid=${process.pid} · installed · min=${minBytes}B`)
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'accept') return decision
      if (result?.isError) return decision
      // 带 value 的 accept 不能同时带 content（契约上互斥），这种轮次不动
      if (decision.value !== undefined && decision.content === undefined) return decision
      const name = String(exec?.name ?? '')
      if (!name) return decision
      // PTC（run_code）里的子调用结果是给外层脚本代码读的，换成墓碑会让代码拿到 [已归档] 串而算错；
      // 顶层工具结果才轮到当场搬。DSH 里子调用的 rootCallId 指向外层调用、与自身 callId 不同。
      if (isPtcSubcall(exec)) return decision
      const content = decision.content ?? result?.content
      if (!Array.isArray(content)) return decision
      const text = textOf(content)
      if (!text) return decision
      const d = decideTomb(getStore(), {
        sessionId: String(exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? exec?.agent?.id ?? 'dsh'),
        name,
        toolInput: exec?.arguments,
        text,
        isError: Boolean(result?.isError),
        minBytes,
        harness: 'dsh',
        hintMode: 'dsh',
        taskText: taskTextOf(exec),
      })
      if (!d.ok) {
        if (d.reason === 'retrieve-call' || d.reason === 'retrieve-output' || d.reason === 'read-fulltext-fallback' || d.reason === 'read-tool-fallback' || d.reason === 'already-in-ledger') {
          log(`auto-tomb-skip · reason=${d.reason} · tool=${name} · ${d.bytes}B`)
        }
        return decision
      }
      // 原位替换文本块：非文本块（图片/附件）保持原来的位置与相邻关系，所有文字合并放在第一个文本块位置。
      const tombText = d.full || d.tomb
      const newContent = replaceTextBlocksWithTomb(content, tombText)
      log(`auto-tomb · pid=${process.pid} · tool=${name} · id=#${d.id} · ${d.bytes}B → ${Buffer.byteLength(d.tomb, 'utf8')}B`)
      return { ...decision, content: newContent }
    } catch (error) {
      log(`auto-tomb-failed · ${error?.message ?? error}`)
      return decision
    }
  })
}
