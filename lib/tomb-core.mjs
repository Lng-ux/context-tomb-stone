/**
 * 当场搬墓碑的共用判定核心：DSH 钩子（tools/post-execute）和各客户端原生钩子（hooks.mjs）都走这里，
 * 保证「多大才搬、纯读文件与网页正文抓取的长文留给会话层兜底、报错不搬、回取原文绝不二次包、墓碑长什么样」永远一套口径，不会改了一边忘了另一边。
 */
import { writeLedger } from './transform.mjs'
import { sha256 } from './store.mjs'
import { isFullReadProse, withRetrieveHint } from './select.mjs'
import { extractToolQuery } from './salience.mjs'

export const DEFAULT_MIN_BYTES = 4096

// 读取工具名单与「按内容判豁免」规则（2026-12-30 主人拍板）：
// 不因工具名叫「读取」就一刀切不搬——先看墓碑卡元信息能不能代表这条结果：
// - 代码/配置/表格/日志/搜索结果（结构清楚）：墓碑卡的符号清单+关键行足够用，照常当场搬成墓碑，省 95% 以上上下文；
// - 真正 100% 要逐字通读的连续散文/长说明（isFullReadProse）：卡片几句摘要代表不了全文，当场不抢，原文留给模型直接读，
//   之后由会话层兜底 ctm_compact 按保留区/折叠便车收走。
// CTM_AUTO_READ_TOOLS（逗号分隔工具名，全小写匹配）自定义名单；CTM_AUTO_READ_EXEMPT=0 完全不豁免（所有工具照常当场搬），
// CTM_AUTO_READ_EXEMPT=all 一刀切豁免名单内全部读取工具。
// 纯读文件 + 抓网页正文工具（web_fetch / WebFetch / MCP fetch）：抓文章正文也要第一眼看到原文，长文散文同样留给兜底
export const DEFAULT_READ_EXEMPT_TOOLS = ['read', 'read_file', 'readfile', 'ops_inspect_local_file', 'read_text_file', 'web_fetch', 'webfetch', 'fetch', 'mcp__fetch__fetch', 'web_search', 'bili_subtitle']

export function isReadExemptTool(name) {
  if (process.env.CTM_AUTO_READ_EXEMPT === '0') return false
  const raw = process.env.CTM_AUTO_READ_TOOLS
  const list = raw !== undefined
    ? String(raw).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_READ_EXEMPT_TOOLS
  return list.includes(String(name ?? '').toLowerCase())
}

/** 命令行里的网页正文抓取（bash 执行 curl/wget 抓文章）：与 web_fetch 同理，正文需第一眼通读，留给兜底。 */
export function isWebFetchCommand(name, toolInput) {
  if (process.env.CTM_AUTO_WEB_DEFER === '0') return false
  const n = String(name ?? '').toLowerCase()
  if (!['bash', 'shell', 'sh', 'ops_bash', 'execute', 'run_command', 'terminal'].includes(n)) return false
  const cmd = commandTextOf({ arguments: toolInput }).trim()
  return /^(?:sudo\s+)?(?:curl|wget)\s+/i.test(cmd)
}

/** 命令行里的本地读文件（bash 执行 cat 看长文）：与 read 同理按内容判长散文，归 CTM_AUTO_READ_EXEMPT 管。 */
export function isShellCatCommand(name, toolInput) {
  if (process.env.CTM_AUTO_READ_EXEMPT === '0') return false
  const n = String(name ?? '').toLowerCase()
  if (!['bash', 'shell', 'sh', 'ops_bash', 'execute', 'run_command', 'terminal'].includes(n)) return false
  const cmd = commandTextOf({ arguments: toolInput }).trim()
  return /^(?:sudo\s+)?cat\s+/i.test(cmd)
}

export function shouldDeferReadToFallback(name, text, toolInput) {
  if (isWebFetchCommand(name, toolInput)) return isFullReadProse(text)
  if (isShellCatCommand(name, toolInput)) return process.env.CTM_AUTO_READ_EXEMPT === 'all' ? true : isFullReadProse(text)
  if (!isReadExemptTool(name)) return false
  if (process.env.CTM_AUTO_READ_EXEMPT === 'all') return true
  return isFullReadProse(text)
}

/** 命令里调了 ctm 的 show 子命令（支持 ctm / ctm.mjs / npx 路径 / python 列表参数等写法）。 */
const RETRIEVE_CMD_RE = /(?:^|[\s"'`=;|&([\\/])(?:ctm|context-tomb-stone)(?:\.(?:cmd|mjs|exe))?(?:["'\]),\s]+|--[a-z-]+(?:\s+(?!--)[^\s;&|]+)?["'\]),\s]*)+show(?:\s|$|["'\])])/i

/** 从工具参数里取出命令文本（各 harness 参数名不一）。 */
export function commandTextOf(exec) {
  const args = exec?.arguments
  if (typeof args === 'string') return args
  if (!args || typeof args !== 'object') return ''
  return ['command', 'cmd', 'script', 'code'].map((k) => (typeof args[k] === 'string' ? args[k] : '')).filter(Boolean).join('\n')
}

/** 是不是「回取原文」的命令：自家 ctm* 工具，或 shell 里跑 ctm show。 */
export function isRetrieveCall(exec) {
  const name = String(exec?.name ?? '')
  if (!name) return false
  if (name.startsWith('ctm')) return true
  return RETRIEVE_CMD_RE.test(commandTextOf(exec))
}

/** ctm show 的输出有固定抬头（#id  时间  tool  seq=N + 墓碑 [已归档] #id 行），认出来就不二次包。 */
export function isRetrieveOutput(text) {
  const lines = String(text ?? '').slice(0, 2000).split('\n').slice(0, 6)
  const first = (lines[0] ?? '').trim()
  if (!/^#\d+\s+.*\s+seq=(?:\d+|-)\s*$/.test(first)) return false
  return lines.some((l) => l.startsWith('墓碑 [已归档] #'))
}

/** 这段原文在账本里已经存过了（blobs 主键即 sha256）：再放回原文给模型读，绝不二次包成新墓碑。 */
export function alreadyInLedger(db, text) {
  try {
    return Boolean(db?.prepare('SELECT hash FROM blobs WHERE hash = ?').get(sha256(text)))
  } catch {
    return false
  }
}

/**
 * 工具结果「末尾独立一行」的失败状态标记（[exit code: N] N≥1 / timed out / killed by signal / stopped）。
 * 只锚定最后一行，不扫全文：命令输出里引用别人历史报错日志的「成功结果」不会被误杀（与 DSH dsh-shell 同口径）。
 */
export function hasErrorMarker(text) {
  if (typeof text !== 'string') return false
  // 末尾可能有换行/回车（DSH 的工具结果常带一个尾换行），先把行尾空白去掉再锚定最后一行。
  const normalized = text.replace(/[ \t\r\n]+$/, '')
  return /(?:^|\n)\[(?:exit code:\s*[1-9]\d*|timed out after [^\]\n]+|killed by signal: [^\]\n]+|stopped: [^\]\n]+)\][ \t]*$/i.test(normalized)
}

/** 把 content 数组里的文本块原位替换成一张墓碑：第一个 text 块位置放墓碑，非文本块原位不动，其余 text 块移除。 */
export function replaceTextBlocksWithTomb(blocks, tombText) {
  const arr = Array.isArray(blocks) ? blocks : []
  const out = []
  let placed = false
  for (const b of arr) {
    if (b && b.type === 'text') {
      if (!placed) {
        out.push({ type: 'text', text: tombText })
        placed = true
      }
    } else {
      out.push(b)
    }
  }
  if (!placed) out.push({ type: 'text', text: tombText })
  return out
}

/** 解析阈值：显式参数 > CTM_AUTO_MIN_BYTES 环境变量 > 默认 4096B。 */
export function resolveMinBytes(minBytes) {
  if (Number.isFinite(minBytes) && minBytes > 0) return Number(minBytes)
  const env = Number(process.env.CTM_AUTO_MIN_BYTES)
  return Number.isFinite(env) && env > 0 ? env : DEFAULT_MIN_BYTES
}


export { withRetrieveHint } from './select.mjs'

/**
 * 判断一段工具结果要不要当场换成墓碑。
 * 返回 { ok: true, id, tomb, full, bytes } 或 { ok: false, reason }（reason 供日志排查，不外泄）。
 */
export function decideTomb(store, { sessionId, name = 'tool', toolInput, text, isError = false, minBytes, harness = 'unknown', logPath = null, hintMode = 'cli' } = {}) {
  if (!store) return { ok: false, reason: 'no-store' }
  if (isError) return { ok: false, reason: 'error' }
  if (typeof text !== 'string' || !text) return { ok: false, reason: 'empty' }
  if (hasErrorMarker(text)) return { ok: false, reason: 'error', bytes: Buffer.byteLength(text, 'utf8') }
  if (text.startsWith('[已归档]')) return { ok: false, reason: 'already-tomb' }
  const bytes = Buffer.byteLength(text, 'utf8')
  const min = resolveMinBytes(minBytes)
  if (bytes < min) return { ok: false, reason: 'small', bytes }
  if (shouldDeferReadToFallback(name, text, toolInput)) return { ok: false, reason: 'read-fulltext-fallback', bytes }
  if (isRetrieveCall({ name, arguments: toolInput })) return { ok: false, reason: 'retrieve-call', bytes }
  if (isRetrieveOutput(text)) return { ok: false, reason: 'retrieve-output', bytes }
  // 注意：不再用全局 blobs 做 alreadyInLedger 拦截（代理层/跨会话入账不该把原文放回本会话上下文）。
  // 防二次包由 isRetrieveCall + isRetrieveOutput + startsWith('[已归档]') 三道闸负责；
  // 同会话重复出现同一段原文由 writeLedger 的 (session_id, blob_hash) 复用同一张旧墓碑，不会新增编号。
  const { id, tomb, hash } = writeLedger(store, sessionId || 'hook', String(name || 'tool'), text, Date.now(), { harness, logPath, query: extractToolQuery(toolInput) })
  return { ok: true, id, tomb, full: withRetrieveHint(id, tomb, hintMode), hash, bytes }
}
