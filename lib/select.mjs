import { fileURLToPath } from 'node:url'
import { assessProse, scoreCandidateLines, selectByCoverage, detectToolProfile, lineSimilarity, lineTemplate, pickSearchFacts, isGrepHitLine, assertPairRole } from './salience.mjs'
/** 纯判定逻辑：垃圾识别、值钱字段抽取、按预算挑块。不碰磁盘、不碰日志。 */

export const DEFAULTS = {
  /** 参与搬运的最小单块（字节）：比墓碑还小的块，搬了没意义 */
  minBlockBytes: 512,
  /** 拿不到窗口大小时的固定预算（字节）：这个会话的工具结果原文最多留这么多 */
  keepBytes: 262144,
  /** 最近 N 条工具结果永远不搬（正在用的就是它们） */
  preserveRecent: 6,
  /** 回本步数门槛：按成本口径算「几步回本」，超过这么多步就不搬（推荐档 8 步） */
  paybackSteps: 8,
  /** 缓存命中价 / 未命中输入价（DeepSeek 常见 0.1；可按模型改） */
  cacheHitRatio: 0.1,
  /** 每块墓碑卡片估算字节数（回本公式里的「卡片成本」）。
   *  实测 42 张卡平均 598 字符（约 600–900 UTF-8 字节），旧值 320 低估了一半。
   *  这里取偏保守的 768B，避免回本步数被算短。 */
  cardBytes: 768,
  /** 字节/token 换算口径（与 session-tomb 一致） */
  bytesPerToken: 3.37,
  /** 只看最近这一段：断点代价（after）超过这个字节数的块不参与（断点太靠上重付远大于净赚） */
  maxAfterBytes: 1048576,
  /** 能拿到窗口时按窗口比例留（8%），再用下面两条夹住 */
  keepRatio: 0.08,
  minKeepBytes: 8192,
  maxKeepBytes: 524288,
}

/**
 * 决定这个会话留多少字节：能拿到窗口就按比例夹逼，拿不到退回固定值。
 * windowBytes 是这个会话的窗口大小（字节，= token ÷ 每字节约 token 数）。
 */
export function resolveKeepBytes({ windowBytes, opts = {} } = {}) {
  const { keepBytes, keepRatio, minKeepBytes, maxKeepBytes } = { ...DEFAULTS, ...opts }
  if (!Number.isFinite(windowBytes) || windowBytes <= 0) return keepBytes
  return Math.min(maxKeepBytes, Math.max(minKeepBytes, Math.round(windowBytes * keepRatio)))
}

/** 明显过程垃圾：进度条、空结果、纯状态词、一次性试跑。 */
// 判断一段文本是不是「100% 要逐字通读才有意义」的连续散文/说明长文（区别于代码、配置、日志、表格）。
// 这类结果当场换成墓碑只会把模型还没读的正文摘成几句、逼它回取，所以不当场搬、留给会话层兜底收；
// 而代码/配置/表格/日志结构清楚，墓碑卡（符号清单+关键行+结构）足够代表关键元信息，照常当场搬。
export function isFullReadProse(text) {
  return assessProse(text).isProse
}

export function isGarbage(text) {
  const t = text.trim()
  if (t.length === 0) return true
  if (t.length < 400 && /^(ok|done|true|false|\[\]|\{\}|success|已成功|完成)\s*$/i.test(t)) return true
  const lines = t.split('\n')
  // 只认真正的进度条：百分比+条、二十个以上重复符号。日期（12/25）、分数、页码不再算进度。
  const progress = lines.filter((l) => /(\d{1,3}%\s*[|#=]|[|#=]{20,})/.test(l)).length
  return progress > 0 && progress >= lines.length * 0.85
}

/** 工具/包装器自己加的模板行：不是命令真正的输出内容，打分直接剔除。 */
function isWrapperNoise(t) {
  return (
    /^\[cwd:/i.test(t) ||
    /^\[exit code:\s*0\]\s*$/i.test(t) || // 退出码 0 只说明没报错，不占卡片位置；非零在下面最高优先
    /^\[notice:/i.test(t) || // ops_inspect 的 revision / items displayed 提示行
    /^===\s*file:/i.test(t) || // "=== FILE: ... (Lines ...)" 外框标题
    /^<\/?(?:acp|system-reminder)\b/i.test(t) ||
    /^<\/[a-z_]+>$/i.test(t) ||
    /^(?:npm\s+(?:warn|WARN)|pnpm\s+(?:warn|WARN))\s/i.test(t) || // 包管理器警告横幅（非失败退出）
    /^\(node:\d+\)\s+ExperimentalWarning\b/.test(t) || // Node 实验特性提示（刷屏）
    /^\(Use `node --trace-warnings/.test(t) ||
    /^(?:[-=*_·]\s*){5,}$/.test(t)
  )
}

/** 去掉「12 | 」「12: 」行号和 diff 的 +/- 号，露出代码本体。 */
function codeBody(t) {
  return t
    .replace(/^\s*\d+\s*\|\s*/, '')
    .replace(/^\s*\d+:\s+(?=\S)/, '')
    .replace(/^[+-]\s+(?=\S)/, '')
    .trim()
}

/** 这一行是不是源代码/代码注释（读文件、grep 代码时常满屏都是），用于把「代码里的 error 变量」和「真报错」分开。 */
function isCodeLine(t) {
  const s = codeBody(t)
  if (!s || /^[})\];,]+$/.test(s)) return true
  // 明确异常头（Error: xxx / TypeError: xxx）永远是真报错，不能因后面带括号当成函数调用
  if (/^(?:[A-Z]\w*(?:Error|Exception)|Error)\b\s*:/.test(s) || /^Traceback\s*\(/.test(s)) return false
  if (/^(?:\/\/|\/\*|\*\/|\*)\s*\S/.test(s)) return true
  if (/^(?:import\s|export\s|const\s|let\s|var\s|function\s|async\s+function\b|class\s|return\b|throw\s|if\s*\(|for\s*\(|while\s*\(|else\b|catch\s*\(|try\s*\{|finally\b|switch\s*\(|case\s+|default:|console\.(?:log|error|warn|info)\b|await\s|process\.exit)/.test(s)) return true
  if (/^[A-Za-z_$][\w$]*\s*\([^;{}]*\)\s*=>\s*/.test(s)) return true
  if (/^[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{\s*$/.test(s)) return true
  // 普通函数/方法调用语句：log('...failed...')、assert.equal(...) 里的字符串不是运行时报错
  if (/^(?:this\.)?[A-Za-z_$][\w$.]*\s*\(.*\)\s*;?$/.test(s)) return true
  if (s.includes('=>')) return true
  return false
}

/** 堆栈帧（at xxx (file:line:col) / File "x", line N）——报错定位靠它，不算代码噪音。 */
function isStackFrame(t) {
  const s = String(t ?? '').replace(/^\s*\d+\s*[|:]\s*/, '').trim()
  if (/^at\s+(?:async\s+)?\S/i.test(s)) {
    return /:\d+:\d+\)?$|\([^)]+\.[\w]+:\d+\)$|\.(?:java|kt|cs|scala|groovy|js|mjs|cjs|ts|tsx|py|rb|go|rs|php):\d+|\((?:Native Method|native|Unknown Source)\)$/i.test(s)
  }
  if (/^File\s+"[^"]+",\s+line\s+\d+/.test(s)) return true
  if (/^#\d+\s+0x[0-9a-f]+/i.test(s)) return true // GDB / PHP 栈帧
  return false
}

/**
 * 真报错判定（只对非代码行调用）：类名带大写 Error/Exception 或 Traceback、npm ERR!、HTTP 4xx/5xx、失败/errno。
 * 特意不用不区分大小写的裸 Error\b——否则源码里的 error 变量、catch (error) 全会冒充报错。
 */
function isRealErrorLine(t) {
  if (/^\s*(?:ok\s+\d+|pass\b|✔|✓|√|PASS\s)/i.test(t)) return false
  if (/^not\s+ok\b/i.test(t)) return true
  if (/\bTest\s+Files?\s+\d+\s+failed|\bTests?\s+\d+\s+failed|\b\d+\s+passed\b.*\b[1-9]\d*\s+failed\b/i.test(t)) return true
  // 整行只有“0 failed / 0 errors”之类的零失败声明时不算报错
  const zeroFailOnly = (() => {
    const ms = [...t.matchAll(/\b(\d+)\s+fail(?:ed|ures?)\b/gi)]
    return ms.length > 0 && ms.every((m) => Number(m[1]) === 0)
  })()
  if (/(?:^|[\s:[("'`])(?:[A-Z][A-Za-z0-9_.]*(?:Error|Exception))\b(?:\s*\[[A-Z0-9_]+\])?\s*:/.test(t)) return true
  if (/(?<!["'\w])(?:error|Error)\s*:\s*(?!(?:null|undefined|none|false|0)\b)\S/i.test(t) || /\bnpm ERR!|\bERR_[A-Z0-9_]+\b|\berror\s*\[[A-Z0-9]+\]\s*:|\berror\s+TS\d{4}\s*:/i.test(t)) return true
  if (/\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EPIPE|ECONNRESET)\b/.test(t)) return true
  if (!zeroFailOnly && /^\s*(?:FAILED\s+\S|---\s+FAIL:)/.test(t)) return true
  if (!zeroFailOnly && /\b(?:fatal|panic)\b|\b失败\b|\b报错\b|退出码\s*[:：]?\s*[1-9]/i.test(t)) return true
  if (!zeroFailOnly && /\bfailed\b/i.test(t) && !/\b0\s+failed\b/i.test(t) && !/\bfailed\s*[:=]\s*0\b/i.test(t)) return true
  if (/^\s*FAILED\s+\S/.test(t)) return true
  if (/\bHTTP\/\d(?:\.\d)?"?\s+[45]\d\d\b|\bHTTP\s+[45]\d\d\b|\b[45]\d\d\s+(?:Not Found|Internal Server Error|Bad Gateway|Unauthorized|Forbidden|Service Unavailable)\b/i.test(t)) return true
  return false
}

/** 长行保留行首截断：报错的原因和关键参数几乎都在行首，硬切中段反而容易把错误码劈碎。 */
function shortenLine(s, maxChars) {
  const chars = [...s]
  if (chars.length <= maxChars) return s
  // 边界保护（Invariant-Preserving 思路）：优先在逗号/句号/空格等完整语义边界截断，
  // 不把 key、路径或数字劈成半截冒充原值；断点太靠前（<55%）才退回硬切
  const head = chars.slice(0, maxChars)
  for (let i = head.length - 1; i >= Math.floor(maxChars * 0.55); i--) {
    if (/[,，、。；;：: )）\]\]]/.test(chars[i])) return chars.slice(0, i + (chars[i] === ')' || chars[i] === '）' || chars[i] === ']' ? 1 : 0)).join('').replace(/[,，、。；;：:\s]+$/, '') + '…'
  }
  // 若切断处正好落在 文件名:行:列 坐标内部，延到坐标完整结尾再切（宁可多十几个字符也不给半截行号）
  const tailStr = chars.slice(maxChars - 1, maxChars + 14).join('')
  const cm = /^\d+(?::\d+)?/.exec(tailStr)
  if (/:\d*$/.test(head.join('')) || (cm && /^\d+(?::\d+)?/.test(tailStr) && !/^[A-Za-z]/.test(tailStr))) {
    const fullCoordLen = maxChars - 1 + (cm ? cm[0].length : 0)
    if (fullCoordLen <= chars.length) return chars.slice(0, fullCoordLen).join('') + '…'
  }
  return head.slice(0, maxChars - 1).join('') + '…'
}

/**
 * 从原文里抄「值钱的」：报错与非零退出码最前，堆栈帧次之（最多 2 帧），再往后是端口/命令/路径等硬事实。
 * 模板废行（[cwd:]、[exit code: 0]、[Notice:]、FILE 外框）直接不选；源码行里的 error 标识符不冒充报错。
 * 抄原文片段，不做概括；近重复只留一条。
 */

/**
 * 原子捆绑 + 因果保序选行（Salience 2.1）：
 * 1) 不可分 bundle（同进同退、数组中紧邻、按原行号升序，绝不只留一半）：
 *    - Expected/Received（含 Jest `- Expected`/`+ Received`）与 Rust left/right：间距 ≤16 行配对；
 *    - rustc `error[...]` + `--> file:line` + `n | 代码` 最多 3 行；
 *    - Rust panic 行 + 下一行 message；
 *    - Python `File "..." line N` 应用栈帧 + 下一行缩进源码（算 1 个栈帧配额）；
 * 2) 最强单元（或其开头 bundle）放 facts[0] 供卡头 brief 读取，其余单元按原行号升序排（LongLLMLingua original order）。
 */
function selectFactsWithBundles(lines, cands, limit, { minChars = 512 } = {}) {
  const byIdx = new Map(cands.map((c) => [c.i, c]))
  const used = new Set()
  const units = []
  const synth = (i) => {
    const t = lines[i]
    return byIdx.get(i) || { i, t, score: 100, tpl: lineTemplate(t), rError: false, isStack: false }
  }

  // a. Expected/Received 与 left/right 配对（扫描全文，即使 Received 本身没进候选也抓回）
  const roleAt = (i) => assertPairRole(lines[i])
  for (let i = 0; i < lines.length; i++) {
    const r1 = roleAt(i)
    if (r1 !== 'exp' || used.has(i)) continue
    let matchJ = -1
    for (let j = i + 1; j <= Math.min(lines.length - 1, i + 16); j++) {
      const rj = roleAt(j)
      if (rj === 'exp') break
      if (rj === 'rec' && !used.has(j)) { matchJ = j; break }
      if (/^\s*at /.test(lines[j]) && j - i > 3) continue
    }
    if (matchJ >= 0) {
      used.add(i); used.add(matchJ)
      units.push({ items: [synth(i), synth(matchJ)], score: 320, forced: true, kind: 'assert', stackFrames: 0 })
    } else {
      used.add(i)
      units.push({ items: [synth(i)], score: Math.max(240, synth(i).score || 0), forced: true, kind: 'single', stackFrames: 0 })
    }
  }
  // 落单的 Received/right（无配对或配对已拆走）也保底进候选，绝不丢实际值
  for (let i = 0; i < lines.length; i++) {
    if (roleAt(i) === 'rec' && !used.has(i)) {
      used.add(i)
      units.push({ items: [synth(i)], score: Math.max(225, synth(i).score || 0), forced: true, kind: 'single', stackFrames: 0 })
    }
  }

  // b. Rust panic 2 行 bundle
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue
    if (/^\s*thread '.*?'(?: \(\d+\))? panicked at \S+:\d+:\d+:\s*$/.test(lines[i])) {
      let nxt = i + 1
      while (nxt < lines.length && !lines[nxt].trim()) nxt++
      if (nxt < lines.length && nxt - i <= 3 && !/^note:/.test(lines[nxt].trim()) && !/^\s*(?:at |File )/.test(lines[nxt]) && !used.has(nxt)) {
        used.add(i); used.add(nxt)
        units.push({ items: [synth(i), synth(nxt)], score: Math.max(260, synth(i).score || 0), forced: true, kind: 'panic', stackFrames: 0 })
      }
    }
  }

  // c. rustc error + --> + 代码行 3 行 bundle
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue
    if (/^\s*error(?:\[[A-Z]+\d+\])?:\s+\S/.test(lines[i])) {
      const idxs = [i]
      let li = -1, ci = -1
      for (let j = i + 1; j <= Math.min(lines.length - 1, i + 6); j++) {
        if (/^\s*-->\s+\S+:\d+/.test(lines[j])) { li = j; break }
      }
      if (li >= 0) {
        idxs.push(li)
        for (let j = li + 1; j <= Math.min(lines.length - 1, li + 8); j++) {
          if (/^\s*\d+\s*\|\s*\S/.test(lines[j])) { ci = j; break }
          if (/^\s*\d+\s*\|\s*$/.test(lines[j])) continue
          if (lines[j].trim() && !/^\s*\|/.test(lines[j]) && !/^\s*=\s*note:/.test(lines[j])) break
        }
        if (ci >= 0) idxs.push(ci)
      }
      for (const k of idxs) used.add(k)
      units.push({ items: idxs.map(synth), score: Math.max(280, synth(i).score || 0), forced: true, kind: 'rustc', stackFrames: 0 })
    }
  }

  // d. Python 应用栈帧 + 紧邻源码行（按 1 个栈帧计数）
  for (let i = 0; i < lines.length - 1; i++) {
    if (used.has(i)) continue
    if (/^\s+File "[^"]+", line \d+/.test(lines[i]) && !/site-packages|python3\.\d+|dist-packages/.test(lines[i])) {
      const n = lines[i + 1]
      if (!used.has(i + 1) && /^\s{4,}\S/.test(n) && !/^\s*(?:File |at )/.test(n)) {
        used.add(i); used.add(i + 1)
        units.push({ items: [synth(i), synth(i + 1)], score: Math.max(72, synth(i).score || 0), kind: 'pyframe', stackFrames: 1 })
      }
    }
  }

  // e. 剩余候选单元素单元
  const orderedCands = [...cands].sort((a, b) => (b.prio || 0) - (a.prio || 0))
  for (const c of orderedCands) {
    if (used.has(c.i)) continue
    const isFr = isStackFrame(c.t) ? 1 : 0
    units.push({ items: [c], score: c.score || 0, kind: 'single', stackFrames: isFr, i: c.i, tpl: c.tpl, t: c.t })
  }

  // 映射成 selectByCoverage 期望的候选对象结构（带 items 供 canPick 展开检查配额）
  const candUnits = units.map((u, k) => {
    const first = u.items[0]
    return {
      k,
      items: u.items,
      i: first.i,
      t: u.items.map((x) => x.t).join(' '),
      score: u.score,
      tpl: lineTemplate(first.t),
      bundle: u.items.length > 1 || u.forced,
      stackFrames: u.stackFrames || u.items.filter((x) => isStackFrame(x.t)).length,
      unitKind: u.kind,
    }
  })

  const canPickUnit = (cu, picked) => {
    const all = [...picked.flatMap((p) => p.items), ...cu.items]
    const isLibFrame =(x) => /node:internal|node_modules|[\/]site-packages[\/]|\b(?:java|javax|jdk|sun)\.|com\.mysql|org\.springframework|io\.netty|org\.apache\./.test(x.t)
    const allFrames = all.filter((x) => isStackFrame(x.t))
    const appFrames = allFrames.filter((x) => !isLibFrame(x))
    if (appFrames.length > 2 || allFrames.length - appFrames.length > 1 || allFrames.length > 2) return false
    const tplCount = picked.filter((p) => p.unitKind === 'single' && lineTemplate(p.items[0].t) === lineTemplate(cu.items[0].t)).length
    if (tplCount >= 2) return false
    // bundle 内部保持完整，去重由相似度在 unit 层处理
    return true
  }

  // 自研原子单元选择：forced 组限最多 3 组防一屏全是对比串，其余按「分数 + 新词覆盖」贪心补满槽位
  const wordSet = (str) => new Set((String(str).match(/[A-Za-z_][\w.]{2,}|\d+\.\d+\S*/g) || []).map((w) => w.toLowerCase()))
  const unitWords = candUnits.map((u) => wordSet(u.items.map((x) => x.t).join(' ')))
  const candByScore = candUnits.map((u, k) => ({ u, k })).sort((a, b) => b.u.score - a.u.score || a.u.i - b.u.i)
  const chosen = []
  const chosenK = new Set()
  let slotCount = 0
  const tryAdd = (k) => {
    if (chosenK.has(k)) return false
    const u = candUnits[k]
    if (!canPickUnit(u, chosen)) return false
    // 单条文本完全重复不放（bundle 里已同进同退，不同 unit 之间查重）
    const texts = new Set(chosen.flatMap((p) => p.items.map((x) => x.t)))
    if (u.items.every((x) => texts.has(x.t))) return false
    chosen.push(u); chosenK.add(k); slotCount++
    return true
  }

  // 第一步：根因/报错核心行优先保底（最多 2 个强错误单元，保证永远看得到 Error 原因本身）
  const isSrcCode = (x) => isCodeLine(x.t) || /^\d+\s*\|\s/.test(x.t)
  const rootPool = candUnits.filter((u) => u.unitKind === 'single' && u.items.some((x) => !isSrcCode(x) && x.t.length >= 18 && /(?:Error|Exception|panicked|FAILED|FAIL\b|Caused by|root cause)/i.test(x.t)))
  let rootAdded = 0
  for (const { k } of rootPool) { if (rootAdded >= 2 || chosen.length >= limit) break; if (tryAdd(k)) rootAdded++ }

  // 第二步：forced 原子配对/bundle（最多 3 组）补齐
  let forcedAdded = 0
  for (const { u, k } of candByScore) {
    if (forcedAdded >= 3 || chosen.length >= limit) break
    if (!u.bundle) continue
    if (tryAdd(k)) forcedAdded++
  }

  // 第三步：其余候选按 (score 归一 + 子模新词增益) 贪心补满到 limit（O(1) 覆盖集查询）
  const maxS = Math.max(1, ...candByScore.map((x) => x.u.score))
  const covered = new Set()
  for (const ch of chosen) for (const u of ch.items) for (const w of wordSet(u.t)) covered.add(w)
  while (chosen.length < limit) {
    let bestK = -1, bestVal = -1
    for (const { u, k } of candByScore) {
      if (chosenK.has(k)) continue
      if (!canPickUnit(u, chosen)) continue
      let novel = 0
      for (const w of unitWords[k]) if (!covered.has(w)) novel++
      const val = (u.score / maxS) * 50 + novel * 9
      if (val > bestVal + 0.01 || (Math.abs(val - bestVal) <= 0.01 && u.i < (bestK >= 0 ? candUnits[bestK].i : Infinity))) { bestVal = val; bestK = k }
    }
    if (bestK < 0 || !tryAdd(bestK)) break
    for (const w of unitWords[bestK]) covered.add(w)
  }

  if (!chosen.length) {
    for (const { u } of candByScore.slice(0, 1)) chosen.push(u)
  }
  // 分档排槽（让最硬的信息先落进预算槽）：
  // 0 档：根因错误行/异常原因（rError 或 pyRoot/javaRoot 或 Error 类）；1 档：断言配对/bundle/panic/rustc；
  // 2 档：含坐标/数值/版本/路径硬信息的事实行；3 档：其余按分数补满。
  const tierOf = (u) => {
    if (u.unitKind === 'single' && u.items.every((x) => isSrcCode(x))) return 5
    const txt = u.items.map((x) => x.t).join(' ')
    if (u.unitKind === 'assert') return 0
    if (u.unitKind === 'rustc' || u.unitKind === 'panic' || u.unitKind === 'pyframe') return 1
    if (u.unitKind === 'single' && u.items.some((x) => isRealErrorLine(x.t) || /(?:Error|Exception):/.test(x.t))) return 0
    if (/:\d+(?::\d+)?\b/.test(txt) || /\b\d+(?:\.\d+)+\b/.test(txt) || /[A-Z_]{3,}=\S+/.test(txt) || /\b\d+\s+(?:passed|failed|files?|tests?)/i.test(txt)) return 2
    return 3
  }
  const firstUnit = chosen.slice().sort((a, b) => tierOf(a) - tierOf(b) || b.score - a.score || a.i - b.i)[0]
  // 其余严格按原行号升序（LongLLMLingua original order 保因果链）
  const restUnits = chosen.filter((u) => u !== firstUnit).sort((a, b) => a.i - b.i)
  const isErrUnit = (u) => u.items.some((x) => isRealErrorLine(x.t) || x.pyRoot || x.javaRoot || x.rError) ? 1 : 0
  const bestOverall = chosen.slice().sort((a, b) => isErrUnit(b) - isErrUnit(a) || b.score - a.score || a.i - b.i)[0]
  const chosenIds = new Set(chosen.map((u) => u.k))
  const rest = chosen.filter((u) => u !== bestOverall).sort((a, b) => a.i - b.i)
  const ordered = bestOverall ? [bestOverall, ...rest] : candUnits.slice().sort((a, b) => b.score - a.score).slice(0, 1)
  void chosenIds
const out = []
  const seenT = new Set()
  for (const u of ordered) {
    for (const it of u.items) {
      const tt = it.t.trim()
      if (seenT.has(tt) || !tt) continue
      seenT.add(tt)
      out.push(tt)
    }
  }
  return out
}

/** 把不同动作的独立失败日志（store-failed / compact-failed / register-failed 等 distinctTag 行）保底并入 facts，防相似词袋互相覆盖只留一条。 */
function mergeDistinctTags(baseList, cands, limit, lines) {
  const extra = cands.filter((c) => c.distinctTag && c.score >= 80)
  const baseTexts = baseList.map((x) => (typeof x === 'string' ? x : x.t)).filter(Boolean)
  if (!extra.length) return baseTexts
  const baseSet = new Set(baseTexts)
  const missing = extra.filter((c) => !baseSet.has(c.t)).sort((a, b) => b.score - a.score || a.i - b.i)
  if (!missing.length) return baseTexts
  const reserve = Math.min(missing.length, Math.max(1, Math.ceil(limit * 0.4)))
  const keepHeadCount = Math.max(1, limit - reserve)
  const merged = []
  const seen = new Set()
  const pushText = (t) => { if (!seen.has(t)) { seen.add(t); merged.push(t) } }
  for (const t of baseTexts.slice(0, keepHeadCount)) pushText(t)
  for (const m of missing) { if (merged.length >= limit) break; pushText(m.t) }
  for (const t of baseTexts) { if (merged.length >= limit) break; pushText(t) }
  const lineOrder = new Map(lines.map((t, idx) => [t, idx]))
  merged.sort((a, b) => (lineOrder.get(a) ?? 0) - (lineOrder.get(b) ?? 0))
  return merged
}

function collectHardLines(lines, limit = 4) {
  const out = []
  for (const raw of lines) {
    const t = String(raw || '').trim()
    if (!t || t.length < 3) continue
    if (/^\s*\[(?:cwd|exit code|Notice|stderr|stdout)[:\]]/i.test(t)) continue
    // 带行号的源码行、assert/expect 调用、注释都是代码本身，不是运行结果。
    if (/^\s*\d+\s*[|｜:]\s*/.test(t)) continue
    if (/^\s*(?:assert|expect)\s*[.(]/.test(t)) continue
    if (/^\s*(?:\/\/|\/\*|\*|#(?:\s|!))/.test(t)) continue
    if (/^\s*(?:if|else|for|while|switch|return|throw|const|let|var|function|class|import|export|def|async)\b/.test(t)
      && /[(){};]/.test(t)) continue
    if (!HARD_RESULT_RE.test(t) && !isNegativeResultLine(t)) continue
    // 源码声明行里的 expected/error 标识符不算运行结果；但真正的断言/错误消息仍保留。
    if (/^\s*(?:\d+\s*[|｜:]\s*)?(?:const|let|var|function|class|import|export|def)\b/.test(t)
      && !/(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error:|panicked at|error TS\d+)/.test(t)) continue
    if (out.some((x) => lineSimilarity(x, t) >= 0.9)) continue
    out.push(t)
    if (out.length >= limit) break
  }
  return out
}

function mergeHardFacts(hard, base, limit) {
  const out = []
  const seen = new Set()
  for (const t of [...hard, ...(base || [])]) {
    const s = String(t || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= limit) break
  }
  return out
}

export function extractFacts(text, limit = 8, opts = {}) {
  const lines = String(text ?? '').split(/\r?\n/)
  const hardLines = collectHardLines(lines, Math.min(4, limit))
  const profile = opts.profile || detectToolProfile(opts.toolName || '', lines)
  const cands = scoreCandidateLines(lines, {
    isCodeLine, isRealErrorLine, isStackFrame, isWrapperNoise,
    queryTerms: opts.queryTerms || opts.query || '',
    toolName: opts.toolName || '',
    profile,
  })
  if (!cands.length) return hardLines.slice(0, limit)
  const hasHardStructure = cands.some((c) => c.rError || c.rootCause || c.locArrow || c.isStack || assertPairRole(c.t) || isStackFrame(c.t))
  if (profile !== 'search' && hasHardStructure) {
    const bundled = selectFactsWithBundles(lines, cands, limit, { minChars: opts.minChars || 0 })
    if (bundled.length) return mergeHardFacts(hardLines, mergeDistinctTags(bundled, hasHardStructure ? [] : cands, limit, lines), limit)
  }
  // 硬约束：堆栈最多 2 帧、同一文件堆栈帧最多 1 帧；同一日志模板最多 2 条（防刷屏占坑）
  const canPick = (c, picked) => {
    const ct = c.distinctTag || lineTemplate(c.t)
    const sameTpl = picked.filter((p) => (p.distinctTag || lineTemplate(p.t)) === ct)
    if (sameTpl.length >= 2) return false
    if (!c.stackBonus) return true
    const stacks = picked.filter((p) => p.stackBonus)
    if (stacks.length >= 2) return false
    const m = c.t.match(/\(([^()]+):\d+:\d+\)/) || c.t.match(/"([^"]+)"/)
    const file = m ? m[1].split(/[\\/]/).pop() : ''
    if (!file) return true
    return !stacks.some((p) => {
      const pm = p.t.match(/\(([^()]+):\d+:\d+\)/) || p.t.match(/"([^"]+)"/)
      return pm ? pm[1].split(/[\\/]/).pop() === file : false
    })
  }
  if (profile === 'search') {
    const sf = pickSearchFacts(lines, limit, { queryTerms: opts.queryTerms || opts.query || '', isWrapperNoise })
    if (sf && sf.length) return mergeHardFacts(hardLines, sf, limit)
  }
  const picked = selectByCoverage(cands, limit, { canPick, profile })
  return mergeHardFacts(hardLines, mergeDistinctTags(picked.map((c) => c.t), hasHardStructure ? [] : cands, limit, lines), limit)
}

/**
 * 墓碑尾段「关键元信息」：在原有单行 brief + sha256 之后补充关键事实、改动文件、代码符号与结论行。
 * 目的：当场搬的墓碑一贴定终身（缓存不断），卡片本身就得够用，减少为了看结论/符号/文件清单再回取的往返。
 * 口径与 extractFacts 一致：不抄 [exit code: 0] / [cwd:] / [Notice:] 等包装废行，不抄 catch (error) 之类源码误报行。
 */
const HARD_FACT_RE = /(?:expected\b|actual\b|received\b|assert(?:ion)?(?:\s+failed)?|exit code\s*[:=]?\s*[1-9]|error TS\d+|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AssertionError|Error):|panicked at|ECONN\w+|ENOENT|EACCES|EADDRINUSE|\b\d+\s*(?:passed|failed|errors?|warnings?|matches|files?|tests?)\b|no matches|0 matches|not found|nothing to commit|working tree clean)/i
const NEGATIVE_RESULT_RE = /^(?:0\s+(?:matches|files?|tests?|errors?|warnings?|failures?|passed|failed)|no\s+(?:matches|files?|tests?|errors?|warnings?|changes?|diff|output|results?)\b|all\s+(?:\d+\s+)?tests?\s+passed|everything\s+(?:is\s+)?(?:clean|passing)|working tree clean|nothing to commit|not found|no such file)/i
const HARD_RESULT_RE = /(?:(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|Error):|panicked at|error TS\d+|\bECONN\w+|\bENOENT\b|\bEACCES\b|\bEADDRINUSE\b|\bexit code\s*[:=]?\s*[1-9]|\b\d+\s+(?:passed|failed|errors?|warnings?)\b|no matches|0 matches|not found|nothing to commit|working tree clean|^\s*(?:Expected|Received|expected|actual)\s*:|^\s*[-+]\s*(?:Expected|Received)\b)/i

// 证据契约的轻量版：不改变槽位内容，只按工具输出画像调整槽位优先级。
// code 卡先保符号；diff 卡先保文件/位置/改动；search 卡先保命中；diagnostic 先保结果。
const PROFILE_SLOT_BOOST = {
  code: { 符号: 4, 文件: 2 },
  diff: { 文件: 4, 位置: 3, 改动: 2 },
  search: { 命中: 4, 尾: 1 },
  diagnostic: { 结果: 4, 位置: 2 },
  tabular: { 文件: 3, 尾: 1 },
}

// P2.2 证据契约：不同 profile 的卡片至少要覆盖哪些槽位；缺槽只标记，不伪造。
const EVIDENCE_CONTRACTS = {
  code: { required: ['文件', '符号'], facts: true },
  diff: { required: ['文件', '位置', '改动'], facts: false },
  search: { required: ['命中'], facts: true },
  diagnostic: { required: ['结果'], facts: true },
  tabular: { required: ['文件'], facts: true },
  mixed: { required: [], facts: true },
}

function isHardFact(line) {
  return HARD_FACT_RE.test(String(line || ''))
}

function isNegativeResultLine(line) {
  return NEGATIVE_RESULT_RE.test(String(line || '').trim())
}

function queryTermsOf(opts = {}) {
  const raw = opts.query ?? opts.queryTerms
  const arr = Array.isArray(raw) ? raw : (raw ? [raw] : [])
  return arr
    .map((q) => String(typeof q === 'string' ? q : (q && q.term) || '').toLowerCase())
    .filter((q) => q.length >= 3)
}

function queryHits(text, terms) {
  const s = String(text || '').toLowerCase()
  return terms.reduce((n, q) => n + (s.includes(q) ? 1 : 0), 0)
}

/** 墓碑卡片元信息槽位：主 facts + 文件/位置/改动/命中/符号/尾分层采样，按预算装箱。 */
function buildCardMeta(rawText, facts, brief, opts = {}) {
  const text = String(rawText ?? '')
  const cands = []
  const seen = []
  const pushCand = (label, val, maxChars = 84, prio = 5, hard = false) => {
    const v = shortenLine(String(val || '').trim(), maxChars)
    if (!v || v.length < 3) return
    const rawV = v.replace(/…$/, '')
    const vBody = v.replace(/^(?:[^:]+):\d+[:|]\s*/, '')
    for (const s0 of seen) {
      const clean0 = s0.replace(/^(?:文件|位置|改动|命中|符号|尾):/, '')
      const b0 = clean0.replace(/^(?:[^:]+):\d+[:|]\s*/, '')
      // 带坐标/数值/异常关键信息的行不做「前 24 字相同」粗去重，防同函数名不同行（panicked at file:line vs 标题）互吃
      const coordA = /:\d+(?::\d+)?/.exec(rawV)?.[0] || ''
      const coordB = /:\d+(?::\d+)?/.exec(clean0)?.[0] || ''
      const isCritical = hard || /panicked|error|exception|assert|expected|received|left:|right:/i.test(rawV)
      const actA = /([a-z][a-z0-9_]{1,20})-(?:failed|error|abort|timeout)/i.exec(rawV)?.[1]?.toLowerCase()
      const actB = /([a-z][a-z0-9_]{1,20})-(?:failed|error|abort|timeout)/i.exec(clean0)?.[1]?.toLowerCase()
      if (actA && actB && actA !== actB) continue
      if (!isCritical && !(coordA && coordB && coordA !== coordB) && rawV.length >= 8 && (clean0.includes(rawV.slice(0, 28)) || rawV.includes(clean0.slice(0, 28)))) return
      const limit = label ? 0.86 : 0.74 // 卡片补充槽与主 facts 重复度要很高才算重复，避免把同前缀不同路径/行号的关键行误滤掉
      if (lineSimilarity(label ? vBody : v, label ? b0 : clean0) >= limit) return
    }
    const piece = label ? `${label}:${v}` : v
    seen.push(v)
    cands.push({ label, v, piece, prio, hard })
  }

  const pushCandLowSymbol = (label, val, maxChars) => pushCand(label, val, maxChars, 4)
  const lines = text ? text.split(/\r?\n/) : []
  const profile = opts.profile || detectToolProfile(opts.toolName || '', lines)
  const qTerms = queryTermsOf(opts)
  const files = []
  const fileScore = new Map()
  let statLine = ''
  let curFile = ''
  if (text) {
    for (const raw of lines) {
      const t = raw.trim()
      const m = /^diff --git\s+\S+\s+b\/([^\s]+)/.exec(t) || /^\+\+\+\s+(?:b\/)?([^\s]+)/.exec(t)
      if (m && m[1] !== '/dev/null') {
        curFile = m[1]
        if (!files.includes(curFile)) files.push(curFile)
        fileScore.set(curFile, fileScore.get(curFile) || 0)
      } else if (/^@@\s.*@@/.test(t) && curFile) {
        fileScore.set(curFile, (fileScore.get(curFile) || 0) + 3)
      } else if (/^[+-](?![+-])\S/.test(t) && curFile) {
        fileScore.set(curFile, (fileScore.get(curFile) || 0) + 1)
      } else if (/^[MADRC?][MD?\s]\s+\S+/.test(t)) {
        const p = t.replace(/^[MADRC?][MD?\s]\s+/, '').trim()
        if (p && !files.includes(p) && files.length < 12) files.push(p)
      }
      if (!statLine && /\d+\s+files?\s+changed/.test(t)) statLine = t
    }
  }
  const factText = (facts || []).join(' ')
  const factTokens = new Set((factText.match(/[A-Za-z_][\w]{3,}/g) || []).map((w) => w.toLowerCase()))
  if (factTokens.size) {
    let curF = ''
    for (const raw of lines) {
      const t = raw.trim()
      const m = /^diff --git\s+\S+\s+b\/([^\s]+)/.exec(t) || /^\+\+\+\s+(?:b\/)?([^\s]+)/.exec(t)
      if (m && m[1] !== '/dev/null') curF = m[1]
      else if (curF && /^[+-](?![+-])/.test(t)) {
        const ws = (t.match(/[A-Za-z_][\w]{3,}/g) || []).map((w) => w.toLowerCase())
        let hit = 0
        for (const w of ws) if (factTokens.has(w)) hit++
        if (hit) fileScore.set(curF, (fileScore.get(curF) || 0) + hit * 8)
      }
    }
  }
  files.sort((a, b) => (fileScore.get(b) || 0) - (fileScore.get(a) || 0))

  // 1) 核心硬事实槽（最多 6 个：facts[0] 与 brief 高度相关已作为主体，其余逐条按权重进卡）
  // 两轮装箱：先把 facts 截成 96 字候选按「紧凑行优先进剩余空间」推入（单条不超 96 字，6 条也能装下）
  const diffPlus = (files.length && /^@@/m.test(text)) ? text.split(/\r?\n/).filter((l) => /^\+(?!\+\+)/.test(l)).map((l) => l.slice(1).trim()).filter((l) => l.length >= 12 && l.length <= 150 && /[=(]|\b(?:return|throw|await|const|let)\b/.test(l) && !/^\s*(?:\/\/|\*|#|import\b)/.test(l)).slice(0, 2) : []
  const mergedFacts = diffPlus.length ? [...diffPlus, ...facts.filter((f) => !diffPlus.some((d) => f.includes(d.slice(0, 24))))] : facts
  const factCands = mergedFacts.slice(0, 10).filter((f) => !(files.length && /^diff --git /.test(f))).map((f, i) => ({ f, i }))
  const commitShaForLine = new Map()
  {
    let curSha = ''
    for (const raw of lines) {
      const cm = /^commit\s+([0-9a-f]{7,40})\b/i.exec(raw.trim())
      if (cm) curSha = cm[1].slice(0, 7)
      const key = raw.trim()
      if (curSha && key && !cm && !/^Author:|^Date:/.test(key)) commitShaForLine.set(key, curSha)
    }
  }
  const factForCard = profile === 'search' ? factCands.slice(0, 6) : factCands
  for (const { f } of factForCard) {
    if (/^(?:diff --git|---\s|\+\+\+\s|index\s+[0-9a-f])/.test(f.trim())) continue
    const sha7 = commitShaForLine.get(f.trim())
    const val = sha7 ? (sha7 + ' ' + f.trim()) : f
    const isSummary = /\d+\s+(?:passed|failed|problems|errors)\b/i.test(val)
    const hard = isHardFact(val)
    const qh = queryHits(val, qTerms)
    pushCand('', val, hard ? 180 : (/Error|Exception|exit code/i.test(val) ? 124 : 104), hard ? 20 : ((isSummary ? 12 : 10) + Math.min(4, qh * 2)), hard)
  }
  if (text && !files.length && opts.fileHint) {
    const hintShort = String(opts.fileHint).replace(/\\/g, '/').split('/').slice(-2).join('/')
    if (hintShort) pushCand('文件', hintShort, 60)
  }
  if (text) {
    const symNames = []
    const symRe = /^\s*(?:\d+\s*\|\s*)?(?:export\s+(?:default\s+)?|pub\s+|public\s+|async\s+)*(?:function|class|def|interface|type|struct|enum)\s+([A-Za-z_$][\w$]*)/
    for (const raw of lines) {
      const m = symRe.exec(raw)
      if (m && m[1] && !symNames.includes(m[1])) symNames.push(m[1])
      if (symNames.length >= 4) break
    }
    if (symNames.length && (profile === 'code' || symNames.length >= 2)) pushCand('符号', symNames.join(', '), 80)
  }
  // 负结果也是结果：0 命中、无测试、无改动、全部通过这类结论行必须显式留在卡上，
  // 否则模型容易把「没查到」误当成「还没查」，多回取一次。
  if (text) {
    let negAdded = 0
    for (const raw of lines) {
      const t = raw.trim()
      if (!t || isWrapperNoise(t) || !isNegativeResultLine(t)) continue
      pushCand('结果', t, 140, 18, true)
      if (++negAdded >= 2) break
    }
  }
  if (text) {
    if (files.length) {
      const show = files.slice(0, 5).join(', ') + (files.length > 5 ? ` 等${files.length}个` : '')
      cands.push({ label: '文件', v: show, piece: `文件:${show}`, prio: 7 })
      if (statLine) pushCand('', statLine, 64)
      let hunks = 0, changes = 0
      // diff 改动采样优先带 query 关键词 / 函数定义的增删行
      const ql = qTerms
      const diffLines = lines.filter((r) => /^[+-](?![+-])\S/.test(r.trimStart()) && r.trim().length > 8)
      diffLines.sort((a, b) => {
        const sc = (s0) => ql.reduce((n, q) => n + (s0.toLowerCase().includes(q) ? 1 : 0), 0) + (/function|class|const|def |export/.test(s0) ? 1 : 0)
        return sc(b) - sc(a)
      })
      for (const raw of lines) {
        const t = raw.trim()
        const h = /^@@\s.*@@(?:\s*(.*))?$/.exec(t)
        if (h && hunks < 2) {
          // 往前找该 hunk 所属文件 basename，避免光秃秃的 @@ 行看不出是哪个文件
          const pos = lines.indexOf(raw)
          let owner = ''
          for (let j = pos - 1; j >= Math.max(0, pos - 80); j--) {
            const fm = /^(?:\+\+\+\s+(?:b\/)?|diff --git\s+\S+\s+b\/)([^\s]+)/.exec(lines[j].trim())
            if (fm) { owner = fm[1].split('/').pop(); break }
          }
          const hunkLabel = (h[1] || '').trim()
          pushCand('位置', owner ? (hunkLabel ? `${owner} ${hunkLabel}` : owner) : hunkLabel, 66); hunks++
        }
      }
      for (const d of diffLines) {
        if (changes >= 2) break
        pushCand('改动', d.trim(), 72); changes++
      }
    } else {
      const nonNoise = lines.map((l) => l.trim()).filter((t) => t && !isWrapperNoise(t))
      const grepLines = nonNoise.filter((t) => isGrepHitLine(t))
      if ((profile === 'search' || (grepLines.length >= 5 && grepLines.length >= nonNoise.length * 0.3)) && grepLines.length) {
      const n = grepLines.length
      const pickIdxs = []
      const addIdx = (ix) => { const v = Math.max(0, Math.min(n - 1, Math.round(ix))); if (!pickIdxs.includes(v)) pickIdxs.push(v) }
      // 查询词命中的行优先，再均匀分层补样本（开头/中间/结尾），最多 3 条命中槽
      const ql0 = qTerms.filter((q) => q.length >= 2)
      const scoredHits = grepLines.map((line, idx) => ({ line, idx, score: ql0.reduce((s, q) => s + (line.toLowerCase().includes(q) ? 2 : 0), 0) }))
      for (const h of scoredHits.sort((a, b) => b.score - a.score || a.idx - b.idx)) {
        if (h.score > 0 && pickIdxs.length < 2 && !pickIdxs.includes(h.idx)) pickIdxs.push(h.idx)
      }
      for (const frac of [0, 0.5, 1]) {
        if (pickIdxs.length >= 3) break
        addIdx(Math.floor((n - 1) * frac))
      }
      for (const ix of pickIdxs.slice(0, 3)) pushCand('命中', grepLines[ix], 70)
      }
    }

    // 尾部槽：仅当尾行本身带统计/结论/错误信号时才值得占一个槽（旧版无条件塞最后一行常是无关进度行）
    const tailFreq = new Map()
    for (const l of lines) { const k = l.trim(); tailFreq.set(k, (tailFreq.get(k) || 0) + 1) }
    const startIdx = Math.max(0, lines.length - 60)
    for (let i = lines.length - 1; i >= startIdx; i--) {
      const t = lines[i].trim()
      if (!t || t.length < 8 || isWrapperNoise(t) || /^(?:---|\+\+\+)\s+\S|^@@\s|^at\s/.test(t) || /catch\s*\(/.test(t)) continue
      if (/^[})\]\],;:\s]*$/.test(t)) continue
      if ((tailFreq.get(t) || 0) > 3 || (lines.length - i > 3 && lineTemplate(t) === lineTemplate(lines[i - 1].trim()))) continue
      pushCand('尾', t, 96, 7)
      break
    }
  }

  // 按槽贪心预算装箱（不硬切半截事实；某个槽塞不下时跳过它继续尝试后面的紧凑槽）
  // 卡头约 70–100 字 + 元信息预算 700 字 ≈ 800 字，和 DEFAULTS.cardBytes=768 校准区间一致；
  // 回执也计入同一预算，避免回执把卡片撑长。
  const MAX_META = 680
  const boost = PROFILE_SLOT_BOOST[profile] || {}
  for (const c of cands) if (c.label && boost[c.label]) c.prio = (c.prio ?? 5) + boost[c.label]
  const order = cands.map((_, k) => k).sort((a, b) => {
    const h = Number(Boolean(cands[b].hard)) - Number(Boolean(cands[a].hard))
    return h || (cands[b].prio ?? 5) - (cands[a].prio ?? 5) || a - b
  })
  const pickedSet = new Set()
  let total = 0
  for (const k of order) {
    const c = cands[k]
    const cost = c.piece.length + (pickedSet.size ? 3 : 0)
    if (total + cost <= MAX_META) { pickedSet.add(k); total += cost }
  }
  const acceptedCands = cands.filter((_, k) => pickedSet.has(k))
  const accepted = acceptedCands.map((c) => c.piece)
  // 正面覆盖回执：只说明卡上覆盖了哪些槽，不承诺「能答/不用取回」。有余量才加。
  const labels = [...new Set(acceptedCands.map((c) => c.label).filter(Boolean))]
  if (opts.fileHint && !labels.includes('文件')) labels.push('文件')
  const contract = EVIDENCE_CONTRACTS[profile] || { required: [], facts: false }
  const hasFileHint = Boolean(opts.fileHint)
  const hasResultFact = acceptedCands.some((c) => !c.label && /\b\d+\s+(?:passed|failed|errors?|warnings?)\b|exit code/i.test(c.v))
  const missing = contract.required.filter((x) => {
    if (x === '文件') return !(labels.includes('文件') || hasFileHint)
    if (x === '结果') return !(labels.includes('结果') || hasResultFact)
    return !labels.includes(x)
  })
  if (contract.facts && !acceptedCands.some((c) => !c.label)) missing.push('关键')
  const wantReceipt = opts.cardReceipt !== false && process.env.CTM_CARD_RECEIPT !== '0'
  let receipt = wantReceipt && labels.length ? `覆盖:${labels.join(',')}` : ''
  if (wantReceipt && missing.length) receipt = (receipt ? receipt + ' ' : '') + `缺槽:${missing.join(',')}`
  // 回执是元信息而不是可压缩的事实：预算满时挤掉优先级最低的非硬槽，保证「缺槽」一定露出来。
  if (receipt) {
    const cost = receipt.length + 3
    let spare = MAX_META - total
    if (spare < cost) {
      const dropOrder = accepted
        .map((piece, idx) => ({ idx, hard: Boolean(acceptedCands[idx]?.hard), prio: acceptedCands[idx]?.prio ?? 5, len: piece.length }))
        .filter((x) => !x.hard)
        .sort((a, b) => a.prio - b.prio || b.len - a.len)
      const dropped = new Set()
      for (const d of dropOrder) {
        if (spare >= cost) break
        dropped.add(d.idx)
        spare += d.len + (accepted.length > 1 ? 3 : 0)
      }
      if (spare >= cost) {
        for (let i = accepted.length - 1; i >= 0; i--) if (dropped.has(i)) accepted.splice(i, 1)
        total = MAX_META - spare
      }
    }
    if (total + 3 + receipt.length <= MAX_META) accepted.push(receipt)
  }
  return accepted.length ? ' ｜ ' + accepted.join(' ｜ ') : ''
}

export function tombstoneFor(id, tool, facts, hash, fileHint = '', rawText = '', opts = {}) {
  const hint = typeof fileHint === 'string' ? fileHint.trim() : ''
  let briefText = hint ? `— ${[...hint].slice(0, 44).join('')}` : '— 原文在账本'
  if (facts.length) {
    const first = shortenLine(facts[0], 66)
    briefText = hint ? `— ${[...hint].slice(0, 44).join('')} · ${first}` : `— 关键：${first}`

  }
  const brief = [...briefText].slice(0, 120).join('') // 按码点切，别把 emoji 劈成半个
  const sizeTag = rawText ? ` · ${String(rawText).split(/\r?\n/).length}行/${(Buffer.byteLength(String(rawText), 'utf8') / 1024).toFixed(1)}KB` : ''
  const meta = buildCardMeta(rawText, facts, brief, {
    toolName: tool,
    profile: opts.profile,
    query: opts.query ?? opts.queryTerms,
    fileHint: hint,
    cardReceipt: opts.cardReceipt,
  })
  return `[已归档] #${id} ${tool || 'tool'} ${brief} · sha256:${hash.slice(0, 8)}${sizeTag}${meta}`
}

const CTM_CLI_PATH = (() => {
  try { return fileURLToPath(new URL('../bin/ctm.mjs', import.meta.url)).replace(/\\/g, '/') } catch { return 'bin/ctm.mjs' }
})()

/** 在裸墓碑后补「去哪取回原文」提示：DSH 会话内给 ctm_show 工具，其余 harness/代理层给 ctm show 命令。 */
export function withRetrieveHint(id, tomb, mode = 'cli') {
  if (mode === 'dsh') return `${tomb}\n…（原文在本地账本：直接调 ctm_show 工具传 id=${id} 取回）`
  return `${tomb}\n…（原文在本地账本，取回：ctm show ${id}；若提示找不到 ctm 命令，用 node "${CTM_CLI_PATH}" show ${id}）`
}

export function planSelection(results, opts = {}) {
  const { minBlockBytes, preserveRecent, paybackSteps, cardBytes, bytesPerToken, maxAfterBytes } = { ...DEFAULTS, ...opts, preserveRecent: resolvePreserveRecent(opts) }
  const cacheHitRatio = resolveCacheHitRatio(opts)
  const keepBytes = resolveKeepBytes({ windowBytes: opts.windowBytes, opts })
  const total = results.reduce((a, r) => a + r.bytes, 0)
  const need = Math.max(0, total - keepBytes)
  const cutoff = Math.max(0, results.length - preserveRecent)
  // 显式给 keepBytes = 用户要按自己给的预算搬，不受净赚门槛约束
  const forced = Number.isFinite(opts.keepBytes) && opts.keepBytes > 0

  const sinceBlock = Number.isFinite(opts.sinceBlock) ? Math.max(0, Math.round(opts.sinceBlock)) : 0
  const eligibleAll = results.filter(
    (r) => r.index < cutoff && r.index >= sinceBlock && r.bytes >= minBlockBytes,
  )

  // 断前缀的代价 = 断点之后所有要重付的字节（真实口径优先，没有就按后面的工具结果估）
  const afterOf = new Map()
  for (const r of eligibleAll) {
    if (Number.isFinite(r.after)) { afterOf.set(r, r.after); continue }
    let after = 0
    for (const x of results) if (x.index > r.index) after += x.bytes
    afterOf.set(r, after)
  }
  const scoreOf = (r) => (r.bytes + 1) / (afterOf.get(r) + 1)
  // 只看最近这一段：after 超过 maxAfterBytes 的块（断点太靠上）不参与
  const eligible = forced ? eligibleAll : eligibleAll.filter((r) => afterOf.get(r) <= maxAfterBytes)

  // 垃圾没有特例：所有块走同一套回本模型。整组回不了本时不再全有或全无清零，而是挑「回本且最划算」的子集。
  const rest = need > 0 ? [...eligible].sort((a, b) => scoreOf(b) - scoreOf(a)) : []
  const { picked, payback: bestPayback } = selectProfitableSet({
    items: rest,
    keyOf: (r) => r.index,
    afterOf: (it) => afterOf.get(it) ?? 0,
    need,
    forced,
    paybackSteps,
    cacheHitRatio,
    cardBytes,
    bytesPerToken,
  })
  const chosen = picked
  const saved = chosen.reduce((s, r) => s + r.bytes, 0)
  return {
    total,
    keepBytes,
    need,
    preserved: results.length - cutoff,
    eligible: eligible.length,
    capped: saved < need,
    chosen,
    saved,
    paybackSteps: chosen.length ? bestPayback : Infinity,
    overBudgetAfter: total - saved - keepBytes,
  }
}

/**
 * 成本口径回本步数：
 *   (断点后重写 + 卡片成本) / (净收益 × 缓存命中价比例)
 * 其中 saved 是省下的字节、cost 是断点后要重付的字节、cards 是墓碑块数。
 */
/**
 * 缓存命中价占全价的比例（0–1，默认 0.1）：显式参数 > 环境变量 CTM_CACHE_HIT_RATIO > 默认值。
 * 非法值（非数字、<=0、>1）忽略并回退；越小代表命中价越便宜，回本越难。
 */
export function resolveCacheHitRatio(opts = {}) {
  const valid = (v) => {
    if (v === undefined || v === null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) && n > 0 && n <= 1 ? n : null
  }
  return valid(opts?.cacheHitRatio) ?? valid(process.env.CTM_CACHE_HIT_RATIO) ?? DEFAULTS.cacheHitRatio
}

/**
 * 全局「最近多少条工具结果不动」：显式参数 opts.preserveRecent > 环境变量 CTM_PRESERVE_RECENT > DEFAULTS.preserveRecent（6）。
 * tombstoneSession、pendingChars（pre-step 提醒）与代理层 planSelection 共用这一个解析，保证口径一致。
 */
export function resolvePreserveRecent(opts = {}) {
  const valid = (v) => {
    if (v === undefined || v === null || typeof v === 'boolean') return null
    if (typeof v === 'string' && v.trim() === '') return null
    const n = Number(v)
    return Number.isInteger(n) && n >= 0 && n <= 100000 ? n : null
  }
  return valid(opts?.preserveRecent) ?? valid(process.env.CTM_PRESERVE_RECENT) ?? DEFAULTS.preserveRecent
}

export function paybackStepsFor({ saved, cost, cards = 0, bytesPerToken = DEFAULTS.bytesPerToken, cacheHitRatio = DEFAULTS.cacheHitRatio, cardBytes = DEFAULTS.cardBytes }) {
  const card = cards * cardBytes
  const net = saved - card
  if (!(net > 0) || !(cacheHitRatio > 0)) return Infinity
  return (cost + card) / (net * cacheHitRatio)
}

/** 把 content（字符串或块数组）里的正文拼出来：别的消息也算断点代价。 */
function collectText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(collectText).join('')
  if (!content || typeof content !== 'object') return ''
  if (typeof content.text === 'string') return content.text
  if (content.content !== undefined) return collectText(content.content)
  if (content.input !== undefined || content.arguments !== undefined) return JSON.stringify(content.input ?? content.arguments)
  return JSON.stringify(content)
}

/** 一段 content 的正文有多少字符。 */
export function contentChars(content) {
  return collectText(content).length
}

/** 同上，按 UTF-8 字节算。 */
export function contentBytes(content) {
  return Buffer.byteLength(collectText(content), 'utf8')
}

/**
 * 在给定回本门槛下挑「最值得搬」的一组块（避免全有或全无清零）。
 * 关键物理事实：一次请求只有一个缓存断点（最早被选中那一块的位置）。
 *  1) 断点代价 cost 是「断点之后真正仍以原文发出去的字节」——同批被选中一起搬走的块已经变成卡片（cardBytes），
 *     不能再把它们的原始字节重复算进断点重付（旧口径把后面也搬走的块按原文算进 cost，导致大批 1~2 步就回本的块被误判为不回本）；
 *  2) 断点一旦固定在 head，后面加块只增收益、还会把后面的原文换成小卡片降低 cost。
 * 因此在所有回本可行组合里，优先选够 need 且超出最少的；没有组合够 need 时选回本且省得最多的。
 */
export function selectProfitableSet({ items, keyOf, afterOf, need, forced = false, paybackSteps = 8, cacheHitRatio = DEFAULTS.cacheHitRatio, cardBytes = DEFAULTS.cardBytes, bytesPerToken = DEFAULTS.bytesPerToken }) {
  if (!Array.isArray(items) || items.length === 0 || !(need > 0)) return { picked: [], saved: 0, payback: null }
  const byPos = [...items].sort((a, b) => keyOf(a) - keyOf(b))
  const n = byPos.length
  let best = null

  const better = (cand, cur) => {
    if (!cur) return true
    const candMeets = cand.saved >= need
    const curMeets = cur.saved >= need
    if (candMeets !== curMeets) return candMeets
    if (candMeets) {
      if (Math.abs(cand.saved - need) !== Math.abs(cur.saved - need)) return Math.abs(cand.saved - need) < Math.abs(cur.saved - need)
    } else if (cand.saved !== cur.saved) {
      return cand.saved > cur.saved
    }
    return cand.payback < cur.payback
  }

  // head 是集合里位置最早的块（byPos 按位置升序，pool 全在 head 之后）：
  // 断点后的真实重付 = 断点后全部内容 - 同批搬走的后面块的字节。
  // 卡片成本由 paybackStepsFor 按 cards 统一加一次，这里不能再加，否则多块时会重复计。
  const realCostOf = (head, savedTotal) => {
    const restBytes = Math.max(0, savedTotal - head.bytes)
    return Math.max(0, afterOf(head) - restBytes)
  }

  for (let start = 0; start < n; start++) {
    const head = byPos[start]
    const rest = byPos.slice(start + 1)
    // 两个方向的贪心都看一遍：
    //  - 小到大：更容易贴着 need 收手，少搬超出预算的块；
    //  - 大到小：更容易快速把回本步数压到门槛以内。
    // 每一步都评估（不在 saved>=need 时提前 break），因为继续加块会降低断点重付，
    // 回本步数可能反而变好——只评估最小前缀会漏掉真正回本的组合。
    const orders = [
      [...rest].sort((a, b) => a.bytes - b.bytes || keyOf(a) - keyOf(b)),
      [...rest].sort((a, b) => b.bytes - a.bytes || keyOf(a) - keyOf(b)),
    ]
    for (const order of orders) {
      const set = [head]
      let saved = head.bytes
      for (let i = 0; i <= order.length; i++) {
        if (i > 0) {
          set.push(order[i - 1])
          saved += order[i - 1].bytes
        }
        const cost = realCostOf(head, saved)
        let pb = paybackStepsFor({ saved, cost, cards: set.length, bytesPerToken, cacheHitRatio, cardBytes })
        if (forced) pb = Number.isFinite(pb) ? pb : 0
        if (!forced && pb > paybackSteps) continue
        const cand = { set: [...set], saved, cost, payback: pb }
        if (better(cand, best)) best = cand
      }
    }
  }

  if (!best) return { picked: [], saved: 0, payback: null }
  const chosenSet = new Set(best.set.map(keyOf))
  const picked = items.filter((it) => chosenSet.has(keyOf(it)))
  return { picked, saved: best.saved, payback: best.payback }
}
