# context-tomb-stone

[English](README.md) | 中文

**给 AI 编程 agent 的人造元记忆。** 把工具结果分级过滤出上下文窗口，原地留一行带元信息的墓碑，原文存进本地账本、凭编号原样取回。

**不改对话，不改磁盘上的会话日志。**

## 它做什么

```mermaid
flowchart LR
  A["agent / CLI<br/>（Claude Code、Codex、DSH…）"] -->|"baseURL 指到 127.0.0.1"| B["ctm proxy"]
  B -->|"工具结果没超预算<br/>原样放行"| C["上游 API"]
  B -->|"大块工具结果<br/>原地换掉"| D["墓碑一行<br/>[已归档] #12 bash — 关键：… · sha256:3f9a2c1b"]
  D -->|"整个请求"| C
  B -->|"原文"| E[("账本 ledger.sqlite<br/>zstd 原文 + facts + FTS5")]
  F["ctm show / search"] -->|"原样取回"| E
  B -.->|"从不读写<br/>会话日志"| G["磁盘上的会话文件"]
```

```
agent ──请求──> ctm proxy (127.0.0.1) ──改写后的请求──> 上游 API
                      │
                      └──> 账本 ledger.sqlite（原文 + 哈希 + 关键词）
```

- 只看**工具结果**，用户消息和模型回复原样放过；
- 工具原文超预算就从**最老**的够格块开始搬，搬到剩预算为止；最近 6 条永远不动；
- 明显过程垃圾（进度条、空结果、光秃秃的 `ok`）直接删，不留墓碑；
- 搬走的地方留一行：

  ```
  [已归档] #12 bash — 关键：listening on 127.0.0.1:18787 / node v24.22.1 · sha256:3f9a2c1b
  ```

- 原文以 zstd 压缩进 `ledger.sqlite`，凭 id、sha256 或关键词取回。

## 参数（47 个会话、六个窗口档位测出来的）

| 参数 | 默认 | 意思 |
|---|---|---|
| `minBlockBytes` | 512 B | 单条比它还小的不搬（墓碑约 130 B，搬了亏） |
| `keepRatio` | 8% | 能拿到窗口时，工具原文最多留窗口的 8% |
| `minKeepBytes` | 8 KB | 小窗口的地板 |
| `maxKeepBytes` | 512 KB | 大窗口的天花板（约 17 万 token） |
| `keepBytes` | 256 KB | 拿不到窗口时的固定预算 |
| `preserveRecent` | 6 | 最近 N 条工具结果永远不动 |

实测（45 个会话、工具原文 18.34 MB）：这套参数把 **86%** 的工具原文搬出窗口，净省约 5.44M token；同一批会话里 billion-context 折叠省 12.57M token，两者合计 18.01M，占累计输入的 0.42%（忽略区间重叠）。

## 安装与使用

```bash
npm i -g context-tomb-stone

# 起代理（默认监听 127.0.0.1:18789）
ctm proxy --upstream https://api.deepseek.com

# 查账本
ctm list            # 最近搬走了哪些块
ctm show 12         # 取回 #12 的原文
ctm search 端口     # 按关键词找
ctm stats           # 总量
ctm where           # 数据在哪
```

然后把客户端的 baseURL 指到 `http://127.0.0.1:18789`（多数客户端认 `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` 这类环境变量，或设置里的自定义地址）。

数据默认在 `%LOCALAPPDATA%\context-tomb-stone\`（macOS/Linux `~/.local/state/context-tomb-stone/`），可用 `CTM_HOME` 改。

## 支持哪些请求体

代理认四种工具结果形状，换掉的是同一位置的文本：

| 形状 | 位置 |
|---|---|
| OpenAI chat | `messages[].content`（`role === "tool"`） |
| Anthropic | `messages[].content[]` 里 `type === "tool_result"` |
| OpenAI Responses | `input[]` 里 `type === "function_call_output"` |
| Gemini | `contents[].parts[].functionResponse.response.result` |

流式响应（SSE）原样透传。

## 覆盖哪些客户端

「能装」= 客户端允许把 baseURL 指到本机回环。本项目**只提供通用代理**，没有给每家写适配器：

| 客户端 | 怎么装 | 状态 |
|---|---|---|
| DSH / 任何能改 baseURL 的客户端 | 设 baseURL | 通用 |
| Claude Code | `ANTHROPIC_BASE_URL` | 通用 |
| Codex CLI | `OPENAI_BASE_URL` / config | 通用 |
| Gemini CLI、Qwen Code、iFlow、Kimi CLI / Kimi Code、CodeBuddy、WorkBuddy、Trae CLI、MiniMax Code (mcode)、Antigravity CLI、Hermes、pi、omp、crush、goose、opencode、aider | 设 baseURL 或代理环境变量 | 通用（各家变量名不同） |
| Cursor / Zed / amp | 没有一致的 baseURL 钩子，部分只能走全局代理 | 待验证 |

**不覆盖的：**

- **amp**：新版本机不存对话，全在服务端——没有可指的 baseURL；
- **Trae IDE**：会话库是 SQLCipher 加密的，兜底读不了（代理本身只要客户端能改地址就仍可用）；
- **jcode**：没有公开的 baseURL / 会话路径，未验证。

## 兜底：读原会话日志

账本 30 天后只留墓碑和哈希；那时要取回原文，就得读各家自己的会话日志。**这一步是只读的、默认关闭**——不显式打开，代理从不读任何会话日志。

已知落盘位置（Windows）：

| 客户端 | 路径 | 能读 |
|---|---|---|
| DSH | `~/.dsh/sessions/<转义>/session-<id>/session.v4.jsonl.zstd` | 能 |
| Claude Code | `~/.claude/projects/<转义>/<session>.jsonl` | 能 |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 能 |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` | 能 |
| Qwen Code | `~/.qwen/projects/<转义>/chats/*.jsonl` | 能 |
| Copilot CLI | `~/.copilot/session-state/<id>/` + `session-store.db` | 能 |
| opencode | `%LOCALAPPDATA%/opencode/opencode.db` | 能 |
| aider、crush、goose、pi、omp、Kimi、iFlow、ZCode、CodeBuddy、Trae CLI、MiniMax、Antigravity CLI、Hermes | 见调研笔记里的查证表 | 多数能 |
| Cursor | `~/.cursor/chats/<md5>/<chat>/store.db`（blob） | 要专门解 |
| Trae IDE | SQLCipher 加密库 | **读不了** |
| amp | 无本地文件 | **读不了** |
| jcode | 未查到 | **没查到** |

读不了的那几家，兜底会降级成「只证明」：墓碑和哈希还在，原文取不回。

## 边界

- **不写会话日志**：磁盘上一个字节都不改，只动这一轮发出去的请求体。
- **不改对话**：用户消息和模型回复原样保留，折叠交给 billion-context。
- **不自动读日志**：读盘只是本地自测工具，默认关。
- **不依赖折叠**：没有折叠插件也能单独用。

## 自测工具（不进包）

`tools/ctx-bench/` 里是定参数用的基准与扫描脚本。

## 许可

MIT
