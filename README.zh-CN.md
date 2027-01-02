<h1 align="center">上下文墓碑 · context-tomb-stone</h1>

<p align="center"><a href="./README.md">English</a> | <a href="./README.zh-CN.md">中文</a></p>

<p align="center">
<a href="https://claude.com/product/claude-code" title="Claude Code"><img src="https://cdn.simpleicons.org/claude/D97757" height="28" alt="Claude Code"></a>&nbsp;
<a href="https://github.com/openai/codex" title="Codex CLI"><picture><source media="(prefers-color-scheme: dark)" srcset="https://api.iconify.design/simple-icons/openai.svg?color=white"><img src="https://cdn.jsdelivr.net/npm/@lobehub/icons-static-svg@latest/icons/openai.svg" height="28" alt="Codex CLI"></picture></a>&nbsp;
<a href="https://github.com/google-gemini/gemini-cli" title="Gemini CLI"><img src="https://cdn.simpleicons.org/googlegemini/8E75B2" height="28" alt="Gemini CLI"></a>&nbsp;
<a href="https://github.com/QwenLM/qwen-code" title="Qwen Code"><img src="https://cdn.simpleicons.org/qwen/6950EF" height="28" alt="Qwen Code"></a>&nbsp;
<a href="https://opencode.ai" title="opencode"><picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.simpleicons.org/opencode/FFFFFF"><img src="https://cdn.simpleicons.org/opencode/000000" height="28" alt="opencode"></picture></a>&nbsp;
<a href="https://www.deepseek.com" title="DeepSeek Harness"><img src="https://cdn.simpleicons.org/deepseek/5786FE" height="28" alt="DeepSeek Harness"></a>&nbsp;
</p>

**人造元记忆。** 把上下文窗口里那些大块的、已经用过的工具结果搬出窗口，在原地留一行带元信息的墓碑；原文进本地账本，随时原样取回。不压扁、不摘要、不丢信息——**逐字节无损**，只是不在每一轮里重复付钱。

> **主路**：DeepSeek Harness 上，`tools/post-execute` 在工具结果刚执行完时当场自动换墓碑（≥4 KB 的成功结果）；`ctm_compact` 和 `agent/pre-step` 的提醒是兜底，不是主路。Claude Code 走原生钩子，其余 harness 走代理层。

```bash
npm i -g context-tomb-stone
ctm proxy            # 起一个本地代理，基址 http://127.0.0.1:18789
```

---

## 目录

- [一分钟上手](#一分钟上手)
- [它解决什么问题](#它解决什么问题)
- [工作原理](#工作原理)
- [核心机制](#核心机制)
- [接入方式](#接入方式)
- [配置](#配置)
- [CLI 命令](#cli-命令)
- [DSH 插件工具](#dsh-插件工具)
- [测试与实测](#测试与实测)
- [边界与已知限制](#边界与已知限制)
- [故障排查](#故障排查)
- [许可](#许可)

---

## 一分钟上手

| 你在用什么 | 一行命令 / 接入方式 |
| --- | --- |
| DeepSeek Harness | `npm i -g context-tomb-stone`，装好后插件自动挂 `tools/post-execute`；手动兜底用 `ctm_compact`，取回用 `ctm_show` |
| Claude Code | 在 `settings.json` 里加 `ctm hook claude`（见[原生钩子](#2-原生钩子claude-code)） |
| Codex、Gemini CLI、Qwen Code | 走代理层：把 `baseURL` 指到 `http://127.0.0.1:18789/ctm/https://<上游>` |
| 能填 `baseURL` 的客户端 | 同上；key 留在客户端自己的配置里，ctm 原样透传 |
| 登录态客户端（Claude Code 等） | `ctm run -- claude`（起完自动清理，只给这条命令设代理变量） |
| 只能设系统代理的 | `HTTP(S)_PROXY=http://127.0.0.1:18789`（MITM 默认开，只解常用 API 域名） |

需要 **Node 22.16 或更新**（`package.json` 声明 `engines.node >= 22.16.0`；账本用 Node 自带的 `node:sqlite`）。DSH 插件要求 `dsh >= 0.2.1-rc.3`。

**先分清两种认证形态，再接：**

- **key 在客户端配置里**：客户端用什么头由它自己决定（`Authorization: Bearer …`、`x-api-key: …`、`api-key: …`、`?key=…`）。ctm 不读、不存、不改写，头原样透传；填上游真能认的 key 即可。
- **登录态（订阅 / OAuth）**：没有 key 可填，端点也写死在客户端里，换 `baseURL` 够不着——用 `ctm run -- <客户端>` 或系统代理。根证书只解决「信不信得过本地代理」，跟登录本身无关。

> 这两种混了，是 401 被怪到代理头上的常见原因：key 形态看「/ctm/ 前缀」，登录态看「启动器 / 系统代理」。

---

## 它解决什么问题

一次长任务里，真正占 token 的不是对话，是工具结果：`ls`、`grep`、读文件、构建日志、测试输出。它们在回来的那一轮有用，之后就只是一直躺在上下文里，每一轮都要重新付一遍输入费。

**本机数据（2026-12-30 扫描）：**

| 指标 | 数值 |
| --- | --- |
| 本机 DSH 会话 | 47 个 |
| 消息文本总量 | 114.6 MB |
| 其中工具结果 | 41.1 MB / 35,859 条（**35.9%**） |
| 账本条目 / 会话 | 9,161 条 / 14 个会话 |
| 账本原文 | 19.98 MB → 压缩后 **9.42 MB** |

> 工具结果越多、越重复，墓碑的收益越明显。上面的 35.9% 是「消息文本里工具结果占比」，不是省下的 token 比例；实际省多少取决于每轮请求是否还带着这些原文。

---

## 工作原理

```
DSH:    工具结果 → tools/post-execute 当场换墓碑 → 写进会话表面 → 下一轮请求
Claude: 工具结果 → PostToolUse 钩子换墓碑 → 下一轮请求
代理:   客户端请求 → 改写请求体里的工具结果 → 上游 API
```

墓碑不是「省略号」：它带着**当轮真正有用的那一行**（端口、错误码、版本号、文件路径），模型据此决定要不要取回。

**三条不变量：**

1. **只碰工具结果**。用户消息、模型回复、认证头、系统提示原样不动。
2. **账本无损**。原文 zstd 压缩存盘，`ctm show` / `ctm_show` 逐字节还原；超过 256 KB 另有全文存档。
3. **不直接改客户端日志文件**。代理层只改请求体；DSH 当场墓碑通过官方钩子改会话表面（工具结果），不手改磁盘上的日志文件。

在 DSH 里，默认路径是 `tools/post-execute` 当场墓碑；`ctm_compact` 是手动/兜底路径。代理层仍然只改请求体，客户端历史里的原文不动。

**三层别混：**

| 层 | 入口 | 改什么 | 需要证书？ |
| --- | --- | --- | --- |
| 会话层 | DSH 插件 / Claude 钩子 | 会话表面 / 工具回包 | 否 |
| 转发层 | `baseURL` / `/ctm/` 前缀 | 发出去的请求体 | 否 |
| MITM 层 | 系统代理 / `ctm run` | 解开白名单域名 TLS 后改请求体 | 是（只让客户端信任本地代理） |

---

## 核心机制

### 1. 什么时候搬

| 入口 | 谁触发 | 说明 |
| --- | --- | --- |
| **DSH 当场墓碑（主路）** | `tools/post-execute` | 工具结果刚执行完、落盘前就换；≥4 KB 的成功结果；报错、PTC 子调用、回取调用不碰；不等折叠闸 |
| DSH 兜底提醒 | `agent/pre-step` 观察者 | 主路没覆盖或需要手动整理时用；攒够增长、过冷却和折叠闸后只提醒，不动内容 |
| `ctm_compact` | 手动调用 / 提醒之后 | 会话层搬运；受折叠闸约束；按预算和回本步数挑块 |
| Claude 原生钩子 | `PostToolUse` | Claude Code 当场换工具回包；其他 harness 不推荐配原生钩子 |
| 代理 / 启动器 | 请求到达时 | 每个请求到门口时按预算改写；`--fold-aware` 时搭 bili 折叠便车 |

**当场墓碑不经过折叠闸**：它在工具结果产生的那一刻就换，省的是后续每一轮。折叠闸只作用于 `ctm_compact` 和兜底提醒，避免手动搬家重复付折叠已经付过的缓存。

### 2. 搬多少

预算按会话算，不是按块算：

```
keep = clamp(窗口 × 8%, 8 KB, 512 KB)        # 拿不到窗口时退回固定 256 KB
```

- **只看最近一段**（`maxAfterBytes`，默认 1 MB）：断点代价（after，即该块之后要重付的全部内容）超过这个数的块不参与——断点太靠上，重付的远大于净赚；
- **成本口径回本步数**（`paybackSteps`，默认 8）：

  ```
  回本步数 = (断点后重写 + 卡片成本) / (净收益 × 缓存命中价比例)
  ```

  `cacheHitRatio` 默认 0.1，`cardBytes` 默认 768（按 42 张实测卡平均约 651 字符校准，再留出 UTF-8 字节与头部开销）；命中价越便宜越难回本（如 DeepSeek 官方命中价约为全价 2%，可配成 0.02）；显式 `keepBytes` 不受这条约束；
- **一次搬完**：没有 64 KB 单次上限；一次调用把挑中的块全部搬完（最近 6 条除外）。断点只重算一次，分批反而会从更早的位置重复付缓存；
- **挑可回本的子集**：不会因为整组回不了本就全部清零；枚举最早断点，按字节升序/降序都试一遍前缀，优先够 `need` 且超出最少、回本步数合格的组合；
- **最近 6 条永远不动**——正在用的就是它们；
- **单块 < 512 字节不搬**（墓碑比它本身还大，亏）；
- **没有垃圾块特例**：明显的进度条、空结果、一次性试跑（`ok`、`done`、纯进度行）也只是普通块，同样走预算和回本步数门槛；挑中后统一换墓碑进账本，之后按账本的保留期规则滚动清理。

`ctm_compact` 的 `minChars`（默认 512，按 UTF-8 字节）、`preserveRecent`（默认 6）、`keepBytes`（不给就按窗口算）可调；`force: true` 可越过折叠闸和回本门槛。`moved=0` 时会按原因回复：预算内、回不了本或没有候选。

### 3. 留什么

原地留一行墓碑，里面有五样东西：

```
[已归档] #12  bash · 4.2 KB · sha256:3f9a2c1b
关键: listening on 127.0.0.1:18789 · node v24.22.1
取回: ctm_show 12
```

1. 工具名 + 账本编号；2. 原文大小；3. 内容哈希（前 12 位）；4. 从原文里**抄**出来的关键行（错误、端口、路径、版本号——不做概括）；5. 取回命令。DSH 里是 `ctm_show` 工具，CLI 里是 `ctm show <id>`，并附 `node <ctm.mjs 绝对路径> show <id>` 兜底。

关键行由 **Salience** 提取器挑选（详见[核心机制 9](#9-dsh-插件当场墓碑主路与兜底)）：纯算法、零模型调用，综合动作/结果/必要性/风险信号、真实报错与根因链、测试断言、query 相关性、标识符稀有度、结构与位置，再做相似度扩散与 MMR 去冗余。包装器模板行（`[cwd: …]`、`[exit code: 0]`、`[Notice: …]`、`=== FILE` 外框）不抄；源码里的 `catch (error)`、`log("…failed")` 不冒充运行时报错。近重复只留一条，过长按边界截断，不让半截 key、路径或数字冒充原值。

### 4. 账本里到底存了什么

账本是 SQLite（WAL 模式），两张表分工：

| 表 | 存什么 |
| --- | --- |
| `ledger` | 一行对应一个被搬走的块：时间、会话、工具、原因、墓碑文本、快照、`blob_hash`、`state`（`kept` / `pruned`） |
| `blobs` | 按**内容哈希**去重的原文：`bytes`（zstd 压缩后的二进制）、`raw_size`（压缩前字节数）、`codec`、引用计数 |

- 原文用 **zstd** 存（`node:zlib` 的 `zstdCompressSync`），典型文本压到 1/3–1/5；
- 相同内容只存一份（哈希去重），搬十遍也只占一份空间；
- **单块 > 256 KB**：`blobs` 里存头尾各 8 KB（`codec = headtail`）作为账本副本，同时把完整原文写进 `<state>/archive/<hash>.zst`（zstd）；`ctm show` / `ctm_show` 优先从全文存档取回完整内容，存档缺失时才退回日志兜底。到期 prune 删 blob 时会同步清理对应存档文件。

**「账本」就是那一个 SQLite 文件，不是另外一个库。** 旁边的 `-wal` / `-shm` 是 WAL 的附属文件，属同一份库。

### 5. 怎么取回来、怎么查找

```
ctm list                 最近搬走的块（编号、工具、原因、快照、state）
ctm show 12              按编号取回原文（zstd 解压，原样输出；--offset/--limit 分段）
ctm show --seq 6789      按会话事件 seq 定位回读（--session 限定会话）
ctm search 端口          按关键词找（trigram + 词干双路 FTS5，中英文都能搜）
```

- `ctm show` / DSH 的 `ctm_show` 取回时会刷新 `last_read`，**影响保留期**；DSH 的 `ctm_show` 只改账本，不改会话历史，被清理过的行找回来后恢复 `kept`；
- 搜索走 SQLite FTS5 的 **trigram** 分词，索引墓碑文本和快照两列；旧版 SQLite 没有 FTS5 时自动退回 `LIKE` 匹配；1–2 字中文词会用字面匹配补齐；
- 取回是只读的：不改账本里的原文，只更新「最近查过」的时间戳；要喂给模型就追加到对话末尾，别塞回历史中段。

### 6. 7 天 / 30 天的清理

`ctm prune` 按年龄和「有没有人查过」两级处理：

| 龄期 | 原文 | 墓碑 / 哈希 |
| --- | --- | --- |
| ≤ 7 天 | 全量保留 | 保留 |
| 7–30 天 | **查过的留，没查过的删** | 保留 |
| > 30 天 | 默认删；查过的按 `--pin-factor`（默认 3 倍）延长 | 保留 |

删的是 `blobs.bytes` 那一段字节，`ledger` 行、墓碑文本、`sha256` **永久保留**，`state` 标成 `pruned`；`--vacuum` 会顺手把 SQLite 文件收缩一下。

- **年龄从每行的入库时间 `l.at` 起算**——新行不会被共享老 blob 的 `first_seen` 拖死；共享同一原文的行，只要有一行够新或查过，blob 就保留；
- **「查过没有」看 `ledger.last_read`**——`ctm show` / `ctm_show` 成功取回一次就刷新它；
- **去重是共享的**——相同内容只存一份，可能被多行 ledger 引用；清理删的是这一份字节，引用它的行会一起变成「只证明档」，但只要其中任何一行被查过，就按「查过」算；
- **清理之后**：`ctm list` 照样能看到「这里曾有 4.2 KB 的 bash 输出、哈希是多少」，`ctm search` 照样能搜到墓碑里的关键词，只是 `ctm show` 要走全文存档或日志兜底，兜不到就只剩墓碑。

### 7. 原文被清掉之后：全文存档与会话日志兜底

- 超过 256 KB 的块在写入时就额外落盘 `<state>/archive/<hash>.zst`，`ctm show` / `ctm_show` 优先读它；
- 如果存档也没有：拿该行的 `sha256`，扫描客户端自己的会话日志（Claude Code、Codex、Gemini、Qwen 等 20+ 家），逐行 JSON 解析、抽出所有文本字段、逐个算哈希比对；命中就**只读**返回，并标注来源文件；不写日志、不改日志、也不把原文塞回账本；
- 覆盖不到的情况会明说：日志被删、日志加密（如 Trae IDE 的 SQLCipher）、或只存在服务端（如 amp）。

### 8. 和 billion-context 并行

**两套东西处理的对象不一样，所以能并排跑：**

- billion-context（折叠）处理**对话**：用户消息、模型回复、整段历史，做法是有损摘要；
- 上下文墓碑只处理**工具结果**：`ls`、`grep`、读文件、构建日志，做法是把原文搬走、原地留索引，**不摘要**。

两者叠加时顺序是定死的：**先墓碑，后折叠**。墓碑无损，先把工具原文挪出去，折叠要压的东西自然就少了；反过来先折叠，工具结果已经被摘要压扁，墓碑再搬也搬不回原文了。

**代理怎么自动接上：**

`ctm proxy` 启动时探测本机 `127.0.0.1:18787`：

- 探测到 billion-context 在跑 → 自动把上游设成 `http://127.0.0.1:18787/bili/https://api.deepseek.com`，链路变成 `客户端 → ctm:18789 → bili:18787 → 上游 API`；
- 没探测到 → 直连上游，只做墓碑；
- `--no-chain` 关掉自动串联，`--bili-port` 换端口，健康检查 `curl http://127.0.0.1:18789/` 能看到当前上游。

**和 DSH 插件层的关系：** 两者是同一套判定逻辑的不同入口，选一个就够——

| 层 | 入口 | 搬的时机 | 走网络吗 |
| --- | --- | --- | --- |
| DSH 插件层（首选） | `tools/post-execute` 当场墓碑；`ctm_compact` 兜底 | 工具结果刚执行完 / 手动调用 | 不走，连进程都不出 |
| 代理层（兜底） | `ctm proxy` | 请求到达时改请求体里的工具结果 | 走本机回环 |

**和 billion-context 的对照：**

| 维度 | billion-context（折叠） | context-tomb-stone（墓碑） |
| --- | --- | --- |
| 处理对象 | 对话：用户消息、模型回复、整段历史 | 只有工具结果 |
| 操作 | 有损摘要，需要模型写概括 | 原文搬走 + 原地墓碑，**不摘要** |
| 落点 | 拼请求那一刻改写视图 | DSH 改会话表面 / 代理改请求体 |
| 取回 | 摘要不可逆 | `ctm_show` / `ctm show` 原样取回 |
| 缓存代价 | 改中段，要重算 | 换块也断一次缓存；DSH 当场墓碑不等折叠，手动兜底可搭 bili 折叠便车 |
| 额外开销 | 摘要调用要花 token | 零模型调用、零 token |
| 叠加 | 后压 | 先搬；两者同用 |

### 9. DSH 插件：当场墓碑（主路）与兜底

**主路是当场换墓碑（auto-tomb）**：DSH 插件挂 `tools/post-execute` 钩子，工具结果刚执行完、还没进下一轮请求，就把 ≥ 4096 字节的成功结果立刻换成墓碑并写入账本——零模型决策、不漏搬，换的是刚产生的新结果，不动历史。

- 不碰：报错结果、`block` 或只带 `value`（不带 `content`）的决定、回取类 `ctm*` 工具（`ctm_show`/`ctm`/`ctm_*_show`，`ctm_compact` 不在此列）与 `ctm show` 命令、`ctm show` 输出、已经是墓碑的结果。
- **读取长文当场通读、短杂当场搬**：`web_fetch`/`read` 等工具若返回连续可读长文（散文判别），当场留给模型直接读，由兜底机制稍后在保留区外收走；若返回报错、文件列表或代码配置则照旧当场搬。所有接入方式（DSH 当场、DSH 会话兜底、原生钩子、代理层）生成的墓碑首行与元信息卡格式一致，均带完整取回指引；卡片关键信息按效用打分（报错/结论/测试统计/端口/路径/本次查询命中词优先，同模板刷屏降权 + MMR 去重 + 符号与截断边界保护）。
- 关掉：`CTM_AUTO=0`；阈值：`CTM_AUTO_MIN_BYTES`（字节，默认 4096，当场阈值不变、首轮即墓碑，不动会话缓存前缀）。
- **报错不碰**：`ops_bash` 非零退出（末尾独立行 `[exit code: N]` / `timed out` / `killed by signal`）以及含明确失败标记的结果不搬。PTC（`run_code`）内层工具结果与普通结果同规则。
- **墓碑卡自带元信息，读取工具按内容分工**：墓碑卡上带「关键摘要、关键事实、出错行/退出码、采样、文件/路径线索、行数/字节、sha256」，代码、配置、diff、结构体这类结果当场搬走后，模型看卡片就够判断、不必回取——所以 `read`/`ops_inspect_local_file` 读代码照常当场搬。只有当结果本身属于**连续散文/长说明**（100% 需要逐句通读，`isFullReadProse` 判定）且来自纯读工具（`read`、`read_file`、`readfile`、`ops_inspect_local_file`、`read_text_file`、`web_fetch`、`webfetch`、`fetch`、`mcp__fetch__fetch`、`web_search`、`bili_subtitle` 或 `CTM_AUTO_READ_TOOLS` 自定义名单）时，不当场抽走、留给会话层兜底 `ctm_compact` 在保留区/折叠便车下收走，模型该读的第一眼原文完整读到。纯读工具里非散文的列表/单行结果照常当场搬；命令行里用 `cat` 读文件、或用 `curl`/`wget` 抓到长网页正文时（`CTM_AUTO_WEB_DEFER` 默认开启），同样按散文判别留给兜底，不当场抽成墓碑。
- **墓碑关键信息抽取（Salience 多信号融合，纯算法不调模型）**：墓碑上的「关键事实」不是简单按行号截断或看关键词，而是参考前沿论文（CICL 上下文信息覆盖、MMR 最大边际相关性去冗余、Aider Repo Map 的 PageRank 标识符重要性、DI γ-covering 信息覆盖与 Squeez 的面向动作信号保留）实现的六层提取：① 先做「完整读取意图」判别，连续长散文/网页正文不当场抽（防读到半截还占缓存）；② 行级多信号打分——真实报错与堆栈（严格区分 `assert()`/`console.error()` 源码误抄与运行时报错）、Python `__cause__` 链与 Java `Caused by` 根因链最底层、测试失败断言与期望/实际对、非零退出码、命令输出中的关键数值/退出状态、query 命中的高价值位置；③ 标识符频次与稀有度加权（IDF 式稀有标识符、用户 query 中提到的函数/文件/标识符个性化加权，类似 PageRank 的 personalization 向量）；④ 位置与结构先验（文件首尾权重、diff 关键 `+` 行与文件名、配置表核心参数行、函数体核心 `return`/`await` 语句而非只留函数签名）；⑤ 余弦相似度 PageRank 扩散 + MMR 多样性去冗余（同模板刷屏行最多留代表、相似事实只留一条，避免 8 个槽位被同一行模式占满）；⑥ 面向回本预算装箱，优先塞进高优先级硬事实，不硬切半截报错；网页侧边栏/页脚链接样板会被过滤（避免标题摘要被导航链接挤掉），不同模块的独立失败动作（如 store-failed / compact-failed）不会被相似度覆盖吞并成一条。
- **卡片预算、成本口径与按查询装箱**：元信息载荷预算 680 字符（含正面回执），回本模型按每张卡 768 字节估算（42 张实测卡平均约 651 字符、150 节点留出集约 753 字符，旧值 320 约低估一半）。槽位优先级按工具画像调整——`code` 先保符号、`diff` 先保文件/位置/改动、`search` 先保命中、`diagnostic` 先保结果；硬事实（断言 expected/actual、非零退出码、测试统计、错误码）给更大截断上限，负结果（`0 matches`、`no tests`、`nothing to commit`、`working tree clean`）显式留 `结果:` 锚点。工具调用参数里的查询词会经 `writeLedger`/`tombstoneFor` 传到 fact 与 diff 排序；`覆盖:` 回执只列实际装下的槽位，可用 `cardReceipt:false` 或 `CTM_CARD_RECEIPT=0` 关闭。完整源码 / 完整 git diff **默认不当场搬**（`CTM_DEFER_FULL_SOURCE` / `CTM_DEFER_FULL_DIFF` 默认开，设 `=0` 可各自关回当场搬），先让模型读完整原文，退出保留区后仍由会话层兜底收成墓碑。
- **任务意图与证据契约**：`extractTaskIntent(taskText, toolInput)` 从当前用户请求和工具调用里推出任务类型（`git_diff`、`git_log`、`test`、`log`、`config`、`code_search`、`code_read`、`code_edit`、`ops`、`generic`）、工具画像与查询词，零模型调用。`buildCardMeta` 再按画像套证据契约——`code` 要 `文件`/`符号`，`diff` 要 `文件`/`位置`/`改动`，`search` 要 `命中`，`diagnostic` 要 `结果`，`tabular` 要 `文件`——缺的槽位只追加 `缺槽:`，不伪造。`fileHint` 计入文件槽，画像专属槽位权重决定预算内哪些事实留下。
- **读取豁免开关**：`CTM_AUTO_READ_EXEMPT` 默认按内容判（长文散文才留兜底）；设 `all` 则名单内读文件工具一律不当场搬；设 `0` 则不做读取豁免。名单用 `CTM_AUTO_READ_TOOLS`（逗号分隔工具名）自定义。
- **防二次包与重复原文**：回取原文的结果直接放行给模型读——① `ctm*` 工具或命令里调 `ctm show` ② 输出本身是 `ctm show` 的固定抬头格式。同会话重读同一段原文复用**同一张墓碑编号**（不重复占上下文、不新建账本行）；跨会话或已被代理层入账过的文本第一次在本会话出现照样正常搬。
- **取回原文**：上下文里每张墓碑都带编号和取回提示，直接调用内置取回工具 **`ctm_show`**（传 `id` 和可选 `offset`/`limit`）即可取回，也可以用 shell 跑 `ctm show <id>`（若 PATH 里没有全局 `ctm` 命令就用 `ctm_show` 工具最稳）。`ctm_show` 不改会话历史，只在账本记下这次取回（`last_read`）；超过 256 KB 的大结果有全文存档，中段也能完整取回；7 天内到期前都会保留原文，到期清理只删字节留哈希和墓碑。

**提醒和 `ctm_compact` 降为兜底**：当场墓碑之后剩下的、或手动需要按预算/折叠边界整理时再用。提醒本身不替你搬，只提醒你手动搬：DSH 插件在 `agent/pre-step` 挂一个观察者，每步算两件事：这个会话里工具结果的**总量**，和上次提醒之后**真正新攒下多少**（累计值；总量变少——比如做过一次压缩——就清零重算）。下面三条都满足才开口：

1. **增长**：上次提醒之后新攒下的工具原文 ≥ 60 KB（固定步长，不随窗口大小漂）；
2. **冷却**：距上次提醒 ≥ 20 个模型步，**且** ≥ 10 分钟（按会话分别计数）；
3. **还有东西可搬**：可搬字节 > 0（和搬运同一把尺：效率序挑、够 need、整组回本才算）。

一个例外：工具原文已经占满上下文窗口的 **60% 以上**、且可搬还 ≥ 64 KB 时，不管增长够不够都会开口（真快满了，等不起下一档）。

开口前还要过一道**墓碑闸**：提醒和 `ctm_compact` 共用同一份 bili 会话状态与闸，提醒只问路（`peek`，不记账），真开口了才记下这次折叠；闸不放行时闭嘴，免得喊了也搬不动（真快满的强制通道除外）。有 bili 时闸认 `foldCount` 涨过（折叠之后刷新一次机会）才搭便车；没 bili 时闸直接放行、提醒按自己的增长步长驱动。

开口时它只在**这一轮消息的尾巴**加一行 `<system-reminder>`；历史里已有的旧提醒原样保留、不删不改（删改历史中间的消息会断缓存前缀），只往新消息末尾追加这一行。**搬不搬、搬多少，仍然由模型按 `ctm_compact` 决定**——提醒本身不动任何工具结果。真快满的强制提醒可以越闸喊，但真搬默认还得过折叠闸：只有「强制提醒 + 闸没放行」时文案才写明要传 `force: true`；闸放行时照常说 `ctm_compact`。

- 关掉：`CTM_REMIND=0`
- 增长步长：`CTM_REMIND_GROWTH_BYTES`（字节；旧名 `CTM_REMIND_MIN_BYTES` 仍可用）
- 冷却：`CTM_REMIND_COOLDOWN`（模型步）和 `CTM_REMIND_COOLDOWN_MS`（毫秒）
- 强制阈值：`CTM_REMIND_FORCE_PCT`（0–1，默认 0.6）
- 日志：`%LOCALAPPDATA%\context-tomb-stone\ctm-inprocess.log` 里的 `reminder · step=… · grown=…B · movable=…B · total=…B · window=… · pct=…`

### 10. 折叠感知模式（DSH 插件层默认开；代理层要 `--fold-aware`）

每搬一块新的墓碑，都要从那一块起多付一次前缀缓存。billion-context 也在付这笔税，但它是小步走的：它的折叠由「上次折叠以来新增了多少 token」触发，重付被摊平了。

折叠感知模式不预测折叠，而是看事实：问本机 billion-context 当前会话的 `foldCount`，只要它涨了，就刷新一次搬运机会。提前猜比等更糟——猜早了自己另开一道断点，折叠的便车没搭上，钱白花了；所以闸看的是事实，不是估出来的阈值。已经在账本里的墓碑每轮照旧重贴（退回原文反而会断缓存）。

「搭便车」在两层的含义不一样：

- **代理层（`ctm proxy --fold-aware`）**：同一轮出站里先换墓碑，bili 紧跟着折叠——两道改写挤在同一个请求里，上游只断一次缓存。这是真的同一道断点。
- **会话层（DSH 插件，默认开）**：`ctm_compact` 改的是会话表面，下一轮请求才带出去；我们读到 `foldCount` 涨了的时候，折叠已经在上一轮发生过。所以严格说是连着两轮各断一次——折叠那轮一次（本来就要付），搬运那轮一次（额外）。不是同一道断点；但只多付一轮，搬完同一原文逐轮字节不变、bili 再折后回稳。

DSH 插件层用的是同一把闸，只是作用在会话记录上：`ctm_compact` 动任何东西之前，先问本机 billion-context 的 `/__bili/sessions` 里这个会话（按 DSH 会话 id 严格对；明确给了 id 却对不上就返回空、直接放行，绝不拿别的会话 foldCount 当自己的），把今天的 foldCount 和上次看到的比。只有 foldCount 涨过才允许新墓碑；提醒走同一把闸但不记账（peek，能说「现在正好」但不会花掉机会；真开口了才记下这次折叠），真搬的 `ctm_compact` 才用 `consume=true` 花掉它。提醒和真搬各记 `nudgedFold` / `movedFold`，互不偷额度。第一次见到一个会话（或者 bili 重启、foldCount 倒退）只立基准——插件来之前的折叠不算。bili 没在跑或不认识这个会话时，闸让路放行：插件是自足的，折叠只是便车。传 `force: true` 可越闸，或设 `CTM_FOLD_AWARE=0` 关掉它。

折过之后，摘要块之前的历史已经被压成摘要——再去搬它之前的工具结果等于没搬。所以有折叠时，墓碑只搬**摘要块之后**的原文：每次看到 `foldCount` 涨，就把此刻记为折叠边界（`foldBoundary`）；`ctm_compact` 和 `pendingChars` 都只认边界之后的工具结果。没 bili、没折过（边界 0）时不做这层过滤，独立档照旧；bili 掉了或列表里没有这个会话时旧边界也会清掉，不会继续挡住存量历史。

- 强制提醒（上下文快满）可以越过闸喊，但真搬仍要看闸。只有「强制提醒 + 闸没放行」时提醒文案才写 `force: true`（那要多断一次缓存，所以明说）；闸放行时只说 `ctm_compact`。
- 代理那套增长阈值是另一回事；DSH 插件这条路（推荐的那条）只看折叠数。
- 代理默认不开：`ctm proxy --fold-aware`。插件闸默认开着，没 bili 也无害。
- 开关：`CTM_FOLD_AWARE=0`；没有 bili 时独立提醒的步长用 `CTM_REMIND_GROWTH_BYTES` / `CTM_REMIND_COOLDOWN`。
- 日志：`%LOCALAPPDATA%\context-tomb-stone\ctm-inprocess.log` 里的 `fold-gate · allow · ... bili 刚折过第 N 次` / `fold-gate · wait · ...`。

---

## 接入方式

**先把三层分开看，不然一定会混**——它们改的不是同一个东西。

- **A. 会话层（插件 / 钩子）**：在客户端内部改「会话」。DSH 插件改的是**会话表面**（`surfaceOp: replace`），Claude Code 改的是**工具回包**。这条路上没有网络、没有端口、没有证书，也不碰 `baseURL`；原文还在会话事件流里，可逆。
- **B. 转发层（`baseURL`）**：在门口改「发出去的请求体」。客户端自己把地址交出来，明文 HTTP，不需要证书；客户端历史里始终是原文，账本只是副本。
- **C. MITM 层（系统代理）**：在门口解开 TLS 再改。客户端写死端点、不给改配置时，只能从 TLS 层进来；证书只用来让客户端信任本地代理，**和「登录态」本身无关**。

> 经常被混成一件事的三句话：换 `baseURL` 的是 B；装根证书的是 C；改会话表面的是 A。

七种情况里有三条是真在改写的，分工并不一样：

| 路子 | 改的是哪一层 | 改几次 | 原文留在哪 |
| --- | --- | --- | --- |
| 代理 / baseURL | 要发出去的那份请求体 | **每轮经过时重写**（同一段原文复用同一个墓碑，字节逐轮不变，缓存照样命中） | 客户端自己的历史里；账本是副本 |
| 原生钩子 | 工具回包，客户端落盘前 | 一次 | 只在账本 |
| DSH 插件 | 会话表面本身 | 一次 | 只在账本 |

同一个账本，七种情况。前五种是真正的接入方式；第 6 种「取回」**不是接入方式**，而是所有接入方式共用的一套机制；第 7 种是暂时没有缝的客户端。

| # | 情况 | 适合 | 要证书/权限 | 省 token | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | DSH 进程内插件（`tools/post-execute` 当场自动换 + `ctm_compact` 兜底） | DeepSeek Harness | 无 | 是 | 已发布 |
| 2 | 原生钩子 `ctm hook claude` | Claude Code | 无 | 是 | 已实测 |
| 3 | `/ctm/` 前缀 | 任何能填 `baseURL` 的 key 形态 | 无 | 是 | 已实测 |
| 4 | 启动器 `ctm run` | 登录态客户端 | 自动装根证书 | 是 | 已实测 |
| 5 | 客户端/系统代理 | 能读 `HTTP(S)_PROXY` 的 | 同上 | 是 | 已实测 |
| 6 | 取回/日志兜底 `ctm list/show` | 全部（含读不了日志的降级） | 无 | **否**，只把原文取回 | 已发布 |
| 7 | 无接入点 | Zed、Cursor、Trae IDE、amp | — | 否 | 受限 |

### 1. DeepSeek Harness（插件，推荐）

```bash
npm i -g context-tomb-stone
```

装好后插件自动挂在 `tools/post-execute` 上：≥4 KB 的成功工具结果当场换成墓碑写进账本，不需要模型自己动手；手动兜底仍有 `ctm_compact`（或 `ctm show <id>` / `ctm_show` 取回原文）。

### 2. 原生钩子（Claude Code）

只推荐 **Claude Code** 走原生钩子。把下面这段贴进 Claude Code 的 `settings.json`（`ctm` 要在 PATH 里；也可以把命令写成 `node <仓库或全局安装路径>/bin/ctm.mjs hook claude`）：

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "ctm hook claude" }] }
    ]
  }
}
```

和 DSH 的「当场换墓碑」共用同一套判定规则（`lib/tomb-core.mjs`）：

- 返回 `hookSpecificOutput.updatedToolOutput`，保持工具原本的输出形状：字符串原样换成墓碑；对象（如 Bash 的 `{stdout,stderr,interrupted,...}`）只换最长文本字段；`content[]` 数组把够格的文本块按原结构原位替换（可多个），图片等非文本块保持原位置与引用不动；墓碑末尾附 `ctm show <id>` 取回指引。
- 默认只搬 ≥4 KB（`CTM_AUTO_MIN_BYTES` 可改，按 UTF-8 字节算）；非零退出码或报错结果不搬；`ctm show` 命令、`ctm show` 输出抬头、已经是墓碑的结果不二次包；同会话重读同一原文复用同编号墓碑，不把原文放回上下文。墓碑卡自带关键元信息卡；与插件同口径，只有纯读工具读到的长文散文留给兜底（可用 `CTM_AUTO_READ_EXEMPT` / `CTM_AUTO_READ_TOOLS` 调整）。
- `CTM_HOOK=0`（或 `CTM_AUTO=0`）可关闭钩子搬运。

**为什么其他 harness 不列在这里：**

- **Gemini CLI** 的 `AfterTool` 不支持替换工具结果：钩子即使输出 `decision:"deny"`，Gemini 也只是把结果改成 `Tool result blocked: …` 并标成执行失败（假报错），原文照在上下文里。`ctm hook gemini` 因此**默认直接放行（输出空）**，不要给 Gemini 配它。
- **Codex** 的 `PostToolUse` 调度器对 `updatedMCPToolOutput` 报 `unsupported updatedMCPToolOutput`；**Qwen Code** 的 `PostToolUseHookOutput` 没有替换字段。这两家请直接走第 3–5 种代理层方式。

认不出的形状、解析失败、账本打不开——**一律原样放行、退出码 0**，绝不因为墓碑让客户端报错。

> 提醒：工具结果一落地就当场换墓碑，本身是对历史中段的改动，这一轮会触发一次缓存重算。省的是后续每一轮不再重读大块原文，不是零成本。

### 3. `/ctm/` 前缀（key 形态）

```bash
# Anthropic 风格
ANTHROPIC_BASE_URL=http://127.0.0.1:18789/ctm/https://api.anthropic.com
# OpenAI 兼容
OPENAI_BASE_URL=http://127.0.0.1:18789/ctm/https://api.deepseek.com
```

`ctm preset claude|codex|gemini|qwen|opencode|aider|cursor` 会直接把该填的片段打出来。

「key 形态」的意思是客户端带着自己的 key 来、ctm 原样转给上游；上面两行只换地址，不读也不校验 key。登录态客户端没有 key 可填，看情况 4。

### 4. 启动器（登录态客户端）

```bash
ctm run -- claude
```

临时起一个随机端口的代理，把 `HTTP(S)_PROXY` 和证书变量只塞给这条命令；退出即清理。DeepSeek 的 `/v1/models` 经它返回真 401 —— 说明转发确实经过上游，不是假通。

登录态客户端本来就没有 API key——认证是它自己的会话令牌，端点写死，`baseURL` 改不到它，所以 TLS 是唯一的缝。证书只让客户端信任本地代理，不解决也不需要解决登录。

### 5. 客户端/系统代理（MITM）

```bash
ctm proxy                      # 默认开 MITM，只解名单里的域名
ctm proxy --no-mitm            # 只跑 baseURL 转发，不解 TLS
ctm proxy --mitm-hosts api.my-relay.example   # 追加一个中转站（内置的还在）
ctm proxy --mitm-hosts x.example --mitm-hosts-only  # 只用这一个，不要内置名单
ctm ca                         # 根证书路径、指纹、是否已信任
ctm ca --install               # 装进「当前用户」信任库（会顺手清空黑名单）
ctm mitm                       # 看黑名单（握手失败过、正在走隧道的域名）
ctm mitm --forget api.x.example  # 立刻再试这个域名
ctm env --combined             # 合并根＝本机根 + 系统根，给替换型变量用
ctm env                        # Node 的 NODE_EXTRA_CA_CERTS 写法（追加型，安全）
```

**名单**：内置 8 个（DeepSeek / OpenAI / Anthropic / Google / OpenRouter / 百炼 / 智谱 / Moonshot）。`--mitm-hosts` 是**追加**不是替换，要替换才加 `--mitm-hosts-only`。用 `/ctm/` 前缀时，URL 里写过的真实域名会被自动记住（`mitm-hosts.json`），下次不用再写。

**信任**：根证书只存本机状态目录，不联网、不上传。两条路——装进用户库（影响所有程序，`ctm ca --uninstall` 可撤），或 `ctm run` 只给子进程设变量。注意 `SSL_CERT_FILE` / `CURL_CA_BUNDLE` 是**替换型**，要指向合并包（`ctm env --combined`）；`NODE_EXTRA_CA_CERTS` 是追加型，给单个根就行。

**失败**：客户端不信任证书时，这个域名先进黑名单走隧道，**15 / 30 / 60 分钟**逐次退避后重试（装好证书、或 `ctm ca --install` 成功时会立刻清空）。每次失败日志都会把「装证书 / `ctm mitm --forget`」这两条命令打出来，不用翻文档。

**只改聊天**：即使域名解开了，也只有 `chat/completions`、`v1/messages`、`v1/responses`、`generateContent` 这些路径会被改写；命中白名单但路径不认识时，日志会记一行 `已解开但不在改写范围`，不会静默。

### 6. 取回 / 日志兜底

`ctm list` / `ctm show <id>` / `ctm search <词>`：原文永远取得回来。它也支持从别的 harness 的会话日志里按哈希找回原文（Claude Code、Codex、Gemini、Qwen 等 20+ 家）——**但这一层不省任何已经发出去的 token**，它只是「搬家之后还能取回来」的保险。

### 7. 没有接入点的

Zed、Cursor、Trae IDE、amp 这几家目前拿不到可改写的缝，也没有稳定的 baseURL 钩子。我们不假装支持：它们在 README 里就是「受限」。

---

## 配置

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--keep-bytes` | 代理/启动器不传时 256 KB（262,144 字节）；DSH 插件不传时按窗口算 | 整个会话里工具结果保留多少字节 |
| `--min-block` | 512 B | 单条至少多大才值得搬 |
| `--preserve-recent` | 6 条 | 最近 6 条工具结果不动（多数时候还要用） |
| `--cache-hit-ratio` | 0.1 | 缓存命中价占全价的比例（0–1；越小越难回本） |
| `--fold-aware` | 关（仅代理） | 搭 billion-context 折叠便车；DSH 插件默认开 |
| `--mitm-hosts a,b` | 空 | **追加**要解 TLS 的域名（内置 8 个仍在） |
| `--mitm-hosts-only` | 关 | 只用 `--mitm-hosts` 给的，不要内置名单 |
| `--mitm-all` | 关 | 解所有域名（调试用，别常开） |

预算规则：`keep = clamp(8 KB, 8% × 窗口, 512 KB)`。1 KB ≈ 335 token，所以 256 KB ≈ 8.6 万 token ≈ 百万窗口的 8.6%。

常用环境变量：

| 变量 | 作用 |
| --- | --- |
| `CTM_HOME` | 覆盖账本/状态目录（默认 `%LOCALAPPDATA%\context-tomb-stone`；macOS `~/.local/state`） |
| `CTM_AUTO=0` | 关闭 DSH 当场墓碑 / Claude 钩子搬运 |
| `CTM_AUTO_MIN_BYTES` | 当场墓碑最小字节（默认 4096） |
| `CTM_AUTO_READ_EXEMPT` | `all` = 上述名单工具无论返回什么都留给兜底（不按内容判散文）；`0` = 关闭读取兜底豁免，连读取类工具也一律当场搬；默认按内容判散文 |
| `CTM_DEFER_FULL_SOURCE=0` | 关掉「完整源码不当场搬」，`=1` 或默认开启；纯读工具读到完整源码时先留原文给模型读，退出保留区后由兜底收走 |
| `CTM_DEFER_FULL_DIFF=0` | 关掉「完整 git diff 不当场搬」，`=1` 或默认开启；完整 diff 先留原文给模型读 |
| `CTM_CARD_RECEIPT=0` | 关闭墓碑卡的 `覆盖:` / `缺槽:` 元信息回执（默认开启） |
| `CTM_AUTO_WEB_DEFER` | `0` = 关闭「bash 执行 curl/wget 抓到的长网页正文也留给兜底」的默认行为；默认开启（按同一散文判别） |
| `CTM_PROSE_THRESHOLD` | 散文判别阈值（默认 `1.2`）：越高越保守（更少内容被认定为「必须当场通读的长文」） |
| `CTM_AUTO_READ_TOOLS` | 参与读取长文豁免判断的工具名（逗号分隔，默认 `read,read_file,readfile,ops_inspect_local_file,read_text_file,web_fetch,webfetch,fetch,mcp__fetch__fetch,web_search,bili_subtitle`） |
| `CTM_REMIND=0` | 关闭 DSH 兜底提醒 |
| `CTM_REMIND_GROWTH_BYTES` | 提醒增长步长（默认 60000） |
| `CTM_FOLD_AWARE=0` | 关闭 DSH 折叠感知闸 |
| `CTM_CACHE_HIT_RATIO` | 缓存命中价比例（默认 0.1） |
| `CTM_BILI_URL` / `CTM_BILI_PORT` | 覆盖 billion-context 地址（默认 `127.0.0.1:18787`） |

---

## CLI 命令

`ctm` 命令一共 13 个；DSH 里另有 5 个插件工具，不用开终端。

| 命令 | 干什么的 | 常用参数 |
| --- | --- | --- |
| `ctm proxy` | 主程序：在本机起请求侧代理，把请求里大块的、已经用过的工具结果换成墓碑，其余原样转发；启动时探测到 18787 上的 billion-context 会自动串联 | `--upstream` `--port 18789` `--keep-bytes` `--min-block` `--preserve-recent` `--cache-hit-ratio` `--fold-aware` `--no-mitm` `--no-ca-install` `--no-chain` `--bili-port` `--mitm-hosts` |
| `ctm run -- <命令>` | 启动器：临时起一个随机端口代理，把代理和证书变量只塞给这一条命令，退出即清理；登录态客户端用它，不碰系统环境 | `--` 之后原样传给子进程 |
| `ctm preset <name>` | 打印各客户端 baseURL 该怎么填 | claude / codex / gemini / qwen / opencode / aider / cursor |
| `ctm hook <claude\|gemini>` | 原生钩子模式：从 stdin 读钩子 JSON，只把改写后的结果写回 stdout；解析失败或账本打不开就安静放行，绝不弄丢客户端的工具结果。`gemini` 保留兼容但默认放行，不要配 | `claude` / `gemini` |
| `ctm ca [--install\|--uninstall]` | 根证书：不带参数看路径、指纹、是否已信任；装/撤「当前用户」信任库（装成功会顺手清空 MITM 黑名单） | `--install` `--uninstall` |
| `ctm mitm [--forget <host>\|--clear]` | 看/改 MITM 黑名单：哪些域名握手失败过、还有几分钟重试；`--forget` 立刻再试，`--clear` 全清 | `--forget` `--clear` |
| `ctm env [--combined]` | 打印给客户端塞证书变量的写法；`--combined` 生成本机根 + 系统根的合并包（给 `SSL_CERT_FILE` 这类替换型变量用），`--refresh` 重新导出 | `--combined` `--refresh` |
| `ctm list` | 最近搬走了哪些块：编号、时间、工具名、搬走原因、片段前 70 字、state | `--session` `--limit 20`（条） |
| `ctm show <id>` | 按编号取回原文，解压后整段打印；支持分页和按 seq 回读 | `--head 4000` `--offset N` `--limit N\|all` `--seq` `--session` |
| `ctm search <词>` | 在原文里找：先走 FTS5 trigram 索引，没有索引退到 LIKE；短中文词有字面兜底 | `--limit 10` |
| `ctm prune` | 按保留期清理：只删 blobs 里那串压缩字节和对应 archive，墓碑和索引永久保留 | `--full-days 7` `--keep-days 30` `--pin-factor 3` `--vacuum` |
| `ctm stats` | 账本总体：块数、原文总字节、已清掉多少、省了多少 | — |
| `ctm where` | 数据目录、账本路径、文件在不在 | — |

---

## DSH 插件工具

DSH 里注册了五个工具：`ctm_compact` 改会话，`ctm_show` 取回原文（只记账本 `last_read`，不改会话），另外三个是给你在 DSH 里遥控「外面那个代理」的，跟会话层无关——别把它们混成一件事。

**会话层（改上下文 / 取回原文）**

| 工具 | 干什么的 |
| --- | --- |
| `ctm_compact` | 会话层搬家（兜底）：按回本步数把够格的工具结果一次搬完换成墓碑，原文进账本；`minChars`（字节）/ `preserveRecent`（条）可调，`keepBytes`（字节）不给就按窗口算（窗口 × 8%，夹 8 KB–512 KB）。**不经过网络、不需要证书、不碰 baseURL**；受折叠闸约束 |
| `ctm_show` | 按 `id` 取回墓碑原文（支持 `offset`/`limit` 分页）；不改会话历史，只在账本记 `last_read`，被清理过的行找回来会恢复 `kept` |

**代理遥控（起停门外那个进程，不改会话）**

| 工具 | 干什么的 |
| --- | --- |
| `ctm_status` | 看 `ctm proxy` 在不在跑、端口和上游是什么、账本里搬了多少块 |
| `ctm_start` | 在本机起 `ctm proxy`：上游填真实 API 地址（如 `https://api.deepseek.com`），端口默认 18789；只影响把 baseURL 指过来的客户端，DSH 自己的会话不走它 |
| `ctm_stop` | 停掉那个代理；账本和墓碑都不动，只是不再接新请求 |

一句话：**`tools/post-execute` 当场墓碑是 DSH 主路，`ctm_compact` 改会话兜底，`ctm_show` 取回原文，另外三个在代理层**。

---

## 测试与实测

### `npm test`

当前 `npm test` 覆盖 **39 个脚本**（见 `package.json`，含三组审计回归、FTS、保留期、自动墓碑、原生钩子、折叠闸、回本口径、Salience 打分、任务意图/证据契约和四路卡片一致性）。2027-01-02 全量运行 **exit 0**；专项验收 **214/214** 通过，`test/task-intent.mjs` **13/13** 通过。

### 长任务卡片盲测（2026-12-31）

42 个真实编程任务节点，4 名闭卷学生只拿每题的墓碑卡作答，并报告是否还需要回取原文。新卡是本轮 R2 Salience 卡，旧卡是 1.1.0 提取器。

| 指标 | 旧卡（1.1.0） | 新卡（R2） |
| --- | --- | --- |
| 学生自报「不用回取」 | 24/42（57.1%） | 28/42（66.7%） |
| 判卷认定「仅凭卡片能答准」 | 32/42（76.2%） | 31/42（73.8%） |
| 卡片平均长度 | 409 字 | 598 字 |

自报不用回取的比例提升了，严格判卷的答准率基本持平。卡片仍是有边界的辅助：要求完整实现或逐项穷举的任务，仍可能超出卡片预算。

**数据溯源说明（2027-01-02）**：原 42 节点 R2 语料与答卷已在清理临时目录时删除。用恢复出的生成脚本重建的 42 节点是另一批任务，同一批新卡在其上得分 `gtFree 12/42（28.6%）`、`stuFree 10/42（23.8%）`；因此上表的 66.7% 是历史成绩，不能当作重建集上可复现的基线。另从其他会话生成了 150 节点新留出集（已排除 R2 原文哈希），带 SHA-256 manifest 冻结后才继续调参。

### 1.2.1 同一批 42 节点整机制验证（2027-01-02）

默认开启完整源码与完整 diff 不当场搬之后，20/42 节点先留原文给模型当场通读，22/42 节点当场换成校准后的元信息卡。整机制「不用回取」的比例：裁判口径 **27/42（64.3%）**、考生自报 **31/42（73.8%）**；对照 1.2.0 全量抽卡（裁判 12/42、考生 10/42），回取次数从 30→15、32→11。那 20 个留原文节点上，旧 1.1.0 卡够用 0/20。这是同一批 42 节点的逐题情景判断，不是端到端统计 `ctm_show` 次数；留原文节点不省当前轮 token，省掉的是「残卡 → 发现不够 → 回取」与被带歪的风险。

### 五家 harness 复验（2026-12-18）

五家分别塞进 Docker（`node:22-bookworm`），每家对着假上游跑一轮「工具输出 → 下一轮请求」，看墓碑有没有真的出现在上下文里（五家都走 `/ctm/` 前缀 → `ctm proxy`）：

| 客户端 | 请求数 | 请求体大小 | 墓碑出现在 |
| --- | --- | --- | --- |
| Claude Code | 2 | 87,478 → 87,938 B | 第 2 轮 `tool_result.content` |
| Codex CLI | 2 | 40,452 → 40,941 B | 第 2 轮 `function_call_output.output` |
| Gemini CLI | 2 | 46,923 → 47,508 B | 第 2 轮 `functionResponse.response.output` |
| Qwen Code | 4（首个 0 B） | 0 → 49,502 → 49,953 → 26,835 B | 第 3、4 轮 `content[].text` |
| opencode | 4（首个 0 B） | 0 → 2,467 → 29,925 → 30,375 B | 第 4 轮 `content` |

五家都 exit 0，代理和假上游日志里 0 条错误。

**DeepSeek Harness 真机：** 本机账本累计 9,161 条 / 14 个会话；当前会话里 `ctm_compact`、`ctm_show`、当场墓碑、折叠闸都实际跑过。

<details>
<summary>2026-12-05 首测（钩子 / baseURL 混测）</summary>

| 客户端 | 接入方式 | 结果 |
| --- | --- | --- |
| Claude Code | 钩子（`PostToolUse`） | 104.3 KB 工具结果 → 87.9 KB 请求体，`tool_result` 里是墓碑 |
| Codex CLI 0.174 | baseURL（Responses） | `function_call_output` 12 KB → 157 字符墓碑 |
| Gemini CLI | 钩子（`AfterTool`）/ baseURL | 63.8 KB → 47.5 KB，`functionResponse.response.output` 被换掉 |
| Qwen Code | baseURL（chat completions） | 两轮各搬 1 条，墓碑在 `content: [{type:'text'}]` 里 |
| opencode | baseURL（chat completions） | 30.5 KB 请求里带墓碑 |

</details>

---

## 边界与已知限制

- **不手改任何 harness 的会话日志文件**：磁盘上的客户端日志一个字节都不手改（日志兜底只读）。DSH 当场墓碑通过官方钩子改会话表面（工具结果），不是手写日志文件。
- **不碰认证的语义**：只改写聊天请求里的工具结果，认证头、续期请求的报文体原样透传。开 MITM 时登录态流量确实会**经过**代理（那是覆盖它的前提），但认证请求不改写，也不是靠改认证来过日子的。别用全局环境变量把默认推理地址整个指过来——那会把认证一起带走。
- **不联网**：账本、证书、指纹全在本机；代理只转发到你填的上游。
- **MITM 默认开、只解名单**：要覆盖登录态就得解 TLS，但只解名单里的域名（内置 8 个，可用 `--mitm-hosts` 追加、`--mitm-hosts-only` 替换），名单外一律原样隧道。根证书只装进「当前用户」信任库，`--no-mitm` / `--no-ca-install` 可关。
- **名单是活的，但不乱猜**：`/ctm/` 前缀里写过的真实域名会被记住（`mitm-hosts.json`）；除此之外不扫描任何客户端配置、不全量解密。
- **失败能自愈**：域名握手失败先进黑名单走隧道，15 / 30 / 60 分钟（封顶）后重试；装好证书或 `ctm ca --install` 成功立刻清空。`ctm mitm` 看名单、`--forget <host>` 立刻再试。每次失败都打印可复制的下一步。
- **只改聊天路径**：即使域名解开了，也只有 `chat/completions`、`v1/messages`、`v1/responses`、`generateContent` 的报文体会被改写；别的路径只透传，名单内命中但不认识的路径会记一行日志，不静默。
- **不硬塞系统信任**：`SSL_CERT_FILE` / `CURL_CA_BUNDLE` 这类替换型变量用合并根（本机根 + 系统根，`ctm env --combined`），不会让别的 https 验不过；`ctm run` 只给那一条子进程设变量。
- **取回不改历史**：`ctm show <id>` / `ctm_show` 只读账本、不碰会话；原文要喂给模型就追加到对话末尾，不塞回中段。

**已知限制：**

- 512 B 以下的小碎片搬不动——墓碑比它还大，交给折叠。
- 拿不到窗口大小时退回固定 256 KB。
- Cursor / Zed / Trae IDE / amp 没有稳定钩子，暂不支持。
- Trae IDE 的日志是 SQLCipher 加密的，读不了；amp 只存服务端。
- 当场墓碑本身是对历史中段的改动，这一轮会触发一次缓存重算；省的是后续每一轮，不是零成本。

---

## 故障排查

- **`database disk image is malformed`**（旧版可能遇到）：FTS5 索引和主表错位，原文没丢。1.0.0 打开账本会自动 `quick_check`、`integrity-check` 并重建索引；写入前也会先修再写。手动修可跑 `ctm list` 触发一次自检。
- **装完没有 `ctm` 命令**：0.2.0 之前的包把 `bin` 写成了 `./bin/ctm.mjs`，npm 会剥掉；升级即可。
- **`ctm_compact` 回复「先不搬」**：看原因——`budget` 是总量在预算内，`payback` 是回本步数不够，`no-candidates` 是没有够格块；折叠闸未放行时传 `force: true` 可强搬，但会多断一次缓存。
- **`ctm_compact` 返回 invalid output**：1.0.0 已修 `capped` 字段未声明的 schema 问题；升级到 1.0.0 即可。
- **证书不信任 / 401**：先看 `ctm ca` 和 `ctm mitm`；key 形态看 `/ctm/` 前缀，登录态看 `ctm run` / 系统代理。MITM 只解名单域名，名单外不会改。
- **取回不到原文**：先看 `ctm list` 的 `state` 是否 `pruned`；再看 `ctm where` 的 archive 目录；日志兜底只在客户端日志还在、且没有加密时有效。

---

## 许可

MIT © 2026 Lng-ux，见 [LICENSE](./LICENSE)。

与 [billion-context](https://github.com/ranxianglei/billion-context) 可叠加：墓碑在前（无损），折叠在后（有损）。两者不重合，能相加。
