/**
 * 会话层墓碑：DSH 的模型请求是会话记录的纯函数，改请求体那条路（代理/包 fetch）走不通；
 * 能动的只有会话记录本身——把工具结果换成带元数据的墓碑，原文进账本。
 * 与 @deepseek-ai/dsh-compaction-tool-result-pruner 用同一套 surfaceOp 替换协议，
 * 区别是它在原地留墓碑（可回取），不是单纯裁掉。
 */
import { writeLedger } from './transform.mjs'

/** 默认预算：和代理侧同口径（512 B 起搬、总预算 256 KB、最近 6 条不动）。 */
export const DEFAULTS = {
  minChars: 512,
  keepBytes: 262144,
  preserveRecent: 6,
}

/**
 * 量一段内容里的纯文本长度。
 * @param blocks - 工具结果的内容块。
 * @returns 字符数。
 */
export function textOf(blocks) {
  let out = ''
  for (const block of blocks ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

/**
 * 给一个会话里最老的那些够格工具结果换墓碑。
 * @param session - DSH 会话对象（surface/eventAt/deriveEventMessage/append）。
 * @param options.store - 账本 store。
 * @param options.opts - 预算覆盖。
 * @param options.log - 日志函数。
 * @returns `{ moved, saved, entries }`。
 */
export function tombstoneSession(session, { store, opts = {}, now = Date.now(), log } = {}) {
  const conf = { ...DEFAULTS, ...opts }
  const surface = session.surface?.nodes
  if (!surface) throw new Error('session-tomb: session has no surface')

  const candidates = []
  for (const seq of [...surface]) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type !== 'tool/result' || !event.data?.message) continue
    const text = textOf(event.data.message.content)
    candidates.push({ seq, event, text })
  }
  if (candidates.length === 0) return { moved: 0, saved: 0, entries: [] }

  const totalChars = candidates.reduce((sum, c) => sum + c.text.length, 0)
  let need = totalChars - conf.keepBytes
  if (need <= 0) return { moved: 0, saved: 0, entries: [] }

  const recent = Math.max(0, conf.preserveRecent)
  const keep = new Set(recent > 0 ? candidates.slice(-recent).map(c => c.seq) : [])
  const sessionId = session.header?.id ?? session.id ?? 'dsh'
  const entries = []
  let saved = 0

  for (const { seq, event, text } of candidates) {
    if (need <= 0) break
    if (keep.has(seq)) continue
    if (text.length < conf.minChars) continue

    const original = event.data.message
    const { id, tomb, hash } = writeLedger(store, sessionId, 'dsh-tool', text, now)
    const message = { ...original, content: [{ type: 'text', text: tomb }] }
    const replacement = session.append('tool/result', { ...event.data, message }, {
      surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
      sourceEventSeqs: [seq],
    })

    const delta = text.length - tomb.length
    saved += delta
    need -= delta
    entries.push({ originalSeq: seq, replacementSeq: replacement?.seq, id, hash, chars: text.length })
    log?.(`tombstoned #${id} seq=${seq} ${text.length}B → ${tomb.length}B`)
  }

  return { moved: entries.length, saved, entries }
}
