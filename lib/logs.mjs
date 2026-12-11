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

const LOG_EXT = /\.(jsonl|json|zstd|ndjson|log)$/i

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

function readText(file) {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return ''
  }
  if (size > 64 * 1024 * 1024) return '' // 会话日志可能很大：超过 64MB 的不整份读进内存
  const buf = fs.readFileSync(file)
  if (file.endsWith('.zstd')) {
    try {
      return zlib.zstdDecompressSync(buf).toString('utf8')
    } catch {
      return ''
    }
  }
  if (file.endsWith('.gz')) {
    try {
      return zlib.gunzipSync(buf).toString('utf8')
    } catch {
      return ''
    }
  }
  return buf.toString('utf8')
}

/** 从一行 JSON 里抽出「可能是工具输出」的字符串（只认常见形状，宁多勿漏）。 */
export function extractTexts(obj) {
  const out = []
  const push = (v) => {
    if (typeof v === 'string' && v.length >= 32) out.push(v)
  }
  const walk = (node, depth) => {
    if (!node || depth > 8) return
    if (typeof node === 'string') return push(node)
    if (Array.isArray(node)) {
      for (const v of node) walk(v, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    for (const [k, v] of Object.entries(node)) {
      if (/^(output|result|content|text|stdout|stderr|response|message|data|value|body)$/i.test(k)) {
        if (typeof v === 'string') push(v)
        else walk(v, depth + 1)
      } else if (typeof v === 'object') {
        walk(v, depth + 1)
      }
    }
  }
  walk(obj, 0)
  return out
}

/**
 * 拿 sha256 去日志里捞原文。只读。
 * @returns {{text: string, file: string} | null}
 */
export function recoverByHash({ hash, roots = candidateRoots(), maxFiles = 600 } = {}) {
  if (!hash) return null
  for (const file of listLogFiles(roots, { maxFiles })) {
    let text
    try {
      text = readText(file)
    } catch {
      continue
    }
    if (!text) continue
    // 快筛：hash 对应的原文至少得有点长度
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let obj
      try {
        obj = JSON.parse(line)
      } catch {
        continue
      }
      for (const candidate of extractTexts(obj)) {
        if (sha256(candidate) === hash) return { text: candidate, file }
      }
    }
  }
  return null
}
