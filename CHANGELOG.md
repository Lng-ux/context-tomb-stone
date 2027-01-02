# Changelog

## 1.2.1（2027-01-02）

- **R2 基线、2×2 行为考试与新留出集**：冻结 42 节点 R2 考场（84 题）；4 名闭卷学生 + 4 名裁判严格判卷（76/84），2 名可选回取学生 + 裁判产出「是否需取回 / 是否取回 / 答对与否」2×2 表（静默错 0，多余取回 10，漏取回 0 按学生作答记法；相对裁判真值 needRetrieve 35/42）。原 42 节点答卷已在清理临时目录时删除，历史 66.7% 不可复现；恢复脚本重建的同名 R2 集另得新卡 `gtFree 12/42（28.6%）`、旧卡 `gtFree 14/42（33.3%）`。另从真实会话冻出 150 节点分层留出集（9 类，SHA-256 manifest，排除 R2 原文哈希）。
- **墓碑卡片预算与成本口径校准**：`MAX_META` 560→680 字符（含正面回执预算），`cardBytes` 320→768 字节（42 张实测卡平均约 651 字符，150 节点留出集约 753 字符，旧值低估约一半）。回本步数与 `ctm_compact` 挑块成本按更接近真实卡片的字节数计算。
- **卡片优先级、硬保护与覆盖回执**：`code` 卡优先保符号，`diff` 卡优先保文件/位置/改动，`search` 卡优先保命中，`diagnostic` 卡优先保结果；硬事实保护（断言 expected/actual、非零退出码、测试统计、错误码等最长 180 字）、负结果锚点（0 命中 / 无测试 / 无改动 / 全部通过）、正面覆盖回执（只列覆盖槽位，不承诺「能答」；`cardReceipt:false` 或 `CTM_CARD_RECEIPT=0` 可关）。grep 命中槽按 query 命中行优先再分层补样；R2 新卡 42/42、留出集 150/150 带回执。
- **query 相关性贯穿当场搬与会话层**：`writeLedger` / `tombstoneFor` 把调用参数里的 `query` 与工具画像一起传到卡片生成；diff 改动行和主 facts 按查询词加权。`select.mjs` 的 `queryTermsOf` 统一处理字符串/数组/对象形式的查询词。
- **所有接入方式共用同一套卡片与豁免机制**：DSH 当场（`auto-tomb`）、原生钩子（Claude / Gemini / Codex `ctm hook`）、代理层（`applyTombstones`）与 DSH 会话层兜底（`tombstoneSession`）都走 `lib/tomb-core.mjs` 的 `decideTomb` / `shouldDeferReadToFallback` 与 `lib/select.mjs` 的 `writeLedger` / `tombstoneFor`；`tombstoneSession` 补上 `taskTextOf(session)` → `extractTaskIntent` → `profile`/`query` 传递，使会话层兜底卡片与当场搬卡片同口径（此前只传 fileHint/query、未传 profile）。实测 Claude 钩子和代理层对完整源码/完整 diff 同样先留原文。
- **完整源码 / 完整 diff 默认不当场搬（主人 2027-01-02 拍板）**：`CTM_DEFER_FULL_SOURCE` 与 `CTM_DEFER_FULL_DIFF` 默认开启——纯读工具读到完整源码（≥30 行、代码行 ≥45%、中文散文 <20%）和完整 git diff（有 `diff --git`/`@@`、增删 ≥20 行）时，先让模型读完整原文，退出保留区后仍由会话层兜底 `ctm_compact` 收成墓碑（可 `ctm_show` 取回）。设 `=0` 可各自关回当场搬。150 节点留出集代理指标：这两类约占 24%，放行后单轮 token 上升，但它们是编程任务的核心证据，不当场抽卡可避免 100% 回取。
- **任务意图与证据契约**：`extractTaskIntent(taskText, toolInput)` 从当前用户请求+工具调用规则推出任务类型、工具画像和查询词，零模型调用；JSON 字符串形式的工具入参先解一层再兜底分型。`buildCardMeta` 按 `code/diff/search/diagnostic/tabular` 画像检查证据槽位（文件/符号/位置/改动/命中/结果），缺槽只追加 `缺槽:`，不伪造；`fileHint` 计入文件槽。`test/task-intent.mjs` 新增 13 条断言。
- **测试**：`test/card-meta.mjs` 扩到 21 条，`test/auto-tomb-fallback.mjs` 新增 2 条可选闸断言；39 个脚本 `npm test` 全绿（exit 0），专项验收 214/214，任务意图 13/13。本轮结论不沿用旧盲测成绩。
- **最新机制整体验证（同一批 42 节点 R2 情景判）**：20/42 完整源码/diff 先留原文，22/42 当场搬成元信息卡；整机制「不用回取」裁判口径 **27/42（64.3%）**、考生自报 **31/42（73.8%）**，相对 1.2.0 全量抽卡（裁判 12/42、考生 10/42）回取次数 30→15、32→11。旧卡在这 20 个留原文节点上 0/20 够用。

## 1.2.0（2026-12-31）

- **墓碑关键信息提取升级到 Salience 多信号融合（`lib/salience.mjs`，纯算法、零模型调用、微秒级）**：不再只靠少量正则抓头几行。参考 CICL（上下文信息覆盖）、MMR（最大边际相关性去冗余）、Aider Repo Map（PageRank 标识符重要性与 query 个性化加权）、Directed Information γ-covering（信息覆盖/安全剪枝）与 Squeez/CoACT 的面向动作保留原则，加入：① 行级动作/结果/必要性/风险四维信号打分（区分真报错与源码里的 `assert`/`console.error` 误抄）；② Python 异常链（`__cause__`/`__context__`）与 Java `Caused by` 根因定位、pytest/tsc/go test/ESLint 失败断言与统计行、diff 高价值 `+` 行与文件锚点、配置关键参数、函数体核心语句（而非只留 `function` 签名）；③ 稀有标识符 IDF 与 query 命中加权、位置先验；④ 标识符相似图上的 PageRank 扩散与 MMR 多样性去冗余（限制同模板刷屏行与近似重复行）；⑤ 低分质量截断与装箱优先级保护。同时修掉一处行内正则可能的二次方回溯（120KB 单行原耗时 33 秒级降至毫秒级）。
  - 实测对比（对照 1.1.0 原版 `extractFacts`/`tombstoneFor`）：程序化基准（120 条真实账本回放）必需锚点命中 **53.3% → 100%**；留出盲测集锚点命中 **38.1% → 100%**、整题全中 **16.7% → 100%**；另做 3 批共 **81 局独立盲评**（从账本随机抽样、A/B 顺序对调、6 名不知来源的独立裁判按 0/1/2 打分）：新算法 **35 胜 43 平 3 负**（分出胜负的对局胜率 92.1%），平均得分 **1.19 vs 0.78**，「不看原文即可推进下一步」的 2 分卡占比 **3.7% → 22.2%**（6 倍），「看不出重点」的 0 分卡占比 **25.9% → 3.7%**（降为约七分之一）。另按更严格标准做 60 局纯二选一复测（只准判「要回取原文」或「不用回取原文」，无任何中间档）：新算法不用回取 **7/60（11.7%）** vs 旧算法 **1/60（1.7%）**，要回取占比 **88.3% vs 98.3%**（同一批样本中源码阅读/完整 diff 类输出占比高，裁判按「改代码前必须看完整上下文」从严判定）。
  - 长任务盲测（42 个真实编程任务节点，4 名闭卷学生只拿卡片作答，最终发版采用本轮 R2 卡片）：自报「不用回取原文」**28/42（66.7%）** vs 旧卡 **24/42（57.1%）**；判卷「不看原文即可答准」**31/42（73.8%）** vs 旧卡 **32/42（76.2%）**；卡片平均长度 **598 字 vs 409 字**。自报不用回取提升明显，但严格判卷的答准率几乎持平；要求完整实现或逐项穷举的任务仍会超出卡片预算，这是卡片式压缩的边界。
  - 配套测试：新增 `test/salience.mjs` 与 `test/card-all-paths.mjs` 并纳入 `npm test` 全量脚本；全部既有断言（报错/堆栈/预算/回本/墓碑卡格式）保持通过。
  - 日常内容闭卷盲测（非代码）：现场采集 50 份日常工具输出（B站字幕 18、B站评论 7、生活类网页文章 18、日常系统命令 7），主控通读原文后写 81 道日常问题（标准要点全部经原文校验），分别配旧版（1.1.0）与新版卡片生成 162 道混排匿名题，交由 6 名闭卷考生作答并自评是否需回取，再由 3 名不知来源的判卷人独立判定要点得分与「仅凭卡片能否答准、无需回翻原文」。判卷人独立判定无需回翻的比例：旧卡 **1/81（1.2%）** → 新卡 **8/81（9.9%）**（同题配对 8 比 1），语义要点平均得分率 **3.6% → 16.9%**；考生自报不用回取也是 **0/81 → 8/81**。结果同时揭示边界：无需回翻的卡几乎全部来自「评论区观点聚合」这类核心句能覆盖答案的问题；「整篇字幕/网页细节逐项穷举」类问题在新旧卡上都几乎仍需回翻原文。
- **四种接入方式的墓碑卡片统一带完整元信息卡与取回提示**：抽出共用 `withRetrieveHint(id, tomb, mode)`（`lib/select.mjs`）——`mode: 'dsh'` 给可直接调用的 `ctm_show` 工具指引（`ctm_show 工具传 id=N 取回`），`mode: 'cli'` 给命令行指引（`ctm show N` + 绝对路径兜底）；DSH 当场（`auto-tomb`）、DSH 会话层兜底（`tombstoneSession`）、原生钩子（Claude / Gemini / Codex `ctm hook` 及钩子同步）、代理层（`applyTombstones`）全部走这一个生成器。**顺带补上了此前代理层替换墓碑不带取回提示的缺口**（代理层此前只贴裸墓碑），现在四种方式留下的墓碑首行格式与元信息段（关键事实 / 改动统计 / 采样 / 符号 / 尾行）完全一致，区别只在「去哪取回」。
- **读取工具的「当场要看内容」豁免升级（解决长网页正文被误抽成卡片）**：
  - `DEFAULT_READ_EXEMPT_TOOLS` 加入 `web_fetch` / `webfetch` / `fetch` / `mcp__fetch__fetch`；纯读文件与抓网页工具（及 `bash` 里的 `curl` / `wget` 网页抓取，`CTM_AUTO_WEB_DEFER=0` 可关）**只有返回内容被判为「连续可读长文」时才留给会话层兜底**（首轮完整进入上下文，下一轮起按会话层保留区/折叠便车收走，缓存前缀不断）；返回的是报错、短结果、文件列表、搜索结果、代码/配置等结构文本时**照旧当场搬**，不会把工具全变成「都要先回取一遍」。`CTM_AUTO_READ_EXEMPT=all` 可退回整类工具全豁免的旧行为。
  - **散文判别升级（`assessProse`）**：不再靠旧的 `structRatio` 正则误杀 Markdown 列表、中文冒号解释与 LaTeX 公式，改由功能词/虚词密度、句末标点率、长句比例与代码/链接/紧 KV 比例线性打分（阈值 `CTM_PROSE_THRESHOLD`，默认 `1.2`），并加 `punctRatio` / 超长单行 minified 数据硬否决、工具包装头（`[cwd:]`、`=== FILE:`、`[Notice:]`）剔除、文件扩展名结尾不计入句号收尾。实测含公式/列表的网页论文正文能正确留给模型当场通读，JSON/源码/配置/lockfile 不误判成散文。
- **墓碑关键信息提取与筛选规则升级（`lib/salience.mjs`）**：借鉴 CICL 决策效用（行动改变度 / 结果增益 / 必要性 − 误导与噪音风险）、MMR 冗余惩罚、BM25-lite 查询加权与 Log Template 同模板刷屏降权：
  - 打分：`score ∝ (act·1.15 + out + nec) / 长度饱和` − 风险扣分（链接堆砌、同模板刷屏、代码中的字符串引号伪报错、风险信号）+ 本次工具调用参数里的关键词（`pattern` / `file_path` / 命令参数等，`extractToolQuery`）相关加权；
  - 覆盖旧版漏掉的「结果增益」类信息：测试通过统计（`N passed` / `共 N 条`）、显式结论与根因句（`结论：`/`根因：`/`所以…`）、禁令/下一步行动指令；同模板刷屏行按模板聚类降权，MMR（`lambda=0.72`）挑彼此不重样的硬事实；
  - 硬保护：报错/非零退出码与堆栈（最多 2 帧不同文件）优先；TAP `ok N - ...` 通过行不因用例名带「失败」被误当报错；`--` 分隔符、包装噪音行不进卡；所有候选被刷屏惩罚压到阈值下时只对有实质信号的候选保底（防止卡片为空，同时不放进普通废话）；
  - 截断边界保护：超长行不在半截 key / 路径 / 数字上冒充原值截断，优先落在标点/空格边界（至少保留 55% 长度才找边界）。
- **钩子与卡片一致性测试**：新增 `test/salience.mjs`（散文判别/公式打分/MM‌R 去重/query 加权/截断边界 16 条基准）与 `test/card-all-paths.mjs`（四路接入卡片模板一致 + `ctm show` 子进程真取回逐字节一致 20 条），`package.json` 全量测试脚本扩充至 38 个测试脚本。

## 1.1.0（2026-12-30）

### 修复与优化（2026-12-30 第三轮审视）

- **预算缺口不再计入墓碑卡片字节**：`tombstoneSession` 与 `pendingChars` 的 `total` 只统计尚未换成墓碑的工具结果正文，避免会话里墓碑卡片越堆越多、伪造出越来越大的「预算缺口」。
- **报错正文不推高提醒增长**：`pendingChars` 新增 `live`（排除墓碑卡片与报错正文），`observe` 优先按 `live` 累计新增，反复刷报错块不会再触发「又攒下 N KB」提醒。
- **提醒最低回本量与防催同一批**：普通提醒新增最低回本可搬量门槛 `minGainable`（`CTM_REMIND_MIN_GAINABLE`，默认 0 = 对齐 `growthBytes` 60KB）；上次提醒过的可搬量还没新增够一档时不重复催（返回 `noProgress`）。
- **`ctm_compact` 的 `force: true` 真强搬**：显式强搬时越过回本步数与 `maxAfterBytes` 断点距离门槛（报错结果、最近保留区仍不搬）。
- **`ctm_compact` 注册重试**：宿主 `ctx.tools` 尚未就绪导致注册失败时，每秒重试、最多 40 次（第一次仍同步尝试，兼容现有调用时序），不再整局丢掉工具。
- **全局 `preserveRecent` 配置**：新增环境变量 `CTM_PRESERVE_RECENT`（非负整数，默认 6，非法值/空串回默认 6）；`ctm_compact`（`tombstoneSession`）、pre-step 提醒（`pendingChars`）与代理层 `planSelection` 共用 `resolvePreserveRecent` 同一解析口径，显式传入的 `preserveRecent` 优先于环境变量。`ctm_compact` 参数 schema 不再写死 `default`，避免宿主自动填默认值盖掉全局环境变量。
- **折叠闸会话匹配统一用 `session.header.id`**：`foldGate` 用 `sidKey` 查 bili 会话列表，避免 `session.id` 与 `header.id` 不一致时匹配不到会话而误放行。
- **提醒日志字段口径**：提醒日志同时打印 `totalMovable`（全部候选原文）与 `gainable`（按回本步数可搬下的净赚字节），避免把 movable 误读成实际会搬的字节。
- **墓碑卡片升级为「关键元信息卡」**：除关键摘要与关键事实外，带退出码/出错行、采样、文件/路径线索、diff 摘要、行数/字节与 sha256，让代码/配置/结构体读取的结果当场搬走后模型看卡片就够判断（估算长度 `cardBytes` 按默认 320 字节校准）。
- **读取工具按内容分工，不再一刀切豁免**：新增 `isFullReadProse`（`lib/select.mjs`）按非空行结构占比与长句散文占比判断结果是否为「100% 需要逐句通读的长文散文」。代码/配置/结构体读取照常当场搬成卡片；只有纯读工具（默认 `read`、`read_file`、`readfile`、`ops_inspect_local_file`、`read_text_file`）读到的长文散文不当场抽走、留给会话层兜底收走，避免「读文件逼回取」又不牺牲上下文压缩收益。开关：`CTM_AUTO_READ_EXEMPT`（`all` 一刀切 / `0` 关闭 / 默认按内容）与 `CTM_AUTO_READ_TOOLS`（自定义名单）。DSH `auto-tomb` 与原生钩子共用同一判定。
- **检索只命中原文仍在账本的行**：`searchLedger`（FTS 与字面兜底）加 `state = 'kept'` 过滤，避免墓碑卡尾行/摘要里的文字在原文已被 prune 删除后仍产生「搜得到却取不回」的幽灵命中。
- **测试**：新增 `test/audit-fixes-3.mjs`（14 条）、`test/preserve-recent-config.mjs`（15 条）、`test/auto-tomb-fallback.mjs`（15 条）与 `test/card-meta.mjs`（15 条）并全部接入 `npm test`。

## 1.0.0（2026-12-26）

- **无 bili 独立运转**：没有 billion-context 时，DSH 当场搬、会话层 `ctm_compact`（不传 force）、提醒、代理层 `--fold-aware` 独立增长档、Claude/Gemini 原生钩子都能自己工作；`ctm_show` 取回指引写进 DSH 墓碑，CLI 钩子墓碑附 `node <ctm.mjs 绝对路径> show <id>` 兜底；bili 掉了或列表里没有本会话时清掉旧折叠边界，不挡存量结果；新增 `test/standalone-no-bili.mjs`（15 条）纳入 `npm test`。
- **三组独立审计 + 复核实测问题全面修复**（专项回归见 `test/audit-fixes.mjs`，42 条，已纳入 `npm test`）：
  - **FTS 同步与迁移**：补 `ledger_au` / `ledger_au_word` 两个 `AFTER UPDATE` 触发器——旧版先插 `tombstone=NULL` 再 UPDATE 补墓碑，导致墓碑与短哈希不进 FTS 索引、prune 留幽灵命中、对任何新行 `DELETE FROM ledger` 都会抛 `database disk image is malformed`。新增触发器时/老库无 trigram 表时/`docsize` 影子表计数不一致时自动 `'rebuild'`；打开账本额外跑 FTS5 `integrity-check(rank=1)`（约 10ms）自动修索引与主表错位。
  - **保留期不误删新行**：`pruneExpired` 改为逐行按入库时间 `l.at` 判新鲜度、按 `id` 标记 `pruned`，blob 只在没有任何 kept 行引用时才删（旧版 40 天前复用 blob 的新行会被立刻标 pruned）；顺手清理无任何账本行引用的孤儿 blob、校准 `refcount`；`freedBytes` 改按压缩后真实字节统计并另报原文体积，CLI 注明 `--vacuum` 才收缩文件。
  - **当场搬不再丢 >256KB 中段原文**：auto-tomb 在 DSH 会话落盘前替换（日志里只会写墓碑），原先 >256KB 走 headtail 只存头尾 16KB，中段物理丢失。现在超过 256KB 的原文自动额外写全文存档 `<state>/archive/<hash>.zst`（zstd），`ctm show` / `ctm_show` 优先从全文存档取回完整内容；到期 prune 删 blob 时同步清理对应存档文件。
  - **回取体验**：DSH 插件新增取回工具 `ctm_show`（按 `id` 取回，支持 `offset`/`limit` 分页，解决 PATH 里没有 `ctm` 命令时模型取不回原文的问题；不改会话历史，只在账本记下 `last_read`）；当场墓碑与会话层墓碑都附带可执行的取回指引；headtail 回取自动补全文；日志找回写回 blobs 缓存、更新 `last_read`、用真实命中路径覆盖失效 `log_path`。
  - **报错原文保护**：识别 DSH `ops_bash` 非零退出（`isError=false` 但末尾独立行 `[exit code: N]` / `timed out after ...` / `killed by signal ...`）——`auto-tomb`、`ctm hook`、`ctm_compact`、`pendingChars` 统一不搬报错块；只锚定最后一行，不误杀正文里引用历史报错的正常结果；Claude 钩子补字符串退出码 `exitCode:"1"`、`exit_code`、`input.is_error`。
  - **PTC 子调用豁免**：与 DSH 官方 spill-policy 一致（`exec.parent` 存在或 `rootCallId !== callId`），跳过 `run_code` 派生的子调用，不污染重建日志；会话层同样跳过 `tool/ptc-dispatch` 的 `subCallId`。
  - **去重与二次墓碑口径**：移除 `alreadyInLedger` 全局 `blobs` 拦截（它让同会话/跨会话重读同一原文直接把全文放回上下文，代理层入账也会堵死当场搬）。防二次包交给回取命令/输出抬头两闸；同会话重复出现同一原文由 `writeLedger` 复用同一张墓碑编号，不新增账本行也不把原文放回上下文。
  - **回本挑块不再全有或全无清零**：`selectProfitableSet` 枚举最早缓存断点，按「同批搬走的块换成小卡片、不再按原文重复计入断点重付」的真实代价判断回本（避免把 1~2 步就回本的大批块误判为不回本），在该断点下挑出回本且最划算的子集——避开个别断点代价巨大的块，留下能回本的组合。
  - **墓碑与钩子保形**：写真实工具名（不再硬编码 `dsh-tool`）、路径提示进墓碑；文本原位替换（第一个文本块位置放墓碑），图片/非文本块保持原位置与引用不被挪到墓碑前；Claude 钩子支持 `Read` 的 `file.content` 嵌套结构、MCP 顶层块数组、`stdout`/`stderr` 等多个够格文本同时替换。
  - **提醒与搬运同口径**：`pendingChars` 统一用 UTF-8 字节（修掉中文「字符减字节预算」「字符 after 比字节阈值」混算），与 `tombstoneSession` 同样过滤 `since`/`maxAfterBytes`/报错块；`ctm_compact` 在 `moved=0` 时按 `reason`（`budget`/`payback`/`no-candidates`）如实回复，不再一律说「总量在预算内」。
  - **折叠边界与闸不串号**：`foldBoundary` 只在两次观测之间 `foldCount` 真增长时设边界（取上次确认未折时刻），首见（含 `foldCount=0`）不再误设边界把历史存量排除；`foldgate.pickSession` 对明确指定的 sessionId 找不到时返回 `null` 而不回退到别人会话。
  - **代理 MITM 接入 foldAware**：HTTP 普通转发与 MITM 共用同一个 `decideApply` 闭包和 `foldStates`，MITM 不再绕过折叠感知乱改新块，且写入来源补 `harness: 'proxy'`；移除会随折后块数缩短而永久卡死新块的绝对下标 `sinceBlock`。
  - **检索质量**：修 1–2 字中文词（如「缓存」「墓碑」）因 trigram 最少 3 字而漏召回（FTS 结果不足时或短 CJK 词自动用字面匹配补齐去重）；字面兜底不受 `%`/`_` 通配符干扰；含 `*`/`/`:` 等特殊符号的词不让 porter 改写语义。
  - **日志找回**：`recoverByHash` 改 async 并定期让出事件循环（不卡宿主数秒），加时间/字节预算与 zstd/gz 解压上限；支持 pretty JSON 整份解析、截断行字符串字面量兜底、`.zst` 全文存档直读；`sessionId` 只按完整路径段匹配（不再误配 `session-abcd-5678` 兄弟目录）。
  - **CLI 与资源安全**：`--help`/`where`/`run`/`ca`/`mitm` 等不再创建 SQLite 文件；`hook gemini` 非 legacy 直接退出不开库；`show --limit 0`、负数、`NaN` 一律明确报错（不再提示原地踏步 offset 死循环）；`--seq` 与位置 id 冲突报错、跨会话歧义提示加 `--session`；`arg` 不再把下一个 `--flag` 当值；`busy_timeout` 从 5s 降到 1.5s 减少主线程冻结，`BEGIN IMMEDIATE` 抢不到锁直接抛给外层退避重试不再裸写，自旋忙等改 `Atomics.wait`；`ctm_status` 关闭临时数据库连接修句柄泄漏；清理仓库误生成的 `CON` 文件。
- **第二轮独立审计回归（接入层 / 核心 / CLI）**：`test/audit-fixes-2.mjs`（10 条，已纳入 `npm test`）。
  - `selectProfitableSet` 不再只评估最小前缀：对每个最早断点同时试字节升序/降序并逐前缀评估，找到回本组合，同时保留「够 need 且超出最少」的选择标准。
  - `applyTombstones` 在 `allowNew=false` 时先扫全部块，把账本里已有记录的旧块重新贴回墓碑，新块不碰；修掉历史块退回原文、白断缓存的问题。
  - `pruneExpired` 把待删 SELECT 挪进 `BEGIN IMMEDIATE` 事务；删 blob 前先把 `archive/<hash>.zst` 改名暂存，COMMIT 后才删，ROLLBACK 能恢复；并删掉空循环。
  - `host` 的 `ctm_show` 取回后更新账本 `last_read` 并恢复被清理行状态；`start`/`stop` 串行化，工具参数改为合法 JSON Schema；`ctm_show` 取回超过 256KB 时同步写全文存档。
  - 折叠边界在 `CTM_FOLD_AWARE=0` / bili 无列表 / 无本会话时清掉；`since` 改到 `foldGate` 之后计算；`minChars` 改按 UTF-8 字节；报错标记容忍末尾换行/CRLF。
  - CLI `--no-hint` 等布尔参数不再吞掉下一个位置参数；`ctm prune` 不带 `--yes` 不真删；`list` 输出 `state`；`show` 从日志找回时写全文存档；日志 JSON 未知键继续走宽松文本兜底。

- **原生钩子与 DSH 当场换墓碑对齐**：抽出共用判定 `lib/tomb-core.mjs`（DSH `auto-tomb` 与 `ctm hook` 同源）。Claude `ctm hook claude` 改为默认 ≥4KB（原 512B，`CTM_AUTO_MIN_BYTES` 可配）、报错结果不搬、回取防二次包（`ctm show` 命令 / 输出抬头不包；同会话重读同一原文复用同编号墓碑），`CTM_HOOK=0`（或 `CTM_AUTO=0`）可关；保留原 `tool_response` 形状（`stdout`/`stderr`/`file.content`/多个文本块按原结构原位替换，图片等非文本块引用不动），墓碑附带 `ctm show <id>` 指引。修复 Gemini 钩子 bug：原 `handleGemini` 返回 `decision:"deny"`，Gemini CLI `AfterTool` 会把它变成 `Tool result blocked:` 假报错而不是替换原文——现改为默认返回 `null` 放行（README 不再推荐 Gemini 配钩子）。核查 Codex 0.174 与 Qwen 0.29 后不接原生钩子（Codex dispatcher 对 `updatedMCPToolOutput` 报 unsupported、Qwen 无替换字段，走代理层）。重写 `tools/ctm-hook-test.mjs`（10 组，已纳入 `npm test`），Claude Code 2.1.337 容器真机端到端验证通过。
- **墓碑卡片关键行更准**：重写 `extractFacts` 打分——模板废行（`[cwd: …]`、`[exit code: 0]`、`[Notice: …]`、`=== FILE` 外框、纯括号行）直接剔除；报错消息（区分大小写的异常类名 + `Error:` / `ENOENT` / HTTP 4xx/5xx 等，排除 `not a failure` 散文与 `ok 12 - 失败…` 测试通过行）排最前，堆栈帧次之（限 2 帧、同文件只留 1 帧），非零退出码保留但排在报错原因之后。代码行（含 `12 | ` 行号与 diff `+/-` 前缀）里的 `error` 变量、`throw new Error`、`log("…failed")` 不再冒充报错。纯代码内容兜底优先抄 `function`/`class` 签名。`tombstoneFor` 改成长行保留行首截断（带 `…`）、第二条放不下时不硬拼半句。新增 `test/card.mjs`（19 条断言，进 `npm test`）。

结构变动大，从 0.6.1 直接跳 1.0.0：DSH 主力从「提醒 → 模型调 ctm_compact」变成「`tools/post-execute` 钩子当场自动换墓碑」，提醒与 `ctm_compact` 降为兜底；账本表结构与检索重写；搬运口径从净赚/回本期（按轮数）换成成本口径的回本步数。

- **回本口径成本化**：`paybackTurns`（按字节估）换成 `paybackSteps`（默认 8）——`(断点后重写 + 卡片成本) / (净收益 × 缓存命中价比例)`，`cacheHitRatio` 默认 0.1、`cardBytes` 默认 160；`planSelection` / `tombstoneSession` 都返回回本步数并写进日志（`回本 N 步`）。`cacheHitRatio` 开放配置：`ctm_compact` 参数 `cacheHitRatio`、CLI `--cache-hit-ratio`、环境变量 `CTM_CACHE_HIT_RATIO` 三处都能改，默认仍 0.1（非法值自动回退 0.1），真搬与提醒 gainable 共用同一解析函数。顺手修掉 `ctm run` 的一个老毛病：`--` 前写的 ctm 选项（如 `--keep-bytes`、`--cache-hit-ratio`）以前没剥掉，会被当成命令名去执行（rc=127）；现在 `--` 前归 ctm、`--` 后原样给子命令。多块同搬时卡片成本只在 `paybackStepsFor` 按 `cards` 计一次，`selectProfitableSet` 不再重复加（补多块回本回归断言）。
- **当场换墓碑**（参考 context-mode 的 PostToolUse）：新增 `lib/auto-tomb.mjs`，在 DSH `tools/post-execute` waterfall 里把 ≥ `CTM_AUTO_MIN_BYTES`（默认 4096）的成功工具结果立刻换成墓碑并写账本，零模型决策；`CTM_AUTO=0` 关；报错、`block`、带 `value` 的 accept、`ctm_*` 工具、已是墓碑的不碰。
- **防二次墓碑（auto-tomb）**：以前只豁免工具名 `ctm*`（`name.startsWith('ctm')`），模型用 shell 跑 `ctm show` 取回原文，只要超过 4KB 又当场被包成一张新墓碑（实测发生：取回 #2644/#8763 又变成 #8763）。回取命令与回取输出两道闸直接放行原文（`isRetrieveCall` 认 `ctm show` 命令，`isRetrieveOutput` 认 `#id … seq=` + `墓碑 [已归档] #` 抬头），跳过写 `auto-tomb-skip` 日志。同会话重读同一原文不再把全文放回上下文，而是复用同一张旧墓碑（见上方审计修复条目）。
- **值钱字段按价值密度选 + 去重**：`extractFacts` 从「四类正则取前 4 行」改成按权重（硬事实 1 / 端口 0.85 / 路径·命令 0.7 / 版本 0.5）÷ 长度打分，归一化后近重复只留一条。
- **账本检索升级**：新增 `ledger_fts_word`（porter unicode61）与 trigram 表双路检索，`lib/search.mjs` 用 RRF(k=60) 融合并标 `via`，两路都没命中退回 LIKE 子串兜底；`ctm search` 改走它。
- **回读支持 seq 分段**：账本 `ledger` 表加 `seq` 列（老库 `openStore` 自动补列，索引在建表/补列之后建），`ctm show --seq <n>`（可配 `--session`）定位，`--offset/--limit` 分段打印并提示接着看；`ctm list` 显示 seq；`ctm show` 原路径仍可用。
- **日志兜底先按会话定位**：`lib/logs.mjs` 先按账本记的 `log_path`、再按 `session_id`（路径里带 session id 的文件，自动兼容 `session-` 前缀）挑候选，找不到再全量扫；账本 `ledger` 表加 `harness` / `log_path` 列，DSH 插件、hook、proxy 各自写入来源；`ctm show` 找回原文时补记 `log_path`。
- **清掉死表与死模块**：新库不再建 `sessions` 表（老库里已有的旧数据不动），`ctm stats` 的会话数改按 `ledger.session_id` 去重；`lib/transform.mjs` 主写路径接回 `preparePayload`（>256KB 真走 `headtail` 头尾存储，和 README 一致）；删掉没人用的 `lib/ledger.mjs`，`test/smoke.mjs` 改走 `transform.writeLedger`，并加 headtail 与「不再建 sessions 表」断言。
- **提醒只追加、不动历史**：清掉 `host.js` 里从没生效过的「删上一轮旧提醒」过滤代码和错误注释——它过滤的是 `agent/pre-step` 本步新消息，历史里的旧提醒一直原样保留（真删历史中间的消息会断缓存，反而有害）。新提醒只在末尾追加一行；README 中英文同步改口。
- 测试：`test/search.mjs`（porter / trigram / RRF / seq / LIKE 兜底 / 重开 / 老库升级）、`test/auto-tomb.mjs`（当场墓碑各分支）、`test/auto-tomb-retrieve.mjs`（防二次墓碑 7 组）、`test/batch.mjs` 回本步数口径、`test/logs.mjs` 会话定位；`npm test` 全绿。

## 0.6.1（2026-12-22）

- **代理层也认折叠边界**：代理层在链路里排在 bili 前面，每轮看到的是客户端原始请求体、并把它现改成带墓碑的请求体。补上和会话层同款的边界：`foldaware` 记下 `foldCount` 涨那一刻的请求体块数，`select` 只挑边界之后新长出的工具块，`transform` 把边界前的旧墓碑每轮重新贴回去（不重贴就会退回原文、白断一次缓存），`proxy` 把块数喂给 foldaware 再把边界传下去。没 bili / 没折过时边界为 0，独立档照常搬。
- **边界坐标统一**：`sinceBlock` 原来数「全部工具块」（含墓碑），而挑块/重贴用的是「滤掉墓碑后重新编号」的 `blocks` 下标——两套坐标，请求体里混进墓碑时会切偏。现在 `blockCount` 也只数非墓碑块，和 `planRequestBody` 同一把尺；新增端到端多轮不变量测试与混合墓碑错位测试（`test/boundary.mjs` 扩到 10 组）。
- **文案对齐回本期口径**：0.5.2 起机制就是「允许先亏、回本期内赚回来」，但 README 中英与提醒/回执还挂着「净赚可搬 / 净赚不够」。统一改为「回本可搬 / 回本不够」，不再让人误以为必须一轮净赚才搬。

## 0.6.0（2026-12-21）

- **有 bili 折叠时只搬摘要块之后的原文**：bili 折过之后，摘要块之前的历史已经被压成摘要——再去搬它之前的工具结果等于没搬（请求里根本没有那段原文）。新增 `foldBoundary(sid)`：每次观察到 bili `foldCount` 变化就把此刻记为折叠边界；`tombstoneSession` / `pendingChars` 加 `since` 过滤，只考虑边界之后的工具结果。没 bili / 没折过（边界 0）不过滤，独立档照旧。边界模式下不再看「预算缺口」（摘要块之前不归我们管，尾巴上够本的照搬，回本期管着），也不报 `capped`。
- 测试：新增 `test/boundary.mjs`（5 组：边界过滤 / 无边界照旧 / 边界后无够格块 / pendingChars 同尺 / foldBoundary 跟随 foldCount）。

## 0.5.3（2026-12-21）

- **只看最近一段（`maxAfterBytes`，默认 1 MB）**：断点代价（`after`，该块之后要重付的全部内容）超过这个数的块不参与挑选——断点太靠上，重付的远大于净赚。0.5.2 的回本期在大会话里仍会被最早那批块拖死（最早的块 after 几千万字节），窗口把候选限制在最近约 1 MB 内容里（≈30 万 token），断点代价可控。
- **回本期默认 2 → 6**：拿 3 个干净的历史会话（7151ca55 / 1a765f90 / 56fd4c00）做参数扫描，token 净省在 P≈5–8 进入平台（P=6 时 4736 / 3291 / 6818），cache 价口径（HIT 0.02 / MISS 1.0）下 P=4–6 接近最优；P 再大收益不涨，断点反而更靠上。默认取 6。
- 测试：`test/batch.mjs` 加「只看最近一段」回归（18 条）。

## 0.5.2（2026-12-20）

- **净赚门槛改「回本期」**：`minNetGain`（要求一轮回本）换成 `paybackTurns`（默认 2）——整组省下的量 × (1 + 回本期) ≥ 断点之后所有要重付的字节才搬。0.5.0 的 1.0 门槛在大会话里必死：`after` 里本来就含被挑中的那些块，`saved ≥ after` 等于要求「挑完以后剩的尾巴为 0」，结果 `need` 永远够不着、整组被判不够本 → 3 天 0 搬运、`gainable` 恒 0、提醒也不响。
- **`pendingChars().gainable` 与搬运同一把尺**：不再逐块算 `t.length ≥ minNetGain×after`，改成同一套效率序挑块（够 need + 整组回本）后的 `saved`；预算内（need=0）时为 0。
- `lib/select.mjs` 的 `planSelection` 同步换口径。
- **提醒的强制通道改看真实占用**：bili 在时用它的 `contextTokens` 当占用率（原文总量含已被折成摘要的，会把 24% 说成 260%）；bili 不在仍退回原文总量。

## 0.5.1（2026-12-18）

复核 0.5.0 后的修补：

- **断点代价只算块后面的**：`lib/rewrite.mjs` 原来用「总正文 − 前面工具块」算 `after`，把块前面的 system/user 也算成要重付，净赚门槛被高估、proxy 路径可能拒搬。现在按请求顺序给每块记 `before`，`after = 总正文 − before − 本块`；`test/rewrite.mjs` 加一条「大 system 不该误杀」回归。
- **CLI 不再默认算「显式 keepBytes」**：`ctm run` / `ctm proxy` 原来把 `--keep-bytes` 的默认值 262144 也传进去，`planSelection` 一直当成显式预算，0.5.0 的净赚门槛在 CLI 路径等于没生效。现在只有真写了 `--keep-bytes` 才传，默认交给 `DEFAULTS`（预算不变、门槛恢复）。
- **`ctm_compact` 的「没搬」说明说真话**：净赚门槛拒搬时不再说「总量在预算内」，改说「这次净赚不够，没搬」；返回文案里的「字符」改「字节」（`saved` 本来就是字节）。
- **独立档提示**：bili 没给 `foldCount` 时不再显示「上次折叠 -1 次后还没搬过」，改为「独立档，放行」。

## 0.5.0（2026-12-17）

墓碑闸和提醒都改到「搭 bili 折叠便车」：

- **墓碑闸改成搭便车**：不再猜「快折了」（原来默认涨 16000 token 就搬，要么在新区白断一次缓存、要么 bili 一折基准重置就永远轮不到）。会话层直接看 bili 报的 `foldCount`，**每次折叠（foldCount 涨 1）刷新一次搬运机会**：折叠把老历史压成摘要、前缀已经重付过一次，墓碑趁这个窗口换掉工具结果，不再自己另开一道断点；机会不要求同一轮用掉，没搬就一直留着，下次折叠再刷新。提醒只问路（`peek`，不记账），真开口了才记下 `nudgedFold`；真搬（`consume=true`）记 `movedFold`，各记各的，互不偷额度。bili 不在或报不了状态时闸独立放行——ctm_compact 自足，折叠只是便车。装插件时若 bili 已折过几次，第一眼只立基准、不把旧折叠当机会；foldCount 倒退（bili 重启）重新立基准。
- **提醒阈值**：`CTM_REMIND_GROWTH_BYTES` 默认 131072 → **60000**（≈17.8k token），固定步长、不随窗口漂。
- **提醒与墓碑闸对齐**：新增共享 `lib/bili-state.mjs`——提醒和 `ctm_compact` 现在看同一份 bili 会话状态、同一个墓碑闸。提醒只问路（`peek`）不推进 `nudgedFold`，真开口了再由 `foldNudge` 记账；真搬（`consume=true`）记 `movedFold`，互不偷额度；早一版曾让提醒在 gate 副本上问，结果基准永不写入、每次都判 `first`，提醒永远不 fire——已改回共享同一份闸。闸没放行且没到强制通道时不再提醒，免得喊了也被 `ctm_compact` 拦下来。已真搬过的那次折叠不再喊「可以搬」。修掉 `pickSession` 认 `lastSeenAt` 的 bug（bili 真实字段是 ISO 字符串的 `lastSeen`），按 id 挑不到时按最近活跃挑。
- **窗口兜底**：DSH 会话事件里拿不到 `contextWindow` 时，用 bili 报的 `contextWindow` 补上（`window=0` 让强制通道彻底失效的问题）；再补一条绝对量兜底——窗口未知且可搬 ≥8MB 也强制提醒。
- **效率序 + 一次搬完（净赚门槛保留）**：按效率序（省得多、断点靠后的先搬）挑块，够预算缺口就停；去掉 64 KB 上限（`maxMoveBytes`）——同一个断点重算一次前缀，分批只会多断几次；**净赚门槛 `minNetGain` 原样保留**，而且断点之后所有要重付的都算进去（保留区、别的消息、后面的工具结果，不再用 4 KB 尾巴底估）：整组省下的抵不上断点之后那一段就不搬，搬了反而亏（显式 `keepBytes` 时不受这条约束）。最近 6 条、512 字节以下的不动，`capped` 只在预算仍超时出现。提醒的可搬量照旧看 `pendingChars().gainable`（净赚可搬）。
- **提醒文案改口**：去掉「不需要就忽略这行」，改成明确的「现在就调 ctm_compact」；「还在用的结果先跳过，别的照搬」——原来写成「确认不需要才跳过」，意思反了（不需要才该搬）。
- **强制通道文案说真话**：强制提醒能越闸喊，但真搬默认仍要等折叠闸放行。现在只有「强制提醒 + 闸没放行」时才在文案里写清要传 `force: true`（会多断一次缓存）；闸放行时照常说 `ctm_compact`，不怂恿白搬。
- **复核修复**：`pickFor` 空数组不再崩；bili 状态拿不到时的负缓存生效（原来失败后每步仍 2×1.5s 超时）；提醒的闸问路不再每步推进 `nudgedFold`（`peek`，真开口才记账）；proxy 的 `biliState` 负缓存生效；`decide` 跨轮判同轮改用 `turn`（拿不到才退回 `step`）；`gates` Map 超过 64 个会话淘汰最旧；host.js 注释与实现对齐。
- **垃圾块不再有特例**：换掉垃圾块同样会断缓存、要重付前缀，所以它和别的块走同一套——效率序、预算、净赚门槛、折叠闸一视同仁；挑中后一样换墓碑、进账本，之后按账本保留期（7 天全留 / 7–30 天查过的留 / 30 天后删，查过的按 3 倍留）滚动清理。`planSelection` 去掉 garbage 预填与 `|| r.garbage` 豁免，`applyTombstones` 去掉垃圾分支，`writeLedger` 不再只计数不写账本。
- **墓碑闸真搬了才记账**：`foldGate` 只问路（`peek`），`execute` 在真的搬动（`moved > 0`）之后才 `commit` 记下这次折叠；提醒喊了但总量还在预算内、一条没搬时，这次折叠不再白丢。
- **ctm_compact 输出校验修好**：`OUTPUT` schema 补上 `capped`——0.2.x 起 `execute` 的返回里就带着它，schema 却没声明，宿主按 `additionalProperties: false` 校验，真搬了一次就报 `invalid output`（12-17 14:31 真撞到，墓碑已搬走但工具调用显示失败）。新增 `test/tool-output.mjs`（13 条）守住返回键与 schema 对齐。
- **bili 状态取数放宽**：`/__bili/sessions` 冷读实测 2s 级（893 条、1.27MB，热读约 0.2s），原来 1.5s 超时会把「bili 在、只是慢」误判成 bili 不在，闸就放行、提醒提前喊（12-17 03:42 真碰到 `gate=bili-off`）。超时改 4s（`CTM_BILI_TIMEOUT_MS`），超时计时覆盖到响应体读完；失败时沿用 30s 内的上一份好数据兜底（`CTM_BILI_STALE_MS`），真离线 30s 后才算 off。代理侧 `lib/proxy.mjs` 的 biliState 也改走这份共享取数（原来自己写死 1.2s 超时），两处同一口径。
- 测试：`test/foldgate-session.mjs` 21 条（首见立基准、foldCount+1 放行、提醒不偷额度、peek 不记账、commit 才记、bili 重启重立基准、无 bili 独立放行）；`test/remind.mjs` 加闸拦截、强制越闸、可搬=0 不喊等回归（含 peek 3 条、turn 2 条）；`test/batch.mjs` 改「一次搬完 + 净赚门槛」口径 11 条；`test/budget.mjs` 保留 gainable 断言；新增 `test/tool-output.mjs` 13 条（返回键 ↔ schema）。`npm test` 22 个脚本全过。

## 0.4.5（2026-12-11）

全面审计后的 22 处修复，最高优先级三条：

- **`ctm run` 不再解开所有 HTTPS**：launcher 从 `allowAll` 换成与直连 MITM 相同的域名白名单（10 个模型站）；登录、git、npm 不再被中间人。
- **代理不再被一次异常打崩**：handler 整体 try/catch 回 500、请求体上限 64MB、上游超时 120s、响应写满背压；`x-ctm-session` 与 query 不进日志。
- **垃圾块不再直接替换**：先写账本再替换，原文可取回；并发撞库改事务 + 重试，空墓碑会重算并写回。

其余：

- 会话层保留非 text 块（图片/附件不再被整块换掉）；窗口 ×8% 预算不再被合并配置坑成固定 256KB；保留期按最近读时间；`prune` 校验参数、`--dry-run` 只预览；`show --head all` 看全文。
- MITM 黑名单大小写归一、证书签发挪到 CONNECT 应答之前（失败回 502）、`/ctm/` 学域名只收本机会话、CA 缺一半时备份重建、env 证书不覆盖用户证书、日志读取 64MB 上限。
- fold-aware 闸在 bili 重启（foldCount 倒退）时重置基准；修掉三处工具 schema 非法导致 `ctm_status` / `ctm_start` / `ctm_stop` 注册失败。

测试：19 个脚本全绿（新增「保留期按最近读」「预算不被 DEFAULTS 合并坑」两条回归）；干净目录复测通过。

## 0.4.4（2026-12-11）

- 会话层折叠感知的提示更准：第一次看到会话时不再回「没有需要搬的（门槛 0）」，而是说清楚「刚立基准，从现在起再涨够 N tok 就搬」；被闸拦下时直接显示原因（要强搬传 `force: true`），不再套一层「没有需要搬的」。
- `lib/foldgate.mjs` 的判折结果在首见时也带回 `needed`；`test/foldgate-session.mjs` 同步校准。

## 0.4.3（2026-12-11）

- 新增**会话层折叠感知**（DSH 插件里的 `ctm_compact`）：搬之前先问本地 billion-context 的 `/__bili/sessions`，只有自上次折叠涨够 `CTM_FOLD_GROWTH_TOKENS`（默认 45000）才允许新增墓碑，让断点搭它那一轮的重付；已经搬过的块每轮照旧替换，不会退回原文。bili 不在就放行；要强搬传 `force: true`，要关掉设 `CTM_FOLD_AWARE=0`。
- 测试：`test/foldgate.mjs` 11 条（首见立基准、真折前移基准、门槛、可压质量闸、无 foldCount 不推断）。

## 0.4.2（2026-12-11）

- 新增**折叠感知**（`ctm proxy --fold-aware`，默认关）：只在 billion-context 即将折叠的那一轮新增墓碑，
  让墓碑的断点代价由折叠的重付来承担；已进账本的块每轮照旧替换，不会退回原文。
- 阈值对齐 bili 的成长闸（50000 步长 / 约 22500 总量门），参数用本机 1870 条真实请求体回放拟合：
  默认 `40000 / 22500 / 1.25` 时平均每轮 0.95 次搬运、单轮平均 21.7k token、最坏 319k。
- 测试：`test/foldaware.mjs`（11 条，含真折叠后基准前移、判过不重复判）、`test/foldgate.mjs`（5 条，
  新块受闸、老墓碑照旧替换且字节不变）。

## 0.4.1（2026-12-11）

- 搬运改成**分批**：一次最多 64 KB（`maxMoveBytes`，env `CTM_MOVE_BYTES`），分几次搬完 backlog；
  单次改动只落在历史靠后的位置，下一次请求只为一小段尾巴重付，而不是从改动点起重付整段前缀。
- 选块从「最老优先」改成「**省得多、断得少**优先」：按 `bytes / (后面的内容量 + 尾巴底数)` 排序，
  大块靠后先搬；显式 `keepBytes` 仍然表示「按预算搬完」，不受 64 KB 上限约束。
- `ctm_compact` 的返回带上 `capped`，面板文案会说明「一次只搬一段」；测试补 `test/batch.mjs` 7 条。
- 新增**净赚门槛** `minNetGain`（默认 1.0）：一块省下的量必须 ≥ 它后面那段的内容量（断点代价），
  否则不搬——历史深处的旧块挪了反而亏；显式 `keepBytes` 时不受这条约束。

## 0.4.0 — 2026-12-08

提醒时机从「按窗口预算」改成「按增长步长」，跟 billion-context 的口径对齐——它不再每轮响。

- **提醒时机**：上次提醒之后新攒下的工具原文 ≥ 128 KB 才开口（固定步长，不再随窗口 8% 漂移）；距上次提醒 ≥ 20 个模型步 **且** ≥ 10 分钟；工具原文占窗口 ≥ 60% 时不管增长够不够都强制开口。
- **不再空报**：新会话第一步不再因为「没有新增」响一次；总量变少（压缩、搬家之后）新增清零，不立刻再提醒。
- 文案去掉「（这一轮没有新增）」这种口吻；日志多记 `window=` / `pct=` / `forced`。
- 环境变量：`CTM_REMIND_GROWTH_BYTES`（旧名 `CTM_REMIND_MIN_BYTES` 仍兼容）、`CTM_REMIND_COOLDOWN`、`CTM_REMIND_COOLDOWN_MS`、`CTM_REMIND_FORCE_PCT`。
- 新增 `lib/remind.mjs`（判断与文案的纯函数）和 `test/remind.mjs`（14 条断言：首轮不提、冷却期不提、接近上限强制、压缩后清零等），进 `npm test`。
- 文档：两份 README 第 9 节按新口径改写；补「API key 形态 vs 登录态」两段——带自己 key 的客户端和登录态客户端分别怎么接，别再把 401 算到代理头上。

## 0.3.0 — 2026-12-05

MITM 这一层从「能用」改到「不会坑人」，同时把它和「baseURL 转发」「会话层」的边界写进文档。

- **`--mitm-hosts` 改成累加**：以前是替换，加一个中转站就把内置的 8 个域名全顶掉。要替换用新参数 `--mitm-hosts-only`。
- **前缀模式自动学域名**：`/ctm/https://某站/...` 里写过的真实域名会记进 `mitm-hosts.json`，不必再手写 `--mitm-hosts`。
- **黑名单会过期**：握手失败不再永久拉黑，按 15 / 30 / 60 分钟退避重试；`ctm ca --install` 成功时立刻清空。新增 `ctm mitm`（查看 / `--forget <host>` / `--clear`）。
- **失败日志给命令**：直接打印「装证书」和「`ctm mitm --forget`」两条可复制的命令。
- **路径没匹配不再静默**：白名单域名解开了、但路径不在改写范围时，记一行日志。
- **`ctm env --combined`**：生成「本机根 + Windows 系统根」合并包，`ctm run` 对 `SSL_CERT_FILE` / `CURL_CA_BUNDLE` 这类替换型变量改用合并包，不再误伤别的 https；`NODE_EXTRA_CA_CERTS` 仍给单个根（追加型，安全）。
- 新增 `test/mitm-hosts.mjs`、`test/fallthrough.mjs`、`test/combined.mjs`，都已进 `npm test`。
- 两份 README 的「七种情况」一节开头新增 A/B/C 三层架构图解：会话层（插件/钩子）、转发层（baseURL）、MITM 层（系统代理），并写明「换 baseURL 的是 B，装根证书的是 C，改会话表面的是 A」。

### 其他

- 修复：代理每轮重发历史时，同一段原文复用同一个墓碑编号（发出的字节逐轮不变，不会自己打断前缀缓存；账本也不再按轮膨胀）。新增 `test/idempotent.mjs`。
- **Node 版本先拦一下**：`lib/preflight.mjs` 在任何重模块加载前检查 Node 主版本，低于 22 直接打印一句人话并退出（原来是 `node:sqlite` 找不到，报错莫名其妙）。`engines.node >= 22.16` 原本就在 `package.json` 里，这次只是让运行时也友好。
- 两份 README 在「一分钟上手」后补了一行 Node 22 的要求。

## 0.2.3 — 2026-12-05

容器里把五家 harness 真跑了一遍，顺手修掉两个只有真客户端才会踩到的兼容问题。

### 修复

- **Gemini CLI 的工具结果读不到**：新版 gemini-cli 把结果放在 `contents[].parts[].functionResponse.response.output`，旧代码只认 `.result`，于是永远搬不动。现在两个字段都认（`lib/rewrite.mjs`），并补了 `gemini-output` 回归用例。
- **OpenAI chat 形状的 `role: "tool"` 内容数组**：qwen-code 一类客户端把工具结果写成 `content: [{type: "text", text}]`，旧代码只处理字符串。现在两种都处理，并补了 `openai-tool-array` 回归用例。

### 验证

- Docker（`node:22-bookworm`）里逐个跑过 Claude Code、Codex CLI 0.174、Gemini CLI、Qwen Code、opencode：假上游 + `ctm proxy` 前缀路由，确认墓碑出现在下一轮请求里；DeepSeek Harness 是桌面应用，留在本机真机验。两份 README 顶部都加了这张实测表。

## 0.2.2 — 2026-12-05

提醒只提醒、预算按窗口——把 0.2.1 之后攒下的两件事落地。

### 新增

- **DSH 插件的提醒**（`agent/pre-step`）：每步算会话里工具结果的总量和预算，只有「上次提醒后新攒下 ≥ 一个预算」且「距上次提醒 ≥ 4 步」时才在这一轮消息尾巴追加一行 `<system-reminder>`；旧提醒会在下一步先被剔掉，历史里最多一份。**只提醒，不搬**，搬不搬仍由模型调 `ctm_compact` 决定。开关 `CTM_REMIND=0`，门槛 `CTM_REMIND_MIN_BYTES`，冷却 `CTM_REMIND_COOLDOWN`；日志写 `reminder · step=… · grown=…B · movable=…B · total=…B` 到 `ctm-inprocess.log`。
- `test/budget.mjs`：窗口到预算的换算、8 KB–512 KB 夹逼、无窗口兜底 256 KB、显式 `keepBytes` 覆盖、`pendingChars` 的 recent/minChars 口径。

### 修复

- **会话层预算与文档不一致**：`ctm_compact` 原来不给 `keepBytes` 就写死 262144 B，文档与视频都说「窗口 × 8%」。现在 `lib/session-tomb.mjs` 新增 `contextWindowTokens()` / `budgetFor()`，从最近一条 `request/context` 事件取窗口并换算（1M 窗口 → 282,696 B；拿不到窗口才退回 256 KB），`pendingChars` 同时返回 `keepBytes` 与 `windowTokens`。
- 提醒的计数口径：首次按总量、之后只数新增，并在文案里区分「又攒下 X」与「现有 Y 可搬」，避免在总量大半已被折叠时误报。

## 0.2.1 — 2026-12-03

账本坏了能自己爬回来，不用人手拆库。

### 修复

- **FTS5 索引错位导致写入报 `database disk image is malformed`**（0.2.0 实测踩到）：`lib/store.mjs` 新增 `repairStore()`，打开账本时先 `PRAGMA quick_check` 自检，不自愈不罢休；`lib/transform.mjs` 的 `writeLedger` 遇到索引损坏先重建索引再重写一次，正文一行不丢。
- 重建只动 FTS 索引（`INSERT INTO ledger_fts(ledger_fts) VALUES('rebuild')`），`ledger`/`blobs` 里的原文与哈希不动。

### 测试

- 新增 `tools/ctm-repair-test.mjs`：往 FTS 里注入幽灵条目，真复现 `malformed`，验证重建成功、写入恢复、索引与主表同步。

## 0.2.0 — 2026-12-02

把「只有一种接法」变成「七种接法」，并把并发、隔离、证书三块补硬。

### 新增

- **原生钩子档** `ctm hook claude|gemini`（`lib/hooks.mjs`）：Claude Code 走 `PostToolUse.updatedToolOutput`，按工具原形状（Bash 为 `{stdout,stderr,interrupted,isImage}`）替换结果；Gemini CLI 走 `AfterTool` 的 `decision:"deny"` + `reason`。不开端口、不装证书、不碰登录；认不出形状/解析失败/账本打不开一律安静退出 0。
- **`/ctm/<绝对 URL>` 前缀档**：任何能填 `baseURL` 的客户端写 `http://127.0.0.1:18789/ctm/https://api.deepseek.com` 即可，GET/POST 都转发。
- **启动器档** `ctm run -- <命令>`（`lib/launcher.mjs`）：临时端口起代理，只给这一条命令塞 `HTTP(S)_PROXY` 与证书环境变量，退出即收摊。
- **`ctm preset <claude|codex|gemini|qwen|opencode|aider|cursor>`**：直接打印该客户端该填的 baseURL 片段。
- **`ctm hook install <claude|gemini>`**：打印可直接粘贴的配置片段。
- **`ctm ca` / `ctm ca --install|--uninstall`**：查看根证书路径与信任状态，显式装/卸（免管理员，仅当前用户）。
- **握手失败兜底**：客户端不信任本机 CA 时，该域名只失败一次，随后自动改走隧道；记忆存在 `mitm-fallthrough.json`，跨重启有效。
- **MITM 名单**：默认只解 API 域名（DeepSeek/OpenAI/Anthropic/Google/OpenRouter/DashScope/智谱/Moonshot），其余字节级隧道。

### 变更

- **接入默认值收紧**：MITM 与「装根证书」都改成**显式开关**（`--mitm`、`--ca-install`）；不带时只跑 baseURL 转发。默认值不再替用户做「解密 HTTPS」这种决定。
- **DSH 插件隔离**：`lib/dsh-plugin.mjs` 只依赖账本/选择/会话模块，不加载代理与证书；代理改到 `lib/host.js` 里用到时才动态导入；工具注册与执行都有兜底，失败只写 `ctm-inprocess.log`，不拖垮宿主。
- **并发加固**：SQLite 开 `busy_timeout=5000`、`synchronous=NORMAL`；兜底文件改「读-并-原子写」。
- **代理身份**：新增 `inferSessionId()`，优先 `x-ctm-session`，其次 `metadata.user_id|user`，否则记 `proxy`；日志带会话名。
- **端口语义**：健康检查返回实际监听端口（支持 `--port 0`）；端口被占打印人话（共用 / `ctm run` / 换端口）。
- **`ctm env`**：打印 `NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE` / `curl --ssl-no-revoke` 两种 shell 写法。

### 修复

- `sessionId` 在块内声明导致的 `ReferenceError`（`lib/proxy.mjs`）。
- `installTrust` 把 forge 的证书对象当文件路径（`certutil` 收到 `[object Object]`）。
- `stderr` 为空 Buffer 时错误原因为空串。
- `preserveRecent=0` 时 `slice(-0)` 把全部结果当「最近」的边界 bug。
- 测试脚本 sqlite 句柄未关导致清理 `EPERM`。
- 仓库里残留的 Windows 保留名文件 `CON`。

### 说明（教训）

- v0.1.x 期间我曾把 `DEEPSEEK_BASE_URL` 写进 harness home 的 `.env` 指向本机代理，结果登录/鉴权请求也被改道，客户端直接 `ACCOUNT_SIGN_IN_REQUIRED`。**不要改全局默认地址**；要覆盖登录态客户端，用 `ctm run`（只影响那一条命令）或客户端自身代理设置。
- 钩子档改的是「刚返回」的结果，属于中段修改，**会付一次前缀缓存重算**；收益是之后每一轮都省。代理/插件档同理。想完全不付重算，就在折叠那一刻批量搬（`ctm_compact`）。

**七种情况**——每一条独立工作，互不依赖，认不出就原样放行。

- 新增原生钩子档 `ctm hook claude|gemini`（`lib/hooks.mjs`）：Claude Code 用 `PostToolUse.updatedToolOutput` 按原形状换掉工具结果；Gemini CLI 用 `AfterTool` 的 `decision:"deny"` + `reason`。不开端口、不装证书、不碰登录；stdout 只写钩子 JSON，认不出/解析失败/账本开不了一律安静退出 0。
- 新增 `/ctm/<绝对 URL>` 前缀档：任何能填 `baseURL` 的客户端写 `http://127.0.0.1:18789/ctm/https://api.deepseek.com` 即可。
- 新增启动器档 `ctm run -- <命令>`（`lib/launcher.mjs`）：临时起代理，只给这条命令塞代理与证书环境变量。
- 新增 `ctm preset <客户端>`：直接打印该客户端该填的 baseURL 片段。
- 隔离加固：DSH 插件（`lib/dsh-plugin.mjs`）不依赖代理/证书模块，代理在 `lib/host.js` 里改成用到时才加载；插件注册与执行都有兜底，失败只写日志、不把宿主拖垮；`CTM_HOME` 不可写时钩子不报错。
- 文档：两份 README 都加了「七种情况」对照表与两家钩子的配置片段。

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
- **长散文筛选公式独立盲测与边界修复**：针对 `isFullReadProse`（决定「留原文通读」还是「当场抽成墓碑」的散文加权打分）做两轮共 80 篇纯长散文测试（中英文维基正文、生活类文章，及两段式/单行无换行等真实形态），配独立裁判盲判。首测发现 `n >= 3` 段数硬门槛与单行超长即判压缩包的规则误杀「只有一两个自然段的长文」：主卷 **39/40（97.5%）**、留出验证卷 **32/40（80%）**。修正为按段数分档判定（1~2 段按平均段长、长句率与虚词率把关；单行超长须低标点率防误放压缩 JSON），并新增列表项/表格行占比 `< 0.35` 的非纯散文拦截。修复后：两位裁判一致认定的 36 篇长散文命中 **36/36（100%）**，留出卷裁判认定的 38 篇长散文命中 **38/38（100%）**、裁判判非长散文的 2 篇误放 **0**（留出卷整卷 40/40 与裁判一致），40 份代码/JSON/日志/表格等非散文误放 **0**。全量 `npm test` 通过，新增段落数回归测试。
- **主人拍板定稿口径（带小标题/步骤列表的文章仍属长散文）**：对主卷中「正文连贯但带小标题或菜谱步骤编号」的 4 篇分歧样本，主人拍板「也是文章，这种也算长散文留原文直接读」。据此撤销上面临时的「列表行占比 < 0.35」硬拦截，判定回归纯内容特征（连贯自然语言 vs 代码/JSON/配置/碎片堆砌）。按此定稿口径：主卷 40 篇长散文公式判对 **40/40（100%）**，40 份非散文误放 **0**，并新增「带步骤列表与标题的连贯菜谱文章判为长散文」回归断言，全量 `npm test` 通过。
- **工具名单豁免规则（改动 1）四链路端到端验收**：新增 `test/rule-tool-scope.mjs`（纳入 `npm test`），159 个带标准答案的用例同时过核心 `decideTomb`、DSH `auto-tomb` 真实 `tools/post-execute` 回调、Claude 原生钩子 `handleClaude`、CLI 子进程 `ctm hook claude` 四条链路：9 个名单工具（含大小写变体）遇长散文 40/40 留原文，遇代码/JSON/配置/表格/日志/搜索结果 63/63 照常搬成卡（代码卡含符号清单）；名单外命令（`ls`/`grep`/`npm test`/`git log`/`cat`/`web_search` 等）24/24 跳过散文判别照常搬；bash 的 `curl`/`wget`（含管道开头、`sudo` 前缀）遇长散文留原文、遇非散文照常搬；`CTM_AUTO_READ_EXEMPT`/`CTM_AUTO_READ_TOOLS`/`CTM_AUTO_WEB_DEFER` 开关均按预期生效。**159/159（100%）四链路判定一致**。
- **主人拍板扩充读取豁免范围（`web_search`、`bili_subtitle` 与 bash 的 `cat` 命令）**：`DEFAULT_READ_EXEMPT_TOOLS` 由 9 个扩为 11 个（新增 `web_search`、`bili_subtitle`），bash 里 `cat`（含 `sudo cat`）按读文件逻辑参与长文散文豁免（受 `CTM_AUTO_READ_EXEMPT` 控制，不受网页开关 `CTM_AUTO_WEB_DEFER` 影响）；非散文内容照常当场搬。配套修复口语字幕在 `assessProse` 中漏判的问题：`ZH_FUNC_CHARS` 补入常用口语代词与语气助词（你我他她它们/吗呢吧啊呀嘛等），使不带句号的 B 站口播字幕虚词率不再偏低。实测真实 B 站字幕 **18/18（100%）** 判为长散文留原文，40 份非散文误放仍为 **0**；`test/rule-tool-scope.mjs` 扩充上述场景并通过，全量 `npm test` 通过。
