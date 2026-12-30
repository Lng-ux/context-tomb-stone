/**
 * 账本检索：trigram 表（中文/任意子串）与 porter 词干表（英文缓存/缓存类词形）
 * 各自查询后按 RRF 融合；两张表都没命中时退回 LIKE 子串兜底。
 */
const RRF_K = 60

function ftsQuery(db, table, match, limit) {
  const sql = `SELECT l.id, l.session_id, l.seq, l.tool, l.tombstone, l.snippet, l.at
    FROM ${table} f JOIN ledger l ON l.id = f.rowid
    WHERE l.state = 'kept' AND f.${table} MATCH ? ORDER BY bm25(${table}) LIMIT ?`
  return db.prepare(sql).all(match, limit)
}

/** 把关键词拆成安全的 FTS 查询：中文整串交给 trigram，英文/数字按词交给 porter。 */
function buildMatch(kw) {
  const raw = String(kw ?? '').trim()
  if (!raw) return ''
  const quoted = raw.replace(/"/g, '""')
  return `"${quoted}"`
}

/** 词干表用：只把纯字母/数字/下划线/中文的词交给 porter；含 * / : ( ) 等操作符的词跳过该路，避免前缀改写用户字面意图。 */
function buildWordMatch(kw) {
  const parts = String(kw ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return ''
  for (const p of parts) {
    if (!/^[\p{L}\p{N}_]+$/u.test(p)) return '' // 含特殊符号的词走字面 trigram/instr，不让 porter 拆词或前缀匹配
  }
  return parts.map((p) => `"${p.replace(/"/g, '""')}"`).join(' AND ')
}

function likeEscape(kw) {
  return String(kw).replace(/[\\%_]/g, (m) => '\\' + m)
}

function isFtsCorrupt(err) {
  return /malformed|disk image|SQLITE_IOERR/i.test(String(err?.message || err))
}

function tryRepair(db, hasFts, hasWordFts) {
  try {
    // 触发一次 FTS 重建修复（只重建索引，不动原文行）
    if (hasFts) db.exec("INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')")
    if (hasWordFts) db.exec("INSERT INTO ledger_fts_word(ledger_fts_word) VALUES('rebuild')")
  } catch {}
  return false
}

function literalFallback(db, text, limit) {
  // 用 instr 而非 LIKE '%...%'：用户输入的 % 和 _ 不会被当成通配符误匹配其他内容。
  // 搜 snippet（前 160 字）、facts（原文关键行）与 tombstone；tombstone 命中的行若没有 snippets/facts 命中排到后面。
  const pat = likeEscape(text)
  const rows = db.prepare(
    `SELECT id, session_id, seq, tool, tombstone, snippet, at FROM ledger
     WHERE state = 'kept' AND (snippet LIKE ? ESCAPE '\\' OR COALESCE(facts, '') LIKE ? ESCAPE '\\' OR COALESCE(tombstone, '') LIKE ? ESCAPE '\\')
     ORDER BY (snippet LIKE ? ESCAPE '\\' OR COALESCE(facts, '') LIKE ? ESCAPE '\\') DESC, id DESC LIMIT ?`,
  ).all(`%${pat}%`, `%${pat}%`, `%${pat}%`, `%${pat}%`, `%${pat}%`, limit * 4)
  return rows.map((r) => ({ ...r, score: 0, via: 'like' }))
}

/**
 * 在账本里搜原文。
 * @returns {Array<{id,session_id,seq,tool,tombstone,snippet,at,score,via}>}
 */
export function searchLedger(db, kw, { limit = 10, hasFts = true, hasWordFts = true } = {}) {
  const text = String(kw ?? '').trim()
  if (!text) return []
  if (!Number.isInteger(limit) || limit < 1) limit = 10
  const per = Math.max(limit * 2, 10)

  // 判断是不是「trigram/porter 天生召回不全」的查询：含长度 <3 的 CJK 片段（trigram 最少 3 字）或纯短词（<3 字符）
  const cjkRuns = text.match(/\p{Script=Han}+/gu) || []
  const shortCjk = cjkRuns.length > 0 && cjkRuns.some((s) => [...s].length < 3) && !cjkRuns.some((s) => [...s].length >= 3)
  const shortGeneral = [...text].length < 3

  const lists = []
  const via = new Map()
  if (!shortCjk && hasFts) {
    try {
      const rows = ftsQuery(db, 'ledger_fts', buildMatch(text), per)
      if (rows.length) lists.push(rows)
      for (const r of rows) via.set(r.id, via.get(r.id) ? `${via.get(r.id)}+trigram` : 'trigram')
    } catch (err) {
      if (isFtsCorrupt(err)) tryRepair(db, hasFts, false)
    }
  }
  const wordMatch = shortCjk || shortGeneral ? '' : buildWordMatch(text)
  if (wordMatch && hasWordFts) {
    try {
      const rows = ftsQuery(db, 'ledger_fts_word', wordMatch, per)
      if (rows.length) lists.push(rows)
      for (const r of rows) via.set(r.id, via.get(r.id) ? `${via.get(r.id)}+porter` : 'porter')
    } catch (err) {
      if (isFtsCorrupt(err)) tryRepair(db, false, hasWordFts)
    }
  }

  const scores = new Map()
  const rowsById = new Map()
  for (const rows of lists) {
    rows.forEach((r, i) => {
      const id = Number(r.id)
      scores.set(id, (scores.get(id) ?? 0) + 1 / (RRF_K + i + 1))
      if (!rowsById.has(id)) rowsById.set(id, r)
    })
  }

  let out = [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || b[0] - a[0])
    .map(([id, score]) => ({ ...rowsById.get(id), score, via: via.get(id) ?? '' }))

  // 字面兜底：FTS 没搜满 limit 时补齐去重；短中文/短词（FTS 天生漏召回）直接把字面命中合并进来，不让几条巧合命中挡住真结果
  if (out.length < limit || shortCjk || shortGeneral) {
    try {
      const lit = literalFallback(db, text, Math.max(limit, per))
      const have = new Set(out.map((r) => Number(r.id)))
      for (const r of lit) {
        if (out.length >= limit) break
        const id = Number(r.id)
        if (have.has(id)) continue
        have.add(id)
        out.push(r)
      }
    } catch (err) {
      if (isFtsCorrupt(err)) tryRepair(db, hasFts, hasWordFts)
    }
  }
  return out.slice(0, limit)
}
