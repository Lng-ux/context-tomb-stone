# Changelog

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
