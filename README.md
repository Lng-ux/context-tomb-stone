# context-tomb-stone

English | [中文](README.zh-CN.md)

**An artificial metamemory for AI coding agents.** Tiered-filters tool results out of the context window, leaves an in-place tombstone carrying metadata, and keeps the original bytes in a local ledger for exact recall.

It never edits your conversation and never writes to your session logs.

## What it does

```mermaid
flowchart LR
  A["agent / CLI<br/>(Claude Code, Codex, DSH, ...)"] -->|"baseURL → 127.0.0.1"| B["ctm proxy"]
  B -->|"tool results still small<br/>pass through"| C["upstream API"]
  B -->|"large tool result<br/>replaced in place"| D["tombstone line<br/>[已归档] #12 bash — key: ... · sha256:3f9a2c1b"]
  D -->|"full request"| C
  B -->|"original bytes"| E[("ledger.sqlite<br/>zstd blobs + facts + FTS5")]
  F["ctm show / search"] -->|"exact recall"| E
  B -.->|"never reads or writes<br/>session logs"| G["session files on disk"]
```

```
agent ──request──> ctm proxy (127.0.0.1) ──rewritten──> upstream API
                        │
                        └──> ledger.sqlite (original bytes + hash + keywords)
```

- Only **tool results** are touched; user messages and model replies are passed through.
- Once the tools' bytes exceed the budget, the **oldest eligible** blocks are moved first, until the budget is met. The most recent 6 results are never moved.
- Obvious process noise (progress bars, empty output, bare `ok`) is deleted outright, with no tombstone.
- Each moved block leaves one line in place:

  ```
  [已归档] #12 bash — key: listening on 127.0.0.1:18787 / node v24.22.1 · sha256:3f9a2c1b
  ```

- The original text is zstd-compressed into `ledger.sqlite` and can be recovered by id, sha256, or keyword.

## Tuning (measured on 47 sessions across six window tiers)

| option | default | meaning |
|---|---|---|
| `minBlockBytes` | 512 B | blocks smaller than this are not moved (a tombstone costs ~130 B) |
| `keepRatio` | 8% | when the window size is known, keep at most 8% of it as tool text |
| `minKeepBytes` | 8 KB | floor for tiny windows |
| `maxKeepBytes` | 512 KB | ceiling for huge windows (~170k tokens) |
| `keepBytes` | 256 KB | fixed budget when the window size is unknown |
| `preserveRecent` | 6 | never touch the last N tool results |

On 45 sessions holding 18.34 MB of tool output, this setup moves **86%** of those bytes out of the window and saves ≈5.44M tokens. In the same sessions billion-context's folding saves 12.57M tokens; together 18.01M, i.e. 0.42% of cumulative input (overlaps ignored).

## Install and use

```bash
npm i -g context-tomb-stone

# start the proxy (listens on 127.0.0.1:18789 by default)
ctm proxy --upstream https://api.deepseek.com

# inspect the ledger
ctm list            # recently moved blocks
ctm show 12         # recover the original text of #12
ctm search port     # keyword search
ctm stats           # totals
ctm where           # where the data lives
```

Then point your client's baseURL at `http://127.0.0.1:18789` (most clients accept `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` or a custom endpoint setting).

Data lives in `%LOCALAPPDATA%\context-tomb-stone\` on Windows, `~/.local/state/context-tomb-stone/` on macOS/Linux; override with `CTM_HOME`.

## Request shapes

The proxy rewrites tool output in four request formats:

| shape | location |
|---|---|
| OpenAI chat | `messages[].content` where `role === "tool"` |
| Anthropic | `messages[].content[]` where `type === "tool_result"` |
| OpenAI Responses | `input[]` where `type === "function_call_output"` |
| Gemini | `contents[].parts[].functionResponse.response.result` |

Streaming responses (SSE) are passed through chunk by chunk.

## Which clients can it cover

Installable means the client lets you point its base URL at a loopback port. This project ships a generic proxy — no per-client adapter is implemented:

| client | how | status |
|---|---|---|
| DSH / any client with a custom base URL | set base URL | generic |
| Claude Code | `ANTHROPIC_BASE_URL` | generic |
| Codex CLI | `OPENAI_BASE_URL` / config | generic |
| Gemini CLI, Qwen Code, iFlow, Kimi CLI / Kimi Code, CodeBuddy, WorkBuddy, Trae CLI, MiniMax Code (mcode), Antigravity CLI, Hermes, pi, omp, crush, goose, opencode, aider | base URL or proxy env vars | generic (per-client variable names differ) |
| Cursor / Zed / amp | no consistent base-URL hook; some only take a global proxy | unverified |

**Not covered:**

- **amp** — newer versions keep conversations server-side only; no base URL to point at.
- **Trae IDE** — its session database is SQLCipher-encrypted, so the read-log fallback cannot open it (the proxy itself still works if the client allows a custom endpoint).
- **jcode** — no public base URL or session path; unverified.

## Fallback: reading the original session logs

After 30 days the ledger keeps only tombstones and hashes; recovering the bytes then means reading the client's own session logs. This is **read-only and off by default** — the proxy never opens a session log unless you explicitly enable the reader.

Known locations (Windows):

| client | path | readable |
|---|---|---|
| DSH | `~/.dsh/sessions/<escaped>/session-<id>/session.v4.jsonl.zstd` | yes |
| Claude Code | `~/.claude/projects/<escaped>/<session>.jsonl` | yes |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | yes |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` | yes |
| Qwen Code | `~/.qwen/projects/<escaped>/chats/*.jsonl` | yes |
| Copilot CLI | `~/.copilot/session-state/<id>/` + `session-store.db` | yes |
| opencode | `%LOCALAPPDATA%/opencode/opencode.db` | yes |
| aider, crush, goose, pi, omp, Kimi, iFlow, ZCode, CodeBuddy, Trae CLI, MiniMax, Antigravity CLI, Hermes | see the verification table in the research notes | mostly |
| Cursor | `~/.cursor/chats/<md5>/<chat>/store.db` (blobs) | needs a decoder |
| Trae IDE | SQLCipher database | **cannot read** |
| amp | no local file | **cannot read** |
| jcode | unknown | **unverified** |

For the clients that cannot be read, recall degrades to "proof only": the tombstone and hash remain, the original bytes do not.

## Boundaries

- **Never writes session logs.** Not a byte on disk; only the outbound request body is touched.
- **Never edits the conversation.** User messages and model replies are untouched; folding stays with billion-context.
- **Never reads logs automatically.** Reading is a local self-test tool, off by default.
- **No dependency on folding.** Works standalone.

## Self-test tools (not shipped)

`tools/ctx-bench/` holds the benchmark and parameter sweeps used to pick the defaults.

## License

MIT
