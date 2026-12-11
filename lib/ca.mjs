/** 本地 CA：给 MITM 模式签域名证书。根证书只存在本机状态目录，不联网、不上传。 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import forge from 'node-forge'

const DAY = 24 * 60 * 60 * 1000

function readOrNull(p) {
  try { return fs.readFileSync(p, 'utf8') } catch { return null }
}

function writeAtomic(p, text, mode) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text, { mode })
  fs.renameSync(tmp, p)
}

function serial() {
  return '00' + forge.util.bytesToHex(forge.random.getBytesSync(16))
}

export function caPaths(dir) {
  return {
    dir,
    key: path.join(dir, 'root-ca-key.pem'),
    cert: path.join(dir, 'root-ca.pem'),
    combined: path.join(dir, 'combined-ca.pem'),
    leafDir: path.join(dir, 'leaf'),
  }
}

/** 读根 CA；没有就生成一个（10 年，BasicConstraints CA:TRUE）。 */
export function loadOrCreateCA(dir) {
  const p = caPaths(dir)
  const keyPem = readOrNull(p.key)
  const certPem = readOrNull(p.cert)
  if (keyPem || certPem) {
    // 只有一半：多半是上次写到一半崩了。先备份再重建，避免出现「A 的 key 配 B 的 cert」
    const stamp = new Date().toISOString().replace(/[:.]/g, '')
    for (const file of [p.key, p.cert, p.combined]) {
      try {
        fs.renameSync(file, `${file}.bak-${stamp}`)
      } catch {
        /* 本来就不在 */
      }
    }
  }
  if (keyPem && certPem) {
    const cert = forge.pki.certificateFromPem(certPem)
    return { ...p, keyPem, certPem, cert, fingerprint: forge.md.sha256.create ? sha256(certPem) : sha256(certPem) }
  }
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = serial()
  cert.validity.notBefore = new Date(Date.now() - DAY)
  cert.validity.notAfter = new Date(Date.now() + 3650 * DAY)
  const attrs = [
    { name: 'commonName', value: 'context-tomb-stone MITM Root CA' },
    { name: 'organizationName', value: 'context-tomb-stone' },
  ]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  const newKeyPem = forge.pki.privateKeyToPem(keys.privateKey)
  const newCertPem = forge.pki.certificateToPem(cert)
  try {
    fs.chmodSync(dir, 0o700)
  } catch {
    /* Windows 上权限位不生效，忽略 */
  }
  writeAtomic(p.key, newKeyPem, 0o600)
  writeAtomic(p.cert, newCertPem, 0o644)
  return { ...p, keyPem: newKeyPem, certPem: newCertPem, cert, fingerprint: sha256(newCertPem) }
}

function sha256(text) {
  const md = forge.md.sha256.create()
  md.update(text, 'utf8')
  const hex = md.digest().toHex().toUpperCase()
  return hex.match(/.{2}/g).join(':').slice(0, 95)
}

/** 系统证书库里认它时用的 SHA-1 指纹（certutil 显示的就是这个）。 */
export function thumbprintSha1(certPem) {
  const cert = forge.pki.certificateFromPem(certPem)
  const der = forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes()
  const md = forge.md.sha1.create()
  md.update(der)
  return md.digest().toHex().toUpperCase()
}

const win = process.platform === 'win32'

function certutil(args) {
  return execFileSync('certutil', args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).toString('utf8')
}

export function isTrusted(ca) {
  if (!win) return false
  try {
    certutil(['-user', '-store', 'Root', thumbprintSha1(ca.certPem)])
    return true
  } catch {
    return false
  }
}

/** 装进「当前用户」信任库（不需要管理员）。只在本机，可 uninstall。 */
export function installTrust(ca) {
  if (!win) return { ok: false, reason: 'non-windows：请手动把根证书加进系统信任库' }
  try {
    certutil(['-user', '-addstore', 'Root', path.join(ca.dir, 'root-ca.pem')])
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: detail(err) }
  }
}

function detail(err) {
  const raw = String(err?.stderr ?? '') || String(err?.message ?? err ?? '')
  const line = raw.trim().split(/\r?\n/).filter(Boolean)[0] || '未知错误'
  return line
}

export function uninstallTrust(ca) {
  if (!win) return { ok: false, reason: 'non-windows：请手动从系统信任库移除' }
  try {
    certutil(['-user', '-delstore', 'Root', thumbprintSha1(ca.certPem)])
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: detail(err) }
  }
}


/**
 * 「我的根 + 系统根」合并成一份 PEM，给 SSL_CERT_FILE / CURL_CA_BUNDLE 这类替换型变量用。
 * 不合并的话，这些变量一设，别的 https 就全不认了。缓存到状态目录，refresh 时重新导出。
 */
export function buildCombinedBundle(ca, outFile, { refresh = false } = {}) {
  if (!win) return { ok: false, reason: '系统根合并目前只在 Windows 上实现；其它平台请把 root-ca.pem 手动加进信任库' }
  if (!refresh) {
    try {
      const st = fs.statSync(outFile)
      if (st.size > 1024) return { ok: true, path: outFile, cached: true }
    } catch {}
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-roots-'))
  const dirLit = tmpDir.split('\\').join('\\\\')
  const script = [
    "$ErrorActionPreference='SilentlyContinue';",
    `$d='${dirLit}';`,
    'Get-ChildItem Cert:\\LocalMachine\\Root,Cert:\\CurrentUser\\Root | ForEach-Object { Export-Certificate -Cert $_ -FilePath (Join-Path $d ($_.Thumbprint + ".cer")) -Type CERT | Out-Null }',
  ].join(' ')
  try {
    execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore', windowsHide: true, timeout: 30000 })
  } catch {}
  const pems = new Set([String(ca.certPem).trim()])
  let systemRoots = 0
  try {
    for (const name of fs.readdirSync(tmpDir)) {
      if (!/\.cer$/i.test(name)) continue
      try {
        const der = fs.readFileSync(path.join(tmpDir, name))
        if (der.length < 100) continue
        const b64 = der.toString('base64').match(/.{1,64}/g).join('\n')
        pems.add(`-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----`)
        systemRoots++
      } catch {}
    }
  } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  if (systemRoots === 0) return { ok: false, reason: '没能从 Windows 证书库导出任何根证书（powershell 不可用？）' }
  try {
    writeAtomic(outFile, [...pems].join('\n') + '\n', 0o644)
  } catch (err) {
    return { ok: false, reason: String(err?.message || err) }
  }
  return { ok: true, path: outFile, systemRoots }
}

const leafCache = new Map()

/** 某域名签一张叶证书（缓存到磁盘，397 天）。 */
export function leafFor(ca, host) {
  if (leafCache.has(host)) return leafCache.get(host)
  const safe = host.replace(/[^a-z0-9.-]/gi, '_')
  const keyPath = path.join(ca.leafDir, `${safe}.key.pem`)
  const certPath = path.join(ca.leafDir, `${safe}.crt.pem`)
  let keyPem = readOrNull(keyPath)
  let certPem = readOrNull(certPath)
  let ok = false
  if (keyPem && certPem) {
    try {
      const c = forge.pki.certificateFromPem(certPem)
      const expiry = c.validity.notAfter.getTime()
      ok = expiry > Date.now() + 7 * DAY
    } catch { ok = false }
  }
  if (!ok) {
    const keys = forge.pki.rsa.generateKeyPair(2048)
    const cert = forge.pki.createCertificate()
    cert.publicKey = keys.publicKey
    cert.serialNumber = serial()
    cert.validity.notBefore = new Date(Date.now() - DAY)
    cert.validity.notAfter = new Date(Date.now() + 397 * DAY)
    cert.setSubject([{ name: 'commonName', value: host }])
    cert.setIssuer(ca.cert.subject.attributes)
    const isIp = /^\d+\.\d+\.\d+\.\d+$/.test(host)
    cert.setExtensions([
      { name: 'basicConstraints', cA: false, critical: true },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: isIp ? 7 : 2, ip: isIp ? host : undefined, value: isIp ? undefined : host }] },
      { name: 'subjectKeyIdentifier' },
    ])
    cert.sign(forge.pki.privateKeyFromPem(ca.keyPem), forge.md.sha256.create())
    keyPem = forge.pki.privateKeyToPem(keys.privateKey)
    certPem = forge.pki.certificateToPem(cert)
    writeAtomic(keyPath, keyPem, 0o600)
    writeAtomic(certPath, certPem, 0o644)
  }
  const leaf = { key: keyPem, cert: certPem, host }
  leafCache.set(host, leaf)
  return leaf
}
