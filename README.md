# context-tomb-stone

English | [中文](README.zh-CN.md)

**An artificial metamemory for AI coding agents.** It moves bulky tool results out of the context window, leaves a one-line tombstone in their place, and keeps the original text in a local ledger — retrievable byte-for-byte with one command.

It never touches the conversation. It never writes a session log. All it is: a loopback proxy.

<p>
  <img alt="Claude Code" src="https://img.shields.io/badge/Claude%20Code-supported-d97757?logo=claude&amp;logoColor=white">
  <img alt="Codex CLI" src="https://img.shields.io/badge/Codex%20CLI-supported-412991?logo=openai&amp;logoColor=white">
  <img alt="Gemini CLI" src="https://img.shields.io/badge/Gemini%20CLI-supported-4285F4?logo=googlegemini&amp;logoColor=white">
  <img alt="Qwen Code" src="https://img.shields.io/badge/Qwen%20Code-supported-615CED?logo=qwen&amp;logoColor=white">
  <img alt="opencode" src="https://img.shields.io/badge/opencode-supported-000000?logo=opencode&amp;logoColor=white">
  <img alt="DSH" src="https://img.shields.io/badge/DSH-supported-4B5563">
</p>

Those six are the ones with a documented base-URL entry point. Anything else that lets you set one should work too — see [Where it runs](#where-it-runs).

## The problem

On long agent runs, the context window fills up with tool output, not dialogue: build logs, test runs, `ls`, `grep`, file reads. Most of it is used once — and then re-sent on every subsequent request.

Compaction (billion-context and friends) solves "this conversation is old", but it is positional: it slices whatever happens to be there. The bits of a tool result that actually matter — a port, a path, a version, the failing line — often get flattened into a summary, and you end up re-running the command to recover them.

## The idea

Two layers:

```
context window   one tombstone line
   ↓
ledger (sqlite)  original bytes (zstd; >256 KB keeps head/tail 8 KB only)
   ↓
ctm prune        expired originals drop to tombstone + hash (queried ones live 3×)
```

A **tombstone** is an index line carrying three things: what the step was (tool + argument digest), what was worth keeping (verbatim lines lifted from the output), and how to get the rest back (ledger id + short hash):

```
[已归档] #12 bash — 关键：listening on 127.0.0.1:18787 / node v24.22.1 · sha256:3f9a2c1b
```

It replaces the block where the result used to sit, so the model still knows what happened and which facts matter, without carrying the megabytes.

## Architecture

```mermaid
flowchart LR
  A["agent / CLI<br/>Claude Code, Codex, DSH…"] -->|"baseURL → 127.0.0.1"| B["ctm proxy"]
  B -->|"under budget: pass through"| C["upstream API"]
  B -->|"large tool result rewritten in place"| D["tombstone line"]
  D --> C
  B -->|"original bytes + facts"| E[("ledger.sqlite")]
  F["ctm show / search"] -->|"byte-exact retrieval"| E
  F -.->|"if pruned: sha256 lookup, read-only"| G["local session logs<br/>never modified"]
```

The proxy is the only entry point: it sits at the request boundary, rewrites qualifying tool results, forwards everything else untouched. Any client that lets you change its base URL works — terminal, desktop app, IDE.

## What moves, what doesn't

- **Tool results only.** User messages and assistant replies are passed through verbatim.
- When total tool text exceeds the budget, the **oldest** eligible blocks move first, until the budget is met. The most recent 6 never move.
- Blocks below `minBlockBytes` (default 512 B) stay put — a tombstone is ~130 B, so moving something smaller is a net loss.
- Obvious process noise (progress bars, empty output, a bare `ok`) is deleted outright, with no tombstone.
- Byte-identical duplicates are stored once; the ledger records a reference.

## Parameters (measured on 47 sessions across six window tiers)

| Parameter | Default | Meaning |
|---|---|---|
| `minBlockBytes` | 512 B | don't move anything smaller |
| `keepRatio` | 8% | when the window is known, keep at most 8% of it as tool text |
| `minKeepBytes` | 8 KB | floor for small windows |
| `maxKeepBytes` | 512 KB | ceiling for large windows (~170k tokens) |
| `keepBytes` | 256 KB | fixed budget when the window size is unknown |
| `preserveRecent` | 6 | never move the last N tool results |

**Measured**: 45 sessions, 18.34 MB of tool text — this configuration moves **86%** out of the window, saving ~5.44M tokens. On the same sessions billion-context compaction saves 12.57M tokens; the two hit different material (dialogue vs. tool output), so together 18.01M — 0.42% of cumulative input.

## Install

```bash
npm i -g context-tomb-stone
```

Requires Node `>=22.16.0`.

## Usage

```bash
# 1. start the proxy (defaults to 127.0.0.1:18789)
ctm proxy --upstream https://api.deepseek.com

# 2. point your client's base URL at it
#    most clients honor OPENAI_BASE_URL / ANTHROPIC_BASE_URL, or a custom endpoint in settings
```

Then work as usual. To look at what it did:

```bash
ctm list            # recently moved blocks
ctm show 12         # retrieve block #12 verbatim
ctm search port     # full-text search
ctm stats           # totals and compression ratio
ctm where           # where the data lives
```

Data lives in `%LOCALAPPDATA%\context-tomb-stone\` on Windows (`~/.local/state/context-tomb-stone/` otherwise); override with `CTM_HOME`.

## Retention (`ctm prune`)

The ledger doesn't grow forever:

| Age | Queried? | Result |
|---|---|---|
| under 7 days | either | originals kept |
| 7–30 days | yes (`ctm show`) | kept |
| 7–30 days | no | original deleted, tombstone + hash kept |
| over 30 days | yes | kept for 3× the retention window |
| over 30 days | no | original deleted, tombstone + hash kept |

```bash
ctm prune                    # apply the default 7 / 30 / 3× policy
ctm prune --vacuum           # also compact the database
```

Pruned entries enter the *proof-only* tier: `ctm show` first tries the **fallback** — a read-only scan of the local session logs for the exact sha256 recorded in the ledger. Hit: print the original and name the source file. Miss: report "the original was removed by retention; only the tombstone and sha256:… remain". **Logs are opened, read and closed — never written, never renamed, never touched in any way.** Ledger rows and tombstones are never deleted, so the index survives.

Originals above 256 KB keep only the first 8 KB and last 8 KB (the middle becomes a single omission marker) — the ledger won't stand in for a giant log.

## Supported request shapes

| Shape | Where the tool result lives |
|---|---|
| OpenAI chat completions | `messages[]` with `role === "tool"` → `content` |
| Anthropic messages | `messages[].content[]` with `type === "tool_result"` |
| OpenAI Responses | `input[]` with `type === "function_call_output"` |
| Gemini | `contents[].parts[].functionResponse.response.result` |

Streaming (SSE) responses are passed through untouched.

## Where it runs

This project ships a **generic proxy** only: if the client lets you set a base URL, it works — no per-client adapter needed.

| Client | How to point it | Status |
|---|---|---|
| DSH | base URL in settings | self-tested |
| Claude Code | `ANTHROPIC_BASE_URL` | documented |
| Codex CLI | `OPENAI_BASE_URL` / `model_providers` config | documented |
| Gemini CLI | `GOOGLE_GEMINI_BASE_URL` | documented |
| Qwen Code | `OPENAI_BASE_URL` | documented |
| opencode | provider `baseURL` in config | documented |
| aider, goose, crush, pi, omp, iFlow, Kimi CLI / Kimi Code, CodeBuddy, WorkBuddy, Trae CLI, MiniMax Code, Antigravity CLI, Hermes | per-client env var or setting | generic path, not individually tested |
| Cursor, Zed, amp, Trae IDE | no stable base-URL hook | not supported |

## Does account sign-in work?

**No — and it isn't a missing adapter, it's out of reach.** A tombstone can only help if the request first passes through the local proxy. The two modes differ exactly there:

| Mode | Can the request be rerouted? | Tombstone |
|---|---|---|
| Bring your own API key | the client config has a base-URL field | ✅ works |
| Account / subscription sign-in | endpoint is hard-wired; no such field exists | ❌ the request never lands here |

Don't force it with a global environment variable (a machine-wide default base URL): that also pulls sign-in, token refresh and account lookups through the proxy, and the client simply can't log in. We hit this ourselves — leaving the note so you don't.

One more honest note: the local **session-log fallback only retrieves originals**. It matters once a result has already been replaced by a tombstone; it never reduces tokens that were already sent. Don't mistake it for "saving works in account mode".

## Boundaries

- **Never writes a session log.** Not one byte on disk; only the outgoing request for the current turn is touched.
- **Never rewrites the conversation.** User and assistant messages stay as-is; compaction is billion-context's job. The two can run together or independently.
- **No dependency on compaction.** Works standalone.
- **No network egress of its own.** The ledger is local; the proxy forwards only to the upstream you configure.

## Known limits

- Fragments under 512 B can't be moved — a tombstone is bigger than they are. Compaction is the only way to shrink those.
- If the window size can't be determined, the proxy falls back to a fixed 256 KB budget.
- Cross-client support is verified on the generic path only; no per-client virtual environments were tested.

## License

MIT © 2026 [Lng-ux](https://github.com/Lng-ux). See [LICENSE](LICENSE) for the full text.

---

## In DeepSeek Harness

The same package doubles as a DSH bundle. Enable `context-tomb-stone` and DSH gains three tools:

- `ctm_status` — is the proxy running, on which port/upstream, and how much the ledger holds
- `ctm_start` — start the proxy from DSH (pass your upstream, e.g. https://api.deepseek.com)
- `ctm_stop` — stop it; the ledger is untouched

It never auto-starts: the upstream is yours, not something to guess. CLI and the DSH bundle share the same `lib/` and the same ledger.
