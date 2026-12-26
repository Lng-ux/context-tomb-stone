/**
 * 1.0.0 全面审计修复回归测试：覆盖三组审计（账本/FTS/保留期/日志找回、会话层、钩子/代理/CLI）实测复现过的坑。
 * 全部在独立临时目录与临时账本上跑，绝不触碰用户主账本。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-audit-fix-'))
const repoUrl = pathToFileURL(path.resolve('.')).href
process.env.CTM_HOME = path.join(tmpRoot, 'home-main')
process.env.LOCALAPPDATA = path.join(tmpRoot, 'localapp')
process.env.CTM_AUTO = '0' // 测试进程内不触发钩子（测试里直接调函数）

const { openStore, repairStore } = await import('../lib/store.mjs')
const { writeLedger } = await import('../lib/transform.mjs')
const { pruneExpired, archivePathFor } = await import('../lib/retention.mjs')
const { searchLedger } = await import('../lib/search.mjs')
const { sha256 } = await import('../lib/store.mjs')
const { recoverByHash, listSessionLogFiles } = await import('../lib/logs.mjs')
const { decideTomb, hasErrorMarker } = await import('../lib/tomb-core.mjs')
const { tombstoneSession } = await import('../lib/session-tomb.mjs')
const { handleClaude } = await import('../lib/hooks.mjs')
const { planSelection } = await import('../lib/select.mjs')

const cliPath = path.resolve('bin/ctm.mjs')
const runCli = (args, envExtra = {}) => {
  try {
    const out = execFileSync(process.execPath, [cliPath, ...args], {
      env: { ...process.env, ...envExtra },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
    })
    return { code: 0, out, err: '' }
  } catch (err) {
    return { code: err.status ?? 1, out: err.stdout || '', err: err.stderr || String(err.message || err) }
  }
}

let pass = 0
const ok = (cond, label) => {
  assert.ok(cond, label)
  pass++
  console.log('ok  ', label)
}

// ── 1. FTS H1：UPDATE 触发器同步 tombstone；DELETE 不报错；老库迁移自动 rebuild ──
{
  const store = openStore(path.join(tmpRoot, 'fts.sqlite'))
  const r = writeLedger(store, 's-fts', 'ops_bash', '配置内容 alpha beta gamma 需要很长才能进账本 '.repeat(40), Date.now())
  const h8 = sha256('配置内容 alpha beta gamma 需要很长才能进账本 '.repeat(40)).slice(0, 8)
  const hits = searchLedger(store.db, h8, { limit: 10, hasFts: store.hasFts, hasWordFts: store.hasWordFts })
  ok(hits.some((x) => x.id === r.id && x.via && x.via !== 'like'), 'H1：tombstone 里的短哈希 sha256 前缀能被 FTS 直接搜到（via 非 like）')

  const beforeDoc = store.db.prepare('SELECT COUNT(*) AS n FROM ledger_fts_docsize').get().n
  store.db.prepare('DELETE FROM ledger WHERE id = ?').run(r.id)
  const afterDoc = store.db.prepare('SELECT COUNT(*) AS n FROM ledger_fts_docsize').get().n
  ok(afterDoc === beforeDoc - 1, 'H1：对正常写入的行执行 DELETE FROM ledger 不报 database disk image is malformed，且 FTS 同步减少')

  // 老库升级模拟：手工建没有 ledger_au、且 tombstone 没进 FTS 的旧库
  const legacyPath = path.join(tmpRoot, 'legacy.sqlite')
  const legacy = new DatabaseSync(legacyPath)
  legacy.exec(`
    CREATE TABLE blobs (hash TEXT PRIMARY KEY, bytes BLOB, raw_size INTEGER NOT NULL, codec TEXT NOT NULL, refcount INTEGER NOT NULL DEFAULT 1, first_seen INTEGER NOT NULL);
    CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, session_id TEXT NOT NULL, turn INTEGER, step INTEGER, call_id TEXT, tool TEXT, args_digest TEXT, reason TEXT NOT NULL, blob_hash TEXT, facts TEXT, tombstone TEXT, snippet TEXT, state TEXT NOT NULL DEFAULT 'kept', harness TEXT, log_path TEXT, seq INTEGER);
    CREATE VIRTUAL TABLE ledger_fts USING fts5(snippet, tombstone, content='ledger', content_rowid='id', tokenize='trigram');
    CREATE TRIGGER ledger_ai AFTER INSERT ON ledger BEGIN INSERT INTO ledger_fts(rowid, snippet, tombstone) VALUES (new.id, new.snippet, new.tombstone); END;
  `)
  const oldText = 'legacy tombstone marker 独特词甲乙丙丁 '.repeat(30)
  legacy.prepare("INSERT INTO ledger(at, session_id, reason, snippet, state) VALUES (?, 'legacy', 'budget', ?, 'kept')").run(Date.now(), oldText.slice(0, 160))
  const legacyId = Number(legacy.prepare('SELECT last_insert_rowid() AS id').get().id)
  legacy.prepare('UPDATE ledger SET tombstone = ? WHERE id = ?').run(`[已归档] #${legacyId} bash — sha256:deadbeef99`, legacyId)
  legacy.close()

  // 用新 openStore 打开：应自动补 ledger_au 并触发一次 rebuild 把历史 tombstone 刷进索引
  const migrated = openStore(legacyPath)
  migrated.db.prepare('UPDATE ledger SET snippet = ? WHERE id = ?').run('更新后的 snippet 内容', legacyId)
  migrated.db.prepare('DELETE FROM ledger WHERE id = ?').run(legacyId) // 修复前：DELETE 必报 malformed
  ok(true, 'H1/M1：老库（无 ledger_au 触发器、历史 tombstone 未入索引）迁移后 UPDATE 与 DELETE 都不报错')
  migrated.db.close()
}

// ── 2. prune 幽灵命中 + H3 新行不被老 blob 拖死 + 孤儿 blob 清理 ──
{
  const store = openStore(path.join(tmpRoot, 'prune.sqlite'))
  const DAY = 86400000
  const now = Date.now()
  const headMarker = 'HEADMARKER_UNIQUE_TOKEN_ZQW'
  const wOld = writeLedger(store, 's-old', 'bash', headMarker + ' ' + 'a'.repeat(6000), now - 40 * DAY)
  // 同一段原文今天又被另一个会话写了一遍（共享同一个 40 天前的 blob）
  const wNew = writeLedger(store, 's-new', 'bash', headMarker + ' ' + 'a'.repeat(6000), now)
  // 让两条 ledger 行都有自己的 blob_hash（writeLedger 同 session 复用、跨 session 会新建 ledger 行并共享 blob）
  assert.notEqual(wOld.id, wNew.id)

  // 另一条独立的纯过期行用于验证 prune 后 FTS 搜不到
  const expired = writeLedger(store, 's-exp', 'bash', 'GHOST_SHOULD_DISAPPEAR_' + 'z'.repeat(5000), now - 40 * DAY)
  const orphanText = 'orphan blob content not referenced'
  store.db.prepare("INSERT INTO blobs(hash, bytes, raw_size, codec, refcount, first_seen) VALUES ('deadbeef00', X'00', 50, 'zstd', 1, ?)").run(now - 100 * DAY)

  const out = pruneExpired({ store, now })
  const newRow = store.db.prepare('SELECT state, snippet FROM ledger WHERE id = ?').get(wNew.id)
  const oldRow = store.db.prepare('SELECT state, snippet FROM ledger WHERE id = ?').get(wOld.id)
  ok(newRow.state === 'kept' && newRow.snippet != null, 'H3：复用 40 天前 blob 的今天新写入行不被 prune 误标成 pruned')
  ok(oldRow.state === 'pruned', 'H3：40 天前、没查过的老行正常被清理')
  ok(store.db.prepare('SELECT 1 FROM blobs WHERE hash = ?').get(sha256(headMarker + ' ' + 'a'.repeat(6000))), 'H3：共享 blob 仍被新行引用时不删除 blob 字节')
  ok(out.orphans >= 1 && !store.db.prepare("SELECT 1 FROM blobs WHERE hash = 'deadbeef00'").get(), 'M2：没有任何账本行引用的孤儿 blob 被清掉')

  const ghostHits = searchLedger(store.db, 'GHOST_SHOULD_DISAPPEAR_', { limit: 10, hasFts: store.hasFts, hasWordFts: store.hasWordFts })
  ok(!ghostHits.some((x) => x.id === expired.id), 'H1/prune：prune 清空 snippet 后 FTS 不再幽灵命中已清理行（UPDATE 触发器生效）')
  store.db.close()
}

// ── 3. >256KB headtail：完整原文落盘存档不丢中段，ctm show 取回中段特征词，prune 后同步清理 ──
{
  const home = path.join(tmpRoot, 'home-headtail')
  fs.mkdirSync(home, { recursive: true })
  // 在隔离子进程里用 CTM_HOME 测试 CLI，不污染主库
  const script = `
    process.env.CTM_HOME = ${JSON.stringify(home)}
    const { openStore } = await import(${JSON.stringify(repoUrl + '/lib/store.mjs')})
    const { writeLedger } = await import(${JSON.stringify(repoUrl + '/lib/transform.mjs')})
    const { archivePathFor } = await import(${JSON.stringify(repoUrl + '/lib/retention.mjs')})
    const fs = await import('node:fs')
    const store = openStore(process.env.CTM_HOME + '/ledger.sqlite')
    const midTag = 'MIDDLE_OF_BIG_FILE_UNIQUE_778899'
    const text = 'H'.repeat(120000) + midTag + 'T'.repeat(180000) // 300KB > 256KB
    const r = writeLedger(store, 's-ht', 'ops_bash', text, Date.now())
    const ap = archivePathFor(r.hash)
    const archOk = fs.existsSync(ap)
    const row = store.db.prepare('SELECT codec FROM blobs WHERE hash = ?').get(r.hash)
    store.db.close()
    console.log(JSON.stringify({ id: r.id, archOk, codec: row?.codec, ap }))
  `
  const res = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' }))
  ok(res.codec === 'headtail' && res.archOk, '大原文 (>256KB) 写入走 headtail 且本地 archive 保存了完整全文备份')

  const showRes = runCli(['show', String(res.id), '--limit', 'all'], { CTM_HOME: home })
  ok(showRes.code === 0 && showRes.out.includes('MIDDLE_OF_BIG_FILE_UNIQUE_778899'), 'ctm show 对 headtail 条目输出包含中段内容（不再只能看头尾 16KB）')

  // prune 清理到期后：archive 文件同步被删除（不留只涨不降的孤儿文件）
  const pruneScript = `
    process.env.CTM_HOME = ${JSON.stringify(home)}
    const { openStore } = await import(${JSON.stringify(repoUrl + '/lib/store.mjs')})
    const { pruneExpired } = await import(${JSON.stringify(repoUrl + '/lib/retention.mjs')})
    const store = openStore(process.env.CTM_HOME + '/ledger.sqlite')
    // 把该行时间改到 100 天前并设 codec/行状态满足清理条件
    store.db.exec("UPDATE ledger SET at = 1789634910861, last_read = NULL")
    const out = pruneExpired({ store, now: Date.now(), fullDays: 7, keepDays: 30, pinFactor: 3 })
    store.db.close()
    console.log(JSON.stringify(out))
  `
  const pOut = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', pruneScript], { encoding: 'utf8' }))
  ok(pOut.pruned === 1 && !fs.existsSync(res.ap), '到期 prune 删 blob 时同步清理 archive 全文备份文件，不留磁盘尾巴')
}

// ── 4. 搜索 H2/M5：1–2 字中文不漏召回、%/_ 不当通配符、特殊符号不走 porter 改写 ──
{
  const store = openStore(path.join(tmpRoot, 'search.sqlite'))
  const texts = [
    '普通行：今天检查了会话列表的负载情况',
    '另一行：会话 配置没有同步',
    '第三行：这里的会话数量变多了',
    '含 100% 完成度的文本记录',
    '另一份 100X 完成度不要误命中',
    '路径含 foo_bar 变量名',
  ]
  texts.forEach((t, i) => writeLedger(store, 's-srch', 'bash', t + ' ' + 'padding '.repeat(30) + i, 1000 + i))
  const opts = { limit: 10, hasFts: store.hasFts, hasWordFts: store.hasWordFts }
  const cjk = searchLedger(store.db, '会话', opts)
  ok(cjk.filter((r) => r.snippet && r.snippet.includes('会话')).length >= 3, 'H2：2 字中文词「会话」返回全部真实包含它的行，不被个别 porter 巧合命中挡住')

  const pct = searchLedger(store.db, '100%', opts)
  ok(pct.length === 1 && pct[0].snippet.includes('100%'), 'M5：搜「100%」时 % 不被当成 SQL LIKE 通配符误命中 100X')
  const special = searchLedger(store.db, 'a*', opts)
  ok(special.every((r) => (r.snippet || '').includes('a*')), 'M5：搜「a*」不被 porter 改写成任意 a 开头单词的模糊查询')
  store.db.close()
}

// ── 5. 报错末尾标记精确识别（含超时/信号）+ 不误杀引用历史报错的正常输出 ──
{
  ok(hasErrorMarker('编译失败详情...\n[exit code: 1]'), 'hasErrorMarker：末尾 [exit code: 1] 判报错')
  ok(hasErrorMarker('running...\n[timed out after 60000ms]'), 'hasErrorMarker：末尾 timed out after 判报错')
  ok(!hasErrorMarker('历史日志摘录：\n[exit code: 1]\n上面那次失败了，本次重跑通过\n[exit code: 0]'), 'hasErrorMarker：正文中间引用历史非零退出、本次 exit 0 不误杀')
  const store = openStore(path.join(tmpRoot, 'err.sqlite'))
  const d = decideTomb(store, { sessionId: 's1', name: 'ops_bash', text: 'test failed diff body '.repeat(500) + '\n[exit code: 1]' })
  ok(!d.ok && d.reason === 'error', 'decideTomb：isError=false 但末尾非零退出码不搬（模型能看到报错原文）')
  store.db.close()
}

// ── 6. session-tomb：报错不搬、字符串 content、真实工具名与 fileHint、PTC 子调用不搬、回本子集不清零 ──
{
  const store = openStore(path.join(tmpRoot, 'sess.sqlite'))
  const events = []
  const add = (type, data, time) => { events.push({ type, data, time }) }
  add('tool/call', { callId: 'c1', name: 'ops_read', arguments: { file_path: 'src/deep/module.ts' } }, 10)
  add('tool/result', { message: { role: 'tool', toolCallId: 'c1', content: '源码正文 line\n'.repeat(3000) } }, 20) // 字符串 content
  add('tool/result', { message: { role: 'tool', toolCallId: 'err1', isError: true, content: [{ type: 'text', text: '报错堆栈 '.repeat(3000) }] } }, 30)
  add('tool/ptc-dispatch', { parentCallId: 'c0', subCallId: 'sub-1', name: 'read' }, 35)
  add('tool/result', { message: { role: 'tool', toolCallId: 'sub-1', content: [{ type: 'text', text: 'PTC子调用中间数据 '.repeat(3000) }] } }, 40)
  for (let i = 0; i < 8; i++) add('user/message', { message: { role: 'user', content: [{ type: 'text', text: '后续上下文内容 '.repeat(200) }] } }, 50 + i)
  const bySeq = new Map(events.map((e, i) => [i, e]))
  const session = {
    header: { id: 'sess-fix' },
    surface: { nodes: events.map((_, i) => i) },
    eventAt: (seq) => bySeq.get(seq),
    append(type, data) {
      const seq = events.length
      const ev = { type, data, time: 100 + seq }
      events.push(ev)
      bySeq.set(seq, ev)
      return ev
    },
  }
  const out = tombstoneSession(session, { store, opts: { keepBytes: 1000, preserveRecent: 0, minChars: 512, paybackSteps: 100 } })
  ok(out.moved === 1, `tombstoneSession：只搬 1 条普通结果（报错块与 PTC 子调用结果都不搬，实际搬 ${out.moved}）`)
  const row = store.db.prepare('SELECT tool, tombstone FROM ledger WHERE session_id = ?').get('sess-fix')
  ok(row.tool === 'ops_read' && row.tombstone.includes('module.ts'), 'tombstoneSession：写真实工具名 ops_read 且墓碑带文件提示，不再写死 dsh-tool')
  store.db.close()
}

// ── 7. Claude 钩子：Read 的 file.content、MCP 顶层数组、多字段同时替换、字符串退出码 ──
{
  const store = openStore(path.join(tmpRoot, 'hook.sqlite'))
  const big1 = 'FILE_BODY_' + 'a'.repeat(6000)
  const big2 = 'STDERR_BODY_' + 'b'.repeat(6000)
  const r1 = handleClaude({ tool_name: 'Read', tool_response: { type: 'text', file: { filePath: '/a.txt', content: big1, numLines: 100 } } }, { store })
  ok(r1 && r1.hookSpecificOutput.updatedToolOutput.file.content.startsWith('[已归档]') && r1.hookSpecificOutput.updatedToolOutput.file.filePath === '/a.txt', 'Claude 钩子：识别 Read 的 file.content 嵌套结构并保留 file 其余字段')

  const r2 = handleClaude({ tool_name: 'mcp__srv__tool', tool_response: [{ type: 'text', text: big1 }, { type: 'text', text: big2 }] }, { store })
  ok(r2 && r2.hookSpecificOutput.updatedToolOutput.every((b) => b.text.startsWith('[已归档]')), 'Claude 钩子：MCP 顶层数组的所有大文本块全部替换')

  const r3 = handleClaude({ tool_name: 'Bash', tool_response: { stdout: big1, stderr: big2, interrupted: false } }, { store })
  const u3 = r3.hookSpecificOutput.updatedToolOutput
  ok(u3.stdout.startsWith('[已归档]') && u3.stderr.startsWith('[已归档]'), 'Claude 钩子：stdout 与 stderr 同时够大时两块都搬，不再只换最长的一块')

  ok(handleClaude({ tool_name: 'Bash', tool_response: { stdout: big1, exitCode: '1' } }, { store }) === null, 'Claude 钩子：字符串型 exitCode="1" 识别为非零退出不搬')
  ok(handleClaude({ tool_name: 'Bash', is_error: true, tool_response: { stdout: big1 } }, { store }) === null, 'Claude 钩子：顶层 input.is_error=true 识别为报错不搬')
  store.db.close()
}

// ── 8. 回本子集不再全有或全无清零 + 折后数组缩短下标不卡死新块 ──
{
  // 8 个真实连续 index（0..7）：index 0 是断点极靠前的拖累块，index 1 是中等普通块，index 2..7 是 6 块靠后的高效块
  const results = [{ index: 0, bytes: 200000, after: 3000000 }, { index: 1, bytes: 1000, after: 150000 }]
  for (let i = 0; i < 6; i++) results.push({ index: i + 2, bytes: 60000, after: 5000 })
  for (let i = 0; i < 6; i++) results.push({ index: i + 20, bytes: 60000, after: 5000 }) // 断点靠后：效率极高
  results.push({ index: 0, bytes: 200000, after: 3000000 }) // 断点极靠前：单独带它会拖垮整组
  const p = planSelection(results, { windowBytes: 300000, preserveRecent: 0, paybackSteps: 8, cacheHitRatio: 0.1 })
  ok(p.chosen.length >= 6 && !p.chosen.some((c) => c.index === 0) && p.paybackSteps <= 8, `回本：旧算法全有或全无清零的场景，新算法避开高断点拖累块、挑出可回本子集（实际挑 ${p.chosen.length} 块，回本 ${p.paybackSteps.toFixed(1)} 步）`)

  // 代理层场景：bili 折叠后块数从 50 缩到 8（index 重排为 0..7），sinceBlock=0 不再卡死新块
  const afterFold = Array.from({ length: 8 }, (_, i) => ({ index: i, bytes: 40000, after: (7 - i) * 40000 + 5000 }))
  const pfNew = planSelection(afterFold, { windowBytes: 1000, preserveRecent: 2, paybackSteps: 20, sinceBlock: 0 })
  const pfOld = planSelection(afterFold, { windowBytes: 1000, preserveRecent: 2, paybackSteps: 20, sinceBlock: 40 })
  ok(pfNew.chosen.length > 0 && pfNew.chosen.every((c) => c.index < 6) && pfOld.chosen.length === 0, `代理层：bili 折后块数从 50 缩到 8 时，旧下标 sinceBlock=40 卡死挑 0 块，新逻辑 sinceBlock=0 正常挑中 ${pfNew.chosen.length} 块`)
}

// ── 9. 日志找回：pretty JSON、截断行、兄弟会话目录不误配、async 只读 ──
{
  const logDir = path.join(tmpRoot, 'logs', 'session-abcd')
  const sibDir = path.join(tmpRoot, 'logs', 'session-abcd-5678')
  fs.mkdirSync(logDir, { recursive: true })
  fs.mkdirSync(sibDir, { recursive: true })
  const content = 'PRETTY_JSON_ORIGINAL_BODY ' + 'm'.repeat(5000)
  fs.writeFileSync(path.join(logDir, 'session-abcd-pretty.json'), JSON.stringify({ messages: [{ content: content }] }, null, 2))
  fs.writeFileSync(path.join(sibDir, 'session-abcd-5678.jsonl'), JSON.stringify({ text: 'sibling' }) + '\n')

  const files = listSessionLogFiles([path.join(tmpRoot, 'logs')], 'session-abcd')
  ok(files.length > 0 && files.every((f) => f.includes('session-abcd') && !f.includes('session-abcd-5678')), 'L2：listSessionLogFiles 只匹配完整路径段，不把兄弟会话 session-abcd-5678 的文件混进来')

  const found = await recoverByHash({ hash: sha256(content), roots: [logDir] })
  ok(found && found.text === content, 'M3：pretty-print 多行 .json 日志中的原文也能按 sha256 精确找回')

  const truncDir = path.join(tmpRoot, 'logs', 'session-trunc')
  fs.mkdirSync(truncDir, { recursive: true })
  const lineTxt = 'TRUNCATED_LINE_TEXT_' + 'k'.repeat(4000)
  // 构造一行末尾截断、非合法 JSON，但里面有完整转义字符串字面量的日志
  fs.writeFileSync(path.join(truncDir, 'session-trunc.jsonl'), '{"role":"tool","content":' + JSON.stringify(lineTxt) + ',"extra": "未完')
  const found2 = await recoverByHash({ hash: sha256(lineTxt), roots: [truncDir] })
  ok(found2 && found2.text === lineTxt, 'M3：末尾截断的非完整 JSON 行也能用字符串字面量兜底找回原文')
}

// ── 10. CLI 边界：--help 不建库、--limit 拒绝 0/负数/NaN、--seq 冲突保护、arg 不吃下一个 --flag ──
{
  const home = path.join(tmpRoot, 'home-cli')
  const h1 = runCli(['--help'], { CTM_HOME: home })
  ok(h1.code === 0 && !fs.existsSync(path.join(home, 'ledger.sqlite')), 'CLI：ctm --help 正常输出且不会在 CTM_HOME 创建 ledger.sqlite')

  // 造一条测试数据
  runCli(['stats'], { CTM_HOME: home })
  const seedScript = `
    process.env.CTM_HOME = ${JSON.stringify(home)}
    const { openStore } = await import(${JSON.stringify(repoUrl + '/lib/store.mjs')})
    const { writeLedger } = await import(${JSON.stringify(repoUrl + '/lib/transform.mjs')})
    const store = openStore(process.env.CTM_HOME + '/ledger.sqlite')
    writeLedger(store, 'sess-A', 'bash', 'sess A content body '.repeat(200), 1, { seq: 7 })
    writeLedger(store, 'sess-B', 'bash', 'sess B content body '.repeat(200), 2, { seq: 7 })
    store.db.close()
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', seedScript], { encoding: 'utf8' })

  ok(runCli(['show', '1', '--limit', '0'], { CTM_HOME: home }).code !== 0, 'CLI：show --limit 0 直接报错，不再输出空内容并提示原地踏步 --offset 0')
  ok(runCli(['show', '1', '--limit', '-5'], { CTM_HOME: home }).code !== 0, 'CLI：show --limit -5 拒绝负数')
  ok(runCli(['list', '--limit', '-1'], { CTM_HOME: home }).code !== 0, 'CLI：list --limit -1 拒绝负数（不会把整表 LIMIT -1 全倒出来）')
  ok(runCli(['list', '--limit', 'abc'], { CTM_HOME: home }).code !== 0, 'CLI：list --limit abc 给出友好报错')
  ok(runCli(['show', '1', '--seq', '7'], { CTM_HOME: home }).code !== 0, 'CLI：show 同时给位置参数 id 和 --seq 时明确报冲突')
  ok(runCli(['show', '--seq', '7'], { CTM_HOME: home }).code !== 0, 'CLI：show --seq 跨多个会话命中时不静默拿别的会话那条，提示加 --session')
  const sessFlag = runCli(['list', '--session', '--seq', '7'], { CTM_HOME: home })
  ok(sessFlag.code === 0, 'CLI：list --session --seq 7 不会把 "--seq" 当成 session 值导致 SQL 报错')
}

// ── 11. DSH host.apply 真实注册 ctm_show 工具并执行 execute（调用链验证） ──
{
  const home = path.join(tmpRoot, "home-host-tool")
  process.env.CTM_HOME = home
  const store = openStore(path.join(home, "ledger.sqlite"))
  const small = writeLedger(store, "s-htool", "ops_bash", "TOOL_CALL_SMALL_" + "s".repeat(3000), Date.now())
  const bigBody = "B".repeat(120000) + "CTM_SHOW_MID_MARKER_9988" + "E".repeat(160000)
  const big = writeLedger(store, "s-htool", "ops_bash", bigBody, Date.now())
  store.db.close()

  const host = await import("../lib/host.js")
  const registered = new Map()
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    on() { return () => {} },
    tools: { register(def) { registered.set(def.name, def); return () => {} } },
    get(n) { return n === "tools" ? ctx.tools : undefined },
  }
  host.apply(ctx)
  ok(registered.has("ctm_show") && typeof registered.get("ctm_show").execute === "function", "调用链：host.apply 真把只读工具 ctm_show 注册进宿主")
  const tool = registered.get("ctm_show")
  const r1 = await tool.execute({ id: small.id })
  ok(r1.ok && r1.text.includes("TOOL_CALL_SMALL_"), "ctm_show.execute 按 id 取回普通工具原文")
  const r2 = await tool.execute({ id: big.id, offset: 119995, limit: 50 })
  ok(r2.ok && r2.text.includes("CTM_SHOW_MID_MARKER_9988") && r2.totalChars === bigBody.length, "ctm_show.execute 对 >256KB headtail 大块从全文存档取回中段原文并分页")
  const r3 = await tool.execute({})
  ok(!r3.ok && r3.message.includes("编号"), "ctm_show.execute 缺 id 参数时给出清晰提示而不抛异常")

  // 恢复本测试文件其余部分用的 CTM_HOME
  process.env.CTM_HOME = path.join(tmpRoot, "home-main")
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch { /* Windows 临时文件句柄释放略有延迟时留着临时目录，不影响测试结果 */ }
console.log(`PASS 审计修复专项回归全部通过（${pass} 条）`)
