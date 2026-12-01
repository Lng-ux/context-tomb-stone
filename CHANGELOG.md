# Changelog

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

- 不写会话日志、不改对话、不自动读日志、不依赖折叠。
- 兜底读原会话日志的位置表（26 家客户端）写在 README；amp / Trae IDE / jcode 若读不到，降级为「只证明」。

### 测试

`npm test` → 冒烟 16 项、四种请求体、端到端（假上游 + 真代理）、安装路径 4 项，全过。

### 已知限制

- 512 B 以下的碎片搬不动（墓碑比它本身大），这部分要靠折叠。
- Cursor / Zed / amp 等少数客户端只能改全局代理，尚未逐一验证。
