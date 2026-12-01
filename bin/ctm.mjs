#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { openStore, decompress } from '../lib/store.mjs'
import { defaultDb, stateHome } from '../lib/paths.mjs'
import { startProxy } from '../lib/proxy.mjs'

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const USAGE = `context-tomb-stone ${pkg.version}（请求侧代理 + 账本查询）

  ctm proxy --upstream <地址> [--port 18789] [--keep-bytes N] [--min-block N] [--preserve-recent N]
  ctm list [--session <id>] [--limit 20]
  ctm show <id> [--head 4000]
  ctm search <关键词> [--limit 10]
  ctm prune [--full-days 7] [--keep-days 30] [--pin-factor 3] [--vacuum]
  ctm stats
  ctm where

把客户端 baseURL 指到 http://127.0.0.1:<端口>；代理只改请求里的工具结果，不写任何会话日志。
账本：$(db)（CTM_HOME 可覆盖）
`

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

async function main(argv) {
  const [cmd, ...rest] = argv
  const { pos, flags } = parseArgs(rest)
  const dbPath = defaultDb()

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(USAGE.replace('$(db)', dbPath))
    return
  }
  if (cmd === 'where') {
    console.log(`data: ${stateHome()}\nledger: ${dbPath}\nexists: ${fs.existsSync(dbPath)}`)
    return
  }

  const store = openStore(dbPath)
  const { db, hasFts } = store

  if (cmd === 'proxy') {
    const upstream = arg(flags, '--upstream', null)
    if (!upstream) throw new Error('要 --upstream，例如 https://api.deepseek.com')
    const port = Number(arg(flags, '--port', 18789))
    const opts = {
      keepBytes: Number(arg(flags, '--keep-bytes', 262144)),
      minBlockBytes: Number(arg(flags, '--min-block', 512)),
      preserveRecent: Number(arg(flags, '--preserve-recent', 6)),
    }
    const server = await startProxy({ port, upstream, store, opts })
    console.log(`上下文墓碑代理已起：http://127.0.0.1:${port}  →  ${upstream}`)
    console.log('把客户端的 baseURL 指到上面这个地址即可；Ctrl+C 停。')
    process.on('SIGINT', () => {
      server.close(() => process.exit(0))
    })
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
    const head = Number(arg(flags, '--head', 4000))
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
