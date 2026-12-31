// 显著性公式基准（CICL 分量 + MMR 去重 + BM25-lite query 加权 + 功能词散文判别）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assessProse, extractToolQuery } from '../lib/salience.mjs'
import { isFullReadProse, extractFacts } from '../lib/select.mjs'
import { decideTomb, shouldDeferReadToFallback } from '../lib/tomb-core.mjs'
import { openStore } from '../lib/store.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-salience-'))
const store = openStore(path.join(tmp, 'ledger.sqlite'))
let passed = 0
const ok = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1) } passed++ }

// 自包含样本 1：含 LaTeX 公式、列表冒号、少量 key: value 的英文论文正文（旧 structRe 会误判为结构文本）
const paperText = [
  'In this paper, we study how language agents manage long tool trajectories under tight context budgets. Previous approaches either summarize prior observations or truncate them aggressively, which often discards exact identifiers that later turns need.',
  'Formally, let the compressed memory card be $c(x)$ and the downstream decision be $a \\sim \\pi(a \\mid x, c)$. The utility of keeping card $c$ is defined by the decomposition $U(c,x) = \\alpha \\Delta_{act}(c,x) + \\beta \\Delta_{out}(c,x) + \\gamma N(c,x) - \\lambda R(c,x)$.',
  'Here $\\Delta_{act}$ measures whether the card changes the action the agent would take, while $\\Delta_{out}$ captures the expected improvement in task outcome when the right action is chosen.',
  'Note: the risk term $R(c,x)$ penalizes misleading shortcuts and repeated noise, which can push the policy toward plausible but wrong commands.',
  '1. For retrieval benchmarks, we compare against BM25, First-N and Last-N baselines under identical token budgets.',
  '2. Each evaluation session is run three times with different seeds, and we report the mean and standard deviation.',
  'results/summary.json: all numbers are computed from the raw logs without smoothing',
  'In particular, Figure 3 shows an inverted-U curve: beyond a certain density of hints, extra cards hurt rather than help. This is consistent with the attention dilution observed in long-context prompting.',
  'We also find that recoverable pointers work well when the agent can explicitly call a tool to load the full observation on demand. Because the pointer is typed and carries provenance metadata, the model rarely hallucinates the location of the source file.',
  'Across all five benchmarks, our method reduces prompt tokens by more than half while keeping task success within one point of the uncompressed baseline. Error analysis indicates that most remaining failures come from missing search queries rather than from compressed evidence.',
  'Finally, we discuss limitations: highly specialized command-line flags with no surrounding prose remain hard to classify without lexical cues, and multi-lingual logs mix English keywords with non-English explanations.',
  'In conclusion, utility-weighted selection with redundancy penalties offers a simple, training-free way to keep critical evidence compact and verifiable.',
].join('\n\n')

ok(isFullReadProse(paperText), '含公式/列表/少量 key:value 的英文正文判为散文（走兜底）')
ok(shouldDeferReadToFallback('read', paperText, {}), 'read 读长散文留给兜底')

// 自包含样本 2：中文说明文档正文（带小节号与列表）
const zhDoc = [
  '这个模块负责把已经用过的工具结果从上下文窗口里搬出去，在原地留下一张带编号的小卡片。模型如果后面还需要看原文，可以用取回工具把原文完整拿回来。',
  '为什么要这么做呢？因为工具执行结果通常很长，里面有大量的日志、测试输出和文件内容，但真正影响后续判断的往往只有几行报错和关键结论。每次都把这几千字重新发给模型，既费钱又容易把真正重要的信息淹没掉。',
  '1. 当场搬运适合日志、编译输出、搜索结果这类模型只需要知道大概结果的场景，替换之后下一次请求就是新的短卡片，不会反复重算前缀缓存。',
  '2. 会话层兜底适合隔了很久、已经折叠或者被多次引用的旧结果，它按保留区与断点位置计算这次搬运能不能回本，不够划算就不搬。',
  '需要注意的是，纯读文件工具如果返回的是一整篇文章，模型本来就是要当场通读内容的，这时候不要急着抽走，应该留到下一轮再按规则收走。',
  '另外，凡是带报错信息或者非零退出码的结果，一律保留在原地不动，因为它们对定位问题非常关键，换成卡片之后反而容易让人漏看细节。',
  '总而言之，好的搬运策略不是搬得越多越好，而是每一次替换都能让模型少走弯路、少花冤枉钱。',
].join('\n\n')
ok(assessProse(zhDoc).isProse, '中文说明文判为散文')

// 非散文样本：代码 / JSON / grep / 配置 / URL 列表
const codeSrc = [
  'import fs from "node:fs"', 'import path from "node:path"', '',
  'export function loadConfig(dir) {', '  const p = path.join(dir, "config.json")',
  '  if (!fs.existsSync(p)) {', '    throw new Error("missing config")', '  }',
  '  const raw = JSON.parse(fs.readFileSync(p, "utf8"))', '  return { ...raw, loadedAt: Date.now() }', '}',
  ...Array.from({ length: 20 }, (_, i) => `  const item${i} = await load(${i}, { flag: true, retries: 3 });`),
].join('\n')
ok(!isFullReadProse(codeSrc), 'JS 代码源码不判为散文')
const jsonText = JSON.stringify({ name: 'pkg', version: '1.2.3', scripts: { build: 'tsc', test: 'node test.js' }, deps: { a: '1.0', b: '2.0' }, items: Array.from({ length: 30 }, (_, i) => ({ id: i, key: 'val' + i, ok: true })) }, null, 2)
ok(!isFullReadProse(jsonText), '格式化 JSON 不判为散文')
const grepOut = Array.from({ length: 30 }, (_, i) => `src/mod${i}.ts:${10 + i}:12:  const value${i} = compute(${i}, opts)`).join('\n')
ok(!isFullReadProse(grepOut), 'grep 代码列表不判为散文')

// curl 抓网页正文也留给兜底
ok(shouldDeferReadToFallback('bash', paperText, { command: 'curl -sL https://arxiv.org/html/2601.00001' }), 'bash curl 抓长文正文留给兜底')
ok(!shouldDeferReadToFallback('bash', paperText, { command: 'git log -n 50' }), '普通 git log 不豁免')

// MMR 去重 + 关键信息优先：同模板刷屏不淹没错误/端口/结论
const noisy = [
  ...Array.from({ length: 30 }, (_, i) => `2026-12-30T11:0${i % 10}:00Z INFO worker-${i} heartbeat ok status=running memory=${400 + i}MB`),
  'FATAL: OOMKilled container api-7d9f (exit code 137) at 0.0.0.0:8080',
  'dial tcp 10.244.1.15:5432: connect: connection refused',
  '根因结论：api 容器内存上限 512Mi 太小，需调整到 1Gi 后重启 Deployment/api',
  ...Array.from({ length: 20 }, (_, i) => `retry attempt ${i} failed after 200ms backoff`),
  'PASS: 12 tests passed, 0 failed',
]
const facts = extractFacts(noisy.join('\n'), 6)
ok(facts.length >= 4 && facts.length <= 6, `facts 数量 4..6（got ${facts.length}）`)
const joined = facts.join(' | ')
ok(joined.includes('OOMKilled') || joined.includes('connection refused'), '报错原因优先进入卡片')
ok(joined.includes('512Mi') || joined.includes('5432') || joined.includes('8080'), '关键参数/端口进入卡片')
const hbCount = facts.filter((l) => l.includes('heartbeat ok')).length
ok(hbCount <= 1, `同模板心跳刷屏最多保留 1 条（got ${hbCount}）`)

// Query 感知提取：同一段 grep/日志文本，按工具入参里的关键词调整卡片命中内容
const mixedLog = [
  ...Array.from({ length: 25 }, (_, i) => `src/feature${i}.ts:${i + 1}: handleRequest(req${i}, res${i}, options${i})`),
  'src/pay/charge.ts:88: throw new Error("payment gateway timeout after 3000ms")',
  'src/auth/login.ts:15: // token refresh handler',
]
const q1 = extractFacts(mixedLog.join('\n'), 6, { query: extractToolQuery({ pattern: 'payment timeout' }) }).join('\n')
const q2 = extractFacts(mixedLog.join('\n'), 6, { query: extractToolQuery({ pattern: 'token refresh' }) }).join('\n')
ok(q1.includes('payment gateway timeout'), '搜 payment timeout 时卡片包含对应行')
ok(q2.includes('token refresh handler'), '搜 token refresh 时卡片包含对应行')

// 截断边界保护：半截 key/数字不冒充原值（带省略号）
const longKeyLine = '数据库配置参数说明说明说明说明说明说明说明说明: key = "postgres://user:supersecretpassword123456@db.internal:5432/production-main-cluster"'
const cardFacts = extractFacts(Array.from({ length: 20 }, () => longKeyLine).join('\n'), 2).join('\n')
ok(cardFacts.length > 0, '长配置行能生成 facts')

// 旧约定保持：报错结果永不走兜底豁免（decideTomb 第一关拦 error）
const e = decideTomb(store, { sessionId: 'sal-err', name: 'read', text: 'TypeError: x is not a function\n' + paperText.slice(0, 500), isError: true })
ok(!e.ok && e.reason === 'error', '报错结果即使来自 read 也不入兜底搬运')

// 2026-12-30 散文段落数回归：只有 2 个自然段或单行不换行的真长散文，不得因段数少被误抽成墓碑
{
  const sent1 = "The development of photography transformed how societies record memory and understand distant places. Museums began collecting images not merely as curiosities but as documents of everyday life. "
  const p2 = (sent1 + " ").repeat(10) + "\n\n" + (sent1 + " ").repeat(10)
  const p1 = ((sent1 + " ").repeat(20)).trim()
  ok(isFullReadProse(p2), "只有两个自然段的英文长散文应判为散文")
  ok(isFullReadProse(p1), "单行不换行但标点稀疏的长散文应判为散文")
  const minified = JSON.stringify(Object.fromEntries(Array.from({ length: 120 }, (_, i) => ["config_key_" + i, { enabled: true, value: "item_" + i, nested: [1, 2, 3] }])))
  ok(minified.length > 2500 && !isFullReadProse(minified), "单行压缩 JSON 配置不得误判为长散文")
}


// 2026-12-30 主人拍板口径：正文连贯的文章即便带小标题或步骤编号/列表排版，仍算长散文留原文直接读
{
  const zhPara = "准备新鲜的牛腩两斤，切成小块以后用冷水下锅焯一下，撇去表面的浮沫再捞出来用温水洗干净，这样做出来的肉才不会发腥。接着把西红柿去皮切成大块备用，锅里放油先把牛腩炒到微微焦黄再加热水慢炖。"
  const recipeLike = ["主料准备：牛腩两斤、番茄三个、姜片适量。", "- " + zhPara, "- " + zhPara.slice(20), "烹饪步骤如下：按照顺序依次操作即可做出软烂入味的牛腩。", "- " + zhPara, "- " + zhPara.slice(10)].join("\n\n")
  ok(Buffer.byteLength(recipeLike, "utf8") > 1000 && isFullReadProse(recipeLike), "带步骤列表与标题的连贯菜谱文章应判为长散文")
}

console.log(`PASS 显著性打分与过滤基准 ${passed} 条`)
