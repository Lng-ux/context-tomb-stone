<h1 align="center">context-tomb-stone</h1>

<p align="center"><a href="./README.md">English</a> | <a href="./README.zh-CN.md">中文</a></p>

<p align="center">
<a href="https://claude.com/product/claude-code" title="Claude Code"><img src="https://cdn.simpleicons.org/claude/D97757" height="28" alt="Claude Code"></a>&nbsp;
<a href="https://github.com/openai/codex" title="Codex CLI"><picture><source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=white"><img src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons/openai.svg" height="28" alt="Codex CLI"></picture></a>&nbsp;
<a href="https://github.com/google-gemini/gemini-cli" title="Gemini CLI"><img src="https://cdn.simpleicons.org/googlegemini/8E75B2" height="28" alt="Gemini CLI"></a>&nbsp;
<a href="https://github.com/QwenLM/qwen-code" title="Qwen Code"><img src="https://cdn.simpleicons.org/qwen/6950EF" height="28" alt="Qwen Code"></a>&nbsp;
<a href="https://opencode.ai" title="opencode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/opencode/FFFFFF"><img src="https://cdn.simpleicons.org/opencode/000000" height="28" alt="opencode"></picture></a>&nbsp;
<a href="https://www.deepseek.com" title="DeepSeek Harness"><img src="https://cdn.simpleicons.org/deepseek/5786FE" height="28" alt="DeepSeek Harness"></a>&nbsp;
<a href="https://cursor.com" title="Cursor"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/cursor/FFFFFF"><img src="https://cdn.simpleicons.org/cursor/000000" height="28" alt="Cursor"></picture></a>&nbsp;
<a href="https://aider.chat" title="aider"><img src="https://raw.githubusercontent.com/Aider-AI/aider/main/aider/website/assets/icons/favicon-32x32.png" height="28" alt="aider"></a>
</p>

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
| DeepSeek Harness | just install; the DSH plugin exposes `ctm_compact` |
| Claude Code | `ctm hook install claude`, paste into `settings.json` |
| Gemini CLI | `ctm hook install gemini`, same idea |
| any client with a `baseURL` | `http://127.0.0.1:18789/ctm/https://api.deepseek.com` |
| sign-in clients (Claude Code, …) | `ctm run -- claude` |
| system-proxy only | `HTTP(S)_PROXY=http://127.0.0.1:18789` |

Details in “Seven ways in”.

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

## Seven ways in

One ledger, several doors; which one you get depends on whether the client leaves a seam.

| # | Path | Best for | Certs / privileges | Saves tokens | Status |
| --- | --- | --- | --- | --- | --- |
| 1 | DSH in-process plugin (`ctm_compact`) | DeepSeek Harness | none | yes | shipped |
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

### 2. Native hooks (Claude Code / Gemini CLI)

```bash
ctm hook install claude
ctm hook install gemini
```

The hook reads stdin and writes only the patch to stdout:

- Claude Code — `PostToolUse` → `hookSpecificOutput.updatedToolOutput`, preserving the tool’s output shape (`{stdout,stderr,interrupted,isImage}` for Bash).
- Gemini CLI — `AfterTool` → `decision:"deny"` + `reason`; `reason` replaces the tool result.

Unknown shapes, malformed input, an unwritable ledger — **always pass through, exit code 0**. A tombstone never breaks a client.

> Honest note: replacing a result right after it lands is a mid-history edit, so that turn pays one cache recompute. Real savings, not zero cost.

### 3. `/ctm/` prefix (key mode)

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:18789/ctm/https://api.anthropic.com
OPENAI_BASE_URL=http://127.0.0.1:18789/ctm/https://api.deepseek.com
```

`ctm preset claude|codex|gemini|qwen|opencode|aider|cursor` prints the right snippet.

### 4. Launcher (sign-in clients)

```bash
ctm run -- claude
```

Spins an ephemeral port, hands `HTTP(S)_PROXY` and the CA env vars to that command only, cleans up on exit. `fetch('https://api.deepseek.com/v1/models')` through it returns a real 401 — proof the traffic really goes upstream.

### 5. Client / system proxy (MITM)

```bash
ctm proxy                 # MITM on by default, API hosts only
ctm proxy --no-mitm       # baseURL-only mode, no TLS interception
ctm ca                    # show CA path / trust state
ctm ca --uninstall        # remove the trust entry
```

- Only allow-listed hosts are decrypted (DeepSeek / OpenAI / Anthropic / Google / OpenRouter / DashScope / Zhipu / Moonshot); everything else is tunnelled byte-for-byte.
- The root CA lives in the local state dir, never uploaded; `--ca-install` puts it in the *current user* trust store.
- If a client does not trust it, **each host fails once**, then that host is tunnelled automatically — remembered across restarts in `mitm-fallthrough.json`.
- `curl` needs `--ssl-no-revoke` on Windows (schannel checks revocation); Node clients take `NODE_EXTRA_CA_CERTS` from `ctm env`.

### 6. Log recovery

`ctm list` / `ctm show <id>` / `ctm search <term>` always brings the original back. It can also recover originals from other harnesses’ session logs by hash (Claude Code, Codex, Gemini, Qwen and 20+ more) — **but this layer never saves a token already sent.** It is the insurance after the move, not a way to save.

### 7. No seam

Zed, Cursor, Trae IDE and amp have no rewrite hook and no stable baseURL seam. We say “limited” instead of pretending.

---

## Parameters

| Flag | Default | Meaning |
| --- | --- | --- |
| `--keep-bytes` | 262144 (256 KB) | how many bytes of tool output to keep per session |
| `--min-block` | 512 | smallest single block worth moving |
| `--preserve-recent` | 6 | keep the newest 6 results untouched |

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
- **Never touches auth.** Only tool results inside chat requests. Do not point the global default base URL at the proxy — that drags sign-in along (I have the scar; see CHANGELOG).
- **Never phones home.** Ledger, certificates, fingerprints stay local.
- **MITM is an explicit option.** Needed only to cover sign-in clients; allow-list only.

## Troubleshooting

- **`database disk image is malformed`** (possible before 0.2.1): the FTS5 index drifted from the main table; no original was lost. Since 0.2.1 the ledger self-checks with `quick_check` on open and rebuilds the index before writing. Manual repair: run `ctm list` once, or execute `INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')`.
- **No `ctm` command after install**: releases before 0.2.0 shipped `bin` as `./bin/ctm.mjs`, which npm strips; upgrade fixes it.

## Known limits

- Fragments under 512 B cannot be moved — the tombstone would be bigger; leave those to compaction.
- Without a known window size we fall back to a fixed 256 KB.
- Cursor / Zed / Trae IDE / amp: no stable hook, unsupported for now.
- Trae IDE logs are SQLCipher-encrypted; amp keeps logs server-side only.

---

## Commands

```
ctm proxy [--port 18789] [--upstream URL] [--no-mitm] [--no-ca-install]
ctm run -- <cmd>
ctm preset <claude|codex|gemini|qwen|opencode|aider|cursor>
ctm hook <claude|gemini>            # hook mode, reads stdin
ctm hook install <claude|gemini>    # print the config snippet
ctm list / show <id> / search <term>
ctm prune / stats / where / env / ca
```

## License

MIT © 2026 Lng-ux — see [LICENSE](./LICENSE).

Works alongside [billion-context](https://github.com/ranxianglei/billion-context): tombstone first (lossless), compaction second (lossy). They do not overlap, so the savings add up.
