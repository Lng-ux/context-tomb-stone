import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { sha256 } from './store.mjs'

/**
 * 兜底：从各 harness 自己的会话日志里**只读**取回原文。
 * 只读——打开文件、读完就关，一个字节都不写；也不改文件名、不动 mtime。
 *
 * 找法不是靠路径表硬猜，而是拿账本里的 sha256 去比对日志里出现的文本：
 * 命中就说明「就是这份原文」。所以格式不认识也能靠「字符串很像」找到；
 * 当然先按已知形状抽，命中率更高。
 */

const HOME = os.homedir()

/** 各 harness 的日志根目录（按 env → 默认）。只读探测，存在才收。 */
export function candidateRoots(env = process.env) {
  const roots = []
  const add = (p) => {
    if (p && fs.existsSync(p) && !roots.includes(p)) roots.push(p)
  }
  add(path.join(env.DSH_HOME || path.join(HOME, '.dsh'), 'sessions'))
  add(path.join(env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects'))
  add(path.join(env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions'))
  add(path.join(env.GEMINI_CLI_HOME || path.join(HOME, '.gemini'), 'tmp'))
  add(path.join(env.QWEN_HOME || path.join(HOME, '.qwen'), 'projects'))
  add(path.join(env.COPILOT_HOME || path.join(HOME, '.copilot'), 'session-state'))
  add(path.join(env.KIMI_SHARE_DIR || path.join(HOME, '.kimi'), 'sessions'))
  add(path.join(env.OPENCODE_DB ? path.dirname(env.OPENCODE_DB) : path.join(HOME, '.local', 'share', 'opencode')))
  add(path.join(HOME, '.aider'))
  return roots
}

const LOG_EXT = /\.(jsonl|json|zstd|zst|ndjson|log)$/i

/** 广度优先列出日志文件；只读、有上限，避免在别人家目录里翻太久。 */
export function listLogFiles(roots, { maxFiles = 600, maxDepth = 6 } = {}) {
  const out = []
  const queue = roots.map((r) => ({ dir: r, depth: 0 }))
  while (queue.length && out.length < maxFiles) {
    const { dir, depth } = queue.shift()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (out.length >= maxFiles) break
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth + 1 <= maxDepth) queue.push({ dir: full, depth: depth + 1 })
      } else if (e.isFile() && LOG_EXT.test(e.name)) {
        out.push(full)
      }
    }
  }
  return out
}

/** 会话 id 的几种写法：带不带 session- 前缀。 */
function sessionIdTokens(sessionId) {
  const s = String(sessionId || '').trim()
  if (!s) return []
  const tokens = [s]
  if (s.startsWith('session-')) tokens.push(s.slice('session-'.length))
  else tokens.push(`session-${s}`)
  return tokens.filter((t) => t.length >= 4)
}

function hasToken(hay, token) {
  // 只按「完整路径段」匹配（目录名精确等于 token，或文件名以 token. 开头），
  // 避免 session-abcd 误配兄弟目录 session-abcd-5678。
  if (token.length < 4) return false
  const segs = String(hay).split(/[\\/]/)
  for (const seg of segs) {
    if (seg === token || seg.startsWith(token + '.')) return true
  }
  return false
}

/** 先按 session_id 在路径名里筛出属于这个会话的日志文件（只读目录，不读内容）。 */
export function listSessionLogFiles(roots, sessionId, { maxFiles = 100, maxDepth = 6 } = {}) {
  const tokens = sessionIdTokens(sessionId)
  if (tokens.length === 0) return []
  const out = []
  const queue = roots.map((r) => ({ dir: r, depth: 0 }))
  while (queue.length && out.length < maxFiles) {
    const { dir, depth } = queue.shift()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (out.length >= maxFiles) break
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (depth + 1 <= maxDepth) queue.push({ dir: full, depth: depth + 1 })
      } else if (e.isFile() && LOG_EXT.test(e.name)) {
        if (tokens.some((t) => hasToken(full, t))) out.push(full)
      }
    }
  }
  return out
}

function readText(file) {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return ''
  }
  if (size > 64 * 1024 * 1024) return '' // 会话日志可能很大：超过 64MB 的不整份读进内存
  const buf = fs.readFileSync(file)
  const MAX_OUT = 64 * 1024 * 1024 // 解压后同样限 64MB，防压缩炸弹撑爆内存
  if (file.endsWith('.zstd') || file.endsWith('.zst')) {
    try {
      return zlib.zstdDecompressSync(buf, { maxOutputLength: MAX_OUT }).toString('utf8')
    } catch {
      return ''
    }
  }
  if (file.endsWith('.gz')) {
    try {
      return zlib.gunzipSync(buf, { maxOutputLength: MAX_OUT }).toString('utf8')
    } catch {
      return ''
    }
  }
  return buf.toString('utf8')
}

/** 从非标准/截断的文本行里兜底抽出 JSON 字符串字面量并解码（多行 pretty JSON 或断行场景）。 */
function looseStrings(line) {
  const out = []
  const re = /"(?:\\.|[^"\\\n])*"/g
  let m
  while ((m = re.exec(line)) !== null) {
    if (m[0].length < 32) continue
    try {
      const v = JSON.parse(m[0])
      if (typeof v === 'string' && v.length >= 32) out.push(v)
    } catch {}
  }
  return out
}

const KEY_HINT_RE = /"(?:output|result|content|text|stdout|stderr|response|message|data|value|body)"\s*:/i

/** 从一行 JSON 里抽出「可能是工具输出」的字符串（只认常见形状，宁多勿漏）。 */
export function extractTexts(obj) {
  const out = []
  const push = (v) => {
    if (typeof v === 'string' && v.length >= 32) out.push(v)
  }
  const walk = (node, depth) => {
    if (!node || depth > 14) return
    if (typeof node === 'string') {
      push(node)
      // 嵌套的 JSON 字符串（如 data/content 字段里又包了一层 JSON）：再展开一层抽
      const t = node.trim()
      if (t.length > 64 && (t.startsWith('{') || t.startsWith('[')) && t.includes('"')) {
        try { walk(JSON.parse(t), depth + 1) } catch {}
      }
      return
    }
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    for (const [k, v] of Object.entries(node)) {
      if (/^(output|result|content|text|stdout|stderr|response|message|data|value|body)$/i.test(k)) {
        if (typeof v === 'string') push(v)
        walk(v, depth + 1)
      } else if (typeof v === 'object') {
        walk(v, depth + 1)
      }
    }
  }
  walk(obj, 0)
  return out
}

/**
 * 拿 sha256 去日志里捞原文（只读、不改日志；async 定期让出事件循环，不卡宿主数秒）。
 * @returns {Promise<{text: string, file: string} | null>}
 */
export async function recoverByHash({ hash, roots = candidateRoots(), maxFiles = 600, sessionId = '', logPath = '', budgetMs = 5000, maxTotalBytes = 512 * 1024 * 1024 } = {}) {
  if (!hash) return null
  const startedAt = Date.now()
  let totalBytes = 0
  let filesSeen = 0
  const tried = new Set()
  const scan = async (files) => {
    for (const file of files) {
      if (!file || tried.has(file)) continue
      if (Date.now() - startedAt > budgetMs || totalBytes > maxTotalBytes) return null
      tried.add(file)
      let text
      try {
        const st = fs.statSync(file)
        totalBytes += Number(st?.size || 0)
      } catch { continue }
      try {
        text = readText(file)
      } catch {
        continue
      }
      if (!text) continue
      filesSeen++
      if (filesSeen % 3 === 0) await new Promise((r) => setImmediate(r)) // 让出事件循环，流式 LLM 不被卡死

      // 1) 整文件本身就是原文（例如 archive/<hash>.zst 落盘全文备份）
      if (sha256(text) === hash) return { text, file }

      // 2) .json 或整份是 JSON 对象/数组（pretty-print 多行）时直接整份 JSON.parse
      const trimmed = text.trimStart()
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const whole = JSON.parse(text)
          for (const cand of extractTexts(whole)) if (sha256(cand) === hash) return { text: cand, file }
          if (typeof whole === 'string' && sha256(whole) === hash) return { text: whole, file }
        } catch { /* 是 JSONL 或含截断行：下面按行处理 */ }
      }

      // 3) 按行快筛：先用正则看有没有文本键，避免对无关行做 JSON.parse（实测提速数倍）
      for (const line of text.split('\n')) {
        if (line.length < 32 || !line.includes('"')) continue
        if (KEY_HINT_RE.test(line)) {
          try {
            const obj = JSON.parse(line)
            for (const candidate of extractTexts(obj)) {
              if (sha256(candidate) === hash) return { text: candidate, file }
            }
          } catch { /* 截断行：走下面的字符串字面量抽取 */ }
        }
        for (const s of looseStrings(line)) {
          if (sha256(s) === hash) return { text: s, file }
        }
      }
    }
    return null
  }
  if (logPath) {
    const isArchive = /\.zst$/i.test(logPath) || fs.existsSync(logPath)
    if (isArchive) {
      const hit = await scan([logPath])
      if (hit) return hit
    }
  }
  if (sessionId) {
    const hit = await scan(listSessionLogFiles(roots, sessionId))
    if (hit) return hit
  }
  return scan(listLogFiles(roots, { maxFiles }))
}
