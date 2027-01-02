/**
 * 关键信息提取与「当场搬 / 留给兜底」判别的纯函数打分模块（零 I/O、零外部依赖、零模型调用）。
 *
 * 公式与判据来源（2026-12-30 全网检索后借鉴并本地化）：
 * 1. CICL 决策效用公式（Decision-Aware Memory Cards, arXiv:2606.08151, Eq.2）：
 *      U(c) = α·Δ_act + β·Δ_out + γ·N − λ·R
 *    - Δ_act（行动改变度）：带上这条信息后模型下一步动作会不会变（红线约束、下一步提示、非零退出码）。
 *    - Δ_out（结果增益）：结果指标/统计/结论变化（测试统计、耗时/成本、结论原因句）。
 *    - N（必要性依赖）：缺了它就走不下去的硬定位（文件路径:行号、端口、错误码、命令、commit）。
 *    - R（负迁移/误导风险，负号扣分）：放上卡片反而可能误导模型的行——Markdown 链接堆砌、
 *      高频刷屏模板、引号里的示例报错、残缺半截键值对。这条是旧 extractFacts 完全没有的维度。
 * 2. Squeez: Task-Conditioned Tool-Output Pruning（arXiv:2604.04979）：
 *    工具输出该留什么是 task-conditioned（对着本次调用意图挑），非参数基线用 BM25。
 *    当场搬没有额外 query，但「本次工具调用的参数 toolInput」就是现成的局部 query：
 *    提取参数里的标识符/文件名/pattern 作为 queryTerms，用局部 IDF 加 BM25 式饱和词频给命中行加分。
 * 3. MMR 最大边际相关性（Carbonell & Goldstein, SIGIR 1998, aclanthology X98-1025）：
 *      MMR = argmax_{c ∈ R \ S} [ λ·Rel(c) − (1−λ)·max_{s ∈ S} Sim(c, s) ]
 *    替代旧的「前 18 字/子串包含」去重：既保留相关性，又显式惩罚与已选卡片重复的内容。
 * 4. Drain 日志模板解析（He et al., ICWS 2017）的轻量模板归一思想：
 *    数字/hex/引号串归一成占位符得到 tpl，统计模板频次 freq(tpl)：
 *    同模板刷屏行降权（freq 越高 IDF 越低），且同一模板最多只占 2 个槽位，把坑位留给不同的信息。
 * 5. 文体判别（Mosteller–Wallace 功能词/虚词分布思想 + 句读特征）：
 *    自然语言的功能词（英文 the/of/to/and...；中文 的/了/是/在/和...）密度远高于代码/JSON/日志，
 *    且不受 LaTeX 公式、URL、行号、Markdown 列表前缀干扰——解决旧 isFullReadProse 把含公式的
 *    英文论文、含列表的中文文档误判为「非散文当场搬走」的问题。
 * 6. 全程 verbatim：卡片上的每条事实都是原文里真实存在的一整行（只做整行抄录与行末边界截断），
 *    不做任何改写或 LLM 摘要（与 context-mode ADR-0009「No LLM, no text is ever cut, whole items」一致）。
 */

const EN_FUNC_WORDS = new Set([
  'the', 'of', 'to', 'and', 'in', 'a', 'is', 'that', 'for', 'it', 'as', 'was', 'with', 'be', 'by', 'on',
  'not', 'this', 'are', 'or', 'from', 'at', 'which', 'but', 'have', 'an', 'they', 'you', 'were', 'their',
  'all', 'we', 'can', 'has', 'there', 'been', 'if', 'more', 'when', 'will', 'would', 'who', 'so', 'no',
  'what', 'its', 'into', 'than', 'them', 'some', 'only', 'other', 'about', 'our', 'these', 'two', 'may',
  'then', 'do', 'any', 'over', 'such', 'also', 'because', 'while', 'where', 'after', 'before', 'between',
])
const ZH_FUNC_CHARS = new Set([
  '的', '了', '是', '在', '和', '与', '就', '都', '也', '很', '被', '把', '对', '从', '而', '这', '那',
  '你', '我', '他', '她', '它', '们', '吗', '呢', '吧', '啊', '呀', '嘛', '咱', '还', '再', '哪', '怎',
  '有', '不', '个', '着', '过', '之', '其', '于', '为', '以', '并', '或', '但', '因', '所', '后', '时',
  '能', '会', '要', '可', '来', '到', '得', '着', '呢', '吗',
])

/** 紧代码 / JSON / 紧键值行判定（严格区分 `key:value` 与中文自然表达 `结论: 这次测试都通过了`）。 */
function isTightCodeLike(l) {
  const s = l.replace(/^\s*\d+\s*\|\s?/, '').trim()
  if (!s) return false
  if (/^(?:import\s|export\s+(?:default\s+|const\s+|function\s+|class\s+)|const\s+|let\s+|var\s+|function\s+|async\s+function\b|def\s|class\s|from\s+\S+\s+import|public\s|private\s|package\s)/.test(s)) return true
  if (/^(?:if\s*\(|for\s*\(|while\s*\(|switch\s*\(|return\b|throw\s|try\s*\{|catch\s*\(|\}\s*(?:else|catch|finally)\b)/.test(s)) return true
  // 英文半角分号或大括号收尾（中文句号/分号 。； 不算）
  if (/[;{}]$/.test(s) && !/[。！？；]$/.test(s)) return true
  // JSON 带引号 key："foo": ...
  if (/^["'][\w.-]+["']\s*:\s*/.test(s)) return true
  // 紧 KV：冒号后紧跟非空白且无中文句读、整行短（排除「列表: 一句中文解释」）
  if (/^[A-Za-z_][\w.-]{0,40}:\S/.test(s) && !/[\u4e00-\u9fa5]{6,}/.test(s)) {
    const words = s.split(/\s+/).length
    if (words <= 5 && !/[。！？!?]$/.test(s)) return true
  }
  // 纯 JSON 数组/对象行或纯分隔线
  if (/^[\{\[\]\},]+$/.test(s) || /^---+$/.test(s)) return true
  return false
}

/**
 * 连续散文可通读性评估：返回 { isProse, score, features }。
 * 与旧版相比的三大修正：
 * - 不再把 `key: 中文解释`、Markdown 标题、列表项一律当结构行（旧版 structRatio<0.12 误杀列表型文章）；
 * - 公式里的 {}=; 不再直接毁掉整句散文判定（用整行结尾/赋值特征判代码行 + 功能词密度兜底）；
 * - 放宽「必须 ≥8 个非空行」硬门槛：3～7 行的长段落摘要也能识别。
 */
export function assessProse(text) {
  const lines = String(text ?? '').split(/\r?\n/).slice(0, 300)
  const nonEmpty = []
  let listRowCount = 0
  for (const raw of lines) {
    const s = raw.replace(/<\/?[a-z-]+[^>]*>/gi, ' ').replace(/^\s*\d+\s*\|\s?/, '').trim()
    if (!s) continue
    // 工具自身包装头不算正文（它们常以英文句点结尾，会把 sentEndRatio 推高）：cwd 头 / === FILE: 头 / [Notice:] / system-reminder
    if (/^\[cwd:/i.test(s) || /^===\s*file:/i.test(s) || /^\[notice:/i.test(s) || /^<\/?(?:acp|system-reminder)\b/i.test(s)) continue
    nonEmpty.push(s)
    if (/^[-*+]\s+\S/.test(s) || (s.split('|').length - 1) >= 3) listRowCount++
  }
  const n = nonEmpty.length
  if (!n) return { isProse: false, score: -99, features: { nonEmpty: 0 } }

  let codeLike = 0
  let tightKv = 0
  let urlLine = 0
  let sentEnd = 0
  let longSentenceLine = 0
  let enTokensTotal = 0
  let enFuncTotal = 0
  let hanTotal = 0
  let zhFuncTotal = 0
  let charSum = 0
  let punctChars = 0
  let maxLineChars = 0

  for (const s of nonEmpty) {
    const body = s.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, '').trim()
    if (isTightCodeLike(s)) codeLike++
    if (/^[A-Za-z_][\w.-]{0,40}:\S/.test(body) && !/[\u4e00-\u9fa5]{6,}/.test(body)) tightKv++
    if (/^https?:\/\/\S+$/.test(s) || (/^[-*]\s+\[[^\]]*\]\(https?:\/\/[^)]+\)\s*$/.test(s)) || /^(?:https?:\/\/\S+\s*){2,}$/.test(s)) urlLine++
    const endsWithFileExt = /\.(?:json|js|mjs|cjs|ts|tsx|jsx|md|txt|py|sh|yml|yaml|toml|lock|log|db|sqlite|png|jpe?g|gif|svg|html|css|exe|zip|tar|gz|ps1|bat|cmd|h|cpp|c|go|rs)$/i.test(s)
    if (!endsWithFileExt && /(?:[。！？…]|[.!?](?!\d))[”"'）)\]]?$/.test(s)) sentEnd++

    const enWords = s.match(/[A-Za-z]{2,}/g) || []
    let enFuncHere = 0
    for (const w of enWords) if (EN_FUNC_WORDS.has(w.toLowerCase())) enFuncHere++
    const hanHere = (s.match(/[\u4e00-\u9fa5]/g) || []).length
    let zhFuncHere = 0
    for (const ch of s) if (ZH_FUNC_CHARS.has(ch)) zhFuncHere++

    enTokensTotal += enWords.length
    enFuncTotal += enFuncHere
    hanTotal += hanHere
    zhFuncTotal += zhFuncHere
    charSum += s.length
    const punctHere = (s.match(/[{}\[\]"]/g) || []).length
    punctChars += punctHere
    if (s.length > maxLineChars) maxLineChars = s.length

    const isLongSentence = (hanHere >= 20 || enWords.length >= 10) && !isTightCodeLike(s)
    if (isLongSentence) longSentenceLine++
  }

  const enFuncRatio = enTokensTotal >= 25 ? enFuncTotal / enTokensTotal : 0
  const zhFuncRatio = hanTotal >= 30 ? zhFuncTotal / hanTotal : 0
  const langFunc = Math.max(enFuncRatio, zhFuncRatio * 1.65) // 中文虚词占比约为英文功能词的 0.6 倍，对齐尺度
  const codeLikeRatio = codeLike / n
  const tightKvRatio = tightKv / n
  const urlRatio = urlLine / n
  const sentEndRatio = sentEnd / n
  const longSentRatio = longSentenceLine / n
  const listRowRatio = listRowCount / n
  const avgChars = charSum / n
  const punctRatio = punctChars / Math.max(1, charSum)
  const densePayload = punctRatio > 0.08 || (n <= 3 && maxLineChars > 2500 && punctRatio > 0.055) // minified JSON/lockfile/bundle 硬否决

  const score =
    -3.0 +
    12.5 * langFunc +
    2.2 * sentEndRatio +
    2.4 * longSentRatio +
    (avgChars >= 90 ? 0.8 : avgChars >= 45 ? 0.3 : 0) -
    6.5 * codeLikeRatio -
    4.0 * tightKvRatio -
    3.0 * urlRatio

  const threshold = Number(process.env.CTM_PROSE_THRESHOLD ?? 1.2) || 1.2
  // 行数门槛按段数分档：长散文常只有一两个自然段（甚至一整段不换行），不能因 n<3 误杀高散文得分；
  // 但 1~2 行时要求更高均值长度与长句占比、虚词率，防止把一两行日志/配置错放成散文。
  const segOk = n >= 3
    ? (avgChars >= 28 || n >= 8)
    : n === 2
      ? (avgChars >= 90 && longSentRatio >= 0.5)
      : (avgChars >= 500 && charSum >= 1200 && langFunc >= 0.14 && longSentRatio >= 0.5)
  const isProse =
    segOk &&
    codeLikeRatio < 0.15 &&
    urlRatio < 0.35 &&
    !densePayload &&
    score > threshold

  return {
    isProse,
    score,
    features: {
      nonEmpty: n,
      punctRatio: Number(punctRatio.toFixed(3)),
      codeLikeRatio: Number(codeLikeRatio.toFixed(3)),
      listRowRatio: Number(listRowRatio.toFixed(3)),
      tightKvRatio: Number(tightKvRatio.toFixed(3)),
      urlRatio: Number(urlRatio.toFixed(3)),
      sentEndRatio: Number(sentEndRatio.toFixed(3)),
      longSentRatio: Number(longSentRatio.toFixed(3)),
      langFunc: Number(langFunc.toFixed(3)),
      avgChars: Math.round(avgChars),
    },
  }
}

// 常见参数名、路径段与通用动词，不作为「本次调用意图」查询词
const QUERY_STOP = new Set([
  'read', 'write', 'file', 'path', 'dir', 'directory', 'command', 'cmd', 'script', 'code', 'input', 'output',
  'encoding', 'utf8', 'utf', 'true', 'false', 'null', 'undefined', 'lines', 'offset', 'limit', 'max', 'min',
  'length', 'timeout', 'mode', 'name', 'type', 'string', 'json', 'text', 'content', 'tool', 'args', 'options',
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'bash', 'sh', 'python', 'python3', 'node', 'npm', 'npx',
  'cd', 'ls', 'cat', 'grep', 'head', 'tail', 'src', 'lib', 'test', 'tests', 'index', 'js', 'mjs', 'cjs', 'ts',
  'py', 'json', 'txt', 'md', 'log', 'tmp', 'var', 'users', 'appdata', 'local', 'home', 'usr', 'opt', 'etc',
])

function pushTerm(raw, out, weight) {
  const s = String(raw || '').toLowerCase().replace(/^[-.]+|[.]+$/g, '')
  if (!s || s.length < 2 || QUERY_STOP.has(s)) return
  if (/^\d+$/.test(s) && s.length < 3) return // 太短的纯数字（如 1、80）不算特征查询词，>=3 位端口号保留
  const prev = out.get(s)
  if (prev === undefined || weight > prev) out.set(s, weight)
}

/**
 * 从工具调用参数 toolInput 提取本次调用的「局部 query 词集」（Squeez task-conditioned 思想的无模型实现）。
 * 文件名（如 session-tomb.mjs → session-tomb, session, tomb）、grep pattern、代码标识符（驼峰拆分）权重最高；
 * 命令参数里附带的长文本命令（如 bash -c "... 大段脚本"）也会抽其中的标识符，但脚本里常见的路径段权重较低。
 */
export function extractToolQuery(toolInput, maxTerms = 14) {
  if (!toolInput) return []
  const weights = new Map()
  const visit = (val, keyHint = '', depth = 0) => {
    if (depth > 3 || val === null || val === undefined) return
    if (Array.isArray(val)) { for (const v of val.slice(0, 6)) visit(v, keyHint, depth + 1); return }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        // pattern/query/file_path/old_string/new_string 这类字段直接表达模型意图，权重更高
        const w = /^(?:pattern|query|search|keyword|regex|file_path|filepath|path|target|symbol|old_string)$/i.test(k) ? 3.0 : 1.6
        visit(v, k, depth + 1)
      }
      return
    }
    if (typeof val !== 'string' || !val) return
    const baseWeight = /^(?:pattern|query|search|keyword|regex)$/i.test(keyHint) ? 3.2 : 1.5
    // 文件路径的 basename（去扩展名）单独加权
    const paths = val.match(/(?:[A-Za-z]:[\\/])?(?:[\w.-]+[\\/])+([\w.-]{2,})\.[A-Za-z0-9]{1,6}/g) || []
    for (const p of paths) {
      const file = p.split(/[\\/]/).pop()
      const stem = file.replace(/\.[^.]+$/, '')
      pushTerm(file, weights, baseWeight + 1.5)
      pushTerm(stem, weights, baseWeight + 1.2)
      for (const part of stem.split(/[-_.]/)) pushTerm(part, weights, baseWeight + 0.6)
    }
    // 英文标识符 / 驼峰 / kebab-case 词
    const tokens = val.match(/[A-Za-z_$][\w$-]{2,40}/g) || []
    for (const tok of tokens) {
      pushTerm(tok, weights, baseWeight)
      for (const sub of tok.split(/[-_]|(?<=[a-z])(?=[A-Z])/)) {
        if (sub.toLowerCase() !== tok.toLowerCase()) pushTerm(sub, weights, baseWeight + 0.3)
      }
    }
    // 中文连续实词片段（4 字以上切 4-gram，限少量，避免长提示词刷屏）
    const zhChunks = val.match(/[\u4e00-\u9fa5]{4,24}/g) || []
    let zhCount = 0
    for (const chunk of zhChunks) {
      if (zhCount++ >= 6) break
      pushTerm(chunk.slice(0, 6), weights, 1.2)
    }
  }
  visit(toolInput)
  return [...weights.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxTerms)
    .map(([term, w]) => ({ term, weight: w }))
}

/**
 * 从当前用户请求/助手计划里用规则识别任务类型与关键词（零模型调用）。
 * 拿不到任务文本时返回 generic，调用方应退回 toolInput。
 */
export function extractTaskIntent(taskText, toolInput) {
  const raw = String(taskText || '').trim().slice(0, 4000)
  let rawTool = typeof toolInput === 'string' ? toolInput : toolInput
  // 评测/日志里常把整个调用写成 JSON 字符串（{"command":...}），先解一层再匹配。
  if (typeof rawTool === 'string' && rawTool.trim().startsWith('{')) {
    try { rawTool = JSON.parse(rawTool) } catch { /* 非 JSON 保持原串 */ }
  }
  const toolRaw = String(rawTool && typeof rawTool === 'object'
    ? (rawTool.command || rawTool.call || rawTool.file_path || rawTool.path || '')
    : (rawTool || '')).slice(0, 2000)
  const rules = [
    [/git\s+diff|\bdiff\b|改了什么|审查|review|patch/i, 'git_diff', 'diff'],
    [/git\s+log|提交历史|commit\s+history|最近.*提交/i, 'git_log', 'mixed'],
    [/npm\s+test|pytest|运行.*测试|测试.*(?:失败|通过)|运行.*回归测试|回归测试.*(?:失败|通过)|test.*(?:fail|pass)|断言.*(?:失败|通过)/i, 'test', 'diagnostic'],
    [/日志|报错|错误|异常|traceback|error|排查|失败/i, 'log', 'diagnostic'],
    [/配置|config|\.env|环境变量|settings/i, 'config', 'code'],
    [/grep|ripgrep|\brg\b|搜索|查找|定位|匹配/i, 'code_search', 'search'],
    [/读.*代码|阅读|理解.*(?:代码|模块|函数)|代码.*结构|模块.*结构|函数.*实现/i, 'code_read', 'code'],
    [/实现|修复|重构|修改|改写|补.*(?:测试|校验|函数)|加.*(?:测试|校验|函数)|写.*代码/i, 'code_edit', 'code'],
    [/运行|启动|部署|进程|端口|服务|安装/i, 'ops', 'diagnostic'],
  ]
  let type = 'generic'
  let profile = null
  if (raw) {
    for (const [re, t, p] of rules) {
      if (re.test(raw)) { type = t; profile = p; break }
    }
  }
  // 任务文本没命中时，用工具入参兜底分型（拿不到任务文本也不会全落 mixed）。
  if (!profile && toolRaw) {
    for (const [re, t, p] of rules) {
      if (re.test(toolRaw)) { type = t; profile = p; break }
    }
  }
  const taskQ = raw ? extractToolQuery({ task: raw }, 10) : []
  const toolQ = extractToolQuery(toolInput, 14)
  const seen = new Set()
  const keywords = []
  for (const q of [...taskQ, ...toolQ]) {
    const term = String(q && typeof q === 'object' ? q.term : q || '').toLowerCase()
    if (!term || seen.has(term)) continue
    seen.add(term)
    keywords.push(term)
    if (keywords.length >= 14) break
  }
  return { type, profile, keywords }
}

/** Drain 式轻量日志模板：数字 / hex / 引号串 / 路径变量归一成占位符，用来识别「同模板刷屏行」。 */
export function lineTemplate(line) {
  return String(line)
    .toLowerCase()
    .replace(/0x[0-9a-f]+|[0-9a-f]{8,}/gi, '<hex>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/"[^"]{0,40}"|'[^']{0,40}'/g, '<str>')
    .replace(/\s+/g, ' ')
    .slice(0, 90)
}

/** 混合相似度 Sim(a, b) ∈ [0, 1]：字符 bigram Dice 为主，叠加模板相同强惩罚（MMR 用）。 */
export function lineSimilarity(a, b) {
  if (a === b) return 1
  if (lineTemplate(a) === lineTemplate(b)) return 0.88
  const bigrams = (s) => {
    const clean = s.toLowerCase().replace(/\d+/g, '<n>').replace(/[\s\p{P}]+/gu, '')
    const set = new Set()
    for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
    if (clean.length === 1) set.add(clean)
    return set
  }
  const A = bigrams(a)
  const B = bigrams(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return (2 * inter) / (A.size + B.size)
}

function escapeReg(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

/** 行级候选的 BM25-lite query 加分：query 词在候选池各行的文档频率 df 越高，区分度 IDF 越低。 */
function normalizeQueryTerms(queryTerms) {
  if (typeof queryTerms === 'string') return extractToolQuery(queryTerms)
  if (!Array.isArray(queryTerms)) return []
  return queryTerms.filter((q) => (typeof q === 'string' ? q.trim().length >= 2 : q && q.term))
}

function makeQueryScorer(candTexts, queryTerms) {
  const N = Math.max(1, candTexts.length)
  const terms = normalizeQueryTerms(queryTerms)
  const compiled = terms.map((q) => {
    const term = typeof q === 'string' ? q : q.term
    const w = typeof q === 'string' ? 1.5 : q.weight || 1.5
    const re = new RegExp(escapeReg(term), /[\u4e00-\u9fa5]/.test(term) ? 'g' : 'gi')
    let df = 0
    for (const t of candTexts) if (re.test(t)) df++
    re.lastIndex = 0
    // 局部 IDF（负值截 0，避免超高频词减分）
    const idf = Math.max(0, Math.log(1 + (N + 1) / (df + 0.5)))
    return { term, w, re, idf: Math.min(idf, 4.5) }
  })
  return (text) => {
    if (!compiled.length) return 0
    let raw = 0
    for (const c of compiled) {
      c.re.lastIndex = 0
      const f = (text.match(c.re) || []).length
      if (!f) continue
      // BM25 k1=1.2 饱和词频 × 调用意图权重
      raw += c.w * c.idf * ((f * 2.2) / (f + 1.2))
    }
    return Math.min(30, raw)
  }
}

/**
 * CICL 四分量效用 U = α·act + β·out + γ·nec − λ·risk + queryBoost 对每一行候选打分。
 * 返回的候选含 { i, t, score, act, out, nec, risk, q, tpl, stack }，供 mmrSelect 挑选。
 */

/** 安全装饰/编译进度噪音（不误伤含字母的 pytest ==== FAILURES ==== 标题）。 */
export function isHardNoiseLine(t) {
  const s = String(t || '').trim()
  if (!s) return true
  if (/^[\s=_\-─━]{8,}$/.test(s)) return true
  if (/^\s*(?:Compiling|Downloaded|Downloading|Updating|Fresh)\s+\S+\s+v?\d/.test(s)) return true
  if (/^\d{1,3}%\s*[|█░▒#=\-]/.test(s)) return true
  return false
}

/** 高置信错误信号（用于「条件性 DEBUG/TRACE 屏蔽」：只有存在显式错误时才屏蔽低级别日志，无显式错误时绝不删 DEBUG）。 */
export function hasExplicitErrorSignal(t) {
  return /Traceback \(most recent call last\)|^Caused by: |^FAILED\s+\S|^--- FAIL: |^error\s+TS\d+:|^error\[[A-Z]+\d+\]:|panicked at|^\s*E\s+\S*(?:Error|Exception)/.test(String(t || ''))
}

/** Expected/Received（含 Jest 无冒号 diff - Expected / + Received）与 Rust left/right 的行分类。 */
export function assertPairRole(t) {
  const s = String(t || '')
  if (/^\s*(?:(?:Expected)\b[^:]*:|[-+]\s*Expected\b)|^\s+left:/.test(s)) return 'exp'
  if (/^\s*(?:(?:Received)\b[^:]*:|[-+]\s*Received\b)|^\s+right:/.test(s)) return 'rec'
  return ''
}

const WRAPPER_EXC_RE = /\b(?:InvocationTargetException|UndeclaredThrowableException|CompletionException|ExecutionException|OnErrorNotImplementedException|CompositeException|UndeliverableException|DiagnosticCoroutineContextException|DiagnosticComposeException)\b/

/**
 * 全文级因果链/测试框架预处理（只算特征标志，不改写任何原文）：
 * - Python traceback 逆序打印（CPython traceback.py reversed(output)）：第 1 个 Traceback 段的最后一个异常行才是内层根因；
 * - Java / anyhow：最后一个 Caused by: 才是最内层根因；包装异常类不抢内层根因位置；
 * - pytest / Jest / cargo 双 failures 陷阱 / go test / tsc 双格式：精确识别与尾列表压制；
 * - 零结果/负向状态硬保底（FocusAgent：防把 0 结果误当完成）；
 * - Sentry in_app 二分 + 抛出点定位（Python 段内最后应用帧、Java 异常后首个应用帧）。
 */
function enrichGlobalFeatures(raw, lines) {
  const nonEmptyText = lines.join('\n')
  const hasErr = /Traceback \(most recent call last\)|^Caused by: |^FAILED\s+\S|^--- FAIL: |^error\s+TS\d+:|^error\[[A-Z]+\d+\]:|panicked at|^\s*E\s+\S*(?:Error|Exception)|\b[A-Za-z_][\w.]{0,60}(?:Error|Exception):/m.test(nonEmptyText)

  // cargo test 第二次 failures: 后的纯缩进测试名列表
  let cargoHdrSeen = 0, cargoListStart = -1
  for (let i = 0; i < lines.length; i++) {
    if (/^failures:\s*$/.test(lines[i].trim())) { cargoHdrSeen++; if (cargoHdrSeen === 2) cargoListStart = i }
  }

  // Python Traceback 分段（CPython：第 1 段最内层根因，末段最外层包装）
  const tbSegs = []
  for (let i = 0; i < lines.length; i++) {
    if (/^Traceback \(most recent call last\):/.test(lines[i])) tbSegs.push(i)
  }
  const pyInnerExcIdx = new Set(), pyOuterExcIdx = new Set(), pyThrowSites = new Set()
  if (tbSegs.length) {
    const segs = tbSegs.map((start, k) => [start, k + 1 < tbSegs.length ? tbSegs[k + 1] : lines.length])
    segs.forEach(([a, b], k) => {
      let lastExc = -1, lastAppFile = -1
      for (let i = a; i < b; i++) {
        const l = lines[i]
        if (/^\s*File "[^"]+", line \d+/.test(l) && !/site-packages|python3\.\d+|dist-packages/.test(l)) lastAppFile = i
        if (/^\s*(?:[A-Za-z_]\w{0,60}\.)*[A-Za-z_]\w{0,60}(?:Error|Exception|Fault|Interrupt|Exit)\b[: ]/.test(l)) lastExc = i
      }
      if (k === 0 && lastExc >= 0) pyInnerExcIdx.add(lastExc)
      if (k === segs.length - 1 && segs.length > 1 && lastExc >= 0) pyOuterExcIdx.add(lastExc)
      if (lastAppFile >= 0) pyThrowSites.add(lastAppFile)
    })
  }

  // Java / Anyhow Caused by 链：最后一个才是最内层根因
  const causeIdxs = []
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*Caused by: /.test(lines[i])) causeIdxs.push(i)
  }
  const javaInnerIdx = causeIdxs.length ? causeIdxs[causeIdxs.length - 1] : -1
  const outerJavaIdx = causeIdxs.length ? lines.findIndex((l) => /^\s*(?:[\w$.]+(?:Exception|Error))\b/.test(l)) : -1

  const zeroSignalRe = /(?:\b0\s+(?:results?|files?)\s+found\b|\bSearch results?:\s*0\s|\bNo such file or directory\b|\bNo files found\b|\b0 tests?\s+(?:found|passed)\b|\bPermission denied\b|\bAccess denied\b|\bdenied for user\b)/i

  for (const r of raw) {
    const t = r.t
    const tr = t.trim()
    r.bundleTag = ''
    r.extraBonus = 0
    r.suppressMul = 1

    // 原子 bundle 标签（供 extractFacts 同进同退绑定）
    if (assertPairRole(t) === 'exp') { r.bundleTag = t.includes('left:') ? 'left' : 'exp'; r.extraBonus += 145 }
    else if (assertPairRole(t) === 'rec') { r.bundleTag = t.includes('right:') ? 'right' : 'rec'; r.extraBonus += 145 }

    // 因果链根因（最高优先，无条件保底）
    if (pyInnerExcIdx.has(r.i)) { r.pyRoot = true; r.extraBonus += 220 }
    if (pyOuterExcIdx.has(r.i) && !WRAPPER_EXC_RE.test(t) && t.trim().length > 20) { r.pyOuterWrap = true; r.extraBonus += 115 }
    if (javaInnerIdx === r.i) { r.javaRoot = true; r.extraBonus += 230 }
    if (outerJavaIdx === r.i && causeIdxs.length && outerJavaIdx !== javaInnerIdx && !WRAPPER_EXC_RE.test(t) && t.length > 24) {
      // Sentry/OTel：外层携带业务消息且非包装名单时，外层+内层各留 1 行
      r.extraBonus += 95
    }

    // pytest / Jest / go / tsc 精确格式
    if (/^(?:FAILED|ERROR)\s+(?:at (?:setup|teardown) of )?\S+(?: - .*)?$/.test(tr)) r.extraBonus += 145
    if (/^E\s+\S*(?:Error|Exception|assert)/.test(t)) r.extraBonus += 110
    if (/^\s*●\s+\S/.test(t) || /^FAIL\s+\S+/.test(tr)) r.extraBonus += 115
    if (/^--- FAIL: \S+ \([^)]+\)$/.test(tr) || /^\s+\S+_test\.go:\d+:/.test(t)) r.extraBonus += 125
    if (/^(?:[^()\s][^()]*\(\d+,\d+\): |\S+:\d+:\d+ - )?error [A-Z]+\d+:/.test(tr)) r.extraBonus += 135
    if (/^##\[error\]/.test(tr)) r.extraBonus += 140

    // Rust panic + cargo stdout 块
    if (/^thread '.*?'(?: \(\d+\))? panicked at \S+:\d+:\d+:$/.test(tr)) r.extraBonus += 175
    if (/^thread '.*?'.*panicked at|^assertion .* failed|^assertion failed:/.test(tr)) r.extraBonus += 130
    if (/^\s*\d+\s*\|.*\S/.test(t) && /\d+\s*\|\s*\S{3,}/.test(t) && !/^\s*\d+\s*\|\s*$/.test(t)) r.extraBonus += 28 // rustc 代码片段行

    // cargo 第二次 failures: 后面的纯名字列表压到底（详情在 ---- xxx stdout ---- 块里）
    if (cargoListStart >= 0 && r.i > cargoListStart && /^ {4}[\w:]+$/.test(t)) r.suppressMul = 0.01

    // 零结果/负向信号保底（FocusAgent）
    if (zeroSignalRe.test(t)) r.extraBonus += 115

    // Sentry in_app + 抛出点加权
    if (r.stackBonus > 0) {
      if (pyThrowSites.has(r.i)) r.stackBonus += 40
      else if (/^\s*at /.test(t) && !/node:internal|node_modules|site-packages/.test(t)) {
        // Java/JS：若前 12 行内有异常行，这是异常后的首个非框架应用栈帧
        const prevSlice = lines.slice(Math.max(0, r.i - 12), r.i)
        if (prevSlice.some((l) => /Exception|Error\b|Caused by:/.test(l))) r.stackBonus += 35
      }
    }

    // 条件性 DEBUG/TRACE 屏蔽：仅当全文已有高置信错误信号时才压低，防止无 Error 字样的逻辑失败被误删
    if (hasErr && /(?:\[DEBUG\]|\[TRACE\]|\bDEBUG\s+-|\bTRACE\s+(?:enter|exit))/i.test(t) && r.extraBonus < 50) r.suppressMul *= 0.06

    // 普通函数/类定义骨架分（保证 code-symbol 召回不因只顾 interface/装饰器而掉分）
    if (/^\s*(?:export\s+)?(?:async\s+)?(?:function|def)\s+[A-Za-z_]\w{3,}/.test(t) || /^\s*export\s+(?:const|type)\s+[A-Z_a-z]\w{3,}/.test(t)) {
      r.extraBonus += 42
    }

    if (isHardNoiseLine(t)) r.suppressMul *= 0.005
  }
}

export function scoreCandidateLines(lines, helpers) {
  const { isCodeLine, isRealErrorLine, isStackFrame, isWrapperNoise } = helpers
  const raw = []
  for (let i = 0; i < lines.length; i++) {
    let t = String(lines[i] || '').trim()
    if (!t || isWrapperNoise(t)) continue
    if (/^ok\s+\d+\s*-\s/.test(t)) continue // TAP 通过行（用例名里写「失败」也是通过，不当报错抄）
    // 纯测试通过清单行 / 纯装饰分隔线 / 进度条行：既不是报错也不含状态结论，跳过（汇总计数行在下面另收）
    if (/^\s*(?:✔|✓|√)\s+\S/.test(t) && !/\d+\s*(?:passed|通过)/i.test(t) && !/fail|失败/i.test(t)) continue
    if (/^(?:[-=*_·]\s*){5,}$/.test(t)) continue
    if (/^\s*\[?[=#>\-_.]{6,}\]?\s*\d{1,3}%\s*$/.test(t)) continue
    if (t.length > 300) t = t.slice(0, 280) // 超长单行不整行丢弃，截前 280 字符进候选
    if (/^(?:diff --git\b|---\s|\+\+\+\s|@@\s)/.test(t)) continue
    if (/^[\d|\s:]*[})\];,{]+\s*$/.test(t)) continue
    const stack = isStackFrame(t)
    const code = !stack && isCodeLine(t)
    const rError = !code && isRealErrorLine(t)

    let act = 0, out = 0, nec = 0, risk = 0
    let stackBonus = 0
    let pairTag = ''
    let locArrow = false
    let rootCause = false

    // —— 前沿补全的硬信号形态（pytest E 断言、Vitest/Jest 汇总、rustc/tsc 错误码、Expected/Received 对、Caused by 根因）——
    if (/^\s*E\s+(?:[A-Za-z]{0,60}(?:Error|Exception|Warning)\b|assert\b)/.test(t)) { act = 42; out = 36; nec += 28 }
    if (/^\s*(?:Expected|Received|Actual|But\s+was)\s*:/i.test(t) || /^\s*\+\s*Received\b|^\s*-\s*Expected\b/.test(t)) {
      act = Math.max(act, 26); out = Math.max(out, 48); nec = Math.max(nec, 36)
      pairTag = /expected|^\s*-\s*Expected/i.test(t) ? 'expected' : 'received'
    }
    if (/^\s*(?:-->|━━▶|==>)\s*\S+:\d+(?::\d+)?\s*$/.test(t) || /^\s*-->\s*\S+\.\w+:\d+/.test(t)) {
      locArrow = true; nec += 78; out += 16
    }
    if (/^(?:\s*-->\s*[^\s]+\(\d+,\d+\))/.test(t) || /\(\d+,\d+\):\s*(?:error|warning)\b/i.test(t)) {
      nec += 58; out += 32
    }
    if (/\berror\s*\[E\d{3,5}\]\s*:|\berror\s+TS\d{4}\s*:|\bfatal\s+error\s*:/i.test(t)) {
      act = Math.max(act, 55); out = Math.max(out, 36); nec = Math.max(nec, 48)
    }
    if (/^\s*(?:Caused\s+by|由)\s*[:：]/i.test(t) || /direct\s+cause\b|caused\s+the\s+following/i.test(t)) {
      rootCause = true; act = Math.max(act, 58); out = Math.max(out, 34); nec = Math.max(nec, 44)
    }
    if (/^\s*(?:---\s+FAIL:|FAILED\s+\S+|✕\s+|✗\s+|●\s+\S)/.test(t)) {
      act = Math.max(act, 44); out = Math.max(out, 32); nec = Math.max(nec, 30)
    }
    if (/^\s*Test\s+Files?\s+.*\d+\s+(?:failed|passed)|^\s*Tests?\s+\d+\s+(?:failed|passed)\s*(?:\||\()/i.test(t)) {
      out = Math.max(out, 54); nec = Math.max(nec, 30)
    }
    if (/^\s*Uncaught\s+(?:\w*(?:Error|Exception)\b|in promise)/i.test(t)) { act = Math.max(act, 60); out = Math.max(out, 36); nec = Math.max(nec, 44) }

    if (/^\[exit code:\s*[1-9]\d*\]/i.test(t)) {
      act += 50; out += 30; nec += 40 // 非零退出码：直接改变下一步行动
    } else if (stack) {
      stackBonus = /node:internal|node_modules|[\/]site-packages[\/]|\b(?:java|javax|jdk|sun)\.|com\.mysql|org\.springframework|io\.netty|org\.apache\.|\bpython3\.\d+/.test(t) ? 22 : 92 // 库/内部栈帧降权，应用代码栈帧优先
    } else if (rError) {
      act += 32; out += 28; nec += 40
      if (/[A-Za-z]\w*(?:Error|Exception)\b\s*:\s*\S/.test(t) || /\b(?:ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT)\b/.test(t)) nec += 10 // 带具体异常类名/错误码
      if (/^Traceback\s*\(/i.test(t) || /^\s*\^+\s*$/.test(t)) { act = 8; out = 0; nec = 12 } // 光标题没内容
    }

    if (act < 50 && !stack) {
      // Δ_act：约束/红线/下一步行动提示（非代码行）
      if (!code) {
        if (/必须|禁止|不许|不得|务必|只能|红线|硬规矩|\bmust\b|\bnever\s+(?:use|run|pass|modify|delete|touch|write|ask|do)\b|\bdo not\b|\bdon't\b/i.test(t)) act += 42
        if (/下一步|建议|请检查|重试|重新运行|可执行|修复方法|\bnext\s+step\b|\bsuggested\b|\baction\s*required\b|\bhint\s*:/i.test(t)) act += 26
      }
      // Δ_out：测试/统计结果与显式结论（旧规则大面积 0 分漏掉的正是这部分）
      if (/\b\d+\s+(?:passed|passing|failed|pass|ok)\b|\bpass\s+\d+\b|\bfail(?:ed|ures?)?\s*[:=]\s*[1-9]\d*|\bnot ok\b/i.test(t) && /^\s*(?:#|ℹ|ok|not ok|✔|✖|×|tests?\b|suites?\b|pass\b|fail\b|total\b)/i.test(t)) out += 44
      if (/共\s*\d+|合计|总计|总数|全部通过|全部成功|通过\s*\d+\s*(?:条|项)|\btests?\s*[:：]\s*\d+|\d+\s*(?:个|条|项)\s*(?:测试|用例)/i.test(t)) out += 34
      if (/结论|根因|根本原因|原因(?:是|如下)?|因此|所以|总结|结果(?:显示|表明|是)|\broot\s+cause\b|\bconclusion\b|\bin\s+summary\b/i.test(t)) out += 30
      // 数值指标（耗时、成本、吞吐、百分比）但排除纯日期/版本号碎数字
      if (/\d+(?:\.\d+)?\s*(?:ms|s|秒|分钟|tokens?|KB|MB|GB|%)\b/i.test(t) && (out > 0 || /耗时|时间|成本|费用|速率|压缩|省|耗时|elapsed|duration|cost|latency|cache|hit|took/i.test(t))) out += 20

      // γ·N：必要性硬定位（端口 / 路径 / 命令 / 环境变量 / 版本 / commit）
      if (!code) {
        if (/\bport\b\s*[:=]?\s*\d+|\bports\b|端口\s*[:：]?\s*\d{2,5}|\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b|localhost:\d{2,5}|\blistening\b|监听/i.test(t)) nec += 46
        if (/[A-Za-z]:\\[^\s"'<>|]{3,}|(?:\/[\w.-]{2,}){2,}/.test(t)) {
          nec += /[:#]\d+\b/.test(t) ? 40 : 30
        }
        if (/^\s*(?:\$\s+)?(?:node|python3?|npm|pnpm|git|curl|ctm|docker)\s+\S+/.test(t)) nec += 40
        if (/\b[A-Z][A-Z0-9_]{2,}=\S+/.test(t)) nec += 30
        if (/\b(?:commit|sha|HEAD)\b.*\b[0-9a-f]{7,40}\b|\b[0-9a-f]{7,40}\b.*\b(?:commit)\b/i.test(t)) nec += 28
        if (/\bv?\d+\.\d+\.\d+\b/.test(t) && /\b(?:node|python|pnpm|npm|version|版)\b/i.test(t)) nec += 24
      }
      if (code && act === 0 && out === 0 && nec === 0 && t.length >= 12) nec = 9 // 普通代码行基础骨架分
      // 代码里的函数/类定义签名：高信息骨架，但排在硬事实之后
      if (/^\s*(?:\d+\s*\|\s*)?(?:export\s+)?(?:async\s+)?(?:function|class|interface|struct|enum)\s+[A-Za-z_$]/.test(t) ||
          /^\s*\d*\s*\|?\s*(?:def\s+\w+\(|func\s+\w+\(|fn\s+\w+\(|pub\s+fn\s+\w+\()/.test(t)) { nec += 36; out += 12 }
    // 类成员方法签名（缩进的方法定义行）与导出常量：构成代码地图骨架
    if (/^\s*(?:\d+\s*\|\s*)?\s+(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^;{}=]*\)\s*\{?\s*$/.test(t) && !/^(?:if|for|while|switch|catch|return|with)\b/.test(t.replace(/^\s*(?:\d+\s*\|\s*)?\s+/, ''))) nec += 30
    if (/^\s*(?:\d+\s*\|\s*)?(?:export\s+)?(?:const|type)\s+[A-Za-z_$][\w$]*\s*[:=]/.test(t)) nec += 28

      // 普通连贯句子兜底（仅当有点特征分或长度适中），让结论句、说明句也有机会进卡
      if (act === 0 && out === 0 && nec === 0 && !code && t.length >= 26 && /[\u4e00-\u9fa5]{8,}|\b\w+\s+\w+\s+\w+/.test(t)) out += 16

      // λ·R：负迁移/误导风险惩罚（CICL 第四项）
      // 1) Markdown 链接/纯 URL 堆砌：放在墓碑卡上模型容易当成已读结论去点，误导风险最高
      const linkCount = (t.match(/\]\(https?:\/\/|https?:\/\/\S+/g) || []).length
      if (linkCount >= 2 || /^https?:\/\/\S+$/.test(t)) risk += 45
      else if (/^[-*]\s+\[[^\]]{2,60}\]\(https?:\/\//.test(t)) risk += 35
      // 2) 纯引号示例文案里的 error:（非运行时异常）降权
      if (!rError && /["'`][^"'`]{0,20}\berror\b\s*:[^"'`]*["'`]/i.test(t)) risk += 20
      // 3) 明显的页眉/分隔噪音
      if (/^(?:[=\-_*]\s*){4,}$/.test(t) || /^page\s+\d+\s+of\s+\d+/i.test(t)) risk += 30
    }

    const rawSignal = act * 1.15 + out + nec + stackBonus
    // k8s / 结构化键值对（如 Reason: OOMKilled、Exit Code: 137、Image: ...）：短但信息密度极高
    let kvHard = false
    const kvMatch = /^([A-Z][\w ]{1,22}|image|name|port|host|version|status):\s+(\S.*)$/i.exec(t)
    if (kvMatch && !stack) {
      const kvVal = kvMatch[2].trim()
      const kvStatus = /OOMKilled|CrashLoopBackOff|Error|Failed|Terminated|Unhealthy|Timeout|Refused|\b137\b/i.test(kvVal)
      const qRaw = helpers.queryTerms || helpers.query || []
      const qList = (Array.isArray(qRaw) ? qRaw : [qRaw]).map((q) => String(typeof q === 'string' ? q : q?.term || '').toLowerCase()).filter((x) => x.length >= 2)
      const kvQ = qList.some((term) => t.toLowerCase().includes(term) || kvVal.toLowerCase().includes(term))
      if (kvStatus || kvQ) { kvHard = true; act += 55 }
    }
    // 汇总统计行（如 '3 failed, 41 passed'、'15 problems (2 errors, 13 warnings)'）：模型判断整体结论的关键
    const counts = t.match(/\b\d+\s*(?:passed|failed|errors?|warnings?|skipped|passing|failing)\b/gi) || []
    const summaryLine = (counts.length >= 2 || /\d+\s+problems\s*\(/.test(t)) && t.length < 160
    const rawSignal2 = rawSignal + (kvHard ? 50 : 0) + (summaryLine ? 55 : 0)
    if (summaryLine) act += 45
    if (/\b(?:404\s+Not Found|403\s+Forbidden|500\s+Internal Server Error|502\s+Bad Gateway|503\s+Service Unavailable)\b|页面未找到|找不到该页面|Page Not Found/i.test(t)) { act += 55; out += 35 }
    // 代码函数/类签名：模型读代码下一步靠入口与签名（比参数表里的 description 字面量值钱）
    const isFnSig = /^(?:\s*\d{1,6}(?:\s*[|:]\s*|\t+| {2,}))?(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+[A-Za-z_$]|class\s+[A-Za-z_$]|def\s+[A-Za-z_]|export\s+(?:const|let)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\()/.test(t)
    if (isFnSig) { act += 6; out += 3 }
    const isSchemaDesc = /\btype:\s*['"]?\w+['"]?\s*,/.test(t) && /\b(?:description|default):/.test(t)
    if (isSchemaDesc) { out -= 12; nec -= 6 }
    raw.push({ i, t, act, out, nec, risk, stackBonus, tpl: lineTemplate(t), pairTag, locArrow, rootCause, rError, rawSignal: rawSignal2 + (summaryLine ? 45 : 0), kvHard, summaryLine , isFnSig })
  }

  enrichGlobalFeatures(raw, lines)

  // 模板频次（Drain 聚类思想）：freq 越高越像背景噪音
  const tplFreq = new Map()
  for (const r of raw) tplFreq.set(r.tpl, (tplFreq.get(r.tpl) || 0) + 1)

  const rawQ = (helpers.queryTerms !== undefined && helpers.queryTerms !== null && helpers.queryTerms !== '') ? helpers.queryTerms : (helpers.query || [])
  const qScore = makeQueryScorer(raw.map((r) => r.t), normalizeQueryTerms(rawQ))
  const stats = buildDocStats(raw.map((r) => r.t))
  const profile = helpers.profile || detectToolProfile(helpers.toolName || '', lines)
  const avgLen = raw.length ? raw.reduce((s, r) => s + r.t.length, 0) / raw.length : 80

  const nErrSig = raw.filter((r) => r.rError || r.stackBonus > 0 || r.rootCause).length
  const hasErrorContext = nErrSig >= 2
  const isBodyKey = (t) => {
    const b = t.replace(/^(?:\s*\d{1,6}(?:\s*[|:]\s*|\t+| {2,})|[-+]\s*)/, '').trim()
    if (/^\{\s*\}$/.test(b) || b.length < 10) return false
    if (/^(?:import\b|export\s+(?:default\s+)?\{|from\b)/.test(b)) return false
    if (/^(?:return\s+\S|if\s*\([^)]{2,80}\)\s*(?:\{\s*)?return\b|const\s+[A-Za-z_$][\w$]*\s*=\s*(?:await\s+)?[A-Za-z_$][\w$.]*\(|let\s+[A-Za-z_$][\w$]*\s*=\s*(?:await\s+)?[A-Za-z_$][\w$.]*\(|await\s+[A-Za-z_$])/.test(b)) return true
    return /^(?:[A-Za-z_$][\w$]*\.){0,3}[A-Za-z_$][\w$]*\(/.test(b) && !/^(?:if|for|while|switch|catch|function|console\.log|require)\b/.test(b)
  }
  for (const r of raw) {
    const freq = tplFreq.get(r.tpl) || 1
    const rSpamm = freq >= 3 ? Math.min(28, 5 * Math.log2(freq)) : 0 // 刷屏模板惩罚（IDF 反向项）
    r.risk += rSpamm
    const q = qScore(r.t)
    r.q = q
    // BM25 式长度饱和：长行不会因为「字数多」就占便宜（k1=1.2, b=0.3）
    const lenNorm = 1 / (1 + 0.3 * Math.max(0, r.t.length / Math.max(40, avgLen) - 1))
    const baseU = r.act * 1.15 + r.out * 1.0 + r.nec * 1.0
    const si = stats.idfSurprisal(r.t)
    r.surprisal = si
    let score = r.stackBonus > 0
      ? r.stackBonus + Math.min(12, q) + (si > 4 ? 4 : 0)
      : (baseU > 0 ? baseU * lenNorm : 0) + q + Math.min(24, si * 1.4) - r.risk
    if (r.locArrow && r.stackBonus === 0) score = Math.max(score, 78) // rustc/clang 定位箭头不可因普通赋值表面特征压低
    if (profile === 'search') {
      // Squeez 残差教训：搜索类工具最忌 adjacent over-selection（无关命中行的邻近行混进墓碑）
      const looksHit = isGrepHitLine(r.t)
      if (looksHit && q < 4 && !r.rError && r.out < 30) score *= 0.25
    }
    // LogCluster/BM25 Top-3 词权修正：替换易受短行虚高影响的均值自信息项的一部分
    const t3 = stats.lineTop3 ? stats.lineTop3(r.t) : 0
    score = (score * 0.86 + t3 * 0.9) + (r.extraBonus || 0)
    score *= (r.suppressMul ?? 1)
    if (r.pyRoot || r.javaRoot || r.pyOuterWrap || r.bundleTag) score = Math.max(score, 200 + (r.extraBonus || 0)) // 原子配对与根因不遭频次/风险折扣
    if (r.locArrow && r.stackBonus === 0) score = Math.max(score, 78)
    const tl = r.t.replace(/^(?:\s*\d{1,6}(?:\s*[|:]\s*|\t+| {2,})|[-+]\s*)/, '').trim()
    const linkCount = (tl.match(/\]\(|https?:\/\//g) || []).length
    const isBoiler = /^\[!\[|\]\(\/static\/|\b(?:BibSonomy|Gotit\.pub|ScienceCast|Simons Foundation|NASA ADS|Cite as:)\b|Skip to main content|Report GitHub Issue|What is [A-Z]|All rights reserved|京ICP备/i.test(tl)
      || (linkCount >= 3 && !isRealErrorLine(tl) && !/^at\s/.test(tl))
    if (isBoiler && profile !== 'diagnostic' && !/\berror\b|\beslint\b|no-unused-vars/.test(tl)) {
      score *= 0.12
      r.isBoiler = true
    } else if (!r.rError && r.stackBonus === 0 && profile !== 'search') {
      const words = (tl.match(/[A-Za-z][A-Za-z-]*/g) || []).length
      const cjk = (tl.match(/[一-鿿]/g) || []).length
      const isProseSent = (words >= 10 || cjk >= 20) && (tl.match(/[;{}=]/g) || []).length < 3 && linkCount === 0 && !/^\s*(?:\|[-\s:]+\||[-*+]\s+\[)/.test(tl)
      if (isProseSent && !hasErrorContext && !isCodeLine(tl) && r.i < Math.max(30, lines.length * 0.35)) {
        score = Math.max(score, 46 + Math.min(20, (words + cjk * 0.4) * 0.4))
        r.isLeadProse = true
      }
    }
    if (r.stackBonus === 0) {
      const callLog = /\b(?:log|logger|console)\s*\.\s*(?:error|warn|info|debug)\s*\([^)]*(?:fail|error|abort|denied|timeout|crash|refused)|\blog\(\s*[\u0060"'][^\u0060"'\n]*(?:failed|error|abort|denied|timeout)|\bthrow\s+new\s+\w+Error\s*\(/i.test(tl)
      const guardReturn = !r.rError && /^if\s*\([^)]{3,90}\)\s*(?:\{\s*)?return\s+\S/.test(tl)
      if (callLog) {
        score = Math.max(score, hasErrorContext ? 50 : 88)
        if (!hasErrorContext) r.isBodyLogic = true
        const am = /([a-z][a-z0-9_]{1,24})-(?:failed|error|abort|timeout|denied)/i.exec(tl)
        if (am) r.distinctTag = 'act:' + am[1].toLowerCase() + ':log'
      } else if (guardReturn) {
        score = Math.max(score, 56)
        r.isBodyLogic = true
      }
    }
    if (!hasErrorContext && isBodyKey(r.t)) {
      const hasCall = /\w+\(/.test(r.t) && !/^(?:\s*\d{1,6}(?:\s*[|:]\s*|\t+| {2,}))?(?:if|for|while)\s*\(/.test(r.t)
      score = Math.max(score, hasCall ? 38 : 28)
    }
    const bareInit = /^\s*(?:\d+\s*[|:]\s*)?(?:let|const|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:null|undefined|true|false|0|\[\]|\{\})\s*;?\s*$/.test(r.t)
    const pureImport = /^\s*(?:\d+\s*[|:]\s*)?(?:import\s+|export\s*\{[^}]*\}\s*from\s+)/.test(r.t) && !r.isBodyLogic
    if (!r.rError && r.stackBonus === 0 && !r.isBodyLogic) {
      if (bareInit) score *= 0.35
      if (pureImport) score *= 0.12
    }
    r.score = score
  }

  // LexRank 图中心性微调（Erkan & Radev：阈值 t=0.1 二值化、阻尼 0.85；只占普通行约 10% 权重防离题 hash 行刷分）
  if (raw.length >= 12) {
    const vecs = raw.map((r) => {
      const m = new Map()
      for (const [w, wt] of stats.lineWeights(r.t)) m.set(w, wt)
      let norm = 0
      for (const v of m.values()) norm += v * v
      return { m, norm: Math.sqrt(norm) || 1 }
    })
    const M = raw.length
    const adj = Array.from({ length: M }, () => [])
    const deg = new Array(M).fill(0)
    for (let i = 0; i < M; i++) {
      for (let j = i + 1; j < M; j++) {
        let dot = 0
        const a = vecs[i].m, b = vecs[j].m
        if (a.size > b.size) {
          for (const [w, wa] of b) { const wb = a.get(w); if (wb) dot += wa * wb }
        } else {
          for (const [w, wa] of a) { const wb = b.get(w); if (wb) dot += wa * wb }
        }
        if (dot / (vecs[i].norm * vecs[j].norm) >= 0.1) { adj[i].push(j); adj[j].push(i) }
      }
    }
    for (let i = 0; i < M; i++) deg[i] = adj[i].length || 1
    let p = new Array(M).fill(1 / M)
    for (let iter = 0; iter < 10; iter++) {
      const np = new Array(M).fill(0.15 / M)
      for (let i = 0; i < M; i++) {
        if (!adj[i].length) continue
        const share = (0.85 * p[i]) / deg[i]
        for (const j of adj[i]) np[j] += share
      }
      p = np
    }
    const maxP = Math.max(...p, 1e-9)
    raw.forEach((r, i) => {
      if (!r.pyRoot && !r.javaRoot && !r.bundleTag && !(r.suppressMul < 0.5)) {
        r.score += (p[i] / maxP) * 10
      }
    })
  }

  // 质量门槛（Quality Floor，Squeez/MinimCI 式低分截断）：非硬信号源码控制流语句不进候选，非硬信号低分 filler 也不填满槽位。
  const qualify = (r) => {
    const isHard = r.rError || r.rootCause || r.locArrow || r.pairTag || r.bundleTag || r.pyRoot || r.javaRoot || r.stackBonus > 0 || (r.extraBonus || 0) >= 20
      || r.kvHard || r.kvHard || r.kvHard || r.summaryLine || r.out >= 20 || r.act >= 24 || r.nec >= 24 || (r.q || 0) >= 3
    const stripped = r.t.replace(/^(?:\d+\s*\|\s*|[-+]\s*)/, '').replace(/^[})\];,]+\s*/, '').trim()
    const isSignature = /^(?:export\s+|default\s+|pub\s+|public\s+|private\s+|protected\s+|static\s+)*(?:async\s+)?(?:function|def|class|interface|type|struct|enum|trait|impl)\b/.test(stripped)
    const isCodeLike = isCodeLine(r.t) || /^\d+\s*\|\s/.test(r.t) || /^(?:const|let|var|return|if\s*\(|catch\s*\(|for\s*\(|while\s*\()/.test(stripped)
    const bodyKey = !hasErrorContext && isBodyKey(r.t)
    if (r.isBoiler && profile !== 'diagnostic') return false
    const nonQueryImport = /^\s*\d{0,6}(?:\s*[|:]\s*|\t+| {2,})?\s*import\s+(?:[\w*{,\s]+from\s+[\x27"][^\x27"]+[\x27"]|[\x27"][^\x27"]+[\x27"])/.test(r.t) && !(helpers.queryTerms && /import/i.test(String(helpers.queryTerms)))
    if (nonQueryImport) return false
    if (isRealErrorLine(r.t) || r.rError) { /* 真报错不受行数模板噪声限制 */ }
    if (!isHard && isCodeLike && !isSignature && !bodyKey) return false
    if (!isHard && !isSignature && !bodyKey && !r.isBodyLogic && r.score < 24) return false
    return true
  }
  const kept = raw.filter((r) => (r.score > 3 || r.stackBonus > 0 || r.bundleTag || r.pyRoot || r.javaRoot) && qualify(r))
  if (kept.length) return kept
  // 保底：不能返回空卡片——滤光时回捞前几条原始高分非包装行
  return raw.filter((r) => r.score > 3 || r.rawSignal >= 8).sort((a, b) => b.score - a.score || a.i - b.i).slice(0, 4)
}

/**
 * MMR 贪心选优：argmax [ λ·(score/maxScore) − (1−λ)·max Sim(c, picked) ]。
 * 硬约束通过 canPick 注入（堆栈帧 ≤2 且不同文件、同一模板最多 2 条）。
 */
// ══════════════════════════════════════════════════════════════════════════════
// Salience 2.0：自信息稀有度 + 工具画像 + 有向信息 γ 覆盖（DI γ-covering, arXiv:2510.00079）
// 与 DIG-R 凸组合扩散重排（r¹ = α·r⁰ + (1−α)·Pᵀ·r⁰, α=0.88）+ CRF 式邻接断言配对。
// 全部为纯函数、确定性、零模型调用；只从原文挑行，不生成不篡改任何字。
// ══════════════════════════════════════════════════════════════════════════════

const INFO_STOP = new Set([
  'the','and','for','with','from','this','that','are','was','were','been','has','have','had','not','but','all','any','can','will','would','should','could',
  'about','into','over','after','before','under','between','through','during','without','within','there','their','them','they','what','when','where','which','who','why','how',
  'true','false','null','undefined','none','info','warn','debug','trace','logger','timestamp','level','message','msg','line','col','column',
  '的','了','是','在','和','与','或','及','就','都','也','还','被','把','从','到','为','对','于','中','上','下','不','很','更','一个','这','那','这些','那些',
])

/** 严格的 grep 命中行（path/file.ext:line:内容）：排除时间戳 HH:MM:SS、IP:端口、堆栈括号坐标 (file:1:2)。 */
export function isGrepHitLine(t) {
  const s = String(t || '').trim()
  if (!s || s.startsWith('at ') || /^\d{4}-\d{2}-\d{2}/.test(s)) return false
  const m = /(?:\.[A-Za-z0-9]{1,6}|[\\/][\w.-]+|^\w[\w.-]*?):(\d{1,6})[:|](.*)$/.exec(s)
  if (!m) return false
  const after = m[2] || ''
  if (/^\d/.test(after)) return false // 行号后紧跟数字，说明其实是时间/端口段
  return true
}

/** 工具输出形态画像：报错诊断 / 搜索命中 / 代码骨架 / 文件列表与表格 / 混合。 */
export function detectToolProfile(toolName, lines) {
  const tn = String(toolName || '').toLowerCase()
  const sample = (lines || []).slice(0, 160).map((l) => String(l || '').trim()).filter(Boolean)
  const n = Math.max(1, sample.length)
  let errLines = 0, grepLines = 0, codeLines = 0, listLines = 0, diffFiles = 0
  for (const t of sample) {
    if (/^(?:diff --git|\+\+\+ |--- [a-z])/.test(t)) diffFiles++
    if (/^\s*(?:E\s+(?:\w*Error|assert)|[A-Za-z]\w*(?:Error|Exception):|Traceback\s*\(|FAILED\s+\S|error\[[A-Z0-9]+\]:|error TS\d+:|\[exit code:\s*[1-9])/i.test(t) || /ECONNREFUSED|ENOENT|AssertionError/.test(t)) errLines++
    if (isGrepHitLine(t)) grepLines++
    if (/^(?:import |export |from \w+ import|def |class |function |const |let |async |return |public |private |package |fn |pub fn |#include|<\?php)/.test(t) || /^\d+\s*\|\s*\S/.test(t)) codeLines++
    if (/^[-dlps]?\w*[-rwx]{0,9}\s+\d+\s+\S+/.test(t) || /^\s*(?:M|A|D|\?\?)\s+\S+/.test(t)) listLines++
  }
  if (/grep|ripgrep|\brg\b|search|find_files/.test(tn) && errLines < n * 0.15) return 'search'
  if (errLines >= 3 || errLines / n >= 0.08 || /\bexit code:\s*[1-9]/i.test(sample.join('\n'))) return 'diagnostic'
  if (grepLines / n >= 0.3) return 'search'
  if (diffFiles >= 2 || (lines || []).some((l) => /^@@\s+-?\d/.test(l))) return 'diff'
  if (codeLines / n >= 0.3 || /^(?:read|read_file|ops_inspect_local_file|read_text_file|file_read)$/.test(tn)) return 'code'
  if (listLines / n >= 0.4) return 'tabular'
  return 'mixed'
}

/** 轻量信息 token 抽取：英文/驼峰/snake/kebab 标识符（含拆分词）、错误码、数字参数、中文 2-gram。 */
export function tokenizeForInfo(text) {
  const s = String(text || '').replace(/^\s*\d+\s*\|\s*/, '')
  const out = []
  const ids = s.match(/[A-Za-z_][A-Za-z0-9_$-]{1,44}/g) || []
  for (const id of ids) {
    const low = id.toLowerCase()
    if (!INFO_STOP.has(low)) out.push({ w: low, base: 1 })
    // Aider repomap 式复合标识符特异性：snake_case / kebab-case / camelCase 且长度 ≥ 8 的子词是强语义载体
    const isCompound = /[_-]/.test(id) || /[a-z][A-Z]/.test(id)
    if (isCompound && id.length >= 8) out.push({ w: low, base: 2.2 })
    const parts = id.split(/[_-]|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/).map((p) => p.toLowerCase()).filter((p) => p.length >= 3 && !INFO_STOP.has(p))
    if (parts.length > 1) for (const p of parts) out.push({ w: p, base: isCompound ? 1.3 : 1 })
  }
  // 错误码（E0308 / TS2322 / ERR_MODULE_NOT_FOUND / ECONNREFUSED）与 ≥2 位具体数字（端口、计数、HTTP 状态码）
  for (const m of s.matchAll(/\b[A-Z]{2,6}\d{3,5}\b|\bE[A-Z]{2,12}\b|\bERR_[A-Z0-9_]+\b/g)) out.push({ w: m[0].toLowerCase(), base: 3.2 })
  for (const m of s.matchAll(/\b\d{2,5}\b/g)) out.push({ w: `n:${m[0]}`, base: 1.4 })
  // 中文 2-gram（跳过全是虚词的片段）
  const zhChunks = s.match(/[\u4e00-\u9fa5]{2,30}/g) || []
  for (const chunk of zhChunks.slice(0, 12)) {
    const seen = new Set()
    for (let i = 0; i < chunk.length - 1; i++) {
      const bg = chunk.slice(i, i + 2)
      if (seen.has(bg)) continue
      if ([...bg].every((c) => INFO_STOP.has(c))) continue
      seen.add(bg)
      out.push({ w: `zh:${bg}`, base: 0.9 })
    }
  }
    // FLOAT_TOKEN: 小数点版本号/浮点数携带关键数值信息，补作轻权 token
  for (const fl of String(text).match(/\b\d+\.\d+(?:\.\d+)?\b/g) || []) out.push({ w: 'fl:' + fl, base: 1.35 })
  return out
}

/** 文档频率统计与 Aider 式特异度权重（泛滥标识符降权、复合标识符加权），用于自信息密度与 γ 覆盖。 */
export function buildDocStats(texts) {
  const N = Math.max(1, texts.length)
  const df = new Map()
  const allTermsPerDoc = texts.map((t) => {
    const m = new Map()
    for (const { w, base } of tokenizeForInfo(t)) {
      const prev = m.get(w)
      m.set(w, prev ? Math.max(prev, base) : base)
    }
    for (const w of m.keys()) df.set(w, (df.get(w) || 0) + 1)
    return m
  })
  const weightOf = new Map()
  // 参数位标记：UUID、长 hex、纯数字、自增序号只是每次变的「参数」，不是语义信息（LogCluster f4<0.5 判参数词的思想）
  const isParamToken = (w) => /^(?:n:\d+|\d+|uuid|[0-9a-f]{12,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(w) || /^\d{10,}$/.test(w)
  const tplOf = texts.map((t) => lineTemplate(t))
  const tplGroups = new Map()
  for (let i = 0; i < texts.length; i++) {
    const tp = tplOf[i]
    if (!tplGroups.has(tp)) tplGroups.set(tp, [])
    tplGroups.get(tp).push(allTermsPerDoc[i])
  }
  // 模板常数套话降权：同一模板簇 ≥5 行、且该词在 ≥85% 簇行出现 → 属于模板固定词汇，词权乘 0.3
  for (const group of tplGroups.values()) {
    if (group.length < 5) continue
    const cnt = new Map()
    for (const m of group) for (const w of m.keys()) cnt.set(w, (cnt.get(w) || 0) + 1)
    for (const [w, c] of cnt.entries()) {
      if (c / group.length >= 0.85) {
        // 全文档口径：只在该模板内常见、跨模板稀有的词才降权（在多个不同模板都出现的报错词不降）
        weightOf.set(w, (weightOf.get(w) || 1) * 1) // 占位：在跨模板分布判断后统一处理
      }
    }
  }
  // 统计每个词出现在多少个不同模板簇中（区分「跨场景真关键词」与「单模板固定套话」）
  const wTplSpread = new Map()
  for (const [tp, group] of tplGroups.entries()) {
    const seenInTpl = new Set()
    for (const m of group) for (const w of m.keys()) seenInTpl.add(w)
    for (const w of seenInTpl) wTplSpread.set(w, (wTplSpread.get(w) || 0) + 1)
  }
  for (const [w, d] of df.entries()) {
    // BM25 正 IDF：ln(1 + (N - df + 0.5)/(df + 0.5))，恒正防过半高频词出现负 IDF
    let idf = Math.log(1 + (N - d + 0.5) / (d + 0.5))
    if (d > Math.max(5, N * 0.22)) idf *= 0.2
    if (isParamToken(w)) idf *= 0.15
    // 只集中在 1~2 个模板簇里的高频词多半是固定套话（如 INFO worker heartbeat），降权；跨模板共享词保留
    const spread = wTplSpread.get(w) || 1
    if (spread <= 2 && d > Math.max(5, N * 0.3)) idf *= 0.35
    weightOf.set(w, idf)
  }
  // 行级 Top-3 IDF 和：不用全行均值（防长行稀释、短怪词行虚高），取行内权重最高的前 3 个有效词之和再归一
  const lineTop3 = (text) => {
    const ws = []
    for (const { w, base } of tokenizeForInfo(text)) {
      if (isParamToken(w)) continue
      const wt = (weightOf.get(w) || 0) * base
      if (wt > 0.3 && !ws.includes(wt)) ws.push(wt)
    }
    if (ws.length < 2) return 0 // 有效信息词不足 2 个的行不靠稀有度刷分
    ws.sort((a, b) => b - a)
    const sum = ws[0] + (ws[1] || 0) + (ws[2] || 0)
    // 软长度饱和 b≈0.3（防长行被普通词稀释太多）
    const lenSat = Math.pow(Math.max(1, ws.length) / 6, -0.22)
    return Math.min(26, sum * lenSat * 1.05)
  }
  const idfSurprisal = (text) => {
    const tok = tokenizeForInfo(text)
    if (!tok.length) return 0
    const tf = new Map()
    for (const { w, base } of tok) tf.set(w, Math.max(tf.get(w) || 0, base))
    let sum = 0
    for (const [w, f] of tf) {
      // 哈希/纯随机串自信息虚高，但不含语义：排除超长 hex 串
      if (/^[0-9a-f]{16,}$/.test(w)) continue
      sum += Math.sqrt(f) * (weightOf.get(w) || 1) // sqrt(tf) 频率饱和（Aider sqrt(num_refs) 同源）
    }
    const norm = sum / Math.pow(Math.max(4, tf.size), 0.45)
    return Math.min(18, norm)
  }
  return {
    allTermsPerDoc,
    weightOf: (w) => weightOf.get(w) || 1,
    lineWeights: (text) => {
      const m = new Map()
      for (const { w, base } of tokenizeForInfo(text)) {
        if (/^[0-9a-f]{16,}$/.test(w)) continue
        const wt = (weightOf.get(w) || 1) * base
        if (wt > 0.45) m.set(w, Math.max(m.get(w) || 0, wt))
      }
      return m
    },
    idfSurprisal,
    lineTop3,
  }
}

/**
 * 有向信息 γ 覆盖 + DIG-R 重排 + CRF 邻接配对选择。
 * 软预算模式（强事实数量 ≤ limit）：全部强事实保留下，仅剔除近乎全等的冗余（cover ≥ 0.88），不用多样性压掉真金；
 * 硬预算模式（强事实 > limit）：DIG-R 融合分 r¹ = α·u + (1−α)·ppr（α=0.88）与增量信息熵覆盖加权贪心，被 γ 代表的行移出未覆盖集；
 * 全程执行硬约束 canPick（堆栈帧 ≤2、同模板 ≤2）与邻接配对加成（Expected↔Received、异常行↔-->定位箭头）。
 */
export function selectByCoverage(candidates, limit = 8, { canPick, gamma = 0.56, lambda = 0.88, profile = 'mixed' } = {}) {
  if (!candidates.length || limit <= 0) return []
  const stats = buildDocStats(candidates.map((c) => c.t))
  const rest = [...candidates].sort((a, b) => b.score - a.score || a.i - b.i)
  const H = rest.map((c) => {
    const wm = stats.lineWeights(c.t)
    let h = 0
    for (const v of wm.values()) h += v
    return { c, wm, h: Math.max(1, h) }
  })
  const N = H.length
  // DI(i→j) 代理：共享稀有 token 加权信息量（满足非负对称 I 上界，配 H(j) 做归一）
  const DI = Array.from({ length: N }, () => new Float32Array(N))
  const Hv = H.map((x) => x.h)
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      if (i === j) { DI[i][j] = Hv[j]; continue }
      let shared = 0
      const a = H[i].wm, b = H[j].wm
      const small = a.size <= b.size ? a : b, big = a.size <= b.size ? b : a
      for (const [w, wv] of small) if (big.has(w)) shared += Math.min(wv, big.get(w))
      DI[i][j] = shared
    }
  }
  // 方向性 γ 覆盖：i γ-represents j  iff  DI/H(j) >= gamma  且  H(i) >= 0.72*H(j)（多样性边际：不许低信息熵摘要吞掉高信息明细）
  const covers = Array.from({ length: N }, (_, i) => {
    const set = []
    for (let j = 0; j < N; j++) {
      if (i === j) continue
      const cj = rest[j]
      // 原子配对与含坐标/数值的短行永不被其它行 γ-吞掉（行级 chunk 词少，单靠 left 一词共享就会误吞数值）
      if (cj.bundle || cj.pairTag || /^\s*(?:left|right|Expected|Received|E)\b[: ]/.test(cj.t)) continue
      const ci = rest[i]
      if (ci.distinctTag && cj.distinctTag && ci.distinctTag !== cj.distinctTag) continue // 不同失败动作不互相吞并
      if (DI[i][j] / Hv[j] >= gamma && Hv[i] >= 0.72 * Hv[j]) set.push(j)
    }
    return set
  })

  const maxScore = Math.max(1, ...rest.map((c) => c.score))
  const canTake = (idx, pickedIdxs) => canPick ? canPick(rest[idx], pickedIdxs.map((k) => rest[k])) : true
  const isPairPartner = (i, j) => {
    const a = rest[i], b = rest[j]
    if (Math.abs(a.i - b.i) > 3 || Math.abs(a.i - b.i) === 0) return false
    const tags = new Set([a.pairTag, b.pairTag].filter(Boolean))
    if (tags.size === 2) return true
    if (a.locArrow !== b.locArrow && (a.rootCause || b.rootCause || a.out >= 40 || b.out >= 40 || a.pairTag || b.pairTag || (a.stackBonus >= 36 && b.out >= 40))) return true
    // pytest 紧邻的 E 明细行（E AssertionError 与紧随的 E 局部变量展示）
    if (a.pairTag || b.pairTag || (/\bE\s+assert/.test(a.t) && /^\s*E\s+/.test(b.t))) return true
    return false
  }

  const strong = []
  for (let i = 0; i < N; i++) {
    const c = rest[i]
    if (c.rootCause || c.stackBonus >= 60 || c.score >= Math.max(46, maxScore * 0.48)) strong.push(i)
  }
  // 强候选去近同（栈帧已受 canPick 限制）
  const strongUniq = []
  for (const idx of strong) {
    if (!strongUniq.some((p) => DI[idx][p] / Hv[p] >= 0.9 || DI[p][idx] / Hv[idx] >= 0.92)) strongUniq.push(idx)
  }

  const pickedIdxs = []
  if (strongUniq.length <= limit) {
    // —— 软预算：预算装得下所有强事实，全部收下（Squeez：漏掉真金比多留一点代价大） ——
    for (const idx of strongUniq) {
      if (pickedIdxs.length >= limit) break
      if (!canTake(idx, pickedIdxs)) continue
      if (pickedIdxs.some((p) => (DI[p][idx] / Hv[idx] >= 0.9 && Hv[p] >= 0.9 * Hv[idx]))) continue
      pickedIdxs.push(idx)
    }
    // 还有空槽：用低冗余偏好的候选补齐，但不塞低分噪音
    const softMin = -Infinity // 候选集在上游 scoreCandidateLines 已经过筛/保底，这里只按分数与去重排序，不再用绝对分二次砍光
    while (pickedIdxs.length < limit) {
      let bestIdx = -1, bestVal = -Infinity
      for (let i = 0; i < N; i++) {
        if (pickedIdxs.includes(i) || rest[i].score < softMin) continue
        if (!canTake(i, pickedIdxs)) continue
        let maxCov = 0
        for (const p of pickedIdxs) maxCov = Math.max(maxCov, DI[i][p] / Hv[p], DI[p][i] / Hv[i])
        if (maxCov >= 0.85) continue
        let catSat = 1
        if (rest[i].isFnSig) {
          const nFn = pickedIdxs.filter((p) => rest[p].isFnSig).length
          catSat = Math.pow(0.32, nFn)
        }
        const val = (0.82 * (rest[i].score / maxScore) + 0.18 * (1 - maxCov)) * catSat + (i % 7) * 1e-6
        if (val > bestVal) { bestVal = val; bestIdx = i }
      }
      if (bestIdx < 0) break
      pickedIdxs.push(bestIdx)
    }
    // 补齐槽若在数组末尾导致顺序跳跃：不影响事实顺序，保持重要性序
  } else {
    // —— 硬预算：强事实超出 limit，必须挤掉 → 有向信息图 PPR + DIG-R 凸组合 + 最大增量覆盖 ——
    // personalization 偏向 query 命中与高效用行
    const p0 = rest.map((c) => 0.2 + (c.score / maxScore) * 0.6 + Math.min(0.4, (c.q || 0) / 40))
    const p0sum = p0.reduce((a, b) => a + b, 0) || 1
    for (let i = 0; i < N; i++) p0[i] /= p0sum
    let rVec = [...p0]
    for (let iter = 0; iter < 12; iter++) {
      const next = new Array(N).fill(0)
      for (let i = 0; i < N; i++) {
        let colSum = 0
        for (let j = 0; j < N; j++) colSum += DI[j][i] + 0.05
        const ri = rVec[i] / colSum
        for (let j = 0; j < N; j++) next[j] += ri * (DI[i][j] + 0.05)
      }
      for (let j = 0; j < N; j++) next[j] = 0.85 * next[j] + 0.15 * p0[j]
      rVec = next
    }
    const maxPpr = Math.max(1e-9, ...rVec)
    const U = new Set(Array.from({ length: N }, (_, i) => i))
    while (pickedIdxs.length < limit && U.size) {
      let bestIdx = -1, bestVal = -Infinity
      for (const i of U) {
        if (!canTake(i, pickedIdxs)) continue
        const rel = (rest[i].score / maxScore)
        const r1 = lambda * rel + (1 - lambda) * (rVec[i] / maxPpr)
        // 增量覆盖信息熵（只在仍未覆盖集合 U 中统计）
        let cov = 0
        for (const j of covers[i]) if (U.has(j)) cov += Hv[j] * (rest[j].score >= maxScore * 0.3 ? 1.5 : 0.5)
        let partnerBonus = 0
        for (const p of pickedIdxs) {
          if (isPairPartner(i, p)) partnerBonus = Math.max(partnerBonus, 0.28)
        }
        // 也被已选代表高度覆盖的残余人头降级，避免再选一行“换汤不换药”的外壳报错
        let alreadyCov = 0
        for (const p of pickedIdxs) if (DI[p][i] / Hv[i] >= 0.6) alreadyCov = Math.max(alreadyCov, DI[p][i] / Hv[i])
        let catSat = 1
        if (rest[i].isFnSig) {
          const nFn = pickedIdxs.filter((p) => rest[p].isFnSig).length
          catSat = Math.pow(0.32, nFn)
        }
        const val = (r1 + 0.42 * Math.min(1.5, cov / 40) + partnerBonus - 0.35 * alreadyCov) * catSat + rel * 1e-3
        if (val > bestVal) { bestVal = val; bestIdx = i }
      }
      if (bestIdx < 0) break
      pickedIdxs.push(bestIdx)
      U.delete(bestIdx)
      // 被 γ 覆盖的行标记为已覆盖，移出 U（除与 bestIdx 互为反向覆盖但信息量明显更高的以外——covers 已按 H 约束保证）
      for (const j of covers[bestIdx]) U.delete(j)
    }
  }
  return pickedIdxs.map((i) => rest[i])
}

export function mmrSelect(candidates, limit = 6, { lambda = 0.72, canPick } = {}) {
  const rest = [...candidates]
  const picked = []
  const maxScore = Math.max(1, ...rest.map((c) => c.score))
  // 排序稳定性锚点：完全同分时先靠前的行
  rest.sort((a, b) => b.score - a.score || a.i - b.i)

  while (rest.length && picked.length < limit) {
    let bestIdx = -1
    let bestVal = -Infinity
    for (let idx = 0; idx < rest.length; idx++) {
      const c = rest[idx]
      if (canPick && !canPick(c, picked)) continue
      const rel = c.score / maxScore
      let maxSim = 0
      for (const p of picked) {
        const sim = lineSimilarity(c.t, p.t)
        if (sim > maxSim) maxSim = sim
      }
      const val = lambda * rel - (1 - lambda) * maxSim + (c.score / maxScore) * 1e-3
      if (val > bestVal) { bestVal = val; bestIdx = idx }
    }
    if (bestIdx < 0) break // 剩余全被硬约束拦住（如都是第 3 个同文件堆栈帧）
    picked.push(rest[bestIdx])
    rest.splice(bestIdx, 1)
  }
  return picked
}

/**
 * 搜索命中列表（grep/rg）专用抽取：
 * - 有具体 query 词且部分命中行相关度显著更高时：相关度最高的命中行优先，辅以文件/位置多样性补齐（MMR）；
 * - 纯 grep 命中流（各行相关性相近）：Squeez 实证相邻行高度冗余，按位置分位覆盖 + 文件 basename 去重挑代表，拒绝按字数短长乱挑。
 */
export function pickSearchFacts(lines, limit = 8, { queryTerms = [], query = '', isWrapperNoise = (t) => false } = {}) {
  queryTerms = normalizeQueryTerms(queryTerms?.length ? queryTerms : (query || queryTerms))
  const items = []
  for (let i = 0; i < lines.length; i++) {
    const t = String(lines[i] || '').trim()
    if (!t || isWrapperNoise(t) || !isGrepHitLine(t)) continue
    if (t.length > 280) items.push({ i, t: t.slice(0, 278) + '…', file: '', ln: 0, q: 0 })
    else {
      const fm = t.match(/^(?:.*?[\\/])?([^\\/:]+):\d+[:|]/)
      const lm = t.match(/:(\d{1,6})[:|](?!\d)/)
      items.push({ i, t, file: fm ? fm[1] : '', ln: lm ? Number(lm[1]) : 0, q: 0 })
    }
  }
  if (!items.length) return null
  const qs = (queryTerms || []).map((q) => String(typeof q === 'string' ? q : q.term || '').toLowerCase()).filter((q) => q.length >= 2)
  for (const it of items) {
    let q = 0
    const low = it.t.toLowerCase()
    for (const term of qs) {
      if (low.includes(term)) q += 3
    }
    if (/error|exception|failed|timeout|refused|oom|denied|reset/i.test(it.t)) q += 1
    // grep 排序规律：代码逻辑命中（比较/分支/case）>> 注释陈述 >> 测试夹具刷屏
    const bodyAfterLoc = it.t.replace(/^.*?:\d+[:|]\s*/, '').trim()
    const isComment = /^(?:\/\/|\*|\/\*|#)/.test(bodyAfterLoc) && !/(?:===|!==|\bcase\b|\bswitch\b)/.test(bodyAfterLoc)
    const isCodeLogic = /(?:===|!==|==[^=]|!=|\bcase\s+\S|\bswitch\s*\(|\bif\s*\(|\.\w+\s*[=!]==?)/.test(bodyAfterLoc)
    if (isCodeLogic) q += 7
    if (isComment) q -= 3
    if (/fixtures[\\/]|__snapshots__|test-data/i.test(it.t)) q -= 3
    it.q = q
    it.tpl = lineTemplate(it.t)
  }
  const n = items.length
  const takeCount = Math.min(limit, n)
  const chosen = []
  const usedFiles = new Set()
  const hasStrongQ = qs.length > 0 && items.some((x) => x.q >= 3)

  if (hasStrongQ) {
    const pool = items.map((x) => ({ ...x, s: x.q * 10 - x.t.length * 0.01 }))
    const maxS = Math.max(1, ...pool.map((x) => x.s))
    const tplUsed = new Map()
    while (chosen.length < takeCount && pool.length) {
      let bi = 0, bv = -Infinity
      for (let k = 0; k < pool.length; k++) {
        const it = pool[k]
        const simP = chosen.some((c) => c.file === it.file && Math.abs(c.ln - it.ln) < 3) ? 1 : 0
        const v = 0.8 * (it.s / maxS) - 0.35 * simP - (usedFiles.has(it.file) ? 0.1 : 0)
        const tp = pool[k].tpl || ""; if ((tplUsed.get(tp) || 0) >= 3) continue
        if (v > bv) { bv = v; bi = k }
      }
      const it = pool[bi]
      tplUsed.set(pool[bi].tpl || "", (tplUsed.get(pool[bi].tpl || "") || 0) + 1); pool.splice(bi, 1)
      if (chosen.includes(it)) break
      chosen.push(it); usedFiles.add(it.file)
    }
  } else {
    // 无 query 区分度：按位置分位覆盖首/中/尾，每个分位附近优先挑未选过的文件名
    for (let k = 0; k < takeCount; k++) {
      const center = takeCount === 1 ? 0 : Math.round((k * (n - 1)) / (takeCount - 1))
      let best = -1
      for (let delta = 0; delta < n; delta++) {
        for (const idx of [center + delta, center - delta]) {
          if (idx < 0 || idx >= n) continue
          if (chosen.some((c) => Math.abs(c.idx - idx) <= 1)) continue
          if (!usedFiles.has(items[idx].file)) { best = idx; break }
        }
        if (best >= 0) break
      }
      if (best < 0) best = items.findIndex((it, idx) => !chosen.some((c) => c.i === it.i))
      if (best < 0) break
      chosen.push({ ...items[best], idx: best })
      usedFiles.add(items[best].file)
    }
  }
  if (hasStrongQ) chosen.sort((a, b) => b.q - a.q || a.i - b.i)
  else chosen.sort((a, b) => a.i - b.i)
  // 若后面还有非 grep 的强统计汇总行（如 共命中 N 处），它由 buildCardMeta 尾槽承载；这里只返回代表性命中行
  return chosen.map((x) => x.t)
}
