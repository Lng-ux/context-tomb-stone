/** CONNECT 隧道 + 自签叶证书的最小 MITM：只有名单里的域名会被解开，其余一律原样隧道。
 *  解开的连接里也只改聊天请求体，其余字节原样转发；非聊天请求不读 body、不改一个字节。 */
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import tls from 'node:tls'
import net from 'node:net'
import { applyTombstones, inferSessionId } from './transform.mjs'
import { leafFor } from './ca.mjs'

const HOP_BY_HOP = new Set(['connection', 'proxy-connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length'])
const CHAT_PATH = /(chat\/completions|v1\/messages|v1\/responses|generateContent|:streamGenerateContent)/

function splitHostPort(authority) {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(authority) || /^([^:]+)(?::(\d+))?$/.exec(authority)
  if (!m) return [authority, 443]
  return [m[1], Number(m[2] || 443)]
}

function tunnel(clientSocket, head, host, port) {
  const upstream = net.connect(port, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head && head.length) upstream.write(head)
    upstream.pipe(clientSocket)
    clientSocket.pipe(upstream)
  })
  const kill = () => { try { upstream.destroy() } catch {} ; try { clientSocket.destroy() } catch {} }
  upstream.on('error', kill)
  clientSocket.on('error', kill)
}

export const RETRY_MINUTES = [15, 30, 60]

/** 第 n 次失败后隔多久再试：15 → 30 → 60 分钟封顶。 */
export function nextBlockDelay(tries) {
  const n = Math.min(Math.max(Number(tries) || 1, 1), RETRY_MINUTES.length)
  return RETRY_MINUTES[n - 1] * 60 * 1000
}

/** 读黑名单；兼容旧格式（纯字符串数组，当作已过期，下次失败按新规则重排）。 */
export function readFallthrough(file) {
  const out = new Map()
  if (!file) return out
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Array.isArray(raw)) {
      for (const e of raw) {
        if (typeof e === 'string') out.set(e, { until: 0, tries: 1 })
        else if (e && typeof e.host === 'string') out.set(e.host, { until: Number(e.until) || 0, tries: Number(e.tries) || 1 })
      }
    }
  } catch {}
  return out
}

export function writeFallthrough(file, map) {
  if (!file) return
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const rows = [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([host, v]) => ({ host, until: v.until || 0, tries: v.tries || 1 }))
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2))
    fs.renameSync(tmp, file)
  } catch {}
}

export function clearFallthrough(file) { try { fs.unlinkSync(file) } catch {} }

export function forgetFallthrough(file, host) {
  const map = readFallthrough(file)
  if (host) map.delete(String(host).toLowerCase()); else map.clear()
  if (map.size === 0) clearFallthrough(file)   // 全清了就把文件也删掉，状态目录保持干净
  else writeFallthrough(file, map)
  return map
}

/** 学到的域名（前缀模式里明写过的真实 host），单独存一份，不和黑名单混。 */
export function readLearnedHosts(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Array.isArray(raw)) return raw.filter((h) => typeof h === 'string')
  } catch {}
  return []
}

export function learnHost(file, host) {
  const h = String(host || '').toLowerCase().trim()
  if (!h || !file) return []
  const cur = readLearnedHosts(file)
  if (cur.includes(h)) return cur
  const next = [...cur, h].sort()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
    fs.renameSync(tmp, file)
  } catch {}
  return next
}

export function attachMitm(server, opts) {
  /** 握手失败过的域名：先走隧道，但**会过期**——证书装好后到点自动重试，不再永久拉黑。 */
  const persist = opts.fallthroughFile ? path.resolve(opts.fallthroughFile) : null
  const blocked = readFallthrough(persist)
  const noted = new Set()
  const keyOf = (host) => String(host || '').toLowerCase().replace(/:\d+$/, '')
  const blockedNow = (host) => {
    const b = blocked.get(keyOf(host))
    return !!b && Number(b.until) > Date.now()
  }
  const remember = (host, why) => {
    if (!host) return
    const prev = blocked.get(keyOf(host))
    const tries = (prev?.tries ?? 0) + 1
    const waitMin = nextBlockDelay(tries) / 60000
    blocked.set(keyOf(host), { until: Date.now() + waitMin * 60000, tries })
    log(`[ctm:mitm] ${host} 握手失败（${why || '客户端不信任根证书'}）→ 先走隧道，${waitMin} 分钟后自动再试一次。`)
    log(`   修好它：ctm ca --install（让客户端信任根证书）  或  ctm proxy --mitm-hosts ${host}`)
    writeFallthrough(persist, blocked)
  }
  const { store, ctOpts, log, ca, hosts, allowAll = false, insecure = false, chain = null, decideApply = null } = opts
  const allowed = (host) => allowAll || hosts.has(String(host).toLowerCase())

  server.on('connect', (req, clientSocket, head) => {
    const [host, port] = splitHostPort(req.url)
    if (!allowed(host) || blockedNow(host)) return tunnel(clientSocket, head, host, port)

    let leaf
    try {
      leaf = leafFor(ca, host)
    } catch (err) {
      // 先签好证书再告诉客户端隧道成立：失败时给明确 502，而不是让客户端看到连接被重置
      log(`[ctm:mitm] 签证书失败 ${host}：${err.message}`)
      return clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: tls.createSecureContext({ key: leaf.key, cert: leaf.cert }),
    })
    if (head && head.length) tlsSocket.unshift(head)

    const forward = (rq, rs) => {
      const chat = rq.method === 'POST' && CHAT_PATH.test(rq.url || '')
      if (!chat && !noted.has(host)) {
        noted.add(host)
        log(`[ctm:mitm] ${host} 已解开，但 ${rq.method} ${rq.url} 不在改写范围（只改 chat/messages/responses/generateContent）`)
      }
      const chunks = []
      rq.on('data', (c) => chunks.push(c))
      rq.on('error', () => { try { rs.destroy() } catch {} })
      rq.on('end', async () => {
        let payload = Buffer.concat(chunks)
        let moved = 0
        if (chat && payload.length > 0) {
          try {
            const body = JSON.parse(payload.toString('utf8'))
            if (body && typeof body === 'object') {
              const sessionId = inferSessionId(body, rq.headers['x-ctm-session'])
              // 与 HTTP 普通转发共用同一个 decideApply（含 foldAware 搭车判定），没传时兜底也写 source
              const out = typeof decideApply === 'function'
                ? await decideApply({ body, rawBytes: payload.length, sessionId })
                : applyTombstones(body, { store, sessionId, opts: ctOpts, source: { harness: 'proxy' } })
              moved = out.moved
              if (moved > 0) payload = Buffer.from(JSON.stringify(body), 'utf8')
            }
          } catch {
            /* 不是 JSON 或判定出错：原样放行，绝不让客户端报错 */
          }
        }

        const headers = {}
        for (const [k, v] of Object.entries(rq.headers)) {
          if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v
        }
        headers.host = host
        if (payload.length > 0) headers['content-length'] = String(payload.length)

        const target = chain
          ? { host: chain.host, port: chain.port, path: `${chain.prefix}https://${host}${rq.url}`, headers: { ...headers, host: `${chain.host}:${chain.port}` } }
          : { host, port, path: rq.url, headers, servername: host, rejectUnauthorized: !insecure }
        const requester = chain ? http.request : https.request
        const up = requester(
          { ...target, method: rq.method },
          (upRes) => {
            const outHeaders = {}
            for (const [k, v] of Object.entries(upRes.headers)) {
              if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders[k] = v
            }
            rs.writeHead(upRes.statusCode || 502, outHeaders)
            upRes.pipe(rs)
            upRes.on('error', () => { try { rs.destroy() } catch {} })
            if (chat) log(`[ctm:mitm] ${rq.method} https://${host}${rq.url} · moved ${moved} · ${payload.length}B`)
          },
        )
        up.on('error', (err) => {
          log(`[ctm:mitm] 上游失败 ${host}：${err.message}`)
          if (!rs.headersSent) {
            rs.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
            rs.end(JSON.stringify({ error: `upstream unreachable: ${err.message}` }))
          } else {
            rs.destroy()
          }
        })
        if (payload.length > 0) up.write(payload)
        up.end()
      })
    }

    let handshakeDone = false
    tlsSocket.on('secure', () => { handshakeDone = true })
    tlsSocket.on('error', (err) => {
      if (handshakeDone || blockedNow(host)) return
      remember(host, err.code || err.message)
    })
    tlsSocket.on('close', () => { if (!handshakeDone && clientSocket.bytesRead > 0 && !blockedNow(host)) remember(host, '握手没走完') })

    const inner = http.createServer((rq, rs) => { handshakeDone = true; forward(rq, rs) })
    inner.on('clientError', (_err, socket) => { try { socket.destroy() } catch {} })
    inner.emit('connection', tlsSocket)
  })
}

export const DEFAULT_MITM_HOSTS = [
  'api.deepseek.com',
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'openrouter.ai',
  'dashscope.aliyuncs.com',
  'open.bigmodel.cn',
  'api.moonshot.cn',
]
/**
 * 把 --mitm-hosts 的值和内置名单合起来（默认是**累加**，不是替换）。
 * - argValue 空：只用内置名单
 * - only=true：只用用户给的（--mitm-hosts-only）
 * 结果统一小写、去空白、去重，内置的在前。
 */
export function resolveMitmHosts(argValue, { only = false, defaults = DEFAULT_MITM_HOSTS } = {}) {
  const extra = String(argValue ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  const base = only ? [] : defaults.map((h) => String(h).trim().toLowerCase()).filter(Boolean)
  return [...new Set([...base, ...extra])]
}

