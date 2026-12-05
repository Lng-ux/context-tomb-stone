# 0.3 待办（2026-12-05 夜；六条全部实现，随 0.3.0 发布）

顺序按「先修 bug，再做体验，最后做加法」。每条都写清决定，不留二次讨论。

## ✅ 1. `--mitm-hosts` 应该累加，不是替换

- 现状：`bin/ctm.mjs:199` `arg(flags, '--mitm-hosts', DEFAULT_MITM_HOSTS.join(','))`，用户加一个中转站就顶掉默认三家。
- 改成：默认三家 + 用户给的；要替换用 `--mitm-hosts-only`。
- 验收：`--mitm-hosts api.xxx.com` 后日志显示「解开 4 个域名」。

## ✅ 2. 握手失败要给可复制的下一步

- 现状：`lib/mitm.mjs:47` 只说「以后走隧道」。
- 改成一行可执行提示：
  `[ctm:mitm] api.xxx.com 握手失败（客户端不信任根证书）→ 装：ctm ca --install；或加：--mitm-hosts api.xxx.com`

## ✅ 3. 前缀模式自动学域名（消掉「中转站要背参数」）

- 触发：请求走 `/ctm/https://host/...` 且 host 不在名单。
- 动作：写进 `<状态目录>/mitm-hosts.json`（持久），并立刻用于本次。
- 理由：URL 里已经明写真实 host，零猜测；不会像「自动扫描配置」那样把认证端点误圈进来。
- 不做的：全量解密、扫描客户端配置文件（要扫描也只做只读的 `ctm mitm --scan` 打印建议）。

## ✅ 4. `mitm-fallthrough.json` 过期重试（他批准的）

记录格式从 `["host"]` 改成 `[{ host, until, tries }]`。

- 基准：**15 分钟**。
- 退避：15 → 30 → 60 分钟，**封顶 1 小时**，不无限涨。
- 立即解除：`ctm ca --install` 成功后清空整份名单（装了证书还黑着是设计疏忽）。
- 手动：`ctm mitm --forget <host>`，`ctm ca` 里顺带显示当前黑名单。
- 为什么 15 分钟：装证书是几十秒的事，装完最多等一刻钟；而每次重试最多报一次证书错，一小时一次不烦人。
- 兼容：读到旧格式（字符串数组）按「已过期」处理，下次失败再按新格式写。

## ✅ 5. 白名单命中但路径没匹配时记一行【他 22:41 说过「等会可以试着加上」】

- 现状：域名解开、路径不在 `CHAT_PATH` 就静默放过。
- 改成：`[ctm:mitm] host 已解开，但路径不在改写范围（只改 chat/messages/responses/generateContent）`，每 host 只记一次。
- 理由：静默失效比报错更难查。

## ✅ 6. `ctm env --combined`

- 生成「我的根 + 系统根」合并的 `combined-ca.pem`，让 `SSL_CERT_FILE` / `CURL_CA_BUNDLE` 这类**替换型**变量不再误伤别的 https。
- 现状风险：`lib/launcher.mjs:11-27` 六个变量全指向只有我们自己根的 `root-ca.pem`；Node 的 `NODE_EXTRA_CA_CERTS` 是追加没事，但 curl/Python/git 会被误伤。
- 已实现：`lib/ca.mjs` 的 `buildCombinedBundle`（PowerShell 导出两处 Root 库 → DER 转 PEM → 去重合并，缓存到 `combined-ca.pem`，`--refresh` 重导）；`proxyEnv(port, caFile, bundleFile)` 对替换型变量用合并包；`ctm env --combined` 打印写法。实测 60 张系统根 + 1 张本机根。

## 记账

- 以上都还没动代码，只在计划里。
- 做完 1–4 再考虑发 0.3（他定过：不主动发版）。
