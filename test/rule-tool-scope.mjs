// 改动 1（工具名单 + 按内容判长散文豁免）专项端到端验收：
// 同一批带标准答案的用例，同时过 4 条真实链路：
//   1) 核心 decideTomb
//   2) DSH installAutoTomb 的 tools/post-execute 真实回调
//   3) Claude 原生钩子 handleClaude
//   4) CLI 子进程 `node bin/ctm.mjs hook claude`（走 stdin/stdout 真链路）
// 账本用临时目录（CTM_HOME 指向 tmp），绝不写主人的真实账本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-scope-home-'))
const prevEnv = {
  CTM_HOME: process.env.CTM_HOME,
  CTM_AUTO_READ_EXEMPT: process.env.CTM_AUTO_READ_EXEMPT,
  CTM_AUTO_READ_TOOLS: process.env.CTM_AUTO_READ_TOOLS,
  CTM_AUTO_WEB_DEFER: process.env.CTM_AUTO_WEB_DEFER,
  CTM_DEFER_FULL_SOURCE: process.env.CTM_DEFER_FULL_SOURCE,
  CTM_DEFER_FULL_DIFF: process.env.CTM_DEFER_FULL_DIFF,
}
process.env.CTM_HOME = tmpHome
delete process.env.CTM_AUTO_READ_EXEMPT
delete process.env.CTM_AUTO_READ_TOOLS
delete process.env.CTM_AUTO_WEB_DEFER
// 本专项测的是「工具名单 × 散文判别」，源码/diff 默认 defer 闸另由 auto-tomb-fallback.mjs 验收
process.env.CTM_DEFER_FULL_SOURCE = '0'
process.env.CTM_DEFER_FULL_DIFF = '0'

const { openStore } = await import('../lib/store.mjs')
const { defaultDb } = await import('../lib/paths.mjs')
const { decideTomb } = await import('../lib/tomb-core.mjs')
const { isFullReadProse } = await import('../lib/select.mjs')
const { installAutoTomb } = await import('../lib/auto-tomb.mjs')
const { handleClaude } = await import('../lib/hooks.mjs')

const store = openStore(path.join(tmpHome, 'ledger.sqlite'))

let autoHandler = null
const fakeCtx = { on(ev, fn) { if (ev === 'tools/post-execute') autoHandler = fn } }
installAutoTomb(fakeCtx)
assert.equal(typeof autoHandler, 'function', 'installAutoTomb 必须注册 tools/post-execute')

async function runAllLayers({ toolName, toolInput, text }) {
  const sessionId = 'scope-test-' + toolName.replace(/\W/g, '_')
  // 1) 核心层
  const d = decideTomb(store, { sessionId, name: toolName, toolInput, text, minBytes: 4096 })
  const coreMoved = Boolean(d.ok)

  // 2) DSH auto-tomb 钩子层
  const contentBlocks = [{ type: 'text', text }]
  const autoRes = await autoHandler(
    { name: toolName, arguments: toolInput, agent: { session: { id: sessionId } } },
    { isError: false, content: contentBlocks },
    async () => ({ kind: 'accept', content: contentBlocks }),
  )
  const autoText = (autoRes.content || []).map((b) => b?.text || '').join('\n')
  const autoMoved = autoText.startsWith('[已归档]')

  // 3) Claude 原生钩子 handleClaude（Read 的 file.content 形状与 Bash 的字符串/stdout 形状都覆盖）
  const isReadTool = /^read/i.test(toolName) || toolName === 'ops_inspect_local_file'
  const resp = isReadTool ? { file: { filePath: 'a.txt', content: text } } : { stdout: text, stderr: '', exitCode: 0 }
  const hc = handleClaude({ session_id: sessionId, tool_name: toolName, tool_input: toolInput, tool_response: resp }, { store })
  let claudeMoved = false
  if (hc?.hookSpecificOutput?.updatedToolOutput) {
    claudeMoved = JSON.stringify(hc.hookSpecificOutput.updatedToolOutput).includes('[已归档]')
  }
  return { coreMoved, autoMoved, claudeMoved, d }
}

// ── 准备测试样本（全部 > 5000B，排除「太小不搬」干扰，专测名单与散文判别） ──
const wikiZh = JSON.parse(fs.readFileSync('D:/小鱼的办公区/tmp/sal-bench/prose-test/zh-wiki.json', 'utf8'))
const wikiEn = JSON.parse(fs.readFileSync('D:/小鱼的办公区/tmp/sal-bench/prose-test/en-wiki.json', 'utf8'))

function cleanParagraphs(s) {
  return s.split(/\r?\n/).map((x) => x.trim()).filter((x) =>
    x.length >= 90 && !x.startsWith('=') &&
    !/^[-*\d]\s*[-)]?\s+\S/.test(x) &&
    (x.match(/[\u4e00-\u9fa5]/g) || []).length >= x.length * 0.6,
  )
}

const zhParas = cleanParagraphs(wikiZh['长城'] || wikiZh['茶'] || '')
const zhArticle = zhParas.join('\n\n').slice(0, 6200)
const enProse = (wikiEn['Photosynthesis'] || '').split(/\r?\n/).filter((l) => l.trim().length > 90).join('\n\n').slice(0, 5800)
// 带小标题的文章（网页评测真实文本）
// 直接取真实网页评测文章的正文连续段落（E20 主卷同源未截断正文 + 下一段）
const tArtBase = fs.readFileSync('D:/小鱼的办公区/tmp/sal-bench/prose-test/exam1/E20.txt', 'utf8')
const tArtBase2 = fs.readFileSync('D:/小鱼的办公区/tmp/sal-bench/prose-test/exam1/E20.txt', 'utf8') // E20 约 2.5KB，取同菜/旅游两篇长正文拼成 >5000B 完整文章
const travelArt = fs.readFileSync('D:/小鱼的办公区/tmp/sal-bench/prose-test/exam1/E35.txt', 'utf8')
const titledArticle = (tArtBase + "\n\n## 景点与路线实测体验\n\n" + travelArt + "\n\n" + travelArt.slice(0, 900))
// 带步骤列表的菜谱文章
const p = '准备新鲜的牛腩两斤，切成小块以后用冷水下锅焯一下，撇去表面的浮沫再捞出来用温水洗干净，这样做出来的肉才不会发腥。接着把西红柿去皮切成大块备用，锅里放油先把牛腩炒到微微焦黄再加热水慢炖。'
const recipeArticle = ['## 烹饪步骤与技巧说明', '- ' + p, '- ' + p.slice(15), '小贴士：炖肉过程中不要过早放盐。', '- ' + p, '总结：掌握以上火候与步骤，牛肉软烂入味不发柴。'].join('\n\n').repeat(6)

const prosePool = [
  { label: '中文文章散文', text: zhArticle },
  { label: '英文文章散文', text: enProse },
  { label: '带小标题的评测文章', text: titledArticle },
  { label: '带步骤列表的菜谱文章', text: recipeArticle },
]
// 非散文样本：全部做成 >5000B 的真代码/JSON/日志/表格/配置/搜索列表
const codeSample = fs.readFileSync(path.join(repoRoot, 'lib/select.mjs'), 'utf8').slice(0, 6200)
const jsonSample = JSON.stringify(Array.from({ length: 90 }, (_, i) => ({ id: i, name: `service_${i}`, host: `10.0.${i % 10}.${i}`, port: 8000 + i, enabled: true, tags: ['api', 'prod', `region-${i % 4}`] })), null, 2)
const yamlSample = Array.from({ length: 110 }, (_, i) => `- name: worker_${i}\n  replicas: ${i % 5 + 1}\n  image: registry.local/app:v${i}.2\n  resources: { cpu: "500m", memory: "512Mi" }`).join('\n')
const logSample = Array.from({ length: 75 }, (_, i) => `2026-12-30T15:${String(i % 60).padStart(2, '0')}:11.204Z WARN  request_id=req_${1000 + i} user_id=u_${i} method=POST path=/api/v2/orders status=503 upstream=10.0.3.11 latency_ms=${120 + i * 3}`).join('\n')
const grepSample = Array.from({ length: 75 }, (_, i) => `src/services/handler_${i}.ts:${120 + i}:  if (!ctx || !ctx.pool) throw new Error("missing pool") // TODO: timeout retry`).join('\n')
const tableSample = ['| 服务名 | 实例数 | 内存占用 | CPU 占用 | 状态 | 负责人 |', '| --- | --- | --- | --- | --- | --- |', ...Array.from({ length: 105 }, (_, i) => `| order-service-${i} | ${i % 6 + 1} | ${512 + i}Mi | ${i * 2}% | running | team-${i % 5} |`)].join('\n')

const nonProsePool = [
  { label: 'JS代码', text: codeSample, expectInCard: '符号' },
  { label: 'JSON数据', text: jsonSample },
  { label: 'YAML配置', text: yamlSample },
  { label: '运行日志', text: logSample },
  { label: '搜索结果', text: grepSample },
  { label: 'Markdown表格', text: tableSample },
]

// 样本自检：确保长散文池都 >5000B 且公式真判为长散文；非散文池都 >5000B 且公式判为非散文
const sampleIssues = []
for (const s of prosePool) {
  const b = Buffer.byteLength(s.text)
  if (b < 5000 || !isFullReadProse(s.text)) sampleIssues.push(`长散文样本不合格: ${s.label} bytes=${b} isProse=${isFullReadProse(s.text)}`)
}
for (const s of nonProsePool) {
  const b = Buffer.byteLength(s.text)
  if (b < 5000 || isFullReadProse(s.text)) sampleIssues.push(`非散文样本不合格: ${s.label} bytes=${b} isProse=${isFullReadProse(s.text)}`)
}
assert.equal(sampleIssues.length, 0, '样本自检失败: ' + sampleIssues.join('; '))

let totalCases = 0
let passCases = 0
const failures = []
const groupStats = {}

async function check(group, desc, opts, expectedMoved) {
  totalCases++
  groupStats[group] = groupStats[group] || { pass: 0, total: 0 }
  groupStats[group].total++
  const r = await runAllLayers(opts)
  // 若 opts.cliTest 为 true，再跑一次真实 CLI 子进程 hook
  let cliMoved = null
  if (opts.cliTest) {
    const payload = JSON.stringify({ session_id: 'cli-' + Math.random().toString(36).slice(2), tool_name: opts.toolName, tool_input: opts.toolInput, tool_response: { stdout: opts.text, exitCode: 0 } })
    const out = execFileSync(process.execPath, [path.join(repoRoot, 'bin/ctm.mjs'), 'hook', 'claude'], {
      input: payload, encoding: 'utf8', env: { ...process.env, CTM_HOME: tmpHome },
    })
    cliMoved = out.trim().length > 0 && out.includes('[已归档]')
  }
  const layersOk = r.coreMoved === expectedMoved && r.autoMoved === expectedMoved && r.claudeMoved === expectedMoved && (cliMoved === null || cliMoved === expectedMoved)
  if (layersOk) { passCases++; groupStats[group].pass++ }
  else failures.push({ group, desc, expectedMoved, got: { core: r.coreMoved, auto: r.autoMoved, claude: r.claudeMoved, cli: cliMoved }, reason: r.d?.reason })
  return r
}

// ── A 组：名单内 9 个工具（含大小写）× 4 种长散文 → 全部留原文 ──
const LIST9 = ['read', 'read_file', 'readfile', 'ops_inspect_local_file', 'read_text_file', 'web_fetch', 'webfetch', 'fetch', 'mcp__fetch__fetch', 'web_search', 'bili_subtitle']
for (const tool of LIST9) {
  for (const s of prosePool) {
    await check('A 名单内工具×长散文→留原文', `${tool} × ${s.label}`, { toolName: tool, toolInput: { file_path: 'a.md', url: 'https://example.com' }, text: s.text }, false)
  }
}
for (const tool of ['Read', 'WebFetch', 'Fetch', 'Read_File']) {
  await check('A 大小写变体', `${tool} × 中文散文`, { toolName: tool, toolInput: {}, text: prosePool[0].text }, false)
}

// ── B 组：名单内 9 个工具 × 6 种非散文（代码/JSON/配置/表格/日志/搜索结果）→ 全部当场搬 ──
for (const tool of LIST9) {
  for (const s of nonProsePool) {
    const r = await check('B 名单内工具×非散文→当场搬', `${tool} × ${s.label}`, { toolName: tool, toolInput: { file_path: 'a' }, text: s.text }, true)
    if (r.coreMoved && s.expectInCard) {
      totalCases++
      groupStats['B 名单内工具×非散文→当场搬'].total++
      if (r.d.full.includes(s.expectInCard)) { passCases++; groupStats['B 名单内工具×非散文→当场搬'].pass++ }
      else failures.push({ group: 'B 卡片元信息', desc: `${tool} × ${s.label} 卡片应含 ${s.expectInCard}`, snippet: r.d.full.slice(0, 180) })
    }
  }
}

// ── C 组：不在名单里的普通命令/工具，跳过散文判别，即便返回长散文也照常当场搬 ──
const nonListedCmds = [
  { name: 'bash', cmd: 'ls -la' },
  { name: 'bash', cmd: 'grep -rn timeout src/' },
  { name: 'bash', cmd: 'npm test' },
  { name: 'bash', cmd: 'git log -n 20' },
  { name: 'ops_bash', cmd: 'ps aux' },
  { name: 'bili_search', cmd: null },       // 非名单工具即便返回长散文也照常搬
  { name: 'weather', cmd: null },
]
for (const t of nonListedCmds) {
  for (const s of [prosePool[0], prosePool[1], nonProsePool[3]]) {
    await check('C 名单外工具→跳过散文判别照常搬', `${t.name}${t.cmd ? '(' + t.cmd + ')' : ''} × ${s.label}`, {
      toolName: t.name, toolInput: t.cmd ? { command: t.cmd } : { q: 'test' }, text: s.text,
    }, true)
  }
}

// ── D 组：bash 里的 curl / wget 抓网页 → 进散文判别：长散文留原文、JSON/代码照常搬 ──
const curlCmds = ['curl -s https://example.com/article', 'curl https://blog.example.com/post/1', 'wget -qO- https://example.com/doc', 'sudo curl -sL https://example.com/long']
for (const cmd of curlCmds) {
  for (const s of [prosePool[0], prosePool[1], prosePool[3]]) {
    await check('D curl/wget×长散文→留原文', `${cmd} × ${s.label}`, { toolName: 'bash', toolInput: { command: cmd }, text: s.text }, false)
  }
  for (const s of [nonProsePool[0], nonProsePool[1]]) {
    await check('D curl/wget×非散文→当场搬', `${cmd} × ${s.label}`, { toolName: 'bash', toolInput: { command: cmd }, text: s.text }, true)
  }
}
// 命令位置边界（如实验证现状：以 curl/wget 开头才命中）
await check('D curl 管道开头', 'curl ... | head（以 curl 开头→进散文判别）', { toolName: 'bash', toolInput: { command: 'curl -s https://example.com | head -c 6000' }, text: prosePool[0].text }, false)

// ── E 组：环境变量开关精确性 ──
process.env.CTM_AUTO_READ_EXEMPT = 'all'
await check('E 开关 CTM_AUTO_READ_EXEMPT=all', 'read 拿到代码也全豁免留原文', { toolName: 'read', toolInput: {}, text: codeSample }, false)
process.env.CTM_AUTO_READ_EXEMPT = '0'
await check('E 开关 CTM_AUTO_READ_EXEMPT=0', '关闭豁免后 read 长散文也当场搬', { toolName: 'read', toolInput: {}, text: prosePool[0].text }, true)
delete process.env.CTM_AUTO_READ_EXEMPT
process.env.CTM_AUTO_WEB_DEFER = '0'
await check('E 开关 CTM_AUTO_WEB_DEFER=0', '关闭网页豁免后 curl 长散文也当场搬', { toolName: 'bash', toolInput: { command: 'curl https://example.com' }, text: prosePool[0].text }, true)
delete process.env.CTM_AUTO_WEB_DEFER
process.env.CTM_AUTO_READ_TOOLS = 'web_fetch'
await check('E 开关 CTM_AUTO_READ_TOOLS', '自定义名单只留 web_fetch 后，read 长散文被当场搬', { toolName: 'read', toolInput: {}, text: prosePool[0].text }, true)
await check('E 开关 CTM_AUTO_READ_TOOLS', '自定义名单只留 web_fetch 后，web_fetch 长散文仍留原文', { toolName: 'web_fetch', toolInput: {}, text: prosePool[0].text }, false)
delete process.env.CTM_AUTO_READ_TOOLS

// CLI 真子进程链路代表样本（stdin/stdout）
for (const [desc, toolName, toolInput, text, exp] of [
  ['CLI Read 长散文留原文', 'Read', { file_path: 'a.md' }, prosePool[0].text, false],
  ['CLI WebFetch 长散文留原文', 'WebFetch', { url: 'https://a.com' }, prosePool[1].text, false],
  ['CLI Read 代码当场搬', 'Read', { file_path: 'a.mjs' }, codeSample, true],
  ['CLI Bash curl 长散文留原文', 'Bash', { command: 'curl -s https://a.com' }, prosePool[0].text, false],
  ['CLI Bash ls 长散文照常搬', 'Bash', { command: 'ls -la' }, prosePool[0].text, true],
  ['CLI Bash 普通日志照常搬', 'Bash', { command: 'npm test' }, logSample, true],
]) {
  totalCases++
  groupStats['F CLI 子进程真链路'] = groupStats['F CLI 子进程真链路'] || { pass: 0, total: 0 }
  groupStats['F CLI 子进程真链路'].total++
  const payload = JSON.stringify({ session_id: 'cli-real-1', tool_name: toolName, tool_input: toolInput, tool_response: toolName === 'Bash' ? { stdout: text, exitCode: 0 } : text })
  const out = execFileSync(process.execPath, [path.join(repoRoot, 'bin/ctm.mjs'), 'hook', 'claude'], {
    input: payload, encoding: 'utf8', env: { ...process.env, CTM_HOME: tmpHome },
  })
  const moved = out.trim().length > 0 && out.includes('[已归档]')
  if (moved === exp) { passCases++; groupStats['F CLI 子进程真链路'].pass++ }
  else failures.push({ group: 'F CLI 子进程真链路', desc, expected: exp, got: moved, out: out.slice(0, 160) })
}


// ── G 组：主人 2026-12-30 拍板「全都加上」：web_search、bili_subtitle 与 bash 的 cat 加入长文豁免 ──
// 11 个名单工具遇到代码/JSON 仍照常搬（web_search 遇 JSON、字幕工具遇非散文不整包豁免）
for (const tool of ['web_search', 'bili_subtitle']) {
  for (const s of nonProsePool) {
    await check('G 新增工具×非散文→照常搬', `${tool} × ${s.label}`, { toolName: tool, toolInput: {}, text: s.text }, true)
  }
}
// 真实 B 站字幕样本（含无句号口语字幕 bili-sub-08、中英混排 bili-sub-03）
for (const fn of ['bili-sub-01.txt', 'bili-sub-03.txt', 'bili-sub-08.txt', 'bili-sub-11.txt']) {
  const subText = fs.readFileSync('D:/小鱼的办公区/tmp/sal-bench/daily/' + fn, 'utf8')
  assert.ok(Buffer.byteLength(subText) > 5000, `${fn} 需大于 5000B`)
  await check('G bili_subtitle×真实字幕→留原文', `bili_subtitle × ${fn}`, { toolName: 'bili_subtitle', toolInput: { bvid: 'BV1xx' }, text: subText }, false)
}
// cat 命令：长散文留原文、非散文照常搬
for (const cmd of ['cat article.txt', 'sudo cat notes.md', 'cat part1.txt part2.txt']) {
  for (const s of [prosePool[0], prosePool[1], recipeArticle]) {
    await check('G cat×长散文→留原文', `${cmd} × 长文`, { toolName: 'bash', toolInput: { command: cmd }, text: s }, false)
  }
  for (const s of [nonProsePool[0], nonProsePool[1], nonProsePool[4]]) {
    await check('G cat×非散文→照常搬', `${cmd} × ${s.label}`, { toolName: 'bash', toolInput: { command: cmd }, text: s.text }, true)
  }
}
process.env.CTM_AUTO_WEB_DEFER = '0'
await check('G cat 不受网页开关影响', 'CTM_AUTO_WEB_DEFER=0 时 cat 长散文仍留原文（归读文件开关管）', { toolName: 'bash', toolInput: { command: 'cat a.txt' }, text: prosePool[0].text }, false)
delete process.env.CTM_AUTO_WEB_DEFER
process.env.CTM_AUTO_READ_EXEMPT = '0'
await check('G cat 受读文件总开关管', 'CTM_AUTO_READ_EXEMPT=0 时 cat 长散文照常搬', { toolName: 'bash', toolInput: { command: 'cat a.txt' }, text: prosePool[0].text }, true)
delete process.env.CTM_AUTO_READ_EXEMPT

// 恢复环境
for (const [k, v] of Object.entries(prevEnv)) {
  if (v === undefined) delete process.env[k]
  else process.env[k] = v
}

console.log(`\n改动 1 专项验收总计：${passCases} / ${totalCases} 通过`)
for (const [g, st] of Object.entries(groupStats)) {
  console.log(`  ${st.pass === st.total ? 'PASS' : 'FAIL'}  ${g}：${st.pass}/${st.total}`)
}
if (failures.length) {
  console.log('失败明细：', JSON.stringify(failures.slice(0, 8), null, 2))
  process.exit(1)
}
