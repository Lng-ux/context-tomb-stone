<h1 align="center">Context Tombstone · context-tomb-stone</h1>

<p align="center"><a href="./README.md">English</a> | <a href="./README.zh-CN.md">中文</a></p>

<p align="center">
<a href="https://claude.com/product/claude-code" title="Claude Code"><img src="https://cdn.simpleicons.org/claude/D97757" height="28" alt="Claude Code"></a>&nbsp;
<a href="https://github.com/openai/codex" title="Codex CLI"><picture><source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=white"><img src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons/openai.svg" height="28" alt="Codex CLI"></picture></a>&nbsp;
<a href="https://github.com/google-gemini/gemini-cli" title="Gemini CLI"><img src="https://cdn.simpleicons.org/googlegemini/8E75B2" height="28" alt="Gemini CLI"></a>&nbsp;
<a href="https://github.com/QwenLM/qwen-code" title="Qwen Code"><img src="https://cdn.simpleicons.org/qwen/6950EF" height="28" alt="Qwen Code"></a>&nbsp;
<a href="https://opencode.ai" title="opencode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/opencode/FFFFFF"><img src="https://cdn.simpleicons.org/opencode/000000" height="28" alt="opencode"></picture></a>&nbsp;
<a href="https://www.deepseek.com" title="DeepSeek Harness"><img src="https://cdn.simpleicons.org/deepseek/5786FE" height="28" alt="DeepSeek Harness"></a>&nbsp;
</p>

**Artificial meta-memory.** Move the large, already-used tool results out of the context window and leave a one-line tombstone with metadata in their place. The full original goes into a local ledger and can be retrieved byte-for-byte at any time. Nothing is summarized, flattened, or lost — **lossless at the byte level**; it just is not paid for again on every turn.

> **The main path:** in DeepSeek Harness, `tools/post-execute` automatically replaces qualifying tool results (successful results ≥ 4 KB) with tombstones the moment they finish. `ctm_compact` and the `agent/pre-step` reminder are fallbacks, not the main path. Claude Code uses its native hook; other harnesses use the proxy layer.

```bash
npm i -g context-tomb-stone
ctm proxy            # start a local proxy; base URL http://127.0.0.1:18789
```

---

## Contents

- [Quick start](#quick-start)
- [What it solves](#what-it-solves)
- [How it works](#how-it-works)
- [Core mechanisms](#core-mechanisms)
- [Ways to connect](#ways-to-connect)
- [Configuration](#configuration)
- [CLI commands](#cli-commands)
- [DSH plugin tools](#dsh-plugin-tools)
- [Tests and measurements](#tests-and-measurements)
- [Boundaries and known limits](#boundaries-and-known-limits)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## Quick start

| What you use | One-line setup |
| --- | --- |
| DeepSeek Harness | `npm i -g context-tomb-stone`; the plugin hooks `tools/post-execute` automatically. Manual fallback: `ctm_compact`; retrieval: `ctm_show` |
| Claude Code | Add `ctm hook claude` to `settings.json` (see [Native hook](#2-native-hook-claude-code)) |
| Codex, Gemini CLI, Qwen Code | Use the proxy layer: point `baseURL` at `http://127.0.0.1:18789/ctm/https://<upstream>` |
| Any client with a `baseURL` setting | Same as above; the key stays in the client's own config and is passed through unchanged |
| Logged-in clients (Claude Code, etc.) | `ctm run -- claude` (temporary proxy for this command only, cleaned up on exit) |
| Clients that only support a system proxy | `HTTP(S)_PROXY=http://127.0.0.1:18789` (MITM is on by default, only for allowlisted API hosts) |

Requires **Node 22.16 or newer** (`package.json` declares `engines.node >= 22.16.0`; the ledger uses Node's built-in `node:sqlite`). The DSH plugin requires `dsh >= 0.2.1-rc.3`.

**Know which authentication shape you have before connecting:**

- **Key in the client config:** the client decides the header (`Authorization: Bearer …`, `x-api-key: …`, `api-key: …`, `?key=…`). ctm does not read, store, or rewrite it; it is passed through. Put in a key the upstream actually accepts.
- **Logged-in session (subscription / OAuth):** there is no key to enter, and the endpoint is hard-coded in the client, so changing `baseURL` cannot reach it. Use `ctm run -- <client>` or a system proxy. A root certificate only answers "do I trust this local proxy"; it has nothing to do with the login itself.

> Mixing these two up is the usual reason a 401 gets blamed on the proxy: key mode looks at the `/ctm/` prefix; logged-in mode looks at the launcher / system proxy.

---

## What it solves

In a long task, the token bill is not mostly conversation — it is tool results: `ls`, `grep`, file reads, build logs, test output. They matter on the turn they arrive, then sit in context and are re-billed as input on every following turn.

**Local data (scan on 2026-12-30):**

| Metric | Value |
| --- | --- |
| Local DSH sessions | 47 |
| Total message text | 114.6 MB |
| Of which tool results | 41.1 MB / 35,859 entries (**35.9%**) |
| Ledger entries / sessions | 9,161 / 14 sessions |
| Ledger raw size | 19.98 MB → **9.42 MB** compressed |

> The 35.9% is the share of tool results in message text, not the share of tokens saved. The actual saving depends on how much of that text each request still carries.

---

## How it works

```
DSH:    tool result → tools/post-execute replaces it in place → written to session surface → next request
Claude: tool result → PostToolUse hook replaces it → next request
Proxy:  client request → rewrite tool results in the request body → upstream API
```

A tombstone is not an ellipsis: it carries **the one line that matters on that turn** (port, error code, version, file path), so the model can decide whether to retrieve the full result.

**Three invariants:**

1. **Only tool results are touched.** User messages, model replies, auth headers, and system prompts stay intact.
2. **The ledger is lossless.** Originals are stored zstd-compressed; `ctm show` / `ctm_show` restore them byte-for-byte. Blocks over 256 KB also get a full-text archive.
3. **Client log files are not edited directly.** The proxy layer only edits request bodies; the DSH in-place tombstone changes the session surface (tool results) through the official hook, not by hand-editing log files.

On DSH, the default is an in-place tombstone via `tools/post-execute`; `ctm_compact` is the manual/fallback path. The proxy layer still only edits the request body; originals in client history remain untouched.

**Three layers, don't mix them:**

| Layer | Entry point | What it changes | Certificate? |
| --- | --- | --- | --- |
| Session layer | DSH plugin / Claude hook | Session surface / tool response | No |
| Forwarding layer | `baseURL` / `/ctm/` prefix | Outgoing request body | No |
| MITM layer | System proxy / `ctm run` | Request body after terminating TLS for allowlisted hosts | Yes (only to make the client trust the local proxy) |

---

## Core mechanisms

### 1. When it moves

| Entry point | Trigger | Notes |
| --- | --- | --- |
| **DSH in-place tombstone (main)** | `tools/post-execute` | Replaces a successful tool result ≥ 4 KB right after it finishes, before it is written; skips errors, PTC child calls, and retrieval calls; does not wait for the fold gate |
| DSH fallback reminder | `agent/pre-step` observer | For cases the main path did not cover or manual cleanup is needed; only reminds after growth, cooldown, and the fold gate; does not edit content |
| `ctm_compact` | Manual call / after a reminder | Session-layer move; subject to the fold gate; picks blocks by budget and payback |
| Claude native hook | `PostToolUse` | Replaces the tool response in place in Claude Code; not recommended for other harnesses |
| Proxy / launcher | When a request arrives | Rewrites the request body at the door; with `--fold-aware`, rides bili's fold |

**The in-place tombstone does not go through the fold gate:** it replaces the result the moment it is produced, saving every subsequent turn. The fold gate applies only to `ctm_compact` and the fallback reminder, so a manual move does not pay a cache penalty that a fold already paid.

### 2. How much it moves

The budget is per session, not per block:

```
keep = clamp(window × 8%, 8 KB, 512 KB)        # fall back to a fixed 256 KB if the window is unknown
```

- **Only look at the recent suffix** (`maxAfterBytes`, default 1 MB): blocks whose breakpoint cost (after, i.e. all content after the block that must be rewritten) exceeds this do not participate — a breakpoint that high costs more to rewrite than it saves.
- **Payback in steps, using the cost model** (`paybackSteps`, default 8):

  ```
  paybackSteps = (rewriteAfter + cardBytes) / (netSaving × cacheHitRatio)
  ```

  `cacheHitRatio` defaults to 0.1 and `cardBytes` to 768 (calibrated against the measured 42-card average of ~651 characters, rounded up to cover UTF-8 bytes and header overhead). Cheaper cache hits make payback harder (e.g. DeepSeek's official hit price is about 2% of full price; configure 0.02). An explicit `keepBytes` is not constrained by this rule.
- **One-shot move:** there is no 64 KB per-call cap; one call moves all chosen blocks (except the latest 6). The breakpoint is paid once; batching would re-pay cache from an earlier point.
- **Choose a profitable subset:** it does not zero out the whole group just because the group cannot pay back. It enumerates the earliest breakpoint and tries prefixes in both byte-ascending and byte-descending order, preferring the combination that reaches `need`, overshoots the least, and meets the payback-step requirement.
- **The latest 6 entries never move** — they are what is still in use.
- **Blocks under 512 bytes are not moved** (the tombstone would be larger than the block itself).
- **No garbage-block exception:** obvious progress bars, empty results, and one-off probes (`ok`, `done`, pure progress lines) are ordinary blocks and must pass the same budget and payback thresholds. If chosen, they become tombstones in the ledger like everything else and later follow the ledger retention rules.

For `ctm_compact`, `minChars` (default 512, measured in UTF-8 bytes), `preserveRecent` (default 6, or set globally via `CTM_PRESERVE_RECENT`; explicit argument takes precedence), and `keepBytes` (computed from the window if omitted) are configurable. `force: true` bypasses the fold gate and payback threshold. When `moved=0`, the reply explains why: within budget, not profitable, or no candidates.

### 3. What is left behind

A one-line tombstone with five things:

```
[Archived] #12  bash · 4.2 KB · sha256:3f9a2c1b
Key: listening on 127.0.0.1:18789 · node v24.22.1
Retrieve: ctm_show 12
```

1. Tool name + ledger id; 2. Original size; 3. Content hash (first 12 chars); 4. Key lines **copied** from the original (errors, ports, paths, versions — no summarization); 5. Retrieval command. In DSH the tool is `ctm_show`; in the CLI it is `ctm show <id>`, with a `node <absolute-path-to-ctm.mjs> show <id>` fallback.

Key lines are selected by the **Salience** extractor (details in [Core mechanism 9](#9-dsh-plugin-in-place-tombstone-main-and-fallback)): a deterministic, zero-model-call score over action/result/necessity/risk signals, runtime errors and root-cause chains, test assertions, query relevance, identifier rarity, structure and position, followed by similarity diffusion and MMR redundancy suppression. Wrapper template lines (`[cwd: …]`, `[exit code: 0]`, `[Notice: …]`, `=== FILE` frames) are not copied; source-code strings such as `catch (error)` or `log("…failed")` are not mistaken for runtime errors. Near-duplicates collapse to one line, and long lines are cut on a boundary so a half key, path, or number never pretends to be the original value.

### 4. What is actually in the ledger

The ledger is a SQLite database (WAL mode) with two tables:

| Table | Contents |
| --- | --- |
| `ledger` | One row per moved block: time, session, tool, reason, tombstone text, snapshot, `blob_hash`, `state` (`kept` / `pruned`) |
| `blobs` | Originals deduplicated by **content hash**: `bytes` (zstd-compressed binary), `raw_size`, `codec`, reference count |

- Originals are stored with **zstd** (`node:zlib`'s `zstdCompressSync`); typical text compresses to 1/3–1/5.
- Identical content is stored once (hash dedupe); moving it ten times uses one copy.
- **Blocks over 256 KB:** `blobs` stores the first and last 8 KB (`codec = headtail`) as the ledger copy, and the full original is written to `<state>/archive/<hash>.zst` (zstd). `ctm show` / `ctm_show` prefer the full archive and fall back to the session log only if the archive is missing. Pruning a blob also removes its archive file.

**"The ledger" is that one SQLite file, not another database.** The adjacent `-wal` / `-shm` files belong to the same database.

### 5. Retrieving and searching

```
ctm list                 recently moved blocks (id, tool, reason, snapshot, state)
ctm show 12              retrieve the original by id (zstd decompressed, verbatim; --offset/--limit for ranges)
ctm show --seq 6789      locate and read by session event seq (--session to scope)
ctm search port          keyword search (trigram + stemmed FTS5; works for Chinese and English)
```

- `ctm show` / DSH's `ctm_show` refresh `last_read`, which affects retention. `ctm_show` only changes the ledger, not session history; a pruned row is restored to `kept` when retrieved.
- Search uses SQLite FTS5 **trigram** tokenization over tombstone text and snapshot. If the SQLite build lacks FTS5, it falls back to `LIKE`. One- or two-character Chinese terms get a literal-match supplement.
- Retrieval is read-only: it does not alter the original in the ledger, only the "last read" timestamp. To feed it to the model, append it to the end of the conversation; do not insert it back into the middle of history.

### 6. The 7-day / 30-day cleanup

`ctm prune` applies two levels based on age and whether anyone has read the entry:

| Age | Original | Tombstone / hash |
| --- | --- | --- |
| ≤ 7 days | Keep everything | Keep |
| 7–30 days | **Keep if read; delete if never read** | Keep |
| > 30 days | Delete by default; read entries get an extension by `--pin-factor` (default 3×) | Keep |

Only the compressed bytes in `blobs.bytes` are deleted. The `ledger` row, tombstone text, and `sha256` are **kept forever**, with `state` set to `pruned`. `--vacuum` also shrinks the SQLite file.

- **Age is measured from each row's insertion time `l.at`** — a new row is not dragged down by the `first_seen` of an older shared blob. For rows sharing an original, if any row is recent or has been read, the blob is kept.
- **"Read" means `ledger.last_read`** — every successful `ctm show` / `ctm_show` refresh it.
- **Dedupe is shared** — identical content is stored once and may be referenced by several ledger rows. Cleanup deletes that one copy, and all referencing rows become "proof-only"; if any one of them has been read, it counts as read.
- **After cleanup:** `ctm list` still shows "there was a 4.2 KB bash output here, hash …", and `ctm search` still finds keywords in the tombstone. Only `ctm show` must go through the full archive or the log fallback; if neither finds it, only the tombstone remains.

### 7. After the original is gone: archive and session-log fallback

- Blocks over 256 KB are written to `<state>/archive/<hash>.zst` at insertion time; `ctm show` / `ctm_show` read it first.
- If the archive is also missing: take the row's `sha256`, scan the client's own session logs (20+ clients: Claude Code, Codex, Gemini, Qwen, etc.), parse each JSON line, extract text fields, and compare hashes. On a match it returns **read-only** and notes the source file. It never writes or modifies logs and never puts the original back into the ledger.
- When it cannot recover, it says so: logs deleted, logs encrypted (e.g. Trae IDE's SQLCipher), or server-only storage (e.g. amp).

### 8. Running alongside billion-context

**The two tools operate on different objects, so they can run side by side:**

- billion-context (folding) handles **conversation**: user messages, model replies, whole history — using lossy summaries.
- context-tomb-stone handles only **tool results**: `ls`, `grep`, file reads, build logs — moving the original away and leaving an index in place, **no summarization**.

When stacked, the order is fixed: **tombstone first, fold second**. The tombstone is lossless; move tool originals out first, and there is less for the fold to compress. The reverse order would summarize the tool result first, after which the tombstone could never recover the original.

**How the proxy chains automatically:**

When `ctm proxy` starts, it probes local `127.0.0.1:18787`:

- billion-context is running → upstream becomes `http://127.0.0.1:18787/bili/https://api.deepseek.com`, so the path is `client → ctm:18789 → bili:18787 → upstream API`.
- Not found → connect directly; tombstone only.
- `--no-chain` disables automatic chaining; `--bili-port` changes the port; `curl http://127.0.0.1:18789/` shows the current upstream.

**Relation to the DSH plugin layer:** they are two entry points to the same decision logic; choose one.

| Layer | Entry point | When it moves | Network? |
| --- | --- | --- | --- |
| DSH plugin layer (preferred) | `tools/post-execute` in-place; `ctm_compact` fallback | Right after the tool result / manual call | No; stays in-process |
| Proxy layer (fallback) | `ctm proxy` | When the request arrives, rewriting the request body | Local loopback |

**Comparison with billion-context:**

| Dimension | billion-context (fold) | context-tomb-stone (tombstone) |
| --- | --- | --- |
| Object | Conversation: user messages, replies, whole history | Tool results only |
| Operation | Lossy summary written by a model | Original moved away + tombstone in place, **no summary** |
| Where | Rewrites the view at request assembly | DSH edits the session surface / proxy edits the request body |
| Retrieval | Summary is irreversible | `ctm_show` / `ctm show` returns the original verbatim |
| Cache cost | Rewrites the middle, so recompute | Replacing a block also breaks cache; DSH in-place does not wait for a fold, manual fallback can ride bili's fold |
| Extra cost | Summary calls consume tokens | Zero model calls, zero tokens |
| Stacking | Compresses second | Moves first; use both |

### 9. DSH plugin: in-place tombstone (main) and fallback

**The main path is an in-place tombstone (auto-tomb):** the DSH plugin hooks `tools/post-execute`; when a tool result finishes, before the next request, any successful result ≥ 4096 bytes is immediately replaced by a tombstone and written to the ledger — zero model decisions, nothing missed, changing the fresh result rather than history.

- Skips: error results, `block` or `value`-only decisions (without `content`), retrieval `ctm*` tools (`ctm_show`/`ctm`/`ctm_*_show`, not `ctm_compact`), `ctm show` commands/output, and results that are already tombstones.
- **Long prose read in place, noisy results tombstoned immediately**: `web_fetch`/`read` outputs judged to be continuous prose are left in context on the first turn and swept later by the fallback, while errors, file listings and code/JSON are tombstoned right away. All four integration paths (DSH in-place, DSH session fallback, native hooks, proxy) emit identical tombstone headers and metadata cards with full retrieval hints; card facts are selected by utility scoring (errors/conclusions/test totals/ports/paths/query hits first, template-cluster spam downweighted + MMR diversity + symbol/boundary protection).
- Disable: `CTM_AUTO=0`; threshold: `CTM_AUTO_MIN_BYTES` (bytes, default 4096 — first turn is already a tombstone, so no cache prefix is broken).
- **Errors are skipped:** a non-zero `ops_bash` exit (a standalone `[exit code: N]` / `timed out` / `killed by signal` line at the end) or explicit failure markers are not moved. PTC (`run_code`) inner results follow the same rules.
- **Metadata-rich tombstone cards and read splitting:** each tombstone card carries key summary, key facts, exit/error lines, samples, path hints, line/byte counts, and sha256. Code, config, diffs, and structured results are enough to read from the card and are moved in place right away — even from `read`/`ops_inspect_local_file`. Only **continuous prose / long-form text** (`isFullReadProse`, 100% needs line-by-line reading) from pure read tools (`read`, `read_file`, `readfile`, `ops_inspect_local_file`, `read_text_file`, `web_fetch`, `webfetch`, `fetch`, `mcp__fetch__fetch`, `web_search`, `bili_subtitle`, or custom `CTM_AUTO_READ_TOOLS`) is left in place for the session-layer fallback `ctm_compact` to collect later; prose printed by non-read tools (e.g. `ops_bash`) is still moved in place.
- **How key facts on a tombstone card are picked (Salience multi-signal fusion, deterministic, zero LLM calls)**: facts are not just the first few lines. Inspired by CICL (contextual information coverage), MMR (Maximal Marginal Relevance), Aider Repo Map (PageRank identifier importance), DI γ-covering and Squeez (action-oriented signal preservation), the extractor runs six layers without any model calls: (1) full-read intent detection so long prose/web pages are deferred instead of half-read; (2) per-line multi-signal scoring — runtime errors vs false positives like `assert()`/`console.error()` source code, Python `__cause__` / Java `Caused by` root causes, test assertion pairs (expected vs actual), non-zero exit codes, status numbers, query-relevant lines; (3) identifier frequency and rarity weighting plus personalization toward query-mentioned symbols; (4) position and structure priors (head/tail, key diff `+` lines and file names, config key-value rows, core `return`/`await` body lines instead of bare signatures); (5) cosine-similarity PageRank diffusion + MMR redundancy suppression (repeated log templates and near-duplicate lines are capped so they never fill all slots); (6) priority-based card packing within a strict character budget so no error line is cut in half. Web boilerplate (sidebar/footer link blocks) is filtered out so page titles and abstracts survive, and distinct failure actions from different modules (e.g. store-failed vs compact-failed) are never gamma-merged into a single line.
- **Card budget, cost accounting, and query-aware packing:** the metadata payload is packed into 680 characters (receipt included) and the payback model estimates 768 bytes per card (the measured 42-card average is ~651 characters, the 150-node holdout ~753; 320 was about half the real cost). Slot priority follows the tool profile — `code` keeps symbols, `diff` keeps files/locations/changed lines, `search` keeps hits, `diagnostic` keeps results — while hard facts (assertion expected/actual, non-zero exit, test counts, error codes) get a larger cap and negative results (`0 matches`, `no tests`, `nothing to commit`, `working tree clean`) get an explicit `结果:` anchor. Query terms from the tool call are passed through `writeLedger`/`tombstoneFor` to both fact and diff ranking; a `覆盖:` receipt lists which slots actually fit and can be turned off with `cardReceipt:false` or `CTM_CARD_RECEIPT=0`. Full source reads and full git diffs are **left for the model by default** (`CTM_DEFER_FULL_SOURCE` / `CTM_DEFER_FULL_DIFF` default on; set `=0` to restore in-place tombstoning); they are still tombstoned later when they leave the protected window.
- **Task intent and evidence contracts:** `extractTaskIntent(taskText, toolInput)` derives a task type (`git_diff`, `git_log`, `test`, `log`, `config`, `code_search`, `code_read`, `code_edit`, `ops`, `generic`), a tool profile and query terms from the current user request plus the tool call, with no model call. `buildCardMeta` then applies an evidence contract per profile — `code` requires `文件` and `符号`, `diff` requires `文件`/`位置`/`改动`, `search` requires `命中`, `diagnostic` requires `结果`, `tabular` requires `文件` — and appends `缺槽:` for any missing required slot instead of inventing it. `fileHint` counts as the file slot, and profile-specific slot weights decide which fitted facts survive the budget.
- **Read exemption env:** `CTM_AUTO_READ_EXEMPT` is on by default (content-based); set `all` to exempt every read-listed tool, or `0` to disable read exemption. Customize tool names via `CTM_AUTO_READ_TOOLS` (comma-separated).
- **No double wrapping and no duplicate originals:** retrieval results go straight to the model — ① `ctm*` tools or commands that call `ctm show` ② output that already has the fixed `ctm show` header. Re-reading the same original in the same session reuses **the same tombstone id** (no extra context, no new ledger row). Across sessions, or text already ledgered by the proxy layer, is moved normally on first appearance in this session.
- **Retrieving the original:** every tombstone carries an id and retrieval hint. Call the built-in **`ctm_show`** tool (`id`, optional `offset`/`limit`), or run `ctm show <id>` in a shell (if `ctm` is not global, `ctm_show` is the safest). `ctm_show` does not change session history; it only records `last_read` in the ledger. Results over 256 KB have a full archive and can be retrieved in the middle; originals stay until the 7-day expiry, and cleanup deletes only bytes, keeping the hash and tombstone.

**The reminder and `ctm_compact` are fallbacks:** for what the in-place pass did not cover, or when manual organization by budget/fold boundary is needed. The reminder itself never moves anything; it only tells you to move manually. The DSH plugin installs an `agent/pre-step` observer that computes two things each step: the **total** tool-result text in this session, and **how much new text has accumulated since the last reminder** (a running total; when the total drops — e.g. after compaction — it resets). It speaks only when all three conditions hold:

1. **Growth:** new tool text since the last reminder ≥ 60 KB (a fixed step, not scaled to the window);
2. **Cooldown:** at least 20 model steps **and** at least 10 minutes since the last reminder (tracked per session);
3. **Something can move:** movable bytes > 0 (same yardstick as moving: efficiency order, enough `need`, group payback).

One exception: when tool text occupies **60% or more** of the context window and at least 64 KB can move, it speaks regardless of growth (it is almost full and cannot wait).

Before speaking it must pass a **tombstone gate**: the reminder and `ctm_compact` share the same bili session state and gate. The reminder only asks (`peek`, not recorded); only when it actually speaks is the fold recorded. If the gate does not allow it, the reminder stays quiet so it does not ask for a move that cannot happen (except the almost-full force path). With bili, the gate allows when `foldCount` has increased (one opportunity after a fold) so it can ride along; without bili, the gate lets it through and the reminder is driven by its own growth step.

When it speaks, it appends one `<system-reminder>` line **to the tail of this turn's message**. Older reminders in history are left exactly as they are (deleting or editing a message in the middle of history breaks the cache prefix); only a new line is appended. **Whether and how much to move is still decided by the model via `ctm_compact`** — the reminder never edits tool results. The almost-full forced reminder may bypass the gate, but an actual move still goes through the fold gate by default: only when "forced reminder + gate not allowing" does the text say to pass `force: true`; when the gate allows, it says `ctm_compact` as usual.

- Disable: `CTM_REMIND=0`
- Growth step: `CTM_REMIND_GROWTH_BYTES` (bytes; legacy `CTM_REMIND_MIN_BYTES` still works). Non-forced reminders also require recoverable net gain ≥ `CTM_REMIND_MIN_GAINABLE` (defaults to the growth step) and do not re-nag for the same batch.
- Cooldown: `CTM_REMIND_COOLDOWN` (model steps) and `CTM_REMIND_COOLDOWN_MS` (ms)
- Force threshold: `CTM_REMIND_FORCE_PCT` (0–1, default 0.6)
- Log: `%LOCALAPPDATA%\context-tomb-stone\ctm-inprocess.log` lines like `reminder · step=… · grown=…B · totalMovable=…B · gainable=…B · total=…B · window=… · pct=…` (`totalMovable` is all candidate tool text; `gainable` is the portion that passes the payback check and is what the reminder actually uses to decide)

### 10. Fold-aware mode (DSH plugin on by default; proxy needs `--fold-aware`)

Every new tombstone causes one extra prefix-cache recompute from that block onward. billion-context pays the same tax, but in small steps: its fold is triggered by "how many new tokens since the last fold", spreading the recompute.

Fold-aware mode does not predict folds; it looks at facts: query local billion-context for this session's `foldCount`, and whenever it increases, refresh one move opportunity. Guessing is worse than waiting — if you guess early you open your own breakpoint without riding the fold, paying twice. So the gate looks at facts, not an estimated threshold. Tombstones already in the ledger are re-pasted every turn (restoring the original would break cache).

"Riding along" means different things at the two layers:

- **Proxy layer (`ctm proxy --fold-aware`):** in the same outbound request, the tombstone is swapped in and bili folds immediately after — both rewrites land in one request, so the upstream pays one cache break. That is the same breakpoint.
- **Session layer (DSH plugin, on by default):** `ctm_compact` edits the session surface, which goes out on the next request. By the time we see `foldCount` increase, the fold already happened on the previous turn. Strictly, that is two consecutive breaks — one for the fold (already due), one for the move (extra). Not the same breakpoint, but only one extra turn; after the move, per-turn bytes for the same original are stable, and after bili folds again it stabilizes.

The DSH plugin layer uses the same gate on session records: before `ctm_compact` touches anything, it asks local billion-context's `/__bili/sessions` for this session (strict match by DSH session id; if an id is given and does not match, return empty and allow — never use another session's `foldCount`). It compares today's `foldCount` with the last seen. New tombstones are allowed only after `foldCount` increases. The reminder uses the same gate but does not record (`peek`: it can say "now is a good time" without spending the opportunity; only speaking records the fold), while the real `ctm_compact` consumes it with `consume=true`. Reminder and real moves keep `nudgedFold` / `movedFold` separately, so they do not steal each other's quota. The first time a session is seen (or bili restarts and `foldCount` goes backward), it only establishes a baseline — folds before the plugin arrived do not count. If bili is not running or does not know this session, the gate gets out of the way: the plugin is self-sufficient; folding is only a free ride. `force: true` bypasses the gate, or `CTM_FOLD_AWARE=0` disables it.

After a fold, history before the summary block has already been compressed into a summary — moving tool results before it is pointless. So with folding, tombstones only move originals **after the summary block**: each time `foldCount` increases, the current point is recorded as the fold boundary (`foldBoundary`); `ctm_compact` and `pendingChars` only consider tool results after the boundary. With no bili or no fold (boundary 0), this filter is off and standalone mode works as before. If bili goes away or the session is not in its list, the old boundary is cleared, so it does not keep blocking older history.

- The forced reminder (context almost full) may bypass the gate to speak, but an actual move still checks the gate. Only "forced reminder + gate not allowing" makes the text say `force: true` (that pays another cache break, so it says so explicitly); when the gate allows, it only says `ctm_compact`.
- The proxy's growth threshold is a separate matter; this DSH plugin path (the recommended one) only looks at fold counts.
- Proxy is off by default: `ctm proxy --fold-aware`. The plugin gate is on by default and harmless without bili.
- Switch: `CTM_FOLD_AWARE=0`; without bili, the standalone reminder step uses `CTM_REMIND_GROWTH_BYTES` / `CTM_REMIND_COOLDOWN`.
- Log: `%LOCALAPPDATA%\context-tomb-stone\ctm-inprocess.log` lines `fold-gate · allow · ... bili 刚折过第 N 次` / `fold-gate · wait · ...`.

---

## Ways to connect

**Separate the three layers first, or they will get mixed up** — they do not change the same thing.

- **A. Session layer (plugin / hook):** edits the "session" inside the client. The DSH plugin edits the **session surface** (`surfaceOp: replace`); Claude Code edits the **tool response**. No network, no port, no certificate, no `baseURL`; the original is still in the session event stream and is reversible.
- **B. Forwarding layer (`baseURL`):** edits the "outgoing request body" at the door. The client hands over the address; plain HTTP, no certificate needed. Client history always has the original; the ledger is a copy.
- **C. MITM layer (system proxy):** terminates TLS at the door and then edits. When the client hard-codes the endpoint and gives no config knob, TLS is the only way in. The certificate only makes the client trust the local proxy; **it has nothing to do with "logged-in" itself**.

> Three sentences that often get conflated: changing `baseURL` is B; installing a root certificate is C; editing the session surface is A.

Of the seven cases, three really rewrite, and they differ:

| Path | Layer edited | How often | Where the original lives |
| --- | --- | --- | --- |
| Proxy / baseURL | The outgoing request body | **Rewritten on every request** (same original reuses the same tombstone, so bytes are stable and cache still hits) | In the client's own history; the ledger is a copy |
| Native hook | Tool response, before the client writes it | Once | Ledger only |
| DSH plugin | Session surface itself | Once | Ledger only |

One ledger, seven cases. The first five are real ways to connect; case 6 "retrieval" is **not a way to connect** — it is a mechanism shared by all of them; case 7 is clients that currently have no seam.

| # | Case | Best for | Certificate/permission | Saves tokens | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | DSH in-process plugin (`tools/post-execute` automatic + `ctm_compact` fallback) | DeepSeek Harness | None | Yes | Released |
| 2 | Native hook `ctm hook claude` | Claude Code | None | Yes | Tested |
| 3 | `/ctm/` prefix | Any key-mode client with a `baseURL` setting | None | Yes | Tested |
| 4 | Launcher `ctm run` | Logged-in clients | Auto-installs root cert | Yes | Tested |
| 5 | Client/system proxy | Clients that read `HTTP(S)_PROXY` | Same | Yes | Tested |
| 6 | Retrieval / log fallback `ctm list/show` | All (including clients whose logs cannot be read) | None | **No**, only retrieves the original | Released |
| 7 | No seam | Zed, Cursor, Trae IDE, amp | — | No | Limited |

### 1. DeepSeek Harness (plugin, recommended)

```bash
npm i -g context-tomb-stone
```

After installation the plugin attaches to `tools/post-execute`: successful tool results ≥ 4 KB are immediately replaced by tombstones and written to the ledger; no model action needed. Manual fallback remains `ctm_compact` (or `ctm show <id>` / `ctm_show` to retrieve the original).

### 2. Native hook (Claude Code)

Only **Claude Code** is recommended for the native hook. Put this in Claude Code's `settings.json` (`ctm` must be in PATH; alternatively write `node <repo-or-global-path>/bin/ctm.mjs hook claude`):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "ctm hook claude" }] }
    ]
  }
}
```

It shares the same decision rules with DSH's in-place tombstone (`lib/tomb-core.mjs`):

- Returns `hookSpecificOutput.updatedToolOutput` while preserving the tool's original output shape: strings become tombstones; objects (e.g. Bash `{stdout,stderr,interrupted,...}`) only replace the longest text field; `content[]` arrays replace qualifying text blocks in place (possibly several), leaving images and other non-text blocks in place. A `ctm show <id>` retrieval hint is appended.
- Default minimum 4 KB (`CTM_AUTO_MIN_BYTES`, UTF-8 bytes); non-zero exit codes and error results are not moved; `ctm show` commands, `ctm show` output headers, and existing tombstones are not double-wrapped; re-reading the same original in a session reuses the same tombstone id instead of putting the original back. Same metadata-rich card and read-prose fallback rules as the DSH plugin (`CTM_AUTO_READ_EXEMPT` / `CTM_AUTO_READ_TOOLS`).
- `CTM_HOOK=0` (or `CTM_AUTO=0`) disables hook moving.

**Why other harnesses are not listed here:**

- **Gemini CLI**'s `AfterTool` cannot replace the tool result: even if the hook outputs `decision:"deny"`, Gemini only replaces the result with `Tool result blocked: …` and marks execution as failed (a false error), while the original stays in context. `ctm hook gemini` therefore **passes through by default (empty output)**; do not configure it for Gemini.
- **Codex**'s `PostToolUse` dispatcher reports `unsupported updatedMCPToolOutput` for `updatedMCPToolOutput`; **Qwen Code**'s `PostToolUseHookOutput` has no replacement field. Use proxy-layer methods 3–5 for these two.

Unknown shapes, parse failures, or an unopenable ledger — **always pass through unchanged with exit code 0**; never make the client error because of a tombstone.

> Note: replacing a tool result in place the moment it lands is itself a change to the middle of history, so that turn triggers one cache recompute. What it saves is every subsequent turn not re-reading the large original — not zero cost.

### 3. `/ctm/` prefix (key mode)

```bash
# Anthropic style
ANTHROPIC_BASE_URL=http://127.0.0.1:18789/ctm/https://api.anthropic.com
# OpenAI compatible
OPENAI_BASE_URL=http://127.0.0.1:18789/ctm/https://api.deepseek.com
```

`ctm preset claude|codex|gemini|qwen|opencode|aider|cursor` prints the exact snippet for that client.

"Key mode" means the client brings its own key and ctm passes it through; the two lines above only change the address and do not read or validate the key. Logged-in clients have no key to enter; see case 4.

### 4. Launcher (logged-in clients)

```bash
ctm run -- claude
```

Starts a temporary proxy on a random port, sets `HTTP(S)_PROXY` and certificate variables only for that command, and cleans up on exit. DeepSeek's `/v1/models` through it returns a real 401 — confirming the request really goes through the upstream, not a fake success.

Logged-in clients have no API key — authentication is their own session token, and the endpoint is hard-coded, so `baseURL` cannot reach it. TLS is the only seam. The certificate only makes the client trust the local proxy; it neither solves nor needs to solve login.

### 5. Client/system proxy (MITM)

```bash
ctm proxy                      # MITM on by default, only allowlisted hosts
ctm proxy --no-mitm            # baseURL forwarding only, no TLS termination
ctm proxy --mitm-hosts api.my-relay.example   # append a relay (built-ins stay)
ctm proxy --mitm-hosts x.example --mitm-hosts-only  # only this one, no built-ins
ctm ca                         # root certificate path, fingerprint, trust status
ctm ca --install               # install into the current-user trust store (also clears the blocklist)
ctm mitm                       # view blocklist (hosts that failed handshake and are tunneled)
ctm mitm --forget api.x.example  # retry this host immediately
ctm env --combined             # combined root = local root + system root, for replacement-style variables
ctm env                        # Node NODE_EXTRA_CA_CERTS form (append-style, safe)
```

**Host list:** 8 built-in (DeepSeek / OpenAI / Anthropic / Google / OpenRouter / Bailian / Zhipu / Moonshot). `--mitm-hosts` **appends**, it does not replace; use `--mitm-hosts-only` to replace. With the `/ctm/` prefix, a real host written in the URL is remembered (`mitm-hosts.json`) and need not be repeated.

**Trust:** the root certificate stays in the local state directory; nothing is uploaded. Two paths — install into the user store (affects all programs; `ctm ca --uninstall` removes it), or `ctm run` sets variables only for the child process. Note that `SSL_CERT_FILE` / `CURL_CA_BUNDLE` are **replacement-style** and must point at the combined bundle (`ctm env --combined`); `NODE_EXTRA_CA_CERTS` is append-style and takes a single root.

**Failures:** when the client does not trust the certificate, that host enters the blocklist and is tunneled, retried after **15 / 30 / 60 minutes** (capped backoff). Installing the certificate or a successful `ctm ca --install` clears the blocklist immediately. Each failure logs the two commands "install certificate / `ctm mitm --forget`"; no need to dig through docs.

**Chat only:** even on an allowlisted host, only `chat/completions`, `v1/messages`, `v1/responses`, and `generateContent` bodies are rewritten. A host that is allowlisted but on an unknown path logs `已解开但不在改写范围` and passes through; it does not stay silent.

### 6. Retrieval / log fallback

`ctm list` / `ctm show <id>` / `ctm search <term>`: the original is always retrievable. It can also recover originals by hash from other harnesses' session logs (20+ clients including Claude Code, Codex, Gemini, Qwen) — **but this layer saves no tokens that were already sent**; it is only the insurance that "after moving, it can still be retrieved".

### 7. No seam

Zed, Cursor, Trae IDE, and amp currently have no rewritable seam and no stable baseURL hook. We do not pretend to support them; they are listed as "Limited" in the README.

---

## Configuration

| Option | Default | Meaning |
| --- | --- | --- |
| `--keep-bytes` | Proxy/launcher: 256 KB (262,144 bytes) if not passed; DSH plugin: computed from window | How many bytes of tool results to keep in the whole session |
| `--min-block` | 512 B | Minimum size for a single block to be worth moving |
| `--preserve-recent` | 6 | Never move the latest 6 tool results (usually still in use) |
| `--cache-hit-ratio` | 0.1 | Cache-hit price as a fraction of full price (0–1; smaller = harder to pay back) |
| `--fold-aware` | Off (proxy only) | Ride billion-context's fold; DSH plugin default on |
| `--mitm-hosts a,b` | Empty | **Append** hosts to TLS-terminate (8 built-ins remain) |
| `--mitm-hosts-only` | Off | Use only `--mitm-hosts`, not built-ins |
| `--mitm-all` | Off | TLS-terminate every host (debug only; do not leave on) |

Budget rule: `keep = clamp(8 KB, 8% × window, 512 KB)`. 1 KB ≈ 335 tokens, so 256 KB ≈ 86k tokens ≈ 8.6% of a 1M window.

Common environment variables:

| Variable | Effect |
| --- | --- |
| `CTM_HOME` | Override ledger/state directory (default `%LOCALAPPDATA%\context-tomb-stone`; macOS `~/.local/state`) |
| `CTM_AUTO=0` | Disable DSH in-place tombstone / Claude hook moving |
| `CTM_AUTO_MIN_BYTES` | Minimum bytes for in-place tombstone (default 4096) |
| `CTM_AUTO_READ_EXEMPT` | `all` = always defer exempt read tools regardless of content; `0` = disable read exemption entirely; default = content-based prose check |
| `CTM_DEFER_FULL_SOURCE=0` | Turn off the default deferral of full source reads (default on: leave full source to the model until session-level compact) |
| `CTM_DEFER_FULL_DIFF=0` | Turn off the default deferral of full git diffs (default on) |
| `CTM_CARD_RECEIPT=0` | Turn off `覆盖:` / `缺槽:` metadata receipts on tombstone cards (on by default) |
| `CTM_AUTO_WEB_DEFER` | `0` = disable deferring long prose fetched via `curl`/`wget` in shell tools; enabled by default |
| `CTM_PROSE_THRESHOLD` | Prose-classifier threshold (default `1.2`); higher means stricter deferral to the fallback sweep |
| `CTM_AUTO_READ_TOOLS` | Tool names for read long-form exemption (comma-separated; default `read,read_file,readfile,ops_inspect_local_file,read_text_file,web_fetch,webfetch,fetch,mcp__fetch__fetch,web_search,bili_subtitle`) |
| `CTM_REMIND=0` | Disable DSH fallback reminder |
| `CTM_REMIND_GROWTH_BYTES` | Reminder growth step (default 60000) |
| `CTM_REMIND_MIN_GAINABLE` | Minimum net recoverable bytes for non-forced reminders (defaults to `CTM_REMIND_GROWTH_BYTES`) |
| `CTM_PRESERVE_RECENT` | Global number of most recent tool results to keep (default 6, non-negative integer; shared by `ctm_compact`, pre-step reminders, and proxy `planSelection`; explicit `preserveRecent` overrides it) |
| `CTM_FOLD_AWARE=0` | Disable DSH fold-aware gate |
| `CTM_CACHE_HIT_RATIO` | Cache-hit price ratio (default 0.1) |
| `CTM_BILI_URL` / `CTM_BILI_PORT` | Override billion-context address (default `127.0.0.1:18787`) |

---

## CLI commands

There are 13 `ctm` commands; DSH also exposes 5 plugin tools, so you do not need a terminal.

| Command | What it does | Common options |
| --- | --- | --- |
| `ctm proxy` | Main program: starts a local request-side proxy, replaces large already-used tool results with tombstones, forwards the rest unchanged; auto-chains to billion-context on 18787 if detected | `--upstream` `--port 18789` `--keep-bytes` `--min-block` `--preserve-recent` `--cache-hit-ratio` `--fold-aware` `--no-mitm` `--no-ca-install` `--no-chain` `--bili-port` `--mitm-hosts` |
| `ctm run -- <command>` | Launcher: starts a temporary random-port proxy and sets proxy/certificate variables only for this command; cleans up on exit. For logged-in clients; does not touch the system environment | Everything after `--` is passed to the child |
| `ctm preset <name>` | Print the baseURL snippet for each client | claude / codex / gemini / qwen / opencode / aider / cursor |
| `ctm hook <claude\|gemini>` | Native hook mode: reads hook JSON from stdin, writes only the rewritten result to stdout; on parse failure or unopenable ledger it passes through quietly and never drops the client's tool result. `gemini` is kept for compatibility but passes through by default; do not configure it | `claude` / `gemini` |
| `ctm ca [--install\|--uninstall]` | Root certificate: without arguments, show path, fingerprint, trust status; install/remove in the current-user trust store (successful install clears the MITM blocklist) | `--install` `--uninstall` |
| `ctm mitm [--forget <host>\|--clear]` | View/change the MITM blocklist: hosts whose handshake failed and when they retry; `--forget` retries now, `--clear` clears all | `--forget` `--clear` |
| `ctm env [--combined]` | Print certificate variables for clients; `--combined` builds a combined bundle (local root + system root) for replacement-style variables such as `SSL_CERT_FILE`; `--refresh` re-exports | `--combined` `--refresh` |
| `ctm list` | Recently moved blocks: id, time, tool, reason, first 70 chars of snapshot, state | `--session` `--limit 20` |
| `ctm show <id>` | Retrieve the original by id, decompressed and printed verbatim; supports paging and seq lookup | `--head 4000` `--offset N` `--limit N\|all` `--seq` `--session` |
| `ctm search <term>` | Search originals: FTS5 trigram index first, LIKE fallback; short Chinese terms get a literal supplement | `--limit 10` |
| `ctm prune` | Retention cleanup: delete only compressed bytes in blobs and the matching archive; tombstones and indexes are kept forever | `--full-days 7` `--keep-days 30` `--pin-factor 3` `--vacuum` |
| `ctm stats` | Ledger totals: entries, raw bytes, pruned bytes, saved bytes | — |
| `ctm where` | Data directory, ledger path, whether files exist | — |

---

## DSH plugin tools

DSH registers five tools: `ctm_compact` edits the session, `ctm_show` retrieves the original (only updates ledger `last_read`, not the session), and the other three remotely control "that proxy outside" from DSH — unrelated to the session layer. Do not mix them up.

**Session layer (edit context / retrieve original)**

| Tool | What it does |
| --- | --- |
| `ctm_compact` | Session-layer move (fallback): moves qualifying tool results in one shot by payback steps, replacing them with tombstones and writing originals to the ledger. `minChars` (bytes) / `preserveRecent` (entries) are adjustable; `keepBytes` (bytes) is computed from the window if omitted (window × 8%, clamped 8 KB–512 KB). **No network, no certificate, no baseURL**; subject to the fold gate |
| `ctm_show` | Retrieve a tombstone original by `id` (supports `offset`/`limit` paging); does not change session history, only records `last_read` in the ledger; a pruned row is restored to `kept` when retrieved |

**Proxy remote control (start/stop the external process; does not edit the session)**

| Tool | What it does |
| --- | --- |
| `ctm_status` | Whether `ctm proxy` is running, its port and upstream, how many blocks the ledger has moved |
| `ctm_start` | Start `ctm proxy` locally: upstream is the real API URL (e.g. `https://api.deepseek.com`), port defaults to 18789; only affects clients pointed at it, not DSH's own session |
| `ctm_stop` | Stop the proxy; ledger and tombstones are untouched, it just stops accepting new requests |

In one sentence: **`tools/post-execute` in-place tombstone is DSH's main path; `ctm_compact` edits the session as fallback; `ctm_show` retrieves originals; the other three are at the proxy layer.**

---

## Tests and measurements

### `npm test`

`npm test` currently covers **39 scripts** (see `package.json`, including three audit regression suites, FTS, retention, auto-tombstone, native hook, fold gate, payback model, Salience scoring, task-intent/evidence-contract checks, and all four card paths). The full run on 2027-01-02 exited **0**; the special acceptance set finished **214/214**, and `test/task-intent.mjs` finished **13/13**.

### Long-task card benchmark (2026-12-31)

42 real coding-task nodes. Four blind students received only the tombstone card for each node, answered from it, and reported whether they still needed the original. The new card is the R2 Salience card; the old card is the 1.1.0 extractor.

| Metric | Old card (1.1.0) | New card (R2) |
| --- | --- | --- |
| Student reports "no retrieval needed" | 24/42 (57.1%) | 28/42 (66.7%) |
| Judge says "answerable from the card" | 32/42 (76.2%) | 31/42 (73.8%) |
| Average card size | 409 chars | 598 chars |

**Data provenance note (2027-01-02):** the original 42-node R2 corpus and its answer sheets were deleted during a temporary-directory cleanup. Rebuilding the corpus from the recovered generator produces a different 42-node set, on which the same new cards scored `gtFree 12/42 (28.6%)` and `stuFree 10/42 (23.8%)`; the 66.7% row above is therefore a historical result, not a reproducible baseline on the rebuilt set. A separate 150-node holdout was generated from other sessions (R2 raw hashes excluded) and frozen with SHA-256 manifest before further tuning.

The self-reported no-retrieval rate improved, while the strict judge's answerable rate stayed essentially flat. Cards remain a bounded aid: tasks that require a complete implementation or an exhaustive list can still exceed the card budget.

### 1.2.1 end-to-end check on the same 42 nodes (2027-01-02)

With both full-source and full-diff deferral enabled by default, 20/42 nodes stay as full originals for the model to read in place and 22/42 are tombstoned into calibrated metadata cards. Across the whole mechanism, the "no retrieval needed" rate is **27/42 (64.3%)** by the judge and **31/42 (73.8%)** by self-report, compared with 1.2.0 full-card tombstoning (judge 12/42, student 10/42); retrieval count drops from 30→15 (judge) and 32→11 (student). On those 20 deferred nodes, the older 1.1.0 card was sufficient 0/20. This is a scenario-by-scenario judgment on the same 42 nodes, not an end-to-end count of `ctm_show` calls; deferred nodes do not save tokens on the current turn, they avoid the "partial card → discover the gap → retrieve → risk being misled" cycle.

### Five-harness verification (2026-12-18)

Each of five clients ran in Docker (`node:22-bookworm`) against a fake upstream for one "tool output → next request" round, checking that a tombstone actually appears in context (all five used the `/ctm/` prefix → `ctm proxy`):

| Client | Requests | Request body size | Tombstone appears in |
| --- | --- | --- | --- |
| Claude Code | 2 | 87,478 → 87,938 B | Turn 2 `tool_result.content` |
| Codex CLI | 2 | 40,452 → 40,941 B | Turn 2 `function_call_output.output` |
| Gemini CLI | 2 | 46,923 → 47,508 B | Turn 2 `functionResponse.response.output` |
| Qwen Code | 4 (first 0 B) | 0 → 49,502 → 49,953 → 26,835 B | Turns 3, 4 `content[].text` |
| opencode | 4 (first 0 B) | 0 → 2,467 → 29,925 → 30,375 B | Turn 4 `content` |

All five exited 0; zero errors in proxy and fake-upstream logs.

**DeepSeek Harness, real machine:** the local ledger has 9,161 entries across 14 sessions; `ctm_compact`, `ctm_show`, in-place tombstones, and the fold gate have all run for real in this session.

<details>
<summary>First test, 2026-12-05 (hook / baseURL mixed)</summary>

| Client | Connection | Result |
| --- | --- | --- |
| Claude Code | Hook (`PostToolUse`) | 104.3 KB tool result → 87.9 KB request; `tool_result` contains a tombstone |
| Codex CLI 0.174 | baseURL (Responses) | `function_call_output` 12 KB → 157-character tombstone |
| Gemini CLI | Hook (`AfterTool`) / baseURL | 63.8 KB → 47.5 KB; `functionResponse.response.output` replaced |
| Qwen Code | baseURL (chat completions) | One block moved per round; tombstone in `content: [{type:'text'}]` |
| opencode | baseURL (chat completions) | 30.5 KB request contains a tombstone |

</details>

---

## Boundaries and known limits

- **Does not hand-edit any harness session log:** not a byte of on-disk client logs is edited by hand (log fallback is read-only). The DSH in-place tombstone changes the session surface (tool results) through the official hook, not by writing log files.
- **Does not change authentication semantics:** only tool results in chat requests are rewritten; auth headers and refresh request bodies are passed through. With MITM on, logged-in traffic does pass **through** the proxy (that is the point of covering it), but auth requests are not rewritten and it does not rely on modifying authentication. Do not point all default inference addresses at the proxy via global environment variables — that would carry authentication along too.
- **No network:** ledger, certificates, and fingerprints are all local; the proxy only forwards to the upstream you configure.
- **MITM on by default, allowlist only:** covering logged-in clients requires terminating TLS, but only for allowlisted hosts (8 built-ins; `--mitm-hosts` appends, `--mitm-hosts-only` replaces). Everything else is tunneled unchanged. The root certificate goes only into the current-user trust store; `--no-mitm` / `--no-ca-install` disable it.
- **The list is dynamic but does not guess:** a real host written in a `/ctm/` URL is remembered (`mitm-hosts.json`); otherwise it does not scan client configs or decrypt everything.
- **Failures self-heal:** a host whose handshake fails enters the blocklist and is tunneled, retrying after 15 / 30 / 60 minutes (capped). Installing the certificate or a successful `ctm ca --install` clears the blocklist. `ctm mitm` shows it; `--forget <host>` retries now. Every failure prints copyable next steps.
- **Chat paths only:** even on an allowlisted host, only `chat/completions`, `v1/messages`, `v1/responses`, and `generateContent` bodies are rewritten; other paths pass through, and an allowlisted host on an unknown path logs a line instead of staying silent.
- **Does not force system trust:** replacement-style variables such as `SSL_CERT_FILE` / `CURL_CA_BUNDLE` use a combined root (local root + system root, `ctm env --combined`), so other HTTPS connections do not fail verification; `ctm run` sets variables only for that one child process.
- **Retrieval does not edit history:** `ctm show <id>` / `ctm_show` only reads the ledger and does not touch the session. To feed the original to the model, append it to the end of the conversation, not into the middle.

**Known limits:**

- Small fragments under 512 B are not moved — the tombstone would be larger; leave them to folding.
- If the window size is unknown, it falls back to a fixed 256 KB.
- Cursor / Zed / Trae IDE / amp have no stable hook; not supported yet.
- Trae IDE logs are SQLCipher-encrypted and unreadable; amp stores only server-side.
- The in-place tombstone itself changes the middle of history, so that turn triggers one cache recompute; the saving is every subsequent turn, not zero cost.

---

## Troubleshooting

- **`database disk image is malformed`** (possible in older versions): FTS5 index and main table out of sync; originals are not lost. 1.0.0 runs `quick_check`, `integrity-check`, and rebuilds indexes when opening the ledger; writes repair first too. Manual repair: run `ctm list` to trigger a self-check.
- **No `ctm` command after install:** packages before 0.2.0 wrote `bin` as `./bin/ctm.mjs`, which npm strips; upgrade.
- **`ctm_compact` replies "先不搬" (not moving yet):** check the reason — `budget` means total is within budget, `payback` means payback steps are insufficient, `no-candidates` means no qualifying blocks. If the fold gate does not allow it, pass `force: true` to force a move (pays another cache break).
- **`ctm_compact` returns invalid output:** 1.0.0 fixes the undeclared `capped` schema field; upgrade to 1.0.0.
- **Certificate not trusted / 401:** check `ctm ca` and `ctm mitm`; key mode uses the `/ctm/` prefix, logged-in mode uses `ctm run` / system proxy. MITM only terminates allowlisted hosts; others are untouched.
- **Original not retrievable:** check `ctm list` `state` (is it `pruned`?), then the archive directory from `ctm where`. Log fallback works only while the client log still exists and is not encrypted.

---

## License

MIT © 2026 Lng-ux, see [LICENSE](./LICENSE).

Works alongside [billion-context](https://github.com/ranxianglei/billion-context): tombstone first (lossless), fold second (lossy). They do not overlap and can be combined.
