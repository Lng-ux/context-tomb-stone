<h1 align="center">context-tomb-stone</h1>

<p align="center"><a href="./README.md">English</a> | <a href="./README.zh-CN.md">中文</a></p>


<p align="center">
<a href="https://claude.com/product/claude-code" title="Claude Code"><img src="https://cdn.simpleicons.org/claude/D97757" height="28" alt="Claude Code"></a>&nbsp;
<a href="https://github.com/openai/codex" title="Codex CLI"><picture><source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=white"><img src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons/openai.svg" height="28" alt="Codex CLI"></picture></a>&nbsp;
<a href="https://github.com/google-gemini/gemini-cli" title="Gemini CLI"><img src="https://cdn.simpleicons.org/googlegemini/8E75B2" height="28" alt="Gemini CLI"></a>&nbsp;
<a href="https://github.com/QwenLM/qwen-code" title="Qwen Code"><img src="https://cdn.simpleicons.org/qwen/6950EF" height="28" alt="Qwen Code"></a>&nbsp;
<a href="https://opencode.ai" title="opencode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/opencode/FFFFFF"><img src="https://cdn.simpleicons.org/opencode/000000" height="28" alt="opencode"></picture></a>&nbsp;
<a href="https://www.deepseek.com" title="DeepSeek Harness"><img src="https://cdn.simpleicons.org/deepseek/5786FE" height="28" alt="DeepSeek Harness"></a>&nbsp;
</p>

The icons are the harnesses we've verified most carefully — not the limit. Anything that can point a base URL at `ctm proxy`, run `ctm run -- <cmd>`, or has a tool-result hook works too.

**An artificial metamemory for coding agents.** Big tool results leave the context window; a one-line tombstone carrying their metadata stays where they were. The originals go to a local ledger and come back byte-for-byte.

No summarising, no truncation, no information loss — **lossless, and simply not paid for on every turn.**

```bash
npm i -g context-tomb-stone
ctm proxy            # local proxy on http://127.0.0.1:18789
```

---

## Quick start

| You use | One line |
| --- | --- |
| DeepSeek Harness | just install; the DSH plugin swaps tool results ≥ 4 KB for tombstones in place; `ctm_compact` is the manual fallback |
| Claude Code | add a `ctm hook claude` hook to `settings.json` (snippet below) |
| Gemini CLI | same, with `ctm hook gemini` |
| any client with a `baseURL` | `http://127.0.0.1:18789/ctm/https://api.deepseek.com` |
| sign-in clients (Claude Code, …) | `ctm run -- claude` |
| system-proxy only | `HTTP(S)_PROXY=http://127.0.0.1:18789` |

Requires **Node 22 or newer** (`engines.node >= 22.16` is already declared in `package.json`; the ledger uses Node's built-in `node:sqlite`, and older releases only fail with a missing-module error).

Details in “Seven cases”.

**Two auth shapes — decide this before you connect.**

- **The key lives in the client's own config.** Whatever header the client uses — `Authorization: Bearer …`, `x-api-key: …`, `api-key: …`, `?key=…` — is its business. ctm never reads, stores, or rewrites it: headers go through byte-for-byte. Put in a key the upstream actually accepts (your own, or the relay's). If the upstream wants no key but the client insists on one, any placeholder works — ctm does not check it.
- **Sign-in state (subscription / OAuth).** There is no key to fill and the endpoint is hard-coded, so a `baseURL` swap cannot reach it — use `ctm run -- <client>` (or `HTTP(S)_PROXY=http://127.0.0.1:18789`). The root CA only settles “can I trust this local proxy”; it has nothing to do with the sign-in itself.

> Mixing these two up is the usual reason a 401 gets blamed on the proxy: key mode is case 3, sign-in is case 4.

---

## Why

In a long task the tokens are not the conversation — they are tool results: `ls`, `grep`, file reads, build logs, test output. Useful on the turn they arrive, then billing you on every turn after that.

Measured on 51 real sessions from this machine:

| Metric | Value |
| --- | --- |
| Total event text | 267 MB |
| Tool results inside it | 29.4 MB / 16,321 entries (**11%**) |
| Tool-result bytes that can be moved | **86%** |
| 45 sessions, comparable sample | **18.01M tokens moved = 0.42%** of cumulative input |
| Stacked with billion-context | **2.05×** on one session, **+43%** across sessions |

(The two layers do not overlap: compaction squeezes the dialogue, tombstones move tool output.)

---

## How it works

```
client ──(request)──> context-tomb-stone ──(rewritten)──> upstream API
                              │
                              ├─ pick: big enough, old enough, over budget
                              ├─ move: original → local ledger (zstd + sha256 + keywords)
                              └─ swap: leave one tombstone in place
                                    [已归档] #42 bash — 原文在账本 · sha256:3f9a2c1b
                                    关键：listening on 127.0.0.1:18789 / node v24.22.1
```

A tombstone is not an ellipsis: it keeps **the one line that mattered** (port, error code, version, path) so the model can decide whether to call `ctm show 42`.

Three invariants:

1. **Tool results only.** User messages and model replies are untouched.
2. **The ledger is lossless.** zstd on disk, `ctm show` restores the exact bytes.
3. **We never write another tool's logs.** Recovery reads them; nothing is modified.

Inside DeepSeek Harness there is an even cleaner layer: don't touch the request at all — rewrite the **session surface** (`surfaceOp: replace`). The original event stays in the stream and remains replayable. That is the `ctm_compact` tool.

---

## How it works, in detail: when to move, how much, what stays, how to get it back

### 1. When it moves

Four triggers, all **on demand — no background polling, no periodic scan**:

| When | Who triggers | Notes |
| :-- | :-- | :-- |
| Right after a tool returns | native hooks (Claude Code / Gemini CLI) | rewritten once before the client stores it; that turn is recomputed anyway |
| After the nudge | DSH plugin: the `agent/pre-step` observer speaks once growth reaches 60 KB and cooldown + fold gate pass; the model calls `ctm_compact` | the nudge only speaks; moving is still the model's call |
| When a request arrives | `ctm proxy` / `ctm run` | rewritten at the door per budget; `--fold-aware` rides billion-context's fold |
| Manually | `ctm_compact` in DSH | whatever you asked for |

When billion-context is around, the session-layer gate allows a move only after its `foldCount` has gone up (one chance refreshed per fold); when bili is absent or cannot report, the gate stands aside and the reminder's own growth step drives. Only **tool results** are ever moved. User messages and model replies are never touched.

### 2. How much moves

The budget is per session, not per block:

```
keep = clamp(window * 8%, 8 KB, 512 KB)      # fixed 256 KB when the window is unknown
```

- Moves are picked in **efficiency order** (most bytes saved per byte behind it first) and are **one-shot**: a single call takes blocks outside the budget until the gap is covered - the 64 KB cap (`maxMoveBytes`) is gone, so one call clears the backlog instead of paying the prefix break several times;
- **recent segment only** (`maxAfterBytes`, default 1 MB): blocks whose break-point cost (`after`, everything re-read after them) exceeds this are skipped — a break point too far up costs far more than it saves;
- the **payback steps** (`paybackSteps`, default 8): cost-based — `(rewrite after break point + card cost) / (net saving × cache-hit price ratio)`; `cacheHitRatio` defaults to 0.1 and `cardBytes` to 160. A set that does not break even within `paybackSteps` does not move; explicit `keepBytes` lifts the limit. **`cacheHitRatio` (cache-hit price / full price ratio) is configurable** via the `ctm_compact` parameter `cacheHitRatio`, CLI `--cache-hit-ratio`, or env `CTM_CACHE_HIT_RATIO` (default 0.1) — cheaper cache hits make moving harder to pay back (e.g. DeepSeek official ~2% = 0.02);
- the **last 6 tool results never move** — they are what the model is using;
- single blocks **under 512 bytes stay** (a tombstone would be bigger than the block);
- obvious progress bars, empty results and one-off runs (`ok`, `done`, pure progress lines) are ordinary blocks too: **no special case** — replacing them breaks the cache just the same, so they follow the same efficiency order, budget and payback-steps gate; once picked they become tombstones in the ledger and are cleaned up later by the ledger's retention rules.

### 3. What stays behind

One tombstone line, in place:

```
[archived] #12  bash · 4.2 KB · sha256:3f9a2c1b
key: listening on 127.0.0.1:18789 · node v24.22.1
retrieve: ctm show 12
```

Tool name + ledger id, original size, content hash (first 12 chars), key lines **copied verbatim** from the original (errors, ports, paths, versions — never paraphrased), and the command that brings it back.
These lines are the index the model reads; the valuable bits stay visible so the model rarely needs a round-trip. Lines are ranked by priority tier: error messages and non-zero exit codes first, then stack frames (at most 2, distinct files), ports, hard rules, commands, and paths. Wrapper boilerplate lines (`[cwd: …]`, `[exit code: 0]`, `[Notice: …]`, `=== FILE` headers) are never picked; `error` identifiers inside source code (e.g. `catch (error)` or `log("…failed")`) do not count as runtime errors, while non-zero `[exit code: N]` is kept. Near-duplicates collapse to one, and the card joins the top two lines (head-truncated with `…` when long).

### 4. What the ledger actually stores

SQLite in WAL mode, two tables:

| Table | Holds |
| :-- | :-- |
| `ledger` | one row per moved block: time, session, tool, reason, tombstone text, snippet, `blob_hash`, `state` (`kept` / `pruned`) |
| `blobs` | the original text, deduplicated by **content hash**: `bytes` (zstd-compressed), `raw_size`, `codec`, refcount |

- originals are stored with **zstd** (`zlib.zstdCompressSync`), typically 3–5× smaller;
- identical content is stored once (hash dedup), no matter how often it moves;
- blocks **larger than 256 KB keep only head + tail (8 KB each)** with `codec = headtail` and an "omitted N bytes" marker, so one giant build log cannot bloat the ledger; retrieval says so explicitly.

**"The ledger" is that one sqlite file — not a second database.** Inside it, two tables: `ledger` holds the index and tombstones (one row per moved block), `blobs` holds the payloads (zstd, deduplicated by hash). So "the ledger" and "the sqlite database" are two names for the same thing; the `-wal` / `-shm` files beside it belong to the same database (WAL mode).

Real numbers from one machine after 514 blocks: `ledger` 514 rows, `blobs` 512 payloads (two duplicates were merged), 1.9 MB of raw text compressed to 0.8 MB (**2.43×**), 2.0 MB for the whole file.

### 5. Getting it back, and finding it

```
ctm list                 recently moved blocks (id, tool, reason, snippet)
ctm show 12              retrieve the original (zstd decompressed, verbatim)
ctm show --seq 6789      retrieve by session event seq (--session, --offset/--limit for paging)
ctm search port          keyword search (trigram + porter FTS5, RRF fusion, CJK-friendly)
```

- `ctm show` refreshes that row's `last_read`, which **feeds the retention policy** — read blocks live longer;
- search uses SQLite FTS5 with **trigram** tokenizer over tombstone + snippet; on SQLite builds without FTS5 it falls back to `LIKE` instead of failing;
- retrieval is read-only: no rewriting, only the "last read" timestamp changes.

### 6. The 7-day / 30-day cleanup

`ctm prune` applies two levels — age, and whether anyone ever read it:

| Age | Original text | Tombstone / hash |
| :-- | :-- | :-- |
| ≤ 7 days | kept in full | kept |
| 7–30 days | kept **only if it was read** | kept |
| > 30 days | dropped by default; read ones extended by `--pin-factor` (default 3×) | kept |

What gets deleted is the `blobs.bytes` payload. The `ledger` row, the tombstone text and the `sha256` **stay forever**, with `state = pruned`.
So after cleanup you still know *what was here, how big it was, and its hash* — you just need the next section to get the bytes back. `--vacuum` compacts the sqlite file.

**What the cleanup touches: only the compressed bytes in `blobs`.** Not a single row of `ledger`, tombstone text or `sha256` is deleted.

- **Age is measured from `blobs.first_seen`** — when that content first entered the ledger, not when a particular row was moved;
- **"was it ever read" comes from `ledger.last_read`** — refreshed every successful `ctm show`;
- **dedup is shared** — identical content is stored once and may be referenced by several ledger rows; pruning removes that payload and every referencing row becomes proof-only, but if any one of them was read it counts as read;
- **after cleanup**: `ctm list` still shows "there was a 4.2 KB bash output here, hash …", `ctm search` still matches the tombstone, but `ctm show` falls back to session logs — and if that misses, only the tombstone remains.

### 7. After the bytes are gone: session-log fallback

The ledger is pruned but you still want that text — look it up by content hash in the **client's own session logs**:

1. take the row's `sha256`, scan the on-disk logs of the 26 supported harnesses (paths in `docs/harness-logs.md`);
2. parse them line by line as JSON, extract every text field, hash and compare;
3. on a hit, return it **read-only** and name the source file — the log is never written to, and the text is not pushed back into the ledger.

Cases it cannot cover are stated plainly: deleted logs, encrypted logs (e.g. Trae IDE's SQLCipher), or server-only storage (e.g. amp).

### 8. Running alongside billion-context, how the proxy chains itself, and the DSH plugin layer

**They operate on different objects, which is why they can run side by side:**

- billion-context (folding) works on the **conversation**: user messages, model replies, whole stretches of history — lossy summaries;
- context-tomb-stone works only on **tool results**: `ls`, `grep`, file reads, build logs — the original is moved out and an index line stays in place. **Nothing is summarised.**

When both are on, the order is fixed: **tombstones first, folding second.** Tombstones are lossless, so moving tool output out first leaves folding less to chew on; do it the other way round and the tool results are already flattened into a summary, and a tombstone cannot get the original back.

**How the proxy chains itself:**

On start, `ctm proxy` probes `127.0.0.1:18787`:

- if billion-context answers, the upstream becomes `http://127.0.0.1:18787/bili/https://api.deepseek.com`, so the path is
  `client → ctm:18789 → bili:18787 → upstream API`;
- if not, it forwards straight to the upstream and does tombstones only;
- `--no-chain` disables auto-chaining, `--bili-port` changes the port, and `curl http://127.0.0.1:18789/` reports the current upstream.

**When it scans:** only when a request arrives — no background thread, no timer. Each request logs one line (blocks moved, bytes saved, session).

**Versus the DSH plugin layer:** same decision logic, different entry points; you need one of them:

| Layer | Entry | When it moves | Network? |
| :-- | :-- | :-- | :-- |
| Plugin (preferred) | `ctm_compact` inside DSH | on invocation, by replacing the session surface (`surfaceOp: replace`) | none — never leaves the process |
| Proxy (fallback) | `ctm proxy` | while the request is in flight | local loopback only |

The plugin layer is cleaner (no network, no certificates, no address rewriting), so DSH uses it first; the proxy is for clients you cannot patch and that have no hooks.

**Compared with billion-context:**

| | billion-context (folding) | context-tomb-stone (tombstones) |
| :-- | :-- | :-- |
| Target | conversation: user messages, model replies, history | tool results only |
| Operation | lossy summary, needs a model to write it | original moved out + tombstone, **no summary** |
| Applied at | view rewritten at request assembly | session surface (plugin) / request body (proxy) |
| Retrieval | irreversible | `ctm show <id>`, byte-exact |
| Cache cost | mid-history edit, must recompute | a break too; the DSH layer rides billion-context's fold |
| Extra cost | summary tokens | zero model calls, zero tokens |
| Stacking | runs second | runs first; together: 43% more moved across 45 real sessions |

### 9. In-place tombstoning (DSH default) and the nudge (fallback)

**The primary mechanism in DSH is auto-tomb (`lib/auto-tomb.mjs`)**: on `tools/post-execute`, before a tool result enters the next model turn, any successful result ≥ 4096 bytes is immediately replaced by a tombstone and written to the ledger — zero model decisions, no misses, and it only touches results just produced, never older history.

- Skipped: error results, `block` decisions, `accept` decisions carrying only `value` (no `content`), `ctm_*` tools, and strings that are already tombstones.
- Turn off: `CTM_AUTO=0`; threshold: `CTM_AUTO_MIN_BYTES` (bytes, default 4096).
- **No double tombstones & retries**: retrieved originals from `ctm show` are passed straight to the model — two guards cover this: ① `ctm*` tools or commands running `ctm show` (`ctm.mjs show`, full paths, Python list args, etc.) ② output matching the fixed `ctm show` header. Re-reading the exact same output **in the same session** reuses the **same tombstone id** (it does not put the full text back into context or create a new ledger row); a different session reading that text for the first time is still moved normally, never blocked by another session or the proxy layer. Non-zero `ops_bash` exits (trailing `[exit code: N]` / `timed out`) and PTC sub-calls inside `run_code` are left untouched.
- **Retrieving originals**: every tombstone carries its id and a retrieval hint. Call the built-in **`ctm_show`** tool (`id`, optional `offset`/`limit`) — this works even when `ctm` is not on `PATH`. `ctm_show` never rewrites conversation history; it only records `last_read` in the ledger. Originals over 256 KB also keep a full-text archive so omitted middle sections can be retrieved intact before retention expiry.
- Only in the DSH plugin; the proxy, hooks and log recovery still move on their own hook points.

**The nudge and `ctm_compact` are the fallback** for manual, budget-driven or fold-boundary cleanup. The nudge never moves anything for you: the DSH plugin also adds one `agent/pre-step` observer. Each step it measures how many bytes of tool results sit in the window, and how many actually moved since the previous nudge (growth accumulates; it resets when the total drops, e.g. after a compaction). It speaks only when all of these hold:

1. **growth**: at least 60 KB (about 17.8k tokens) of new tool output has accumulated since the previous nudge - a fixed step, independent of window size, deliberately below billion-context's own fold floor so the nudge arrives before it folds;
2. **cooldown**: at least 20 model steps **and** 10 minutes have passed since the previous nudge (counted per session);
3. **something left to move**: the same picker the mover uses yields a positive set (efficiency order, need met, payback within `paybackSteps`);
4. **fold gate**: billion-context must be ready for a move — the reminder shares the exact gate with `ctm_compact` and only peeks (it does not spend the chance); it records the fold only when it actually speaks. A near-limit session can bypass this gate.

One override: when tool output already fills **60% or more** of the context window and at least 64 KB is net-gainable, it speaks even if the growth step has not been reached.

When it does speak, it appends a single `<system-reminder>` line to the tail of that step's messages; older reminders in history are left untouched (deleting or editing messages mid-history breaks the cache prefix), and only the new line is appended — a few short lines may stay in history. Whether anything actually moves is still the model's call via `ctm_compact` - the nudge never touches a tool result itself.

- Turn it off: `CTM_REMIND=0`
- Growth step: `CTM_REMIND_GROWTH_BYTES` (bytes; the old `CTM_REMIND_MIN_BYTES` still works)
- Cooldown: `CTM_REMIND_COOLDOWN` (steps) and `CTM_REMIND_COOLDOWN_MS` (milliseconds)
- Forced threshold: `CTM_REMIND_FORCE_PCT` (0-1, default 0.6)
- Log: `reminder · step=... · grown=...B · movable=...B · total=...B · window=... · pct=...` in `%LOCALAPPDATA%\context-tomb-stone\ctm-inprocess.log`

This observer exists only in the DSH plugin; the proxy, hooks and log recovery do not need it.

### 10. Fold-aware mode (DSH plugin layer on by default; proxy opt-in): move on the turn billion-context folds

Every new tombstone costs one extra cache re-pay, starting at that point in history. billion-context pays the same tax, but in small steps: its fold is triggered by the growth of **new** tokens since the previous fold (a flat 50,000-token step plus a total-size gate of about 22,500), so its re-pay is amortised and the usage curve stays smooth.

Fold-aware mode does not predict folds; it watches the fact: it asks the local billion-context for the live session's `foldCount` and refreshes one move opportunity whenever that count goes up. An early guess is worse than waiting — it opens a seam folding has not paid for, so the gate watches the fact, not an estimated threshold. Tombstones already in the ledger keep being re-applied every turn (stepping them back to raw text would break the cache).

"Riding the fold" means two different things at the two layers:

- **Proxy layer (`ctm proxy --fold-aware`)**: in the same outbound request the tombstone is swapped first and billion-context folds right after — both rewrites land in one request, so upstream pays one cache break. That is genuinely the same seam.
- **Session layer (DSH plugin, on by default)**: `ctm_compact` edits the session surface, which only goes out with the next request; by the time we see `foldCount` go up, the fold already happened on the previous request. So strictly it is two consecutive breaks — one on the fold turn (already paid anyway), one on the move turn (extra). Not the same seam; but it is one extra break only, after which the same text reuses the same tombstone byte-for-byte and things settle once billion-context folds again.

The DSH plugin layer uses the same ride-the-fold gate, applied to session records instead of request bodies. Before `ctm_compact` swaps anything, the plugin asks the local billion-context at `/__bili/sessions` for the live session (matched strictly by DSH session id; if the id was given and is not in the list, it returns nothing and allows the move rather than borrowing another session's foldCount) and compares today's foldCount with the one it last saw. New tombstones are allowed when that count has gone up since the last move; the reminder peeks at the same gate without spending it (it can say "now is a good time" but cannot consume the chance; only when it actually speaks does it record the fold), while the real `ctm_compact` spends it with `consume=true`. The reminder and the mover keep separate nudgedFold / movedFold markers so they never steal each other's turn. First sight of a session (or a bili restart where the count drops) only sets a baseline — folds that happened before the plugin arrived do not count. If billion-context is not running or does not know the session, the gate steps aside and the move proceeds: the plugin is self-contained, folding is only a ride. Pass `force: true` to bypass the gate, or set `CTM_FOLD_AWARE=0` to disable it.

Once bili has folded, everything before its summary block is already compressed — tombstoning tool results there buys nothing. So with folding present, the tombstone only touches text **after the summary block**: every time `foldCount` grows, that moment is recorded as the fold boundary (`foldBoundary`), and both `ctm_compact` and `pendingChars` only consider tool results after it. Without bili (or before any fold, boundary 0) there is no such filter and standalone mode behaves as before; if bili disappears or no longer knows this session, the stale boundary is cleared too, so older history is not kept out.

- A forced reminder (context nearly full) may fire even while the gate says wait, but the real `ctm_compact` still checks the gate. The reminder text says `force: true` only in that forced-and-blocked case — that bypass costs one extra cache seam, so it is stated, not hidden. When the gate allows, the reminder simply says `ctm_compact`.
- The proxy's older growth-threshold heuristic is separate; on the DSH plugin path (the recommended one) the fold count is the only trigger.
- Off by default for the proxy: `ctm proxy --fold-aware`. The plugin gate is on by default but harmless without bili.
- Knobs: `CTM_FOLD_AWARE=0`, plus `CTM_REMIND_GROWTH_BYTES` / `CTM_REMIND_COOLDOWN` for the standalone reminder step when bili is absent.
- Log: `fold-gate · allow · ... bili 刚折过第 N 次` / `fold-gate · wait · ...` in `%LOCALAPPDATA%\context-tomb-stone\ctm-inprocess.log`.

## Seven cases

**Separate the three layers first — mixing them up is the usual confusion.**

#### A. Session layer (plugin / hooks): rewrite the conversation inside the client

```
tool finishes → hook / plugin rewrites the result → it is persisted → request is assembled → model
                   ↑ once                                        ↑ original goes to the ledger
```

The DSH plugin rewrites the **session surface** (`surfaceOp: replace`); Claude Code / Gemini CLI rewrite the **tool payload**. No ports, no certificates, no `baseURL` on this path, and the original events stay in the stream — reversible.

#### B. Forwarding layer (`baseURL`): rewrite the outgoing request body at the door

```
client ──baseURL=http://127.0.0.1:18789──▶ ctm proxy ──▶ real upstream (still https)
                                              ↑ messages rewritten every turn
```

The client hands you its address. **Plain http, no certificate.** The client's history keeps the originals; the ledger is a copy; the same bytes reuse the same tombstone every turn.

#### C. MITM layer (system proxy): decrypt at the door, then rewrite

```
sign-in client ──CONNECT──▶ ctm proxy (allow-listed hosts only) ──▶ real upstream
                                ↑ only chat-path bodies touched
```

The client **hardcodes its endpoint and cannot be reconfigured**, so TLS is the only seam. The certificate only makes the client trust the local proxy — it has nothing to do with the sign-in state itself.

> Three things people mix up: swapping `baseURL` is B; installing a root CA is C; rewriting the session surface is A.

The three rewrite layers do different jobs. Pick with this in mind:

| Path | What gets rewritten | How often | Where the original lives |
| --- | --- | --- | --- |
| Proxy / base URL | the outgoing request body | **re-rewritten on every pass** (same bytes reuse the same tombstone, so the text is stable and the prefix cache still hits) | in the client's own history; the ledger is a copy |
| Native hooks | the tool result, before the client persists it | once | ledger only |
| DSH plugin | the session surface itself | once | ledger only |

So the proxy path is **rewriting in transit**, not moving the original away — the original never left the client's history. To bring it back: `ctm show <id>`, then append that text as a **new message at the end**; don't splice it back into the middle of history, or everything from that point has to be re-decoded.

One ledger, seven cases. The first five are genuine access paths — which one you get depends on whether the client leaves a seam. Case 6, "recovery", is **not an access path** but a mechanism shared by all of them: it saves no tokens, it only guarantees that moved originals can be fetched back byte-for-byte. Case 7 is clients with no seam yet.

| # | Case | Best for | Certs / privileges | Saves tokens | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | DSH in-process plugin (`tools/post-execute` hook auto-tombstoning + `ctm_compact` fallback) | DeepSeek Harness | none | yes | shipped |
| 2 | Native hooks `ctm hook` | Claude Code, Gemini CLI | none | yes | implemented, self-tested |
| 3 | `/ctm/` prefix | any key-mode client with `baseURL` | none | yes | tested |
| 4 | Launcher `ctm run` | sign-in clients | root CA auto-installed | yes | tested |
| 5 | Client / system proxy | anything honouring `HTTP(S)_PROXY` | same | yes | tested |
| 6 | Log recovery `ctm list/show` | everything | none | **no** — it only fetches the original back | shipped |
| 7 | No seam | Zed, Cursor, Trae IDE, amp | — | no | limited |

### 1. DeepSeek Harness (plugin)

```bash
npm i -g context-tomb-stone
```

DSH freezes the assembled request, so a plugin cannot rewrite it; what it can rewrite is the session record. `ctm_compact` replaces tool results with tombstones via `surfaceOp: replace`, leaving the original events in the stream.

### 2. Native hooks (Claude Code)

Only **Claude Code** is recommended for native-hook mode. Add this to `settings.json` (`ctm` on PATH, or point `command` at `node <path>/bin/ctm.mjs hook claude`):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "ctm hook claude" }] }
    ]
  }
}
```

It shares the exact decision rules of DSH in-process tombstoning (`lib/tomb-core.mjs`):

- Returns `hookSpecificOutput.updatedToolOutput` in the tool’s original shape: strings become the tombstone; objects (e.g. `{stdout,stderr,interrupted,...}` for Bash) have their longest text field replaced; `content[]` arrays have only the largest text block replaced (images and other blocks stay intact). The tombstone ends with the `ctm show <id>` recovery hint.
- Default minimum size is 4 KB (`CTM_AUTO_MIN_BYTES`, UTF-8 bytes). Non-zero exit codes or error results are left alone. `ctm show` commands and `ctm show` output headers pass through without being re-wrapped. Re-reading identical text in the same session is replaced with the same existing tombstone id instead of keeping a second copy of the full output.
- Set `CTM_HOOK=0` (or `CTM_AUTO=0`) to turn hook tombstoning off.

**Why other harnesses are not listed here:**

- **Gemini CLI** `AfterTool` cannot replace tool output: `decision:"deny"` turns the result into `Tool result blocked: …` with an execution error (a fake failure), keeping the original text in context. `ctm hook gemini` therefore **passes through by default** — do not configure it.
- **Codex** `PostToolUse` rejects `updatedMCPToolOutput` with `unsupported updatedMCPToolOutput`; **Qwen Code** `PostToolUseHookOutput` has no replacement field. Use proxy modes 3–5 for these.

Unknown shapes, malformed input, an unwritable ledger — **always pass through, exit code 0**. A tombstone never breaks a client.

> Honest note: replacing a result right after it lands is a mid-history edit, so that turn pays one cache recompute. Real savings, not zero cost.

### 3. `/ctm/` prefix (key mode)

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:18789/ctm/https://api.anthropic.com
OPENAI_BASE_URL=http://127.0.0.1:18789/ctm/https://api.deepseek.com
```

`ctm preset claude|codex|gemini|qwen|opencode|aider|cursor` prints the right snippet.

Key mode means the client brings its own key and ctm forwards it untouched; the two variables above change the address only — ctm neither rewrites nor checks the key. Sign-in clients have no key to fill: see case 4.

### 4. Launcher (sign-in clients)

```bash
ctm run -- claude
```

Spins an ephemeral port, hands `HTTP(S)_PROXY` and the CA env vars to that command only, cleans up on exit. `fetch('https://api.deepseek.com/v1/models')` through it returns a real 401 — proof the traffic really goes upstream.

A sign-in client has no API key at all — it authenticates with its own session token against a hard-coded endpoint, so `baseURL` cannot reach it and TLS is the only seam. The certificate settles trust in the local proxy, not the sign-in.

### 5. Client / system proxy (MITM)

```bash
ctm proxy                      # MITM on by default, allow-listed hosts only
ctm proxy --no-mitm            # baseURL-only mode, no TLS interception
ctm proxy --mitm-hosts api.my-relay.example      # add a relay (defaults stay)
ctm proxy --mitm-hosts x.example --mitm-hosts-only   # only this one
ctm ca                         # CA path, fingerprint, trust state
ctm ca --install               # trust for this user (also clears the blocklist)
ctm mitm                       # show the blocklist (handshake failures, in tunnel)
ctm mitm --forget api.x.example  # retry this host right now
ctm env --combined             # own root + system roots, for replace-style variables
ctm env                        # NODE_EXTRA_CA_CERTS (append-style, safe)
```

**Hosts**: eight built in (DeepSeek / OpenAI / Anthropic / Google / OpenRouter / DashScope / Zhipu / Moonshot). `--mitm-hosts` **adds**, it does not replace; use `--mitm-hosts-only` to replace. When you use the `/ctm/` prefix, the real host you typed is remembered in `mitm-hosts.json`.

**Trust**: the root CA stays in the local state dir, never uploaded. Two ways in: the user trust store (affects every program, `ctm ca --uninstall` to revert), or `ctm run` scoped to one child process. `SSL_CERT_FILE` / `CURL_CA_BUNDLE` are **replace-style** — point them at the combined bundle (`ctm env --combined`); `NODE_EXTRA_CA_CERTS` is append-style, a single root is fine.

**Failure**: if the client does not trust the CA, the host is tunnelled and retried after **15 / 30 / 60 minutes**, backing off (cleared immediately once the CA is trusted or `ctm ca --install` succeeds). Every failure logs the two commands you need — no doc hunt.

**Only chat is touched**: even for an allowed host, only `chat/completions`, `v1/messages`, `v1/responses`, `generateContent` bodies are rewritten; an allowed host on an unknown path logs `decrypted but outside the rewrite range` instead of failing silently.

### 6. Log recovery

`ctm list` / `ctm show <id>` / `ctm search <term>` always brings the original back. It can also recover originals from other harnesses’ session logs by hash (Claude Code, Codex, Gemini, Qwen and 20+ more) — **but this layer never saves a token already sent.** It is the insurance after the move, not a way to save.

### 7. No seam

Zed, Cursor, Trae IDE and amp have no rewrite hook and no stable baseURL seam. We say “limited” instead of pretending.

---

### Verified: five harnesses re-run (2026-12-18)

`npm test` passes 22 scripts / 99 assertions. Then each of the five goes into Docker (`node:22-bookworm`), pointed at a fake upstream, for one "tool output → next request" round — all via the `/ctm/` prefix → `ctm proxy`:

| Client | Requests | Request sizes | Tombstone shows up in |
| --- | --- | --- | --- |
| Claude Code | 2 | 87,478 → 87,938 B | round 2 `tool_result.content` |
| Codex CLI | 2 | 40,452 → 40,941 B | round 2 `function_call_output.output` |
| Gemini CLI | 2 | 46,923 → 47,508 B | round 2 `functionResponse.response.output` |
| Qwen Code | 4 (first is 0 B) | 0 → 49,502 → 49,953 → 26,835 B | rounds 3 and 4, `content[].text` |
| opencode | 4 (first is 0 B) | 0 → 2,467 → 29,925 → 30,375 B | round 4 `content` |
| DeepSeek Harness | real machine | 496 entries / ~465k tokens in one session | native plugin `ctm_compact` |

All five exited 0; the proxy and fake-upstream logs have zero errors.

<details>
<summary>First run (2026-12-05, hooks / baseURL mixed)</summary>

| Client | Wiring | Result |
| --- | --- | --- |
| Claude Code | hook (`PostToolUse`) | 104.3 KB tool output → 87.9 KB request body, `tool_result` carries the tombstone |
| Codex CLI 0.174 | baseURL (Responses) | `function_call_output` 12 KB → 157-char tombstone |
| Gemini CLI | hook (`AfterTool`) / baseURL | 63.8 KB → 47.5 KB, `functionResponse.response.output` replaced |
| Qwen Code | baseURL (chat completions) | one block per round, tombstone inside `content: [{type:'text'}]` |
| opencode | baseURL (chat completions) | 30.5 KB request carries a tombstone |
| DeepSeek Harness | native plugin | desktop app, not in the container; verified on this machine (496 entries / ~465k tokens in one session) |

</details>

## Parameters

| Flag | Default | Meaning |
| --- | --- | --- |
| `--keep-bytes` | 256 KB (262,144 bytes) for the proxy/launcher; the DSH plugin derives it from the window when omitted | how many bytes of tool output to keep per session |
| `--min-block` | 512 B | smallest single block worth moving |
| `--preserve-recent` | 6 results | keep the newest 6 results untouched |
| `--mitm-hosts a,b` | empty | **add** hosts to decrypt (the 8 defaults stay) |
| `--mitm-hosts-only` | off | only host list from `--mitm-hosts` |
| `--mitm-all` | off | decrypt every host (debugging only) |

Budget rule: `keep = clamp(8 KB, 8% × window, 512 KB)`. 1 KB ≈ 335 tokens, so 256 KB ≈ 86K tokens ≈ 8.6% of a 1M window.

---

## Many harnesses / agents on one machine

- **One shared ledger by default** — same user, same machine: `%LOCALAPPDATA%\context-tomb-stone\ledger.sqlite` (macOS: `~/.local/state`, override with `CTM_HOME`). Reason: an original must be retrievable by *any* tool, and per-tool databases break that.
- **Concurrency safe**: WAL + `busy_timeout=5000`; 20 hook processes writing at once → 20/20 success.
- **No cross-talk**: every row carries `session_id` (`claude-hook`, `gemini-hook`, the real DSH session, or the proxy’s `x-ctm-session` / `metadata.user_id`).
- **One port, one listener**: a second `ctm proxy` on the same port fails with a human message. Sharing one proxy is the normal mode (stateless; 12 concurrent clients → 12/12 ok, 12 correctly attributed rows). For hard isolation, give each agent `ctm run` (ephemeral port).

---

## Boundaries

- **Never writes harness logs.** Not a byte on disk (recovery is read-only).
- **The auth semantics are untouched.** Only tool results inside chat requests are rewritten; auth headers and token-refresh bodies pass through byte-for-byte. With MITM on, sign-in traffic does *pass through* the proxy (that is what makes it coverable), but auth requests are not rewritten — the proxy never gets there by rewriting auth. Do not point the global default inference base URL at the proxy: that drags sign-in along (it left a scar; see CHANGELOG).
- **Never phones home.** Ledger, certificates, fingerprints stay local.
- **MITM is on by default, allow-list only.** Covering sign-in clients is the whole point of decrypting, but only allow-listed hosts are decrypted (eight built in; `--mitm-hosts` adds, `--mitm-hosts-only` replaces), and everything else tunnels untouched. The root certificate goes into the current user store only; `--no-mitm` / `--no-ca-install` turn it off.
- **The list is live, but nothing is guessed.** A real host typed in a `/ctm/` prefix is remembered (`mitm-hosts.json`); beyond that, no client configs are scanned and no full decryption happens.
- **Failures heal themselves.** A host that fails the handshake is tunnelled and retried after 15 / 30 / 60 minutes (capped); trusting the CA, or a successful `ctm ca --install`, clears it immediately. `ctm mitm` lists it, `--forget <host>` retries now, and every failure prints the next step you can paste.
- **Only chat paths are touched.** Even on an allowed host, only `chat/completions`, `v1/messages`, `v1/responses` and `generateContent` bodies are rewritten; other paths pass through, and an allowed host on an unknown path logs one line instead of failing silently.
- **No trust is forced on the system.** Replace-style variables (`SSL_CERT_FILE`, `CURL_CA_BUNDLE`) get the combined bundle (own root + system roots via `ctm env --combined`), so other https traffic keeps validating; `ctm run` scopes the variables to one child process.
- **Retrieval never rewrites history.** `ctm show <id>` only reads the ledger and does not touch the session; to feed the text back to the model, append it at the end of the conversation, never splice it into the middle.

## Troubleshooting

- **`database disk image is malformed`** (possible before 0.2.1): the FTS5 index drifted from the main table; no original was lost. Since 0.2.1 the ledger self-checks with `quick_check` on open and rebuilds the index before writing. Manual repair: run `ctm list` once, or execute `INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')`.
- **No `ctm` command after install**: releases before 0.2.0 shipped `bin` as `./bin/ctm.mjs`, which npm strips; upgrade fixes it.

## Known limits

- Fragments under 512 B cannot be moved — the tombstone would be bigger; leave those to compaction.
- Without a known window size we fall back to a fixed 256 KB.
- Cursor / Zed / Trae IDE / amp: no stable hook, unsupported for now.
- Trae IDE logs are SQLCipher-encrypted; amp keeps logs server-side only.

---

## Tools

Thirteen `ctm` commands, plus four plugin tools that live inside a DSH session — no terminal needed.

### CLI

| Command | What it does | Common flags |
| :-- | :-- | :-- |
| `ctm proxy` | The main program: a request-side proxy on this machine. Big, already-consumed tool results become tombstones; everything else is forwarded untouched. If billion-context is listening on 18787 it chains automatically | `--upstream` `--port 18789` `--keep-bytes` `--min-block` `--preserve-recent` `--no-mitm` `--no-ca-install` `--no-chain` `--bili-port` |
| `ctm run -- <cmd>` | Launcher: starts a temporary proxy on a random port and injects the proxy and certificate variables into that one command only; cleaned up on exit — use it for sign-in clients without touching system env | everything after `--` |
| `ctm preset <name>` | Prints the baseURL snippet for each client | claude / codex / gemini / qwen / opencode / aider / cursor |
| `ctm hook <claude\|gemini>` | Native-hook mode: reads the hook JSON on stdin and writes only the rewritten result to stdout; on a bad payload or unreadable ledger it stays silent and lets the result through | `claude` / `gemini` |
| `ctm ca [--install\|--uninstall]` | Root certificate: with no flag, prints path, fingerprint and trust state; installs into / removes from the current user's trust store (a successful install clears the MITM blocklist) | `--install` `--uninstall` |
| `ctm mitm [--forget <host>\|--clear]` | Shows and edits the MITM blocklist: which hosts failed the handshake, minutes until retry; `--forget` retries now, `--clear` empties it | `--forget` `--clear` |
| `ctm env [--combined]` | Prints the certificate variables for a client; `--combined` builds own root + system roots for replace-style variables, `--refresh` re-exports | `--combined` `--refresh` |
| `ctm list` | What was moved recently: id, time, tool, why it moved, first 70 chars of the snippet | `--session` `--limit 20` |
| `ctm show <id>` | Prints the original back, decompressed | `--head 4000` (characters) |
| `ctm search <term>` | Finds text inside originals: FTS5 trigram first, LIKE when no index exists | `--limit 10` |
| `ctm prune` | Retention sweep: deletes only the compressed bytes in blobs; tombstones and index rows stay forever | `--full-days 7` `--keep-days 30` `--pin-factor 3` `--vacuum` |
| `ctm stats` | Ledger totals: blocks, raw bytes, how much was pruned, how much was saved | — |
| `ctm where` | Data directory, ledger path, whether the file exists | — |

### DSH plugin tools

Five tools are registered inside DSH: `ctm_compact` rewrites the session, `ctm_show` retrieves originals (it only records `last_read` in the ledger, never rewrites the session), and the other three are a remote control for the proxy outside it — keep them apart.

**Session layer (rewrite the conversation / retrieve originals)**

| Tool | What it does |
| :-- | :-- |
| `ctm_compact` | Session-layer move: tool results in this session become tombstones, originals go to the ledger. One call moves payable blocks outside the budget in efficiency order (no 64 KB cap; `paybackSteps` still applies); `minChars` (bytes) / `preserveRecent` (results) are tunable, and omitting `keepBytes` (bytes) derives it from the window (8%, clamped to 8 KB-512 KB). **No network, no certificate, no `baseURL`** |
| `ctm_show` | Retrieves a tombstoned original by `id` (supports `offset`/`limit` paging). Never rewrites conversation history; only records `last_read` in the ledger so read entries live longer under retention |

**Proxy remote control (starts or stops the process outside the session)**

| Tool | What it does |
| :-- | :-- |
| `ctm_status` | Whether `ctm proxy` is running, its port and upstream, and how much the ledger has moved |
| `ctm_start` | Starts `ctm proxy` on this machine: pass the real upstream (e.g. `https://api.deepseek.com`), port defaults to 18789; only clients pointed at it are affected — DSH's own session does not go through it |
| `ctm_stop` | Stops that proxy; ledger and tombstones stay put, it just takes no new requests |

In one line: **`ctm_compact` rewrites the session, `ctm_show` retrieves originals, and the other three are the proxy layer** — the plugin gives you the first two; the rest just save you a terminal.

## License

MIT © 2026 Lng-ux — see [LICENSE](./LICENSE).

Works alongside [billion-context](https://github.com/ranxianglei/billion-context): tombstone first (lossless), compaction second (lossy). They do not overlap, so the savings add up.
