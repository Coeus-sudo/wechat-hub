# 配置参考

## 1. 配置文件

默认读脚本同目录的 `hub.json`；`--config <path>` 可指定其它文件。示例见 [examples/hub.example.json](../examples/hub.example.json)。

> 所有路径建议写**绝对路径**。`status` 是只读的，不会创建目录；daemon 启动时会尽力创建 `outboxPath` / `logPath` / `statePath` 及三个入站文件的父目录。

### 1.1 顶层键

| 键 | 默认 | 说明 |
|---|---|---|
| `accountFile` | `''`（必填） | iLink 账号 JSON 路径。只读，绝不打印；realpath 必须落在 `WECHAT_HUB_ACCOUNT_DIR` 下 |
| `apiJsPath` | `''`（必填） | 适配器模块路径。realpath 必须等于 `WECHAT_HUB_API_JS` |
| `outboxPath` | `''`（必填） | 出站队列文件 |
| `logPath` | `''`（必填） | `hub-log.jsonl` 审计日志 |
| `statePath` | `''`（必填） | `hub-state.json`（心跳/句柄/入站快照） |
| `windowLogPath` | `''` | 可选的「窗口探针」样本文件；读不到只会记 `window_closed reason=read_error`，不拦发 |
| `windowSampleMaxAgeMs` | `7200000` | 探针样本超过该年龄视为 stale（只影响日志证据，不影响发送） |
| `dedupeWindowMs` | `1800000` | 同 `dedupeKey` 去重窗口（30 分钟） |
| `coalesceMs` | `3000` | 合并延迟：同 key 突发行到齐后再发 |
| `pollIntervalMs` | `1000` | outbox 轮询间隔 |
| `heartbeatIntervalMs` | `30000` | 心跳间隔，也是单实例判活窗口（2×） |
| `minSendIntervalMs` | `1500` | 两次发送最小间隔 |
| `burstWindowMs` / `burstMax` | `120000` / `15` | 突发保护（所有级别，含 P0） |
| `rateLimitWindowMs` | `3600000` | 级别限流窗口 |
| `rateLimits` | `{P0:0, P1:6, P2:2}` | 各级上限；`0` = 不限。示例配置里 P1 设为 50 |
| `maxAttempts` | `5` | 单条（单段）最大尝试次数，超过即 `given_up` |
| `backoffBaseMs` / `backoffMaxMs` | `30000` / `1800000` | 指数退避基数/上限 |
| `staleSendingMs` | `90000` | `sending` 行超过此年龄视为崩溃残留，恢复为 `retried` 重发 |
| `maxCharsPerMessage` | `1500` | 单条字数上限，超过自动分段 |
| `sendTimeoutMs` | `15000` | 单次 `sendMessage` 超时 |
| `useTypingTicketFallback` | `true` | 无入站 `context_token` 时用 `getConfig().typing_ticket` 兜底；再不行裸发 |
| `dryRun` | `false` | 不联网（`--dry-run` 可覆盖） |
| `maxLineBytes` | `1048576` | outbox 单行上限（有效上限还受 4MB 读块限制）；超过记 `bad_line(size_exceeded)` |
| `maxBodyChars` | `20000` | 正文上限；超长整条 `given_up`（不截断、不消耗配额） |
| `maxIdLen` | `64` | outbox `id` 最大长度 |
| `secretKeepTickets` | `8` | 脱敏池保留的 `typing_ticket` 个数（FIFO）；token 永久保留 |
| `orcaBin` | `''` | 供 `wechat-ask.ps1` / 看门狗使用的 Orca CLI 路径（也可用 `ORCA_BIN`） |
| `orcaWorktree` | `''` | 看门狗通过 `orca terminal create --worktree <值>` 拉起中台时用的工作区选择器，例如 `path:D:/WeChatHub` 或 `folder:<id>` |
| `orcaTerminalTitle` | `'微信中台'` | 看门狗创建的终端标题 |
| `gatewayChatId` | `''` | 「发信请求」chat 的 GUID（`wechat-ask.ps1` 必填） |
| `commandsPath` | `<repo>/commands.json` | 指令表路径（见 §1.4）。读不到/解析失败 → **指令全部按「未命中」处理**，其余功能正常 |
| `remindersPath` | `<repo>/reminders.json` | 提醒表路径（见 §1.5） |
| `reminderRetainDays` | `7` | `fired` 提醒保留天数（更早的在 tick 里清掉） |
| `media` | 见 §1.3 | 媒体目录、超时、白名单、保留策略 |
| `inbound` | 见下 | 入站配置 |

未知顶层键不会导致启动失败，但会在 `hub-log.jsonl` 记 `config_error reason=unknown_key`。

### 1.2 `inbound` 键

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `false` | 入站总开关；`false` 时 `status` 显示 `disabled`，不写 `inbound-state.json` |
| `inboxPath` | 脚本目录/inbox.jsonl | 入站执行队列 |
| `inboxArchivePath` | 脚本目录/inbox-archive.jsonl | baseline / 只读归档 |
| `inboundStatePath` | 脚本目录/inbound-state.json | 轮询游标与入站状态 |
| `dispatchMode` | `'live'` | `live` = 真分发；`archive-only` = 只归档（接线验证用）；其它值视为配置错误并禁用入站 |
| `pollTimeoutMs` | `35000` | `getUpdates` 长轮询超时（外层硬超时为 `2×timeoutMs+10s`） |
| `baselinePollTimeoutMs` | `5000` | baseline 阶段长轮询超时 |
| `maxBaselineRounds` / `maxBaselineMessages` | `30` / `500` | baseline 双上限，达到任一即 `blocked` + P0 |
| `maxGapMs` | `600000` | 离上次成功 poll 超过它 → 强制 baseline（停机期间消息只归档不执行） |
| `retryDelayMs` | `2000` | 前 2 次失败退避 + 单轮节奏下限；之后固定 30s |
| `maxInboundChars` | `4000` | 单条入站正文上限，超长丢弃（P2 告警） |
| `contextTtlMs` | `480000` | 入站 `context_token` 使用窗口（8 分钟，仅内存） |
| `dedupeCapacity` | `4096` | 幂等集合容量 / 启动倒读行数 |
| `requireToUserId` | `false` | **建议保持 false**。iLink 的 `to_user_id` 与账号 `userId` 语义并不一致，开启会把正常消息判成 `to_mismatch` 丢弃 |
| `forceBaseline` | `false` | 强制重跑 baseline（与 `blocked` 无关；blocked 只能人工解除，见 protocol.md） |
| `ackDelayMs` | `20000` | 分发后多久没收到 `ref=inbound:<id>` 的回复就自动回执 |
| `ackRateLimitMs` | `300000` | 自动回执全局最小间隔（5 分钟） |
| `notifyArchivedOnBaseline` | `true` | baseline 有归档且 `dispatchMode==='live'` 时，经 outbox 发 P1 提示（只含条数与时间范围） |
| `nonTextReplyCooldownMs` / `groupAlertCooldownMs` / `fromMismatchAlertCooldownMs` | `600000` / `3600000` / `3600000` | 聚合告警/引导回执冷却（内存态，重启重置） |
| `dispatch.botName` | `''` | 收件 bot 名（`--to bot:<name>`），必填 |
| `dispatch.chatId` | `''` | 收件 chat GUID（`--chat <guid>`），必填 |
| `dispatch.timeoutMs` | `30000` | `orca orchestration send` 子进程超时 |
| `dispatch.maxPendingDispatch` | `20` | 待分发队列上限；达到后暂停 poll（背压，不丢弃） |

### 1.3 `media` 键（媒体，**只放运行参数**）

媒体一共 **10 个键**，分两处、**单一来源**：

- **本节 7 个运行参数**写在 `hub.json.media`；
- **3 个策略键**（`allowDirs` / `maxBytes` / `allowedExt`）**只能**写在 `commands.json.media`（见 §1.4）。

单条消息**固定只发 1 项媒体**，没有可配置的条数上限（`maxItemsPerMessage` 已删除，写了会按未知键告警忽略）。
在 `hub.json.media` 里写那 3 个策略键会被告警（`config_error reason=unknown_key_media_policy_moved`）并**忽略**——
升级前把它们放在 `hub.json.media` 的部署，请搬到 `commands.json.media`；`hub.json.media` 里的其它未知子键按 `unknown_key` 告警忽略。

| 键 | 默认 | 说明 |
|---|---|---|
| `dir` | `<repo>/tmp/wechat-media` | 媒体根目录；入站落在 `<dir>/inbound/`。环境变量 `WECHAT_HUB_MEDIA_DIR` 覆盖它（最后生效） |
| `timeoutMs` | `90000` | `sendMedia` / `downloadMedia` 的超时（媒体专用，**不与** `sendTimeoutMs` 混用） |
| `inboundMaxBytes` | `20971520` | 入站单张图片落盘上限；超限 `download_failed(media_too_large)` |
| `retainDays` | `7` | 入站媒体保留天数（按 mtime；`0` = 不按时间删） |
| `retainMaxBytes` | `536870912` | 入站媒体目录总量上限；超限从最旧删到不超限 |
| `minSendIntervalMs` | `60000` | 出站媒体最小间隔（独立于顶层 `minSendIntervalMs`） |
| `quotaPerHour` | `6` | 出站媒体每小时上限（`0` = 不限）；超限 `throttled(reason="media_quota")`。**计数窗口复用顶层 `rateLimitWindowMs`**（默认 1 小时，不是另开的独立窗口）：改 `rateLimitWindowMs`，媒体配额窗口跟着变 |

**fail-closed**：读不到 `commands.json`，或它的 `media` 里没写 `allowDirs`，`allowDirs` 就是空 →
**出站媒体一律拒发**（`/发图` 回 `media_not_allowed`，媒体行 `given_up(media_not_allowed)`），不会因为「没配置」而放宽。
路径校验细节见 `docs/protocol.md` §1.5；失败 reason 分类见 `docs/adapter-api.md` §1.7。

### 1.4 `commands.json`（指令表，部署侧文件，不进仓库）

默认路径 `hub.json.commandsPath`（`<repo>/commands.json`，已在 `.gitignore` 里）。
**完整示例见 [examples/commands.example.json](../examples/commands.example.json)**，字段与默认值见下表。

| 字段 | 默认 | 说明 |
|---|---|---|
| `version` | `1` | 未知版本只告警 |
| `triggers` | `["/"]` | 最多 2 项。`"/"` 固定存在且不可关闭；第二项必须是 `"@<触发词> "`（大小写不敏感、必须后跟空白）。其它值告警并忽略 |
| `commands` | 全部 `enabled:false` | **代码只认固定命令表 `{发, 状态, 发图, 提醒}`**。只能开关/改名/调参；**未知命令名只告警 + 忽略，不能注入新命令** |
| `commands.<n>.enabled` | `false` | 新命令/危险命令必须手动开 |
| `commands.<n>.aliases` | `[]` | 别名（不区分大小写，最多 8 个） |
| `commands.<n>.level` | 表内默认（发 P1 / 状态 P2 / 发图 P1 / 提醒 P1） | `P0`/`P1`/`P2`，决定回复/提醒的优先级 |
| `commands.<n>.maxChars` | `20000`（发图 512） | 参数长度上限，超过按解析失败处理（夹到 `20000`） |
| `media.allowDirs` | `[]` | **出站发送白名单**（realpath 前缀匹配）；空 = 媒体发送关闭（fail-closed）。条目只认**盘符绝对路径**（`C:\...` / `C:/...`；POSIX 平台按 `/abs` 处理）：UNC/`//host/share`/`\\?\` 等双斜杠前缀、含 `..` 段、相对路径、以及 drive-less 根路径（`/abc`，在 Windows 上会随当前盘/cwd 变化）**一律 `invalid_value` 告警并丢弃该条**——写错一条只会失去那一条，不影响其它条目，也不会把白名单放宽 |
| `media.maxBytes` | `10485760` | 出站单图上限 |
| `media.allowedExt` | `.jpg .jpeg .png .gif .webp .bmp` | **入站与出站共用的扩展名白名单**：既决定能发什么，也决定收到的图片能落盘什么（不在列表里的入站图片 → `download_failed(media_bad_ext)`，文件被删） |
| `media`（单条条数） | 固定 `1` | **不是配置项**：MVP 只发单图，`media` 数组长度 > 1 一律整行 `given_up(media_too_many)`（不会静默只发第一张） |
| `acl.denyWhenBusy` | `true` | 写类命令（`发`/`发图`/`提醒`）在「进程将停（STOPPING）」或「**队列将满**」时拒执行并回「忙，稍后再试」；只读 `/状态` 不受限。「队列将满」= `pendingDispatch + 本批次已接受数 >= inbound.dispatch.maxPendingDispatch`（单看 `pendingDispatch >= 上限` 在背压停 poll 的前提下不可达，这里把真实判据写清楚） |

未知顶层键 / 未知命令名 / 类型或取值不对 → **只告警并忽略该键**（`unknown_key` / `unknown_command` / `invalid_value`），不导致启动失败。
**读不到或解析失败** → 指令全部按「未命中」处理（消息照常转发给 bot），记一条 `commands_loaded ok=false`。

#### 兼容性（行为变化与退路）—— 升级必读

- **只要 `commands.json` 存在且解析通过**（启动时读一次；改文件需重启中台才生效。哪怕四个命令全是默认的 `enabled:false`），任何以 `/` 开头（或以配置的 `@<触发词> ` + 空白开头）的入站**纯文本**都会由中台按**指令意图**处理：
  - 命中且启用 → 本机执行（`/发` `/状态` `/发图` `/提醒`），**不再投给 bot**；
  - 未启用 / 未知命令名 / 参数解析失败 → `executed_failed(command_disabled|command_parse_failed)` + 回一条用法，**同样不投 bot**；
  - 该 `messageId` **被消耗**（`executing`/`executed`/`executed_failed` 都是消耗终态），服务端重投只会记 `duplicate`。
- 换句话说：**「有没有这个文件」决定了 `/` 开头文本的语义**。主人想跟 bot 说一句以 `/` 开头的话（贴一个 `/usr/bin/...` 路径、发 `/help`、一段以 `/` 开头的 markdown）会被中台拦下，bot 看不到。
- **带图片附件的消息例外**：caption 哪怕以 `/` 开头，也**一律走原分发路径**（不解析指令，图不会丢）。
- 与 A2 的不对称：同样是不认识的 `/xxx`，**A2 放行**（照常进模型，fail-open），**A1 拦截**（回用法，fail-closed）。
- **退路**：把 `commands.json` 改名/删掉 → 恢复旧行为（所有文本照常转发）。**注意 `commands.json` 只在中台启动时读一次**，所以改名/删除后要**重启中台**才生效。只想关命令、不想改文件语义的话，把对应 `commands.<n>.enabled` 设为 `false`（同样要重启）：命令不再执行，但 `/` 开头的文本仍会被拦下并回用法——那是「触发前缀 = 命令意图」的固有语义。

### 1.5 `reminders.json`（提醒表，部署侧文件，不进仓库）

默认路径 `hub.json.remindersPath`（`<repo>/reminders.json`，已在 `.gitignore` 里）。整文件原子写（临时名随机 + `O_EXCL` 独占创建 → rename，复用中台的 `atomicWriteJson`），单写者只有中台。

```json
{
  "version": 1,
  "reminders": [
    {
      "id": "rem:<messageId>",
      "text": "提醒原文（≤ maxBodyChars）",
      "dueAtMs": 1766480000000,
      "status": "pending",
      "level": "P1",
      "createdAt": "2026-12-23T15:47:00+08:00",
      "firedAt": null,
      "originMid": "<messageId>"
    }
  ]
}
```

- `id`：`rem:<messageId>`，**幂等键**——同 id 重复创建 = 覆盖原提醒，不新增条目。
- `status`：`pending` / `fired`。`tick()` 每轮扫一次：`dueAtMs <= now` 且 `pending` → 入队 outbox（`ref:"reminder:<id>"`、`dedupeKey:"微信中台:<level>:reminder:<id>"`、`level` 取提醒自身的）→ 置 `fired` + `firedAt`。
- 清理：`firedAt` 早于 `reminderRetainDays`（默认 7 天）的条目在 `tick()` 里移除。
- 时间语法（`parseRemindTime`，确定性、无自然语言、只认本机时区）：
  - `HH:MM` / `H:MM`：今天该时刻；若 `<= now` 顺延到明天同一时刻；
  - `+Ns` / `+数字 [smh]`：相对时间（`+45` = 45 秒、`+30m`、`+2h`）；
  - `YYYY-MM-DD HH:MM` 或 `YYYY-MM-DDTHH:MM`：本机时区绝对时刻；
  - 其余（`明天9点`、带时区后缀、空串）→ 用法回复，**不落提醒**。

## 2. 环境变量

### 2.1 信任锚点（不取自 `hub.json`）

| 变量 | 默认 | 含义 |
|---|---|---|
| `WECHAT_HUB_API_JS` | `<repo>/vendor/api.js` | 允许加载的适配器文件。`hub.json.apiJsPath` 必须 realpath 指向同一文件 |
| `WECHAT_HUB_ACCOUNT_DIR` | `<repo>/accounts` | 允许读取账号的目录。`hub.json.accountFile` 的 realpath 必须在它下面 |
| `ORCA_BIN` | `D:/Program Files/Orca/resources/bin/orca.exe`（Windows）/ `orca` | Orca CLI 路径；覆盖 `hub.json.orcaBin` |

`wechat-hub.mjs` 启动时校验：`accountFile` 可读且包含 `baseUrl`/`userId`/`token`；`baseUrl` 必须是 `https://ilinkai.weixin.qq.com`（不带非 443 端口）；`apiJsPath` 与账号路径必须通过锚点校验。任一失败 → `config_error trust_check_failed` 并退出 1。

### 2.2 其它运行变量

| 变量 | 适用 | 说明 |
|---|---|---|
| `WECHAT_HUB_BODY_DIR` | hub | 入站正文临时目录，默认 `<repo>/tmp/wechat-inbound` |
| `WECHAT_HUB_MEDIA_DIR` | hub | 覆盖 `hub.json.media.dir`（媒体落地/出站建议目录；**不是**信任锚，白名单来自 `commands.json.media.allowDirs`） |
| `WECHAT_HUB_STUB_DIR` | hub / tests | 测试桩目录（尾斜杠自动处理），默认 `<repo>/tmp/stub` |
| `WECHAT_HUB_TEST_STUB=1` | hub / tests | **仅测试**：允许 `apiJsPath` 落在 `WECHAT_HUB_STUB_DIR` 下；生产不要设置 |
| `WECHAT_HUB_TEST_FAKE_ORCA=1` | hub / tests | **仅测试**：用 `WECHAT_HUB_STUB_DIR/fake-orca.mjs` 代替 Orca CLI |
| `WECHAT_HUB_WORKTREE` | watchdog | 覆盖 `hub.json.orcaWorktree` |
| `WECHAT_HUB_TERMINAL_TITLE` | watchdog | 覆盖 `hub.json.orcaTerminalTitle` |
| `WATCHDOG_HUB_ARGS` | watchdog | **仅测试**：追加到 `orca terminal create --command` 的 hub 参数 |
| `WECHAT_ASK_TMP` | wechat-ask.ps1 | 正文临时目录，默认 `%TEMP%/wechat-ask` |
| `ORCA_BIN` | hub / watchdog / ask / supervisor | Orca CLI |
| `ORCA_CLI_COMMAND` | supervisor | Orca CLI 候选之一 |
| `NODE_BIN` | supervisor | node.exe 路径（优先于默认路径/PATH） |
| `MAILBOX_DIRECT_*` | mailbox-direct | 见 §5 |

## 3. 账号文件

`accountFile` 指向一个 JSON（目录受信任锚 `WECHAT_HUB_ACCOUNT_DIR` 保护，文件只读）：

```json
{
  "baseUrl": "https://ilinkai.weixin.qq.com",
  "userId": "the logged-in account's user id",
  "token": "the ilink token",
  "typing_ticket": "optional bootstrap ticket"
}
```

- `baseUrl` 只允许 `host = ilinkai.weixin.qq.com`，协议 `https:`，端口空或 `443`。
- `token` 会被加入脱敏池：此后 stdout/stderr/hub-log 中出现该字符串会被替换成 `<redacted:len=N>`。
- 账号文件权限请设为仅当前用户可读（Windows：在文件属性/ACL 中移除其它用户；Linux：`chmod 600`）。

## 4. 配套脚本参数

### 4.1 `wechat-send.ps1`

| 参数 | 必填 | 说明 |
|---|---|---|
| `-Level` | 是 | `P0` / `P1` / `P2` |
| `-Project` | 是 | 项目名（元数据） |
| `-Title` | 是 | 标题（**不会出现在微信文本里**；只参与默认 `dedupeKey` 哈希） |
| `-Body` / `-BodyFile` | 二选一 | 正文，或 UTF-8 文件（自动去 BOM） |
| `-Origin` | **生产必填** | `hub` / `watchdog` / `gateway`。脚本不校验，漏传会被中台闸门拒收成 `rejected` |
| `-GateId` | 否 | 元数据；空时默认 `dedupeKey = <Project>:<Level>:<sha1(Title)前12位>` |
| `-DedupeKey` | 否 | 去重键（30 分钟窗口） |
| `-Ref` / `-Type` | 否 | 元数据；总机回复必须带 `-Ref "inbound:<消息id>"` 与 `-DedupeKey "wechat-inbound-reply:<消息id>"`，中台才能消除自动回执 |
| `-Config` | 否 | 指定 `hub.json`（默认脚本同目录）；找不到/解析失败/无 `outboxPath` → 退出码 2 |
| `-OutboxPath` | 否 | 直接指定 outbox（测试用，给了就不读配置） |
| `-DryRun` | 否 | 只把将写入的 JSON 打到 stdout，不落盘 |

退出码：0 成功；2 参数/配置错；1 追加失败（不重试）。

### 4.2 `wechat-ask.ps1`

| 参数 | 必填 | 说明 |
|---|---|---|
| `-Text` | 是 | 想发到主人手机的正文 |
| `-Why` | 是 | 为什么发（会进 subject，前 40 字截断并净化） |
| `-Urgency` | 否 | `normal`（默认）/ `high` |
| `-Config` | 否 | 指定 `hub.json`（默认同目录） |

从 `hub.json` 读取 `gatewayChatId`、`inbound.dispatch.botName`、`orcaBin`（可用 `ORCA_BIN` 覆盖）。`gatewayChatId` 缺失或不是 GUID、`botName` 为空 → 直接 exit 2（fail-closed）。

它调用 `orca orchestration send --to bot:<botName> --chat <gatewayChatId> --type question --subject "发信请求 / <Why>" --body-file <tmp> --json`。正文临时文件在 `finally` 中删除，启动时顺带清理 10 分钟前的残留。

### 4.3 `watchdog.mjs`

```
node watchdog.mjs [--config <hub.json>] [--pause-file <path>] [--log-dir <dir>]
node watchdog.mjs --once [--dry-run] [--no-emergency]
```

- `--once`：只跑一轮并打印 JSON；`--dry-run`：只判断不动作。
- `--log-dir`：把 `watchdog-log.jsonl` / `watchdog-state.json` 写到别处（测试用）。
- 默认日志/状态写在 watchdog 同目录；`watchdog.pause` 存在即暂停。
- 拉起中台命令：`orca terminal create --worktree <orcaWorktree> --title <orcaTerminalTitle> --command "node <repo>/wechat-hub.mjs" --keep-open --json`。`orcaWorktree` 为空时会返回 `orca_worktree_not_configured` 并记失败。

### 4.4 `hub-supervisor.ps1`

```
powershell -ExecutionPolicy Bypass -File hub-supervisor.ps1 [-DryRun]
```

一轮做的事情：`supervisor.pause` 存在 → `paused`；确认 Orca 已就绪（**不就绪只记 `wait_orca` 结束本轮，不主动启动 Orca**）；`watchdog.mjs` 未运行则隐藏启动（`watchdog.pause` 存在则跳过）；环境变量 `MAILBOX_DIRECT_SESSION_ID` 或 `MAILBOX_DIRECT_NATIVE_ID` 已设置时，`mailbox-direct.mjs` 未运行则隐藏启动；写一行 `tick_ok` 快照。**它从不直接启动中台。**

- `supervisor.pause`：跳过本脚本的全部动作。
- `supervisor.lock`：单实例锁（5 分钟未更新的锁视为陈旧）。
- 每行日志写 `supervisor-log.jsonl`，超过 512KB 轮转为 `.1`。

## 5. 可选：mailbox-direct

> **已被 `examples/pi-extension/wechat-commands.ts` 取代，只保留兼容**（原因见 README「安全模型」与源文件头）。新部署用扩展，**两套触发词不要同时启用**。

只有显式配置才会运行；没有 `MAILBOX_DIRECT_SESSION_ID` / `MAILBOX_DIRECT_NATIVE_ID` 且没传 `-Config` 时，脚本会记一条 `not_configured` 并退出 0。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `MAILBOX_DIRECT_DB` | `%APPDATA%/orca/agent-session-domain.db` | Orca 会话库（只读） |
| `MAILBOX_DIRECT_SESSION_ID` | `''` | 要 tail 的 Orca 会话（chat）id |
| `MAILBOX_DIRECT_NATIVE_ID` | `''` | 直接指定 pi 会话 `.jsonl`（跳过 DB；必须在 `MAILBOX_DIRECT_SESSIONS_PREFIX` 下） |
| `MAILBOX_DIRECT_SESSIONS_PREFIX` | `~/.pi/agent/sessions/` | 允许的会话文件目录前缀 |
| `MAILBOX_DIRECT_TRIGGER` | `@owner` | 触发前缀（大小写不敏感；必须后跟空白 + 正文） |
| `MAILBOX_DIRECT_STATE_DIR` | 脚本同目录 | 状态/锁/日志目录 |
| `MAILBOX_DIRECT_SEND_PS1` | 同目录 `wechat-send.ps1` | 入队脚本 |
| `MAILBOX_DIRECT_POLL_MS` | `1000` | 轮询间隔（≥200） |
| `MAILBOX_DIRECT_MAX_TEXT` | `hub.json.maxBodyChars` | 正文上限 |

首次运行会 attach 到会话文件末尾（不发历史）；按 `entry.id + timestamp` 做幂等；日志与状态只存短哈希与字节水位，不存正文。

## 6. 微信总机（Orca bot）配置

1. **建 bot**：在 Orca 里（或让现有 bot 调 `orca bot create --offer --name 微信总机 --purpose "<一句话>"`，由主人在卡片上确认）创建一个名为 `微信总机` 的 bot。
2. **写规则**：把 [examples/gateway-soul.zh.md](../examples/gateway-soul.zh.md) 中的占位符替换成实际路径/名称，保存为该 bot 的 `SOUL.md`（Orca 里 bot 主目录的 `SOUL.md`；不要直接改 `bot.json`，那是 Orca 管理的）。
3. **建固定通道**：
   - 主人来信：`orca orchestration send --to bot:微信总机 --chat new --type handoff --subject "主人来信" --body-file <说明文件> --json`
   - 发信请求：`orca orchestration send --to bot:微信总机 --chat new --type question --subject "发信请求" --body-file <说明文件> --json`
   - 用 `orca bot chats --bot 微信总机 --json` 读各 chat 的 `id`；标题可用 `orca chat rename` 修改。
4. **填 hub.json**：
   - `inbound.dispatch.botName = "微信总机"`
   - `inbound.dispatch.chatId = <主人来信 chat id>`
   - `gatewayChatId = <发信请求 chat id>`
5. **给中台 Orca 身份**：用 Orca 终端启动中台（见 [deployment-orca-windows.md](deployment-orca-windows.md)），中台才能得到 `term_<uuid>` 句柄完成入站分发。
6. **SOUL 必须包含的要点**：读取 `outbox.jsonl` 判断是否已回复；回复总是 `-Origin gateway -Ref "inbound:<id>" -DedupeKey "wechat-inbound-reply:<id>"`；同一封来信默认只回一条；`wechat-ask.ps1` 请求先做「该不该打扰/重复/合并/夜间静默」判断；只发给主人本人；不修改 outbox / 不伪造 origin。
## 7. A2：pi 扩展（可选，0 token 直达）

`examples/pi-extension/` 是一个 pi 扩展：在 Orca chat 里打 `/发 <文字>` 会被扩展在 `input` 事件层截住，
直接入队 `wechat-send.ps1` 并返回 `{ action: "handled" }`——**不启动 run、不进模型、0 token**。
安装/灰度/回滚见 [examples/pi-extension/README.md](../examples/pi-extension/README.md)，
链路与风险见 [docs/architecture.md](architecture.md) §7 与 [docs/security.md](security.md) §5.1。

全部配置都有安全默认值（**不给就基本不生效**，fail-open），两个来源、**同一套键**：

```
进程环境变量（非空）  >  配置文件同名键  >  内置默认值
```

- **环境变量**（`WECHAT_HUB_EXT_*`，见下表）优先级最高；
- **配置文件** `wechat-commands.json`（见 §7.1）只补「环境变量没给」的键。它的用途是**不能重启 Orca 时也能灰度**：
  Orca 在跑时新设的 User 级 env 进不了已在运行的 pi 子进程，而配置文件是每次 `input` 现读的（改即生效、删即停用）。

| 变量 | 默认 | 说明 |
|---|---|---|
| `WECHAT_HUB_EXT_CONFIG` | 空 | **配置文件路径（仅 env 支持，配置文件里不认这个键）**。设了就以它为准且**不再回退**；设了但文件不存在 → 空配置 + 一条告警。不设则按 §7.1 的顺序找 `wechat-commands.json` |
| `WECHAT_HUB_EXT_BOT_DIRS` | 空 | **必填**。允许生效的 bot 主目录白名单（`;` 分隔；Windows 建议只用 `;`，posix 也可用 `:`）。**为空 = 扩展整体不生效**；目录可以是 bot 主目录或其子目录（如 `<bot-cwd>/.pi`）。灰度先只给一个目录 |
| `WECHAT_HUB_EXT_SEND_PS1` | 扩展同目录的 `wechat-send.ps1` | 入队脚本绝对路径（部署时按实际填，如 `<repo>/wechat-send.ps1`）；不存在 → 一律 `continue` |
| `WECHAT_HUB_EXT_PAUSE_FILE` | 扩展同目录的 `wechat-commands.pause` | 暂停文件：文件存在 → 所有指令直接 `continue`（不卸载扩展也能一步停用） |
| `WECHAT_HUB_EXT_TRIGGER` | 空 | 可选触发词（如 `@<trigger>`）。配置后支持 `@<trigger> /发 <文字>`（大小写不敏感、必须整词 + 空白）。**为空时只认 `/`**——公开仓库不放具体触发词，也避免与 `mailbox-direct` 撞车 |
| `WECHAT_HUB_EXT_MAX_TEXT` | `4000` | 正文最大字符数（`Array.from` 计字符）；超过 → `continue`。上限夹到 `20000`（argv 长度保护） |
| `WECHAT_HUB_EXT_TIMEOUT_MS` | `15000` | 发送脚本超时（毫秒），范围 `1000`–`120000`；超时即 `continue` |
| `WECHAT_HUB_EXT_SEND_CMD` | 空 | **仅自测/特殊部署**：覆盖解释器（默认 Windows `powershell.exe`、其它平台 `pwsh`）。设置后 argv 变成 `<SEND_CMD> <SEND_PS1> -Origin gateway …`（不带 `-NoProfile -File`） |

扩展只支持 `/发 <文字>`（A2 MVP）：不做 `/发图`、`/提醒`、贴图（要读本机文件/定时器的能力只能在 A1 提供）。

### 7.1 配置文件 `wechat-commands.json`（env 的替代/补充）

**找哪个文件**（第一个「读到」的为准；**每个 `input` 事件都重新找、重新读**，无缓存）：

| 顺序 | 路径 | 说明 |
|---|---|---|
| ① | `WECHAT_HUB_EXT_CONFIG` 指定的路径 | 设了就以它为准：存在则用；设了但不存在 → 空配置 + 一条 stderr 告警，**不再**往下找 |
| ② | `<扩展文件所在目录>/wechat-commands.json` | 即装扩展时复制的目录（本机通常 `~/.pi/agent/extensions/`）。**灰度写这里** |
| ③ | `<pi agent dir>/wechat-commands.json` | `<pi agent dir>` = `PI_CODING_AGENT_DIR`，未设则 `<home>/.pi/agent` |

②③ 都不存在 → 空配置（扩展不生效，不告警）。文件在部署侧生成，**不进仓库**（示例一律用 `<...>` 占位）。

**格式**：JSON 对象。键可写**短 camelCase** 或**环境变量名**，同一键两种都写了 → **camelCase 优先**。

| camelCase | 等价环境变量 | 类型 | 说明 |
|---|---|---|---|
| `trigger` | `WECHAT_HUB_EXT_TRIGGER` | string | 可选触发词（`@x`），默认空 = 只认 `/`；整词 + 空白，大小写不敏感 |
| `botDirs` | `WECHAT_HUB_EXT_BOT_DIRS` | string | **必填**。bot 主目录白名单，**多个目录用 `;` 分隔的单个字符串**（不是 JSON 数组）；为空 = 扩展不生效 |
| `sendPs1` | `WECHAT_HUB_EXT_SEND_PS1` | string | `wechat-send.ps1` 绝对路径；默认扩展同目录的 `wechat-send.ps1` |
| `pauseFile` | `WECHAT_HUB_EXT_PAUSE_FILE` | string | 暂停文件路径（存在即全部 `continue`）；也可来自配置文件，用于秒级停用。**必须写绝对路径**（扩展不做 `~` 展开，写成 `~/...` 会静默失效） |
| `sendCmd` | `WECHAT_HUB_EXT_SEND_CMD` | string | 仅自测/特殊部署：覆盖解释器 |
| `maxText` | `WECHAT_HUB_EXT_MAX_TEXT` | number 或数字字符串 | 正文最大字符数，默认 `4000`，夹到 `20000` |
| `timeoutMs` | `WECHAT_HUB_EXT_TIMEOUT_MS` | number 或数字字符串 | 发送脚本超时（毫秒），默认 `15000`，范围 `1000`–`120000` |

```json
{
  "botDirs": "<bot-cwd>;<bot-cwd2>",
  "sendPs1": "<repo>/wechat-send.ps1",
  "pauseFile": "<扩展目录绝对路径>/wechat-commands.pause",
  "trigger": "@<trigger>",
  "maxText": 4000,
  "timeoutMs": 15000
}
```

**读取规则（全部 fail-open，绝不抛、绝不吞消息）**：

- 文件不存在 = 空配置（正常状态，不告警）；
- JSON 语法错 / 根不是对象 = 一行告警 + 按空配置处理；
- 未知键、类型不对、数字键给了非数字 = **每个只写一行 stderr 告警并忽略该键**，不影响其它键；
- 环境变量非空时，文件里的同名键被忽略（优先级见 §7 开头）；
- 扩展日志多一个 `cfgSrc: "file" | "env"` 字段（只表示这次配置是否由配置文件补的，不含任何路径或正文）。
- **例外（如实说明）**：配置相关的 stderr 告警会带上**配置文件自身的路径**（`... ignored key=… file=<path>`），
  方便部署者定位；**正文、媒体路径、凭据一律不进日志**。若本机多用户且不希望路径进 stderr，请把 stderr 只重定向给可信终端。

**灰度/回滚**（配合 §7 的 env 表使用，详见 `examples/pi-extension/README.md`）：扩展文件本身换新版仍需重启对应 bot chat；
**配置**不需要——写入/修改 `wechat-commands.json` 下一条消息就生效，删掉它立即停用（回到「未配置」），
要秒级开关用 `pauseFile`。彻底回滚 = 删扩展文件 + 删配置文件 + 清 `WECHAT_HUB_EXT_BOT_DIRS`。
