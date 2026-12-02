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

export function attachMitm(server, opts) {
  /** 握手失败过的域名：改走隧道，避免把不信任根证书的客户端彻底打死。
   *  有 fallthroughFile 时跨重启记住，只让每个域名失败一次。 */
  const persist = opts.fallthroughFile ? path.resolve(opts.fallthroughFile) : null
  const unlucky = new Set()
  if (persist) {
    try {
      const arr = JSON.parse(fs.readFileSync(persist, 'utf8'))
      if (Array.isArray(arr)) for (const h of arr) if (typeof h === 'string') unlucky.add(h)
    } catch {}
  }
  const remember = (host, why) => {
    if (!host || unlucky.has(host)) return
    unlucky.add(host)
    log(`[ctm:mitm] ${host} 握手失败（${why || '客户端不信任根证书'}）——这个域名以后直接走隧道，不再解密；想让它是绿的，用 ctm env 给它加 NODE_EXTRA_CA_CERTS`);
    if (!persist) return
    try {
      fs.mkdirSync(path.dirname(persist), { recursive: true })
      // 多个代理进程可能共用同一份名单：先并上磁盘上已有的，再原子替换，别把别的进程记的覆盖掉
      const merged = new Set(unlucky)
      try {
        const cur = JSON.parse(fs.readFileSync(persist, 'utf8'))
        if (Array.isArray(cur)) for (const h of cur) if (typeof h === 'string') merged.add(h)
      } catch {}
      const tmp = `${persist}.tmp-${process.pid}-${Date.now()}`
      fs.writeFileSync(tmp, JSON.stringify([...merged].sort(), null, 2))
      fs.renameSync(tmp, persist)
    } catch {}
  }
  const { store, ctOpts, log, ca, hosts, allowAll = false, insecure = false, chain = null } = opts
  const allowed = (host) => allowAll || hosts.has(String(host).toLowerCase())

  server.on('connect', (req, clientSocket, head) => {
    const [host, port] = splitHostPort(req.url)
    if (!allowed(host) || unlucky.has(host)) return tunnel(clientSocket, head, host, port)

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    let leaf
    try {
      leaf = leafFor(ca, host)
    } catch (err) {
      log(`[ctm:mitm] 签证书失败 ${host}：${err.message}`)
      return clientSocket.destroy()
    }

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      secureContext: tls.createSecureContext({ key: leaf.key, cert: leaf.cert }),
    })
    if (head && head.length) tlsSocket.unshift(head)

    const forward = (rq, rs) => {
      const chat = rq.method === 'POST' && CHAT_PATH.test(rq.url || '')
      const chunks = []
      rq.on('data', (c) => chunks.push(c))
      rq.on('error', () => { try { rs.destroy() } catch {} })
      rq.on('end', () => {
        let payload = Buffer.concat(chunks)
        let moved = 0
        if (chat && payload.length > 0) {
          try {
            const body = JSON.parse(payload.toString('utf8'))
            if (body && typeof body === 'object') {
              const sessionId = inferSessionId(body, rq.headers['x-ctm-session'])
              const out = applyTombstones(body, { store, sessionId, opts: ctOpts })
              moved = out.moved
              if (moved > 0) payload = Buffer.from(JSON.stringify(body), 'utf8')
            }
          } catch {
            /* 不是 JSON 就原样放行 */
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
      if (handshakeDone || unlucky.has(host)) return
      remember(host, err.code || err.message)
    })
    tlsSocket.on('close', () => { if (!handshakeDone && clientSocket.bytesRead > 0) remember(host, '握手没走完') })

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
