/**
 * DSH 进程内壳：会话层墓碑。
 *
 * 为什么不是代理/包 fetch：DSH 的模型请求是会话记录的纯函数，loop 组装的请求深冻结，
 * 插件改不了请求体（`llm/stream` 注释写死）。能改的只有会话记录本身——
 * 用 surfaceOp 替换协议把工具结果换成墓碑，原文进本地账本，可原样取回。
 */
import fs from 'node:fs'
import path from 'node:path'
import { openStore } from './store.mjs'
import { defaultDb } from './paths.mjs'
import { tombstoneSession, DEFAULTS } from './session-tomb.mjs'

const LOG_DIR = path.join(process.env.LOCALAPPDATA ?? process.env.HOME ?? '.', 'context-tomb-stone')
const LOG_FILE = path.join(LOG_DIR, 'ctm-inprocess.log')
let logReady = false

function log(line) {
  try {
    if (!logReady) {
      fs.mkdirSync(LOG_DIR, { recursive: true })
      logReady = true
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} info ${line}\n`, 'utf8')
  } catch {}
}

const PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keepBytes: { type: 'integer', minimum: 1024, description: '整个会话工具结果保留多少字节；不给就按窗口算（窗口×8%，夹在 8KB–512KB，拿不到窗口用 262144）' },
    minChars: { type: 'integer', minimum: 128, description: '单条至少多大才搬，默认 512' },
    preserveRecent: { type: 'integer', minimum: 0, description: '最近多少条工具结果不动，默认 6' },
  },
}

const OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['moved', 'saved'],
  properties: {
    moved: { type: 'integer' },
    saved: { type: 'integer' },
    note: { type: 'string' },
  },
}

export const name = 'context-tomb-stone/inprocess'
export const inject = ['tools']

/**
 * 注册会话层墓碑工具。
 * @param ctx - cordis 上下文。
 */
export function apply(ctx) {
  const dbPath = defaultDb()
  let store
  try {
    store = openStore(dbPath)
  } catch (error) {
    log(`store-failed · ${error?.message ?? error}`)
    return
  }

  try {
  ctx.tools.register({
    name: 'ctm_compact',
    description: '会话层墓碑：把这个 DSH 会话里最老、最大的工具结果换成一行墓碑，原文存进本地账本（可用 ctm show <id> 取回）。只动工具结果，不动对话。',
    parameters: PARAMS,
    output: {
      schema: OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: value.moved === 0
          ? `没有需要搬的（${value.note ?? '工具结果总量在预算内'}）`
          : `搬走 ${value.moved} 条工具结果，省下 ${value.saved} 字符${value.capped ? '（一次只搬一段，下次再搬下一段——分几次搬，缓存账单才小）' : ''}；原文在账本（ctm list / ctm show <id>）`,
      }],
    },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (!session) return { moved: 0, saved: 0, note: '这个调用没有绑到会话' }
      const opts = {
        keepBytes: args?.keepBytes, // 不给就按窗口算（8% 夹 8KB–512KB）
        minChars: args?.minChars ?? DEFAULTS.minChars,
        preserveRecent: args?.preserveRecent ?? DEFAULTS.preserveRecent,
      }
      let result
      try {
        result = tombstoneSession(session, { store, opts, log })
      } catch (error) {
        log(`compact-failed · ${error?.message ?? error}`)
        return { moved: 0, saved: 0, note: `这次没搬：${error?.message ?? error}` }
      }
      log(`ctm_compact · pid=${process.pid} · moved=${result.moved} · saved=${result.saved}`)
      // 只返回 JSON 能无损表示的值：带 undefined 的键会让宿主判成「不是无损 JSON」。
      if (result.moved === 0) return { moved: 0, saved: 0, note: '工具结果总量在预算内' }
      return { moved: result.moved, saved: result.saved, capped: !!result.capped }
    },
  })
  } catch (error) {
    log(`register-failed · ${error?.message ?? error}`)
    return
  }

  log(`installed · pid=${process.pid} · db=${dbPath}`)
  globalThis.__ctmInproc = { pid: process.pid, at: Date.now(), mode: 'session', db: dbPath }
}

export default { name, inject, apply }
