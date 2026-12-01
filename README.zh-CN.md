# context-tomb-stone

[English](README.md) | 中文

**给 AI 编程 agent 的人造元记忆。** 它把占地方的工具结果搬出上下文窗口，在原地留一行「墓碑」做索引，原文存进本地账本——需要时凭一行命令原样取回。

不碰对话，不写任何会话日志。就一趟本机回环代理。

<p>
  <img alt="Claude Code" src="https://img.shields.io/badge/Claude%20Code-supported-d97757?logo=claude&amp;logoColor=white">
  <img alt="Codex CLI" src="https://img.shields.io/badge/Codex%20CLI-supported-412991?logo=openai&amp;logoColor=white">
  <img alt="Gemini CLI" src="https://img.shields.io/badge/Gemini%20CLI-supported-4285F4?logo=googlegemini&amp;logoColor=white">
  <img alt="Qwen Code" src="https://img.shields.io/badge/Qwen%20Code-supported-615CED?logo=qwen&amp;logoColor=white">
  <img alt="opencode" src="https://img.shields.io/badge/opencode-supported-000000?logo=opencode&amp;logoColor=white">
  <img alt="DSH" src="https://img.shields.io/badge/DSH-supported-4B5563">
</p>

这六家是官方文档里有明确 baseURL 入口的。其余客户端只要能改 baseURL 也应该能用，见「能装在哪」。

## 问题

agent 跑长任务时，上下文窗口里塞得最多的往往不是对话，是工具结果：构建日志、测试输出、`ls`、`grep`、读文件。它们只用一次，之后每轮请求都要重发一遍。

折叠（billion-context 这类）解决「整段对话太老」，但它不区分内容——它按位置切，切到哪算哪。工具结果里那些**值钱的字**（端口、路径、版本号、报错行）经常跟着一起被压成一句概括，要用的时候只能重新跑一遍。

## 做法

三层：

```
上下文窗口        只留一行墓碑
   ↓
账本 sqlite       原文（zstd 压缩，超 256 KB 只存头尾各 8 KB）
   ↓
ctm prune         到期只留墓碑和哈希（查过的按 3 倍保留期留着）
```

**墓碑**是一行索引，带三样东西：原来是什么（工具 + 参数摘要）、值钱的是什么（从原文抄的关键行）、怎么找回（编号 + 短哈希）。例如：

```
[已归档] #12 bash — 关键：listening on 127.0.0.1:18787 / node v24.22.1 · sha256:3f9a2c1b
```

它写进请求里被搬走的位置，所以读到这里就知道「这一步干过什么、值钱的是哪几项」，不用回头翻原文。

## 架构

```mermaid
flowchart LR
  A["agent / CLI<br/>Claude Code、Codex、DSH…"] -->|"baseURL 指向 127.0.0.1"| B["ctm proxy"]
  B -->|"没超预算：原样放行"| C["上游 API"]
  B -->|"大块工具结果原地换掉"| D["墓碑一行"]
  D --> C
  B -->|"原文 + facts"| E[("ledger.sqlite")]
  F["ctm show / search"] -->|"原样取回"| E
  F -.->|"被清掉时：按 sha256 只读兜底"| G["本机会话日志<br/>从不修改"]
```

代理是唯一入口：它站在请求出口，看一遍 `messages`，把够格的工具结果换掉，再原样转发给上游。终端、桌面、IDE——只要客户端允许改 baseURL，就能用。

兜底那条线是**只读**的：账本里的原文被保留期清掉之后，`ctm show` 会按 sha256 去本机会话日志里找；找到就打印，**一个字节都不写日志文件**。

## 搬什么、不搬什么

- **只看工具结果**；用户消息和模型回复原样放过。
- 原文总量超过预算时，从**最老**的够格块开始搬，搬到剩预算为止；最近 6 条永远不动。
- 单条小于门槛（默认 512 B）不搬——墓碑约 130 B，搬小的纯亏。
- 明显过程垃圾（进度条、空结果、光秃秃的 `ok`）直接删，不留墓碑。
- 同字节的重复输出只存一份，账本里记引用。

## 参数（47 个会话、六个窗口档位实测）

| 参数 | 默认 | 意思 |
|---|---|---|
| `minBlockBytes` | 512 B | 单条小于它的不搬 |
| `keepRatio` | 8% | 能拿到窗口时，工具原文最多留窗口的 8% |
| `minKeepBytes` | 8 KB | 小窗口的地板 |
| `maxKeepBytes` | 512 KB | 大窗口的天花板（约 17 万 token） |
| `keepBytes` | 256 KB | 拿不到窗口时的固定预算 |
| `preserveRecent` | 6 | 最近 N 条工具结果永远不动 |

**实测**：45 个会话、工具原文 18.34 MB，这套参数把 **86%** 搬出窗口，净省约 5.44M token。同一批会话里 billion-context 折叠省 12.57M token；两者省的不是同一块（折叠压对话、本项目压工具结果），合计 18.01M，占累计输入的 0.42%。

## 安装

```bash
npm i -g context-tomb-stone
```

要求 Node `>=22.16.0`。

## 使用

```bash
# 1. 起代理（默认 127.0.0.1:18789）
ctm proxy --upstream https://api.deepseek.com

# 2. 把客户端的 baseURL 指过去
#    多数客户端认 OPENAI_BASE_URL / ANTHROPIC_BASE_URL，或设置里的自定义地址
```

然后照常用。想看看它干了什么：

```bash
ctm list            # 最近搬走了哪些块
ctm show 12         # 取回 #12 的原文
ctm search 端口     # 按关键词找
ctm stats           # 总量、压缩比
ctm where           # 数据在哪
```

数据默认在 `%LOCALAPPDATA%\context-tomb-stone\`（macOS/Linux `~/.local/state/context-tomb-stone/`），可用 `CTM_HOME` 改。

## 保留期（`ctm prune`）

账本不会无限长。规则：

| 距现在 | 查过没有 | 结果 |
|---|---|---|
| 7 天内 | 都算 | 原文全留 |
| 7–30 天 | 查过（`ctm show`） | 留 |
| 7–30 天 | 没查过 | 删原文，留墓碑 + 哈希 |
| 30 天后 | 查过 | 按 3 倍保留期继续留 |
| 30 天后 | 没查过 | 删原文，留墓碑 + 哈希 |

```bash
ctm prune                    # 按默认 7 / 30 / ×3 清一遍
ctm prune --vacuum           # 清完顺手压库
```

删了正文的条目进「只证明档」：`ctm show` 会告诉你「原文已被保留期清掉，只剩墓碑和 sha256:…」。**账本行和墓碑永远不删**，所以索引一直在。

超过 256 KB 的原文只存头 8 KB + 尾 8 KB（中段换成一行省略标记）——账本不替巨型日志兜底全文。

**兜底（只读）**：原文被保留期清掉之后，`ctm show` 会按账本里的 sha256 去**本机**会话日志里扫一遍，命中就打印出来，并标出来源文件。只读——打开、读完、关掉，不改日志一个字节；找不到才进「只证明档」。

## 支持的请求体形状

| 形状 | 工具结果在哪 |
|---|---|
| OpenAI chat completions | `messages[]` 里 `role === "tool"` 的 `content` |
| Anthropic messages | `messages[].content[]` 里 `type === "tool_result"` |
| OpenAI Responses | `input[]` 里 `type === "function_call_output"` |
| Gemini | `contents[].parts[].functionResponse.response.result` |

流式响应（SSE）原样透传，不改一个字。

## 能装在哪

本项目只提供**通用代理**：客户端能改 baseURL，就能用，不需要逐家适配。

| 客户端 | 怎么指过去 | 状态 |
|---|---|---|
| DSH | 设置里的 baseURL | 已自测 |
| Claude Code | `ANTHROPIC_BASE_URL` | 文档有入口 |
| Codex CLI | `OPENAI_BASE_URL` / `model_providers` 配置 | 文档有入口 |
| Gemini CLI | `GOOGLE_GEMINI_BASE_URL` | 文档有入口 |
| Qwen Code | `OPENAI_BASE_URL` | 文档有入口 |
| opencode | 配置里 provider 的 `baseURL` | 文档有入口 |
| aider、goose、crush、pi、omp、iFlow、Kimi CLI / Kimi Code、CodeBuddy、WorkBuddy、Trae CLI、MiniMax Code、Antigravity CLI、Hermes | 各家环境变量或设置项，名字不同 | 通用路径，未逐家实测 |
| Cursor、Zed、amp、Trae IDE | 没有稳定的 baseURL 钩子 | 暂不支持 |

## 账号登录态能用吗？

**不能。不是没适配，是够不着。** 墓碑要起作用，前提是请求先经过本机——而这两形态差在「请求能不能改道」：

| 形态 | 请求能不能改道 | 墓碑 |
|---|---|---|
| 用自己的 API key | 客户端配置里有 baseURL 这一栏 | ✅ 可用 |
| 账号登录 / 订阅登录 | 聊天地址写死在实现里，配置里没有这一栏 | ❌ 请求不经过本机，改不到 |

别用「全局默认地址」这类环境变量硬指过去：它会把登录、续期、账号查询的请求一起拐进代理，客户端直接登不上。我们踩过这个坑，写在这里，省得别人再踩。

还有一句实话：本机的**会话日志兜底只负责「取回原文」**——原文已经被换成墓碑时才有意义。它不减少任何已经发出去的 token，别把兜底当成「账号态也能省」。

## 边界

- **不写任何会话日志**：磁盘上一个字节都不改，只动这一轮发出去的请求体。
- **不改对话**：用户消息和模型回复原样保留；折叠交给 billion-context，两者可并存、可单用。
- **不依赖折叠**：没装折叠插件也能单独跑。
- **不联网**：账本在本机，代理只转发到你自己填的上游。

## 已知限制

- 512 B 以下的碎片搬不动——墓碑比它还大；这部分只能靠折叠。
- 窗口大小拿不到时会退回固定 256 KB。
- 各客户端「能不能装」目前只验了通用路径，没逐家跑虚拟环境。

## 许可

MIT © 2026 [Lng-ux](https://github.com/Lng-ux)。完整协议见 [LICENSE](LICENSE)。

---

## 在 DSH 里用

同一个包也是 DSH 的 bundle。装上并启用 `context-tomb-stone` 之后，DSH 里多三个工具：

- `ctm_status` —— 代理在不在跑、端口/上游、账本里搬了多少块
- `ctm_start` —— 在 DSH 里起代理（传入上游地址，例如 https://api.deepseek.com）
- `ctm_stop` —— 停代理，账本不动

不自动启动：上游是你自己的，不该替你猜。CLI 和 DSH 插件共用同一份 `lib/`、同一个账本。
