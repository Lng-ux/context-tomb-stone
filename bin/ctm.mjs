#!/usr/bin/env node
import '../lib/preflight.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { openStore, decompress } from '../lib/store.mjs'
import { defaultDb, stateHome } from '../lib/paths.mjs'
import { startProxy } from '../lib/proxy.mjs'
import { loadOrCreateCA, caPaths, isTrusted, installTrust, uninstallTrust, buildCombinedBundle } from '../lib/ca.mjs'
import { DEFAULT_MITM_HOSTS, resolveMitmHosts, readLearnedHosts, learnHost, clearFallthrough, readFallthrough, forgetFallthrough } from '../lib/mitm.mjs'
import net from 'node:net'

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const USAGE = `context-tomb-stone ${pkg.version}（请求侧代理 + 账本查询）

  ctm proxy --upstream <地址> [--port 18789] [--keep-bytes N] [--min-block N] [--preserve-recent N] [--log <文件>]
             [--no-mitm] [--mitm-hosts a,b [--mitm-hosts-only] | --mitm-all] [--mitm-insecure] [--no-ca-install]
             [--upstream 省略时自动检测 127.0.0.1:18787 上的 billion-context 并串联] [--no-chain]
  ctm ca [--install | --uninstall]
  ctm env
  ctm run -- <命令> [参数…]      启动器档：临时起代理，用环境变量只指给这条命令
  ctm preset [claude|codex|gemini|qwen|opencode|aider|cursor]   各客户端 baseURL 怎么填
  ctm hook claude|gemini         原生钩子档：从 stdin 读钩子 JSON，只把改动写回 stdout
  ctm list [--session <id>] [--limit 20]
  ctm show <id> [--head 4000]
  ctm search <关键词> [--limit 10]
  ctm prune [--full-days 7] [--keep-days 30] [--pin-factor 3] [--vacuum]
  ctm stats
  ctm where

把客户端 baseURL 指到 http://127.0.0.1:<端口>；代理只改请求里的工具结果，不写任何会话日志。
MITM 默认开（只解常用 API 域名、根证书自动装进当前用户信任库；--no-mitm / --no-ca-install 可关），
这样把它设成系统代理时，账号登录态的客户端也能被搬到墓碑。
账本：$(db)（CTM_HOME 可覆盖）
`

function probePort(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port })
    const done = (v) => { try { s.destroy() } catch {} ; resolve(v) }
    s.setTimeout(timeoutMs, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })
}

function arg(flags, name, dflt) {
  const i = flags.indexOf(name)
  return i >= 0 && flags[i + 1] !== undefined ? flags[i + 1] : dflt
}

function parseArgs(rest) {
  const pos = []
  const flags = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a.startsWith('--')) {
      flags.push(a)
      if (rest[i + 1] !== undefined && !rest[i + 1].startsWith('--')) {
        flags.push(rest[i + 1])
        i++
      }
    } else {
      pos.push(a)
    }
  }
  return { pos, flags }
}

/** 有 --log 就写文件，没有就走 stdout。 */
function makeLog(flags) {
  const file = arg(flags, '--log', null)
  if (!file) return console.log
  return (msg) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, `${new Date().toISOString()} ${msg}\n`, 'utf8')
    } catch {
      /* 日志写不了不影响转发 */
    }
  }
}

async function main(argv) {
  const [cmd, ...rest] = argv
  const { pos, flags } = parseArgs(rest)
  const dbPath = defaultDb()

  if (cmd === 'hook') {
    const flavor = (pos[0] || '').toLowerCase()
    if (flavor !== 'claude' && flavor !== 'gemini') {
      // stdout 只留给钩子 JSON；用法写 stderr，免得客户端把提示当结果
      console.error('用法：ctm hook claude | ctm hook gemini（从 stdin 读钩子 JSON，stdout 只写钩子 JSON）')
      return
    }
    const chunks = []
    for await (const c of process.stdin) chunks.push(c)
    let store
    try {
      store = openStore(defaultDb())
    } catch (err) {
      // 账本开不了（路径不可写/被占用）时只放行，不碰客户端的结果
      if (process.env.CTM_DEBUG) console.error('[ctm] hook store failed:', err?.message || err)
      return
    }
    let input = {}
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    } catch {
      return // 解析不了就安静放行，绝不因为墓碑让客户端报错
    }
    try {
      const { handleClaude, handleGemini } = await import('../lib/hooks.mjs')
      const out = flavor === 'claude' ? handleClaude(input, { store }) : handleGemini(input, { store })
      if (out) process.stdout.write(JSON.stringify(out))
    } catch (err) {
      // 钩子绝不能因为我们的问题把客户端的工具结果弄丢：调试信息只写 stderr，退出码保持 0
      if (process.env.CTM_DEBUG) console.error('[ctm] hook failed:', err?.message || err)
    }
    return
  }


  const store = openStore(dbPath)
  const { db, hasFts } = store

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(USAGE.replace('$(db)', dbPath))
    return
  }
  if (cmd === 'where') {
    console.log(`data: ${stateHome()}\nledger: ${dbPath}\nexists: ${fs.existsSync(dbPath)}`)
    return
  }

  if (cmd === 'run') {
    const { runWrapped } = await import('../lib/launcher.mjs')
    const opts = {
      minBlockBytes: Number(arg(rest, '--min-block', 512)),
      preserveRecent: Number(arg(rest, '--preserve-recent', 6)),
    }
    // 只有用户真写了 --keep-bytes 才算「显式预算」（会豁免净赚门槛）；默认值交给 DEFAULTS
    if (rest.includes('--keep-bytes')) opts.keepBytes = Number(arg(rest, '--keep-bytes'))
    process.exitCode = await runWrapped(rest, { opts, log: console.log })
    return
  }

  if (cmd === 'preset') {
    const port = Number(arg(flags, '--port', 18789))
    const base = `http://127.0.0.1:${port}`
    const which = (pos[0] || 'all').toLowerCase()
    const presets = {
      claude: ['export ANTHROPIC_BASE_URL=' + base, 'export ANTHROPIC_AUTH_TOKEN=<你的 API key>'],
      codex: ['export OPENAI_BASE_URL=' + base + '/v1', 'export OPENAI_API_KEY=<你的 API key>'],
      gemini: ['export GOOGLE_GEMINI_BASE_URL=' + base, 'export GEMINI_API_KEY=<你的 API key>'],
      qwen: ['export OPENAI_BASE_URL=' + base + '/v1', 'export OPENAI_API_KEY=<你的 API key>'],
      opencode: ['配置文件 provider.<id>.options.baseURL = "' + base + '/v1"', 'apiKey 填你自己的'],
      aider: ['export OPENAI_API_BASE=' + base + '/v1', 'export OPENAI_API_KEY=<你的 API key>'],
      cursor: ['设置 → Models → Override OpenAI Base URL 填 ' + base + '/v1（只对 key 形态）'],
    }
    const pick = which === 'all' ? Object.keys(presets) : [which]
    for (const k of pick) {
      if (!presets[k]) { console.log(`还没有 ${k} 的片段；可选：${Object.keys(presets).join(' / ')}`); continue }
      console.log(`\n# ${k}`)
      for (const line of presets[k]) console.log(line)
    }
    console.log('\n# 账号登录态（地址写死、填不了 baseURL）用启动器档：ctm run -- <命令>')
    console.log('# 或者把 ' + base + ' 设成系统代理（MITM 默认开，根证书进当前用户信任库）')
    return
  }

  if (cmd === 'proxy') {
    const port = Number(arg(flags, '--port', 18789))
    const opts = {
      minBlockBytes: Number(arg(flags, '--min-block', 512)),
      preserveRecent: Number(arg(flags, '--preserve-recent', 6)),
    }
    if (flags.includes('--keep-bytes')) opts.keepBytes = Number(arg(flags, '--keep-bytes'))

    const biliPort = Number(arg(flags, '--bili-port', 18787))
    let upstream = arg(flags, '--upstream', null)
    if (!upstream) {
      if (await probePort('127.0.0.1', biliPort)) {
        upstream = `http://127.0.0.1:${biliPort}/bili/https://api.deepseek.com`
        console.log(`检测到 billion-context 代理（127.0.0.1:${biliPort}）：墓碑在前、折叠在后，自动串起来`)
      } else {
        throw new Error('没给 --upstream，本机也没发现 billion-context 代理。例：ctm proxy --upstream https://api.deepseek.com')
      }
    }

    let chain = null
    const chained = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)\/bili\//.exec(upstream)
    if (chained && !flags.includes('--no-chain')) chain = { host: chained[1], port: Number(chained[2]), prefix: '/bili/' }

    // 折叠感知：只在 bili 会折叠的那一轮上新墓碑（要 --fold-aware 才开）
    let foldAware = null
    if (flags.includes('--fold-aware')) {
      const fb = /^http:\/\/(127\.0\.0\.1|localhost):(\d+)\/bili\//.exec(upstream)
      foldAware = {
        enabled: true,
        biliOrigin: fb ? `http://${fb[1]}:${fb[2]}` : null,
        growthTokens: Number(process.env.CTM_FOLD_GROWTH_TOKENS || 40000),
        minMassTokens: Number(process.env.CTM_FOLD_MIN_TOKENS || 22500),
        flex: Number(process.env.CTM_FOLD_FLEX || 1.25),
      }
      console.log(foldAware.biliOrigin
        ? `折叠感知已开：读 ${foldAware.biliOrigin}/__bili/sessions 判断这一轮它会不会折叠，只在那一轮新增墓碑`
        : '折叠感知已开，但上游不是 bili 串联形态：等于不开')
    }

    const caDir = path.join(stateHome(), 'ca')
    let mitm = null
    const mitmOn = !flags.includes('--no-mitm')
    if (mitmOn) {
      const learnedFile = path.join(stateHome(), 'mitm-hosts.json')
      const fallthroughFile = path.join(stateHome(), 'mitm-fallthrough.json')
      // 名单 = 内置 + 用户给的 + 以前从前缀里学到过的（学到的不受 --mitm-hosts-only 影响）
      const hosts = flags.includes('--mitm-all')
        ? new Set()
        : new Set([
            ...resolveMitmHosts(arg(flags, '--mitm-hosts', ''), { only: flags.includes('--mitm-hosts-only') }),
            ...readLearnedHosts(learnedFile),
          ])
      const ca = loadOrCreateCA(caDir)
      mitm = {
        ca, hosts, chain,
        allowAll: flags.includes('--mitm-all'),
        insecure: flags.includes('--mitm-insecure'),
        fallthroughFile,
        learnHost: (h) => learnHost(learnedFile, h),
      }
      if (!isTrusted(ca)) {
        if (flags.includes('--no-ca-install')) {
          console.log('⚠ 根证书还没进本机信任库：HTTPS 经代理会报证书错误（--no-ca-install 关掉了自动安装）。')
          console.log(`   手动装：certutil -user -addstore Root "${path.join(caDir, 'root-ca.pem')}"`)
        } else {
          const r = installTrust(ca)
          if (r.ok) clearFallthrough(fallthroughFile) // 装了证书，黑名单就该作废
          console.log(r.ok
            ? '已把根证书装进「当前用户」信任库（免管理员；ctm ca --uninstall 可移除）'
            : `⚠ 根证书自动安装失败：${r.reason}。HTTPS 经代理会报证书错误，手动装：certutil -user -addstore Root "${path.join(caDir, 'root-ca.pem')}"`)
        }
      }
      console.log(`MITM ${chain ? '已开（串联 billion-context）' : '已开'}：解开 ${mitm.allowAll ? '所有' : hosts.size + ' 个'} 域名的 TLS，名单外原样隧道`)
      if (mitm.allowAll) console.log('⚠ --mitm-all：所有 HTTPS 都会被解开，仅限本机调试。')
      if (mitm.insecure) console.log('⚠ --mitm-insecure：不校验上游证书，仅限自签测试。')
    }

    let server
    try {
      server = await startProxy({ port, upstream, store, opts, log: makeLog(flags), mitm, foldAware })
    } catch (err) {
      if (err?.code === 'EADDRINUSE') {
        console.error(`端口 ${port} 已被占用——一个端口只能有一个进程监听。`)
        console.error(`  想共用：本来就是无状态的，多个 harness 共用一个代理没问题（先 curl -s http://127.0.0.1:${port}/ 确认是本插件）。`)
        console.error('  想各自独立：用 `ctm run -- <命令>`（自动随机端口），或换 `--port`。')
        process.exitCode = 1
        return
      }
      throw err
    }
    const actual = server.address()?.port ?? port
    console.log(`上下文墓碑代理已起：http://127.0.0.1:${actual}  →  ${upstream}`)
    console.log(mitmOn
      ? `baseURL 填 http://127.0.0.1:${actual}；也可以把它设成系统代理，登录态客户端也能过（--no-mitm 关解密）。`
      : `baseURL 填 http://127.0.0.1:${actual}；Ctrl+C 停。`)
    process.on('SIGINT', () => server.close(() => process.exit(0)))
    return
  }

  if (cmd === 'env') {
    const ca = loadOrCreateCA(path.join(stateHome(), 'ca'))
    const cert = path.join(ca.dir, 'root-ca.pem')
    if (flags.includes('--combined')) {
      const bundle = buildCombinedBundle(ca, path.join(ca.dir, 'combined-ca.pem'), { refresh: flags.includes('--refresh') })
      if (!bundle.ok) {
        console.error(`合并根不可用：${bundle.reason}`)
        console.error('退回只给本机根时，SSL_CERT_FILE 这类替换型变量会让别的 https 验不过——别全局设。')
      } else {
        console.log('# 合并根＝本机根 + Windows 系统根。下面这些是「替换型」变量，必须用合并包：')
        console.log(`export SSL_CERT_FILE="${bundle.path}" CURL_CA_BUNDLE="${bundle.path}" REQUESTS_CA_BUNDLE="${bundle.path}"`)
        console.log(`$env:SSL_CERT_FILE="${bundle.path}"; $env:CURL_CA_BUNDLE="${bundle.path}"`)
        const total = (fs.readFileSync(bundle.path, 'utf8').match(/BEGIN CERTIFICATE/g) || []).length
        console.log(`# 含 ${total - 1} 张系统根 + 1 张本机根；重新导出加 --refresh`)
        console.log('')
      }
    }
    console.log('# Node 客户端不读 Windows 证书库；想让它们也信任本机 CA，加这个环境变量（追加型，安全）：')
    console.log(`export NODE_EXTRA_CA_CERTS="${cert}"      # bash / zsh`)
    console.log(`$env:NODE_EXTRA_CA_CERTS="${cert}"       # PowerShell（只对当前窗口生效）`)
    console.log('# curl 走 schannel 时会查吊销，遇到证书错误可以加 --ssl-no-revoke')
    return
  }

  if (cmd === 'ca') {
    const caDir = path.join(stateHome(), 'ca')
    const ca = loadOrCreateCA(caDir)
    const p = caPaths(caDir)
    if (flags.includes('--install')) {
      const r = installTrust(ca)
      if (r.ok) clearFallthrough(path.join(stateHome(), 'mitm-fallthrough.json')) // 装了证书，黑名单作废
      console.log(r.ok ? '已装进「当前用户」信任库（顺手清空了 MITM 黑名单）' : `安装失败：${r.reason}`)
      return
    }
    if (flags.includes('--uninstall')) {
      const r = uninstallTrust(ca)
      console.log(r.ok ? '已从「当前用户」信任库移除' : `移除失败：${r.reason}`)
      return
    }
    console.log(`根证书：${p.cert}`)
    console.log(`私钥：  ${p.key}（别外传）`)
    console.log(`叶证书：${p.leafDir}`)
    console.log(`SHA-256：${ca.fingerprint}`)
    console.log(`信任库：${isTrusted(ca) ? '已装（当前用户）' : '未装'}`)
    console.log('')
    console.log('装：  certutil -user -addstore Root "' + p.cert + '"   （或 ctm ca --install）')
    console.log('移除：ctm ca --uninstall')
    return
  }

  if (cmd === 'mitm') {
    const stateDir = stateHome()
    const ftFile = path.join(stateDir, 'mitm-fallthrough.json')
    const learnedFile = path.join(stateDir, 'mitm-hosts.json')
    const forget = arg(flags, '--forget', null)
    if (forget) {
      forgetFallthrough(ftFile, String(forget).toLowerCase())
      console.log(`已放行 ${forget}（下次握手会重新试解密）`)
      return
    }
    if (flags.includes('--clear')) {
      forgetFallthrough(ftFile, null)
      console.log('已清空 MITM 黑名单')
      return
    }
    const map = readFallthrough(ftFile)
    const now = Date.now()
    if (map.size === 0) console.log('黑名单：空（所有白名单域名都会尝试解密）')
    else {
      console.log('黑名单（握手失败过、正在走隧道的域名）：')
      for (const [host, v] of [...map.entries()].sort()) {
        const left = Math.max(0, Math.ceil((Number(v.until) - now) / 60000))
        console.log(`  ${host}  第 ${v.tries} 次失败  ${left > 0 ? left + ' 分钟后重试' : '已过期，下次连接重试'}`)
      }
      console.log('放行一个：ctm mitm --forget <host>    全清：ctm mitm --clear')
    }
    const learned = readLearnedHosts(learnedFile)
    if (learned.length) console.log(`从前缀学到、已加进名单：${learned.join(', ')}`)
    return
  }

  if (cmd === 'list') {
    const session = arg(flags, '--session', null)
    const limit = Number(arg(flags, '--limit', 20))
    const rows = session
      ? db.prepare('SELECT id, at, tool, reason, blob_hash, snippet, tombstone FROM ledger WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(session, limit)
      : db.prepare('SELECT id, at, tool, reason, blob_hash, snippet, tombstone FROM ledger ORDER BY id DESC LIMIT ?').all(limit)
    for (const r of rows) {
      console.log(`#${r.id} ${new Date(Number(r.at)).toLocaleString()} ${r.tool || '?'} [${r.reason}] ${String(r.snippet).slice(0, 70)}`)
    }
    if (rows.length === 0) console.log('（空）')
    return
  }

  if (cmd === 'show') {
    const id = Number(pos[0])
    const row = db.prepare('SELECT * FROM ledger WHERE id = ?').get(id)
    if (!row) throw new Error(`没有 #${id}`)
    const headArg = arg(flags, '--head', 4000)
    const head = String(headArg).toLowerCase() === 'all' ? Infinity : Number(headArg)
    if (!Number.isFinite(head) && head !== Infinity) throw new Error(`--head 不是合法数字：${headArg}（要全文写 --head all）`)
    console.log(`#${row.id}  ${new Date(Number(row.at)).toLocaleString()}  ${row.tool}`)
    console.log(`会话 ${row.session_id}  turn ${row.turn} step ${row.step}  call ${row.call_id}`)
    console.log(`墓碑 ${row.tombstone}`)
    console.log(`facts ${row.facts}`)
    const blob = row.blob_hash ? db.prepare('SELECT bytes, raw_size, codec FROM blobs WHERE hash = ?').get(row.blob_hash) : null
    if (!blob) {
      const { recoverByHash } = await import('../lib/logs.mjs')
      const found = row.blob_hash ? recoverByHash({ hash: row.blob_hash }) : null
      if (found) {
        console.log(`\n（账本里已被保留期清掉；从会话日志只读取回，未改动任何日志）`)
        console.log(`来源 ${found.file}\n`)
        console.log(found.text.slice(0, head))
        return
      }
      console.log(`\n（只证明档：原文已被保留期清掉，会话日志里也没找到，只剩墓碑和 sha256:${String(row.blob_hash).slice(0, 12)}）`)
      return
    }
    db.prepare('UPDATE ledger SET last_read = ? WHERE id = ?').run(Date.now(), id)
    const text = decompress(blob.bytes)
    if (blob.codec === 'headtail') {
      console.log(`\n原文 ${blob.raw_size} 字节，太大，账本只存了头尾（各 8 KB）：\n`)
    } else {
      console.log(`\n原文 ${blob.raw_size} 字节，显示前 ${head} 字符：\n`)
    }
    console.log(text.slice(0, blob.codec === 'headtail' ? text.length : head))
    if (!flags.includes('--no-hint')) {
      process.stderr.write(
        '\n（要喂给模型：把这段作为新消息追加到对话末尾，别改写历史中段——中段一改，从那一块起的缓存全部重算。）\n',
      )
    }
    return
  }

  if (cmd === 'prune') {
    const { pruneExpired } = await import('../lib/retention.mjs')
    const opts = {
      fullDays: Number(arg(flags, '--full-days', 7)),
      keepDays: Number(arg(flags, '--keep-days', 30)),
      pinFactor: Number(arg(flags, '--pin-factor', 3)),
      vacuum: flags.includes('--vacuum'),
    }
    for (const [name, value] of Object.entries({ fullDays: opts.fullDays, keepDays: opts.keepDays, pinFactor: opts.pinFactor })) {
      if (!Number.isFinite(value) || value < 0) throw new Error(`--${name.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())} 不是合法数字：${value}`)
    }
    if (flags.includes('--dry-run')) {
      const n = db.prepare('SELECT COUNT(*) AS n FROM blobs').get().n
      const size = db.prepare('SELECT COALESCE(SUM(raw_size),0) AS n FROM blobs').get().n
      console.log(`只预览：账本里现在 ${n} 块原文（${(size / 1048576).toFixed(2)} MB），按今天的参数清掉的是到期且最近没读过的部分。真要清就加 --yes 重跑一次。`)
      return
    }
    const out = pruneExpired({ store, ...opts })
    console.log(
      `清理完成：保留 ${out.kept} 块，清掉 ${out.pruned} 块的原文（${(out.freedBytes / 1048576).toFixed(2)} MB），墓碑和哈希都还在`,
    )
    if (out.pruned === 0) console.log('（没有到期的：7 天内的、30 天内查过的、以及查过按 3 倍保留的都留着）')
    return
  }

  if (cmd === 'search') {
    const kw = pos[0]
    if (!kw) throw new Error('要一个关键词')
    const limit = Number(arg(flags, '--limit', 10))
    if (!hasFts) {
      const rows = db.prepare('SELECT id, snippet FROM ledger WHERE snippet LIKE ? ORDER BY id DESC LIMIT ?').all(`%${kw}%`, limit)
      for (const r of rows) console.log(`#${r.id} ${r.snippet}`)
      return
    }
    const rows = db
      .prepare('SELECT l.id, l.tool, l.tombstone FROM ledger_fts f JOIN ledger l ON l.id = f.rowid WHERE ledger_fts MATCH ? ORDER BY l.id DESC LIMIT ?')
      .all(`"${kw}"`, limit)
    for (const r of rows) console.log(`#${r.id} ${r.tool} ${r.tombstone}`)
    if (rows.length === 0) console.log('（没搜到）')
    return
  }

  if (cmd === 'stats') {
    const count = db.prepare('SELECT COUNT(*) AS n FROM ledger').get().n
    const bytes = db.prepare('SELECT COALESCE(SUM(raw_size),0) AS n FROM blobs').get().n
    const compressed = db.prepare('SELECT COALESCE(SUM(LENGTH(bytes)),0) AS n FROM blobs').get().n
    const sessions = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n
    const pruned = db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE state = 'pruned'").get().n
    const headtail = db.prepare("SELECT COUNT(*) AS n FROM blobs WHERE codec = 'headtail'").get().n
    console.log(`账本条目 ${count}｜会话 ${sessions}｜原文 ${(Number(bytes) / 1048576).toFixed(2)} MB → 压缩后 ${(Number(compressed) / 1048576).toFixed(2)} MB`)
    console.log(`只证明档 ${pruned} 条｜头尾档 ${headtail} 块（>256 KB 的只存头尾）`)
    return
  }

  throw new Error(`不认识的命令：${cmd}`)
}

try {
  await main(process.argv.slice(2))
} catch (err) {
  console.error(`ctm: ${err.message}`)
  process.exitCode = 1
}
