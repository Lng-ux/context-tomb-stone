# Changelog

## 0.1.2 — 2026-12-01

纯补文档与打包，不改行为。

- 补上 `LICENSE`（完整 MIT 条文，`Copyright (c) 2026 Lng-ux`），并加进 `files`。
- `package.json` 补 `author`（`Lng-ux <300915483+Lng-ux@users.noreply.github.com>`）。
- 两份 README 的许可段改成「MIT © 2026 Lng-ux，见 LICENSE」。
- `lib/retention.mjs` 去掉没用的 `DatabaseSync` import。

## 0.1.1 — 2026-12-01

把方案里写了、0.1.0 还没做的几件事补齐。

### 新增

- **保留期清理**：`ctm prune [--full-days 7] [--keep-days 30] [--pin-factor 3] [--vacuum]`。7 天内全留；7–30 天只留查过的；30 天后只墓碑 + 哈希；查过的按 3 倍保留期继续留。删的是 `blobs` 里的字节，账本行和墓碑永远不动。
- **只证明档**：被清掉的条目 `state = pruned`；`ctm show` 会先说「原文已被保留期清掉，只剩墓碑和 sha256:…」。
- **只读会话日志兜底**：账本原文被清掉后，`ctm show` 按 sha256 去本机会话日志里找同一份原文，命中就打印并标出来源文件；日志只打开读取，一个字节都不改（`lib/logs.mjs`）。
- **头尾保留**：超过 256 KB 的原文只存前 8 KB + 后 8 KB + 一行「中间省略 N 字节」，不再整份塞进账本。
- **记录查阅**：`ctm show` 会写 `last_read`，保留期按「查过没有」决定去留。
- `ctm stats` 增加「只证明档 / 头尾档」两行。

### 测试

- 新增 `test/retention.mjs` 12/12：头尾切片、五种时间组合的去留、被清条目只证明、重复清理无副作用。
- 新增 `test/logs.mjs` 8/8：DSH 与 Claude 两种日志形状、sha256 命中、未命中、只读不改文件大小。
- 全量：smoke 16/16、rewrite 四种形状、e2e、paths 4/4、retention 12/12、logs 8/8。

### 文档

- 中英 README 补「保留期」一节、新的三层图，以及「只读兜底」那条虚线；CLI help 不再提包内没有的东西。

## 0.1.0 — 2026-12-01

第一个版本。请求侧代理 + 本地账本，只动工具结果。

### 新增

- **`ctm proxy`**：本地回环代理，把请求体里的工具结果按预算换成墓碑，原文以 zstd 存进本地账本；响应流式透传。
- **四种请求体形状**：OpenAI chat（`messages[].role === "tool"`）、Anthropic（`content[]` 里 `type === "tool_result"`）、OpenAI Responses（`input[]` 里 `type === "function_call_output"`）、Gemini（`parts[].functionResponse.response.result`）。
- **账本**：`ledger.sqlite`（三表 `sessions` / `blobs` / `ledger` + FTS5 trigram 中文搜索）；`ctm list / show / search / stats / where`。
- **墓碑**：原地一行 `[已归档] #12 bash — 关键：listening on 127.0.0.1:18787 · sha256:3f9a2c1b`；facts 按优先级抽（错误 > 端口 > 路径+数字 > 版本号）。
- **参数**（45 个会话、六个窗口档位扫出来的）：单块门槛 **512 B**、窗口占比 **8%**、地板 **8 KB**、上限 **512 KB**、最近 6 条不动、拿不到窗口时固定 256 KB。
- **去重**：字节完全相同的工具结果只存一份（`refcount`）。
- **垃圾**：进度条/空结果/`ok` 这类直接清掉，不留墓碑。

### 实测

- 45 个会话、工具结果原文 18.34 MB：搬走 **86%**，净省约 **5.44M token**。
- 同一批会话里 billion-context 折叠省 **12.57M** token；两者合计 18.01M（占累计输入 0.42%，忽略区间重叠）。

### 边界

- 不写会话日志、不改对话、不依赖折叠；读会话日志只发生在取回原文时，且只读。

### 测试

`npm test` → 冒烟 16 项、四种请求体、端到端（假上游 + 真代理）、安装路径 4 项，全过。

### 已知限制

- 512 B 以下的碎片搬不动（墓碑比它本身大），这部分要靠折叠。
- Cursor / Zed / amp 等少数客户端只能改全局代理，尚未逐一验证。
