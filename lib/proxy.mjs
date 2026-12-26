/** 请求侧代理：在本机回环起一个 HTTP 端口，把工具结果换成墓碑后再转发给上游。 */
import http from 'node:http'
import { applyTombstones, inferSessionId } from './transform.mjs'
import { extractToolResults, isTombstone } from './rewrite.mjs'
import { attachMitm } from './mitm.mjs'
import { makeState, observeAndPredict, pickSession, DEFAULTS as FOLD_DEFAULTS } from './foldaware.mjs'
import { biliSessions } from './bili-state.mjs'

const SKIP_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding', 'x-ctm-session'])
const MAX_BODY_BYTES = 64 * 1024 * 1024 // 单个请求体上限：再大就不是聊天请求了
const UPSTREAM_TIMEOUT_MS = 120000

function respondJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function pickHeaders(req) {
  const headers = {}
  for (const [k, v] of Object.entries(req.headers)) if (!SKIP_HEADERS.has(k.toLowerCase())) headers[k] = v
  return headers
}

function pickResponseHeaders(upstreamRes) {
  const outHeaders = {}
  upstreamRes.headers.forEach((v, k) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k.toLowerCase())) outHeaders[k] = v
  })
  return outHeaders
}

export function startProxy({ port, upstream, store, opts = {}, log = console.log, mitm = null, foldAware = null }) {
  const buildUpstreamUrl = (reqUrl) => {
    // 系统代理下，明文 HTTP 的 req.url 是绝对形式：直接用，别再拼到上游后面
    if (typeof reqUrl === 'string' && /^https?:\/\//i.test(reqUrl)) return reqUrl
    const target = new URL(upstream)
    const basePath = target.pathname && target.pathname !== '/' ? target.pathname.replace(/\/$/, '') : ''
    const reqPath = reqUrl && reqUrl !== '/' ? reqUrl : ''
    const path = `${basePath}${reqPath}` || '/'
    return `${target.origin}${path.startsWith('/') ? path : '/' + path}`
  }

  // 折叠感知：每轮拉一次 bili 的会话列表（4 秒缓存），按「上次折叠后新增了多少 token」判断
  // 这一轮它会不会折叠。判早了只是不搬，判晚了等下一轮，误差方向是安全的。
  const foldStates = new Map()

  // HTTP 普通转发与 MITM 解密共用同一份折叠感知判定与 foldStates（MITM 不再绕过 foldAware，也不漏 source）：
  // allowNew=false 时不搬新块但重贴已有墓碑（hasLedger 保护前缀不退回原文）；sinceBlock 不再用会卡死新块的历史绝对下标。
  const decideApply = async ({ body, rawBytes, sessionId }) => {
    let applyOpts = opts
    if (foldAware?.enabled) {
      const st = foldStates.get(sessionId) || makeState()
      foldStates.set(sessionId, st)
      let foldCount = null
      let contextTokens = 0
      if (foldAware.biliOrigin) {
        const sess = await biliState(sessionId)
        foldCount = sess && Number.isFinite(Number(sess.foldCount)) ? Number(sess.foldCount) : null
        contextTokens = Math.max(0, Math.round(Number(sess?.contextTokens) || 0))
      }
      const blockCount = extractToolResults(body).filter((r) => !isTombstone(r.text)).length
      const p = observeAndPredict(st, {
        bytes: contextTokens ? contextTokens * (foldAware.bytesPerToken || FOLD_DEFAULTS.bytesPerToken) : (rawBytes || 0),
        foldCount,
        contextTokens,
        blockCount,
      }, foldAware)
      applyOpts = { ...opts, allowNew: p.fire, sinceBlock: 0 }
      if (p.fire) log(`[ctm] fold-aware: 这轮该搭车了（${foldCount === null ? '无 bili 会话，按增量' : 'foldCount=' + foldCount}；新增 ${p.grown} tok，共 ${p.tokens} tok，门槛 ${p.needed}）`)
    }
    return applyTombstones(body, { store, sessionId, opts: applyOpts, source: { harness: 'proxy' } })
  }
  // bili 会话状态走共享取数（4 秒超时 + 失败沿用 30 秒内的好数据），和提醒同一口径。
  async function biliState(sid) {
    if (!foldAware?.biliOrigin) return null
    const list = await biliSessions(false, foldAware.biliOrigin)
    return list ? pickSession(list, sid) : null
  }

  const server = http.createServer(async (req, res) => {
    try {
    // 前缀接入：/ctm/<绝对 URL> —— 客户端只要能把 baseURL 填成一条路径即可，
    // 不必装根证书，也不用改系统代理。和 billion-context 的 /bili/ 是同一档。
    let prefixTarget = null
    if (req.url && req.url.startsWith('/ctm/')) {
      const rawTarget = req.url.slice('/ctm/'.length)
      try {
        const u = new URL(rawTarget)
        if (!/^https?:$/.test(u.protocol)) throw new Error('scheme')
        prefixTarget = u.toString()
        // 前缀里明写了真实 host：直接学进名单，零猜测。带 Origin/Referer 的浏览器请求不学，防止页面借本机代理扩名单
        if (!req.headers.origin && !req.headers.referer) mitm?.learnHost?.(u.hostname)
        req.url = `${u.pathname}${u.search}`
      } catch {
        return respondJson(res, 400, {
          error: '/ctm/ 后面要跟完整 URL，例如 /ctm/https://api.deepseek.com/v1/chat/completions',
        })
      }
    }

    // 根路径只做探活；其他 GET 原样转给上游（模型列表之类不能挡）。
    if (req.method === 'GET' && (!req.url || req.url === '/')) {
      return respondJson(res, 200, { ok: true, name: 'context-tomb-stone', port: server.address()?.port ?? port, upstream })
    }
    if (req.method === 'GET') {
      try {
        const up = await fetch(prefixTarget || buildUpstreamUrl(req.url), { method: 'GET', headers: pickHeaders(req) })
        res.writeHead(up.status, pickResponseHeaders(up))
        if (up.body) {
          const reader = up.body.getReader()
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (!res.write(Buffer.from(value))) await new Promise((r) => res.once('drain', r))
          }
        }
        res.end()
      } catch (err) {
        respondJson(res, 502, { error: `upstream unreachable: ${err.message}` })
      }
      return
    }
    if (req.method !== 'POST') return respondJson(res, 405, { error: 'method not allowed' })

    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    if (raw.length > MAX_BODY_BYTES) {
      log(`[ctm] 请求体 ${raw.length}B 超过上限，原样拒绝（没改写、没入账）`)
      return respondJson(res, 413, { error: 'context-tomb-stone: request body too large' })
    }
    let body = null
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      body = null
    }

    let forwarded = raw
    let moved = 0
    let sessionId = 'proxy'
    if (body && typeof body === 'object') {
      sessionId = inferSessionId(body, req.headers['x-ctm-session'])
      const out = await decideApply({ body, rawBytes: raw.length, sessionId })
      moved = out.moved
      if (moved > 0) forwarded = Buffer.from(JSON.stringify(body), 'utf8')
    }

    const url = prefixTarget || buildUpstreamUrl(req.url)

    const headers = pickHeaders(req)
    headers['content-length'] = String(forwarded.length)

    let upstreamRes
    try {
      const ac = new AbortController()
      const onClose = () => ac.abort()
      req.once('close', onClose)
      try {
        upstreamRes = await fetch(url, {
          method: 'POST',
          headers,
          body: forwarded,
          signal: AbortSignal.any([ac.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
        })
      } finally {
        req.off('close', onClose)
      }
    } catch (err) {
      return respondJson(res, 502, { error: `upstream unreachable: ${err.message}` })
    }

    const outHeaders = pickResponseHeaders(upstreamRes)
    res.writeHead(upstreamRes.status, outHeaders)
    const shownUrl = String(prefixTarget ? '/ctm/' + prefixTarget : req.url || '').replace(/\?.*$/, '')
    log(`[ctm] ${req.method} ${shownUrl} · moved ${moved} · ${forwarded.length}B · ${sessionId}`)
    if (upstreamRes.body) {
      const reader = upstreamRes.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!res.write(Buffer.from(value))) await new Promise((r) => res.once('drain', r))
      }
    }
    res.end()
    } catch (err) {
      log(`[ctm] 处理请求出错，原样放行：${err?.message || err}`)
      try {
        if (!res.headersSent) respondJson(res, 500, { error: 'context-tomb-stone: internal error' })
        else res.end()
      } catch { /* 已经断了 */ }
    }
  })

  if (mitm) attachMitm(server, { ...mitm, store, ctOpts: opts, log, decideApply })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}
