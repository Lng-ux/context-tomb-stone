/**
 * bili 会话状态的共享读取（3 秒缓存）：提醒与折叠闸看同一份。
 * 纯数据访问，不猜会话、不写入任何东西。
 *
 * 取数放宽：冷读一次要扫全部会话（实测 2s 级，热读 ~0.2s），原来 1.5s 超时
 * 会把「bili 在、只是慢」误判成 bili 不在，闸就放行、提醒提前喊。现在超时 4s，
 * 且失败时沿用 30s 内的上一份好数据；真离线 30s 后才算 off。
 */
const cache = { at: 0, list: null, error: null, goodAt: 0 }
const TIMEOUT_MS = Number(process.env.CTM_BILI_TIMEOUT_MS ?? 4000) || 4000
const STALE_MS = Number(process.env.CTM_BILI_STALE_MS ?? 30000) || 30000

export function biliOrigin() {
  const explicit = process.env.CTM_BILI_URL || process.env.BILI_PROXY_URL
  if (explicit) return explicit.replace(/\/+$/, '')
  const port = process.env.CTM_BILI_PORT || '18787'
  return `http://127.0.0.1:${port}`
}

export async function biliSessions(force = false, origin = null) {
  const now = Date.now()
  const ttl = Number(process.env.CTM_BILI_CACHE_MS ?? 3000) || 3000
  if (!force && cache.at > 0 && now - cache.at < ttl) return cache.list
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS)
  try {
    const base = String(origin || biliOrigin()).replace(/\/+$/, '')
    const res = await fetch(`${base}/__bili/sessions`, { signal: ac.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = await res.json()
    const list = Array.isArray(body) ? body : (body?.sessions ?? [])
    Object.assign(cache, { at: Date.now(), list, error: null, goodAt: Date.now() })
    return list
  } catch (error) {
    const stale = cache.list && cache.goodAt > 0 && now - cache.goodAt < STALE_MS ? cache.list : null
    Object.assign(cache, { at: Date.now(), list: stale, error: String(error?.message ?? error) })
    return stale
  } finally {
    clearTimeout(timer)
  }
}

export function biliError() { return cache.error }

/** 按会话 id 挑 bili 报的状态（提醒与折叠闸共用一个口径）。 */
export function pickFor(sid) {
  return pickSession(cache.list, sid)
}

// 折叠闸状态：提醒与 ctm_compact 共用同一份，避免各说各话。
import { makeGate, decide, pickSession, DEFAULTS as FOLD } from './foldgate.mjs'
const gates = new Map()
// 折叠边界：bili 最近一次折叠发生的时间（毫秒）。bili 摘要块替换掉的历史已经压过，
// 再去搬它之前的工具结果等于没搬——只搬这条边界之后的原文。
const boundaries = new Map()
const lastCheck = new Map()

function foldOpts() {
  return {
    growthTokens: Number(process.env.CTM_FOLD_GROWTH_TOKENS || FOLD.growthTokens),
    minTokens: Number(process.env.CTM_FOLD_MIN_TOKENS || FOLD.minTokens),
    flex: Number(process.env.CTM_FOLD_FLEX ?? FOLD.flex),
  }
}

/**
 * 折叠闸判定。提醒与 ctm_compact 共用同一份 gate：
 *   - 折叠事件（foldCount 变化）任何一方看到都会更新基准——这是事实，幂等；
 *   - 判过之后是否「占用额度」由 consume 决定：提醒传 false（只问不动），
 *     ctm_compact 传 true（真搬了才前移）。
 * 这样提醒和真搬看到的是同一把尺，又不会互相把额度吃掉。
 */
export function foldDecision(sid, sess, consume = true, extra = {}) {
  const key = String(sid ?? '')
  const gate = gates.get(key) ?? makeGate()
  gates.set(key, gate)
  if (gates.size > 64) {
    for (const k of gates.keys()) { if (k !== key) { gates.delete(k); break } }
  }
  const d = decide(gate, sess, { ...foldOpts(), consume, ...extra })
  // 边界时间取「上一次确认还没折的时刻」lastCheck.at（它早于真实折叠时刻，因此折叠后新产生的工具结果 time >= 它，全在边界内）：
  //   - 首见（含 foldCount=0 从未折叠、或装插件前 foldCount 已是 5）：只立基准，不设 boundary（foldBoundary 返回 0），
  //     绝不把插件启动前的存量历史结果误排除掉；
  //   - 两次观测之间 foldCount 真的涨了（fc > prev.fc）：设 boundary = prev.at，之后只搬边界后的新块；
  //   - foldCount 变小（bili 重启清零）：清掉旧边界重新立基准。
  const now = Date.now()
  const fc = Number(sess?.foldCount)
  if (Number.isFinite(fc) && fc >= 0) {
    const prev = lastCheck.get(key)
    if (!prev || fc < prev.fc) {
      lastCheck.set(key, { fc, at: now })
      boundaries.delete(key)
    } else if (fc > prev.fc) {
      boundaries.set(key, prev.at)
      lastCheck.set(key, { fc, at: now })
      if (boundaries.size > 64) {
        for (const k of boundaries.keys()) { if (k !== key) { boundaries.delete(k); break } }
      }
    } else {
      lastCheck.set(key, { fc, at: now })
    }
    if (lastCheck.size > 128) {
      for (const k of lastCheck.keys()) { if (k !== key) { lastCheck.delete(k); break } }
    }
  }
  return d
}

/** 最近一次折叠的时间（毫秒）；没折过/不知道就是 0（不做边界过滤）。 */
export function foldBoundary(sid) {
  return boundaries.get(String(sid ?? '')) ?? 0
}

/** 清掉某个会话的折叠边界（bili 不在了/列表里没这个会话时，别让旧边界挡住存量历史）。 */
export function clearFoldBoundary(sid) {
  boundaries.delete(String(sid ?? ''))
}

/** 折叠闸当前放不放行（用副本问，不推进基准）。bili 不在就放行。 */
export async function foldAllows(sid) {
  if (process.env.CTM_FOLD_AWARE === '0') return { allow: true, why: 'off' }
  const list = await biliSessions()
  if (!list) { clearFoldBoundary(sid); return { allow: true, why: 'bili-off' } }
  const hit = pickFor(sid)
  if (!hit) { clearFoldBoundary(sid); return { allow: true, why: 'no-session' } }
  const d = foldDecision(sid, hit, false, { peek: true }) // 只问不记账：提醒真开口了再由 foldNudge 记
  if (d.first) return { allow: false, why: 'first', d }
  return { allow: d.fire, why: d.fire ? '' : `grown=${d.grown}/need=${d.needed}`, d }
}

/** 提醒真的开口了：把这次折叠记成「提醒已喊过」，免得同一次折叠重复喊。 */
export function foldNudge(sid) {
  const hit = pickFor(sid)
  if (!hit) return
  foldDecision(sid, hit, false) // 这次不再 peek：真记账
}

/** 这个会话的上下文窗口：会话事件拿不到时，用 bili 报的 contextWindow 兜底。 */
export async function windowFor(sid, sessionWindow) {
  if (Number.isFinite(sessionWindow) && sessionWindow > 0) return sessionWindow
  if (!(await biliSessions())) return 0
  const hit = pickFor(sid)
  const w = Number(hit?.contextWindow)
  return Number.isFinite(w) && w > 0 ? w : 0
}

/**
 * 这个会话的真实上下文用量（token，bili 报的 contextTokens）。
 * 提醒的强制通道拿它当「快满了」的尺子——原始工具结果总量里包含已经被 bili 折成摘要的，
 * 拿原文量会把 24% 的真实占用说成 260%，一直误报强制。
 */
export async function contextFor(sid) {
  if (!(await biliSessions())) return 0
  const hit = pickFor(sid)
  const t = Number(hit?.contextTokens)
  return Number.isFinite(t) && t > 0 ? t : 0
}
