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
  /** 每块墓碑卡片估算字节数（回本公式里的「卡片成本」） */
  cardBytes: 320,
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
  const lines = String(text ?? '').split(/\r?\n/).slice(0, 200)
  const nonEmpty = lines.map((l) => l.replace(/^\s*\d+\s*\|\s?/, '').trim()).filter(Boolean)
  if (nonEmpty.length < 8) return false
  const structRe = /^(?:[a-zA-Z_$][\w.$-]*\s*[:=]\s*\S|import\b|from\s+\S+\s+import|export\b|function\b|async\s+function|class\b|def\s|package\b|public\b|private\b|const\b|let\b|var\b|return\b|if\s*\(|for\s*\(|while\s*\(|[\{\}\[\]\);,]+$|<[a-zA-Z\/!][^>]{0,40}>|\S+:\d+:)/
  let structLines = 0
  let proseLines = 0
  for (const l of nonEmpty) {
    const isStruct = structRe.test(l) || /^\{[\s\S]*\}$/.test(l)
    if (isStruct) structLines++
    const han = (l.match(/[\u4e00-\u9fa5]/g) || []).length
    const words = l.split(/\s+/).length
    const isLongSentence = l.length >= 32 && (han >= 22 || (words >= 10 && /[a-z]{4,}/.test(l) && !/[{};=]/.test(l)))
    if (!isStruct && isLongSentence) proseLines++
  }
  const structRatio = structLines / nonEmpty.length
  const proseRatio = proseLines / nonEmpty.length
  return structRatio < 0.12 && proseRatio >= 0.55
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
    /^<\/[a-z_]+>$/i.test(t)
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
  const s = t.replace(/^\s*\d+\s*[|:]\s*/, '')
  if (/^at\s+\S.*(?::\d+:\d+|\(\S+:\d+:\d+\))/i.test(s)) return true
  if (/^File\s+"[^"]+",\s+line\s+\d+(?:,\s+in\s+.+)?$/.test(s)) return true
  return false
}

/**
 * 真报错判定（只对非代码行调用）：类名带大写 Error/Exception 或 Traceback、npm ERR!、HTTP 4xx/5xx、失败/errno。
 * 特意不用不区分大小写的裸 Error\b——否则源码里的 error 变量、catch (error) 全会冒充报错。
 */
function isRealErrorLine(t) {
  if (/^\s*(?:ok\s+\d+|pass\b|✔|✓|PASS\s)/i.test(t)) return false
  if (/^not\s+ok\b/i.test(t)) return true // TAP not ok 是真正失败的断言行 // TAP/测试通过行里的「失败」「failed」是用例名，不是报错
  if (/(?:^|[\s:[("'`])(?:[A-Z][A-Za-z0-9_.]*(?:Error|Exception))\b(?:\s*\[[A-Z0-9_]+\])?\s*:/.test(t)) return true
  if (/(?<!["'\w])(?:error|Error)\s*:\s*(?!(?:null|undefined|none|false|0)\b)\S/i.test(t) || /\bnpm ERR!|\bERR_[A-Z0-9_]+\b/.test(t)) return true
  if (/\b(?:ENOENT|EACCES|EPERM|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EPIPE)\b/.test(t)) return true
  if (/\b(?:failed|fatal|panic)\b|\b\d+\s+failures?\b|失败|报错|退出码\s*[:：]?\s*[1-9]/i.test(t)) return true
  if (/\bHTTP\/\d(?:\.\d)?"?\s+[45]\d\d\b|\bHTTP\s+[45]\d\d\b|\b[45]\d\d\s+(?:Not Found|Internal Server Error|Bad Gateway|Unauthorized|Forbidden|Service Unavailable)\b/i.test(t)) return true
  return false
}

/** 长行保留行首截断：报错的原因和关键参数几乎都在行首，硬切中段反而容易把错误码劈碎。 */
function shortenLine(s, maxChars) {
  const chars = [...s]
  if (chars.length <= maxChars) return s
  return chars.slice(0, maxChars - 1).join('') + '…'
}

/**
 * 从原文里抄「值钱的」：报错与非零退出码最前，堆栈帧次之（最多 2 帧），再往后是端口/命令/路径等硬事实。
 * 模板废行（[cwd:]、[exit code: 0]、[Notice:]、FILE 外框）直接不选；源码行里的 error 标识符不冒充报错。
 * 抄原文片段，不做概括；近重复只留一条。
 */
export function extractFacts(text, limit = 6) {
  const cands = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (!t || t.length > 300 || isWrapperNoise(t)) continue
    if (/^(?:diff --git\b|---\s|\+\+\+\s|@@\s)/.test(t)) continue // diff 头/框架行交给卡片「文件:」清单，不挤占关键内容
    if (/^[\d|\s:]*[})\];,{]+\s*$/.test(t)) continue // "24: }"、"101 | });" 纯括号行没有信息量
    let base = 0
    const stack = isStackFrame(t)
    const code = !stack && isCodeLine(t)
    if (/^\[exit code:\s*[1-9]\d*\]/i.test(t)) base = 60
    else if (!code && /^Traceback\s*\(most recent call last\)\s*:\s*$/i.test(t)) base = 28 // 光一行 Traceback 标题没内容，有异常行时让位
    else if (!code && isRealErrorLine(t)) base = 100
    else if (stack) base = 72
    else if (!code && /\bport\b\s*[:=]\s*\d+|端口\s*[:：]?\s*\d{2,5}|\b\d{1,3}(?:\.\d{1,3}){3}:\d+\b|localhost:\d{2,5}|\blistening\b/i.test(t)) base = 54
    else if (!code && /必须|禁止|不许|不得|务必|只能|红线|硬规矩|\bmust\b|\bnever\s+(?:use|run|pass|modify|delete|touch|write|ask|do)\b|\bdo not\b|\bdon't\b/i.test(t)) base = 50
    else if (!code && /^\s*(?:\$\s+)?(?:node|python3?|npm|pnpm|git|curl|ctm|docker)\s+\S+/.test(t)) base = 46
    else if (!code && /[A-Za-z]:\\[^\s"'<>|]{3,}|(?:\/[\w.-]{2,}){2,}/.test(t)) base = 38
    else if (/^\s*(?:\d+\s*\|\s*)?(?:export\s+)?(?:async\s+)?(?:function|class)\s+[A-Za-z_$]/.test(t)) base = 34
    else if (!code && /\bv?\d+\.\d+\.\d+\b/.test(t) && /\b(node|python|pnpm|npm|version|版)\b/i.test(t)) base = 24
    else if (code) base = 9 // 纯代码内容兜底：下面单独按行号靠前排序
    if (base <= 0) continue
    // 报错原因永远排在堆栈帧之前（长报错只温和折分，展示时另行截断）；兜底代码行不比长短、靠前的优先
    const score = stack ? 65 : code && base === 9 ? 8 - Math.min(4, i * 0.005) : base / (1 + t.length / 600)
    cands.push({ i, t, base, score, stack })
  }
  cands.sort((a, b) => b.score - a.score || a.base - b.base || a.i - b.i)
  const out = []
  const keys = []
  const stackFiles = new Set()
  let stackCount = 0
  const norm = (s) => s.toLowerCase().replace(/\d+/g, '#').replace(/\s+/g, ' ').replace(/["'`]/g, '').trim()
  for (const c of cands) {
    // 堆栈最多留两帧：再多就会把报错原因和端口/路径挤掉
    if (c.stack) {
      if (stackCount >= 2) continue
      const m = c.t.match(/\(([^()]+):\d+:\d+\)/) || c.t.match(/"([^"]+)"/)
      const file = m ? m[1].split(/[\\/]/).pop() : ''
      if (file && stackFiles.has(file)) continue
      stackCount++
      if (file) stackFiles.add(file)
    }
    const k = norm(c.t)
    if (keys.some((x) => x === k || (k.length >= 8 && (x.includes(k) || k.includes(x))))) continue
    keys.push(k)
    out.push(c.t)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 墓碑尾段「关键元信息」：在原有单行 brief + sha256 之后补充关键事实、改动文件、代码符号与结论行。
 * 目的：当场搬的墓碑一贴定终身（缓存不断），卡片本身就得够用，减少为了看结论/符号/文件清单再回取的往返。
 * 口径与 extractFacts 一致：不抄 [exit code: 0] / [cwd:] / [Notice:] 等包装废行，不抄 catch (error) 之类源码误报行。
 */
function buildCardMeta(rawText, facts, brief) {
  const text = String(rawText ?? '')
  const parts = []
  const seen = [String(brief || '')]
  const pushPart = (label, val, maxChars = 76) => {
    const v = shortenLine(String(val || '').trim(), maxChars)
    if (!v) return
    const probe = [...v.replace(/…$/, '')].slice(0, 18).join('')
    if (probe.length >= 4 && seen.some((s0) => s0.includes(probe))) return
    const piece = label ? `${label}:${v}` : v
    parts.push(piece)
    seen.push(piece)
  }

  const lines = text ? text.split(/\r?\n/) : []
  // diff / 文件统计
  const files = []
  let statLine = ''
  if (text) {
    for (const raw of lines) {
      const t = raw.trim()
      const m = /^diff --git\s+\S+\s+b\/([^\s]+)/.exec(t) || /^\+\+\+\s+(?:b\/)?([^\s]+)/.exec(t)
      if (m && m[1] !== '/dev/null' && !files.includes(m[1])) files.push(m[1])
      else if (/^[MADRC?][MD?\s]\s+\S+/.test(t)) {
        const p = t.replace(/^[MADRC?][MD?\s]\s+/, '').trim()
        if (p && !files.includes(p) && files.length < 12) files.push(p)
      }
      if (!statLine && /\d+\s+files?\s+changed/.test(t)) statLine = t
    }
  }

  // 1) extractFacts 挑出、首行 brief 没放下的其余硬事实（跳过会被「文件:」概括的 diff 头和重复统计行）
  for (const f of facts.slice(1, 8)) {
    if (parts.length >= 4) break
    if (files.length && /^diff --git /.test(f)) continue
    if (statLine && /\d+\s+files?\s+changed/.test(f)) continue
    pushPart('', f, 72)
  }

  if (text) {
    // 2) diff：改动文件清单 + 关键增删行采样
    if (files.length) {
      const show = files.slice(0, 5).join(', ') + (files.length > 5 ? ` 等${files.length}个` : '')
      parts.push(`文件:${show}`)
      if (statLine) pushPart('', statLine, 64)
      let hunks = 0
      let changes = 0
      for (const raw of lines) {
        const t = raw.trim()
        if (!t) continue
        const h = /^@@\s.*@@\s*(.+)$/.exec(t)
        if (h && hunks < 2) { pushPart('位置', h[1], 52); hunks++; continue }
        if (changes < 3 && /^[+-](?![+-])\S/.test(raw.trimStart()) && t.length > 10) {
          pushPart('改动', t, 64)
          changes++
        }
      }
    } else {
      // 3) grep 型（大量 文件:行号:内容）：前、中、后均匀采样代表命中行
      const nonNoise = lines.map((l) => l.trim()).filter((t) => t && !isWrapperNoise(t))
      const grepLines = nonNoise.filter((t) => /:\d+[:|]/.test(t))
      if (grepLines.length >= 5 && grepLines.length >= nonNoise.length * 0.3) {
        const idxs = [...new Set([0, 1, Math.floor(grepLines.length / 2), grepLines.length - 2, grepLines.length - 1])]
        for (const k of idxs) pushPart('命中', grepLines[k], 68)
      } else {
        // 4) 代码符号索引（函数 / 类名，最多 5 个）
        const syms = []
        for (const raw of lines) {
          const m = /(?:^|[|>\s])(?:export\s+)?(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/.exec(raw)
          if (m && !syms.includes(m[1])) syms.push(m[1])
          if (syms.length >= 5) break
        }
        if (syms.length) parts.push(`符号:${syms.join(', ')}`)
      }
    }

    // 5) 结论/尾行（跳过包装废行、堆栈帧、catch 源码行与全篇重复出现的模板行）
    const startIdx = Math.max(0, lines.length - 80)
    for (let i = lines.length - 1; i >= startIdx; i--) {
      const t = lines[i].trim()
      if (!t || isWrapperNoise(t) || /^(?:---|\+\+\+)\s+\S|^@@\s/.test(t) || /^at\s/.test(t) || /catch\s*\(/.test(t)) continue
      if (i < lines.length - 1 && lines.filter((l) => l.trim() === t).length > 3) continue
      pushPart('尾', t, 84)
      break
    }
  }
  let tail = parts.length ? ` ｜ ${parts.join(' ｜ ')}` : ''
  if (tail) {
    const cp = [...tail]
    if (cp.length > 460) tail = cp.slice(0, 459).join('') + '…'
  }
  return tail
}

export function tombstoneFor(id, tool, facts, hash, fileHint = '', rawText = '') {
  const hint = typeof fileHint === 'string' ? fileHint.trim() : ''
  let briefText = hint ? `— ${[...hint].slice(0, 44).join('')}` : '— 原文在账本'
  if (facts.length) {
    const first = shortenLine(facts[0], 66)
    briefText = hint ? `— ${[...hint].slice(0, 44).join('')} · ${first}` : `— 关键：${first}`
    if (facts[1] && [...briefText].length < 96) {
      const second = shortenLine(facts[1], 62)
      const joined = `${briefText} / ${second}`
      // 第二条至少留下 24 个码点再拼，拼不下就只留第一条完整的话
      briefText = [...joined].length <= 118 ? joined : briefText
    }
  }
  const brief = [...briefText].slice(0, 120).join('') // 按码点切，别把 emoji 劈成半个
  const sizeTag = rawText ? ` · ${String(rawText).split(/\r?\n/).length}行/${(Buffer.byteLength(String(rawText), 'utf8') / 1024).toFixed(1)}KB` : ''
  const meta = buildCardMeta(rawText, facts, brief)
  return `[已归档] #${id} ${tool || 'tool'} ${brief} · sha256:${hash.slice(0, 8)}${sizeTag}${meta}`
}

/**
 * 选块：看这个会话工具结果原文的总量，不看单条多大。
 * 超预算就从够格的块里按「效率序」（省得多、断点靠后的先搬）挑，够 need 就停，不设单次上限。
 * 缓存断点只认最早那一块，分几次搬不会更便宜，只会多断几次。
 * results: [{ index, bytes, garbage, after? }]
 *   after = 断点之后请求里所有要重付的字节（别的消息 + 保留区 + 后面的工具结果）；
 *   不给就退回「后面的工具结果之和」。
 * opts.sinceBlock: 本轮之前 bili 已折过的块数；这些块再搬也没用，只搬这之后的。
 */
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
export function selectProfitableSet({ items, keyOf, afterOf, need, forced = false, paybackSteps = 8, cacheHitRatio = 0.1, cardBytes = 160, bytesPerToken = 3.37 }) {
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
