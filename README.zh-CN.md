<h1 align="center">上下文墓碑 · context-tomb-stone</h1>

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

**人造元记忆。** 把上下文窗口里那些大块的、已经用过的工具结果搬出窗口，在原地留一行带元信息的墓碑；原文进本地账本，随时原样取回。

不压扁、不摘要、不丢信息——**逐字节无损**，只是不在每一轮里重复付钱。

```bash
npm i -g context-tomb-stone
ctm proxy            # 起一个本地代理，基址 http://127.0.0.1:18789
```

---

## 一分钟上手

| 你在用什么 | 一行命令 |
| --- | --- |
| DeepSeek Harness | 装包即可（DSH 插件自动挂上），再用 `/ctm` 的 `ctm_compact` |
| Claude Code | `ctm hook install claude` 会把钩子片段打出来，贴进 `settings.json` |
| Gemini CLI | `ctm hook install gemini`，同上 |
| 能填 baseURL 的客户端 | baseURL 写 `http://127.0.0.1:18789/ctm/https://api.deepseek.com` |
| 登录态客户端（Claude Code 等） | `ctm run -- claude`（起完自动清理） |
| 只能设系统代理的 | `HTTP(S)_PROXY=http://127.0.0.1:18789` |

细节在下面「七种接入方式」。

---

## 为什么需要它

一次长任务里，真正占 token 的不是对话，是工具结果：`ls`、`grep`、读文件、构建日志、测试输出。它们在回来的那一轮有用，之后就只是一直躺在上下文里，每一轮都要重新付一遍输入费。

本机 51 个真实会话的统计：

| 指标 | 数值 |
| --- | --- |
| 全部事件文本 | 267 MB |
| 其中工具结果 | 29.4 MB / 16,321 条（**11%**） |
| 单会话里能被搬走的工具原文 | **86%** |
| 45 个会话、可比样本 | 搬走 **18.01M token**，等于这批会话累计输入的 **0.42%** |
| 与 billion-context 折叠叠加 | 单会话省 **2.05×**（28.8 万 vs 14.0 万），跨会话整体 **+43%** |

（两条路不重合：折叠压的是对话，墓碑搬的是工具结果。）

---

## 它怎么工作

```
客户端 ──(请求)──> 上下文墓碑 ──(改写后的请求)──> 上游 API
                        │
                        ├─ 选：谁够大、谁老了、谁还在预算内
                        ├─ 搬：原文写进本地账本（zstd + sha256 + 关键词）
                        └─ 换：原地留一行墓碑
                              [已归档] #42 bash — 原文在账本 · sha256:3f9a2c1b
                              关键：listening on 127.0.0.1:18789 / node v24.22.1
```

墓碑不是「省略号」：它带着**当轮真正有用的那一行**（端口、错误码、版本号、文件路径），模型据此决定要不要 `ctm show 42`。

三条不变量：

1. **只碰工具结果**。用户消息、模型回复原样不动。
2. **账本无损**。原文 zstd 压缩存盘，`ctm show` 逐字节还原。
3. **账本自己管自己**。不写任何 harness 的会话日志；要读也只读。

在 DSH 里还有一层更干净的实现：不改请求，直接改**会话表面**（`surfaceOp: replace`），原事件仍在事件流里，随时可回放——这就是 `ctm_compact` 工具。

---

## 七种接入方式

同一个账本，七条路；能走哪条取决于客户端有没有留下一个可改写的缝。

| # | 方式 | 适合 | 要证书/权限 | 省 token | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | DSH 进程内插件（`ctm_compact`） | DeepSeek Harness | 无 | 是 | 已发布 |
| 2 | 原生钩子 `ctm hook` | Claude Code、Gemini CLI | 无 | 是 | 已实现、自测通过 |
| 3 | `/ctm/` 前缀 | 任何能填 `baseURL` 的 key 形态 | 无 | 是 | 已实测 |
| 4 | 启动器 `ctm run` | 登录态客户端 | 自动装根证书 | 是 | 已实测 |
| 5 | 客户端/系统代理 | 能读 `HTTP(S)_PROXY` 的 | 同上 | 是 | 已实测 |
| 6 | 日志兜底 `ctm list/show` | 全部（含读不了日志的降级） | 无 | **否**，只把原文取回 | 已发布 |
| 7 | 无接入点 | Zed、Cursor、Trae IDE、amp | — | 否 | 受限 |

### 1. DeepSeek Harness（插件，推荐）

```bash
npm i -g context-tomb-stone
# 在 DSH 里执行 ctm_compact，或让它按预算自动搬
```

DSH 的模型请求是深冻结的，插件改不了请求体；能改的是会话记录本身。`ctm_compact` 用 `surfaceOp: replace` 把工具结果换成墓碑，原事件仍在事件流里。

### 2. 原生钩子（Claude Code / Gemini CLI）

```bash
ctm hook install claude    # 打印片段，贴进 settings.json
ctm hook install gemini
```

钩子读 stdin、只把改动写回 stdout：

- Claude Code：`PostToolUse` → `hookSpecificOutput.updatedToolOutput`，保持工具原本的输出形状（Bash 是 `{stdout,stderr,interrupted,isImage}`）。
- Gemini CLI：`AfterTool` → `decision:"deny"` + `reason`，`reason` 替换工具结果。

认不出的形状、解析失败、账本打不开——**一律原样放行、退出码 0**，绝不因为墓碑让客户端报错。

> 实话：钩子是在结果刚回来的那一刻改的，属于「改中段」，那一轮要付一次缓存重算。省 token 是真的，但不是零成本。

### 3. `/ctm/` 前缀（key 形态）

```bash
# Anthropic 风格
ANTHROPIC_BASE_URL=http://127.0.0.1:18789/ctm/https://api.anthropic.com
# OpenAI 兼容
OPENAI_BASE_URL=http://127.0.0.1:18789/ctm/https://api.deepseek.com
```

`ctm preset claude|codex|gemini|qwen|opencode|aider|cursor` 会直接把该填的片段打出来。

### 4. 启动器（登录态客户端）

```bash
ctm run -- claude
```

临时起一个随机端口的代理，把 `HTTP(S)_PROXY` 和证书变量只塞给这条命令；退出即清理。DeepSeek 的 `/v1/models` 经它返回真 401 —— 说明转发确实经过上游，不是假通。

### 5. 客户端/系统代理（MITM）

```bash
ctm proxy                 # 默认开 MITM，只解常用 API 域名
ctm proxy --no-mitm       # 只跑 baseURL 转发，不解 TLS
ctm ca                    # 看根证书路径与是否已信任
ctm ca --uninstall        # 移除信任
```

- 只解名单内域名（DeepSeek/OpenAI/Anthropic/Google/OpenRouter/百炼/智谱/Moonshot），名单外一律原样隧道。
- 根证书只存本机状态目录，不联网、不上传；`--ca-install` 才装进「当前用户」信任库。
- 客户端不信任根证书时：**每个域名只失败一次**，之后该域名自动走隧道（`mitm-fallthrough.json` 记住，跨重启有效）。
- `curl` 报 `CRYPT_E_NO_REVOCATION_CHECK` 加 `--ssl-no-revoke`；Node 客户端用 `ctm env` 拿 `NODE_EXTRA_CA_CERTS` 的写法。

### 6. 日志兜底

`ctm list` / `ctm show <id>` / `ctm search <词>`：原文永远取得回来。它也支持从别的 harness 的会话日志里按哈希找回原文（Claude Code、Codex、Gemini、Qwen 等 20+ 家）——**但这一层不省任何已经发出去的 token**，它只是「搬家之后还能取回来」的保险。

### 7. 没有接入点的

Zed、Cursor、Trae IDE、amp 这几家目前拿不到可改写的缝，也没有稳定的 baseURL 钩子。我们不假装支持：它们在 README 里就是「受限」。

---

## 参数

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--keep-bytes` | 262144（256 KB） | 整个会话里工具结果保留多少字节 |
| `--min-block` | 512 | 单条至少多大才值得搬 |
| `--preserve-recent` | 6 | 最近 6 条工具结果不动（多数时候还要用） |

预算规则：`keep = clamp(8 KB, 8% × 窗口, 512 KB)`。1 KB ≈ 335 token，所以 256 KB ≈ 8.6 万 token ≈ 百万窗口的 8.6%。

---

## 多 harness / 多 agent 同一台机器

- **账本默认共用一本**：同一个用户、同一台机器，`%LOCALAPPDATA%\context-tomb-stone\ledger.sqlite`（macOS `~/.local/state`，可用 `CTM_HOME` 覆盖）。理由很简单：原文要能被任意工具取回来，分库就取不回了。
- **并发安全**：WAL + `busy_timeout=5000`；实测 20 个钩子进程同时写 → 20/20 成功。
- **不会串来源**：账本记 `session_id`（`claude-hook` / `gemini-hook` / 真实 DSH 会话 / 代理的 `x-ctm-session` 或 `metadata.user_id`）。
- **一个端口只能一个进程监听**：第二个 `ctm proxy` 同端口会明确报错；共用一个代理是正常用法（无状态，实测 12 客户端并发 12/12 成功、12 条账本各归各的会话）。想彻底分开就每个 agent 用 `ctm run`（随机端口）。

---

## 边界

- **不写任何 harness 的会话日志**：磁盘上一个字节都不改（日志兜底只读）。
- **不动认证**：只改聊天请求里的工具结果；登录/续期走原路。别用全局环境变量把默认地址整个指过来——那会把认证一起带走（我踩过，见 CHANGELOG）。
- **不联网**：账本、证书、指纹全在本机；代理只转发到你填的上游。
- **MITM 是显式可选项**：要覆盖登录态才需要，且只解名单内域名。

## 故障排查

- **`database disk image is malformed`**（升级到 0.2.1 之前可能遇到）：FTS5 索引和主表错位，原文没丢。0.2.1 起打开账本会自动 `quick_check` 并重建索引，写入前也会先修再写；手动修可跑 `ctm list` 触发一次自检，或在 Node 里执行 `INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')`。
- **装完没有 `ctm` 命令**：0.2.0 之前的包把 `bin` 写成了 `./bin/ctm.mjs`，npm 会剥掉；升级即可。

## 已知限制

- 512 B 以下的小碎片搬不动——墓碑比它还大，交给折叠。
- 拿不到窗口大小时退回固定 256 KB。
- Cursor / Zed / Trae IDE / amp 没有稳定钩子，暂不支持。
- Trae IDE 的日志是 SQLCipher 加密的，读不了；amp 只存服务端。

---

## 命令速查

```
ctm proxy [--port 18789] [--upstream URL] [--no-mitm] [--no-ca-install]
ctm run -- <命令>
ctm preset <claude|codex|gemini|qwen|opencode|aider|cursor>
ctm hook <claude|gemini>            # 钩子模式，读 stdin
ctm hook install <claude|gemini>    # 打印配置片段
ctm list / show <id> / search <词>
ctm prune / stats / where / env / ca
```

## 许可

MIT © 2026 Lng-ux，见 [LICENSE](./LICENSE)。

与 [billion-context](https://github.com/ranxianglei/billion-context) 可叠加：墓碑在前（无损），折叠在后（有损）。两者不重合，能相加。
