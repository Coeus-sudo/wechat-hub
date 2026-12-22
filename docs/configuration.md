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