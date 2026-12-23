# 协议与状态机

## 1. `outbox.jsonl`（出站队列）

append-only JSONL。每个 `id` 的最后一行代表当前状态（last-wins）。第一行由生产者写入，之后的状态行由中台追加。

### 1.1 首行（生产者写入）

```json
{"id":"msg_20261219_144300_a1b2","level":"P1","project":"demo","ref":"","type":"",
 "gateId":"selftest-1","dedupeKey":"demo:P1:selftest-1","title":"标题","body":"正文全文",
 "origin":"hub","createdAt":"2026-12-19T14:43:00+08:00","state":"queued",
 "clientId":"hub-20261219_144300_a1b2"}
```

| 字段 | 说明 |
|---|---|
| `id` | 幂等标识；字符集 `[A-Za-z0-9_.:-]`，长度 ≤ `maxIdLen`（默认 64）。`wechat-send.ps1` 生成 `msg_<yyyyMMdd_HHmmss>_<4位随机hex>` |
| `level` | `P0` / `P1` / `P2` |
| `body` | 正文全文（唯一会发到微信的字段；`title` 不会发） |
| `dedupeKey` | 去重键；窗口内同 key 只真正发一条，其余合并 |
| `origin` | **闸门**：`hub` / `watchdog` / `gateway` 之一；缺失或其它值 → `rejected` |
| `clientId` | 分段时每段派生 `<clientId>-p<n>` |
| `ref` / `type` / `gateId` / `project` / `title` | 元数据，透传/审计用；hub 不把 `title` 发出去 |
| `media` | **可选**，出站媒体数组，见 §1.5；带 `media` 时 `body` 可为空 |

**重要**：`title` 不进入微信文本；想让手机上看到标题，请把标题写进 `body` 的第一行。

### 1.2 状态行

状态行必有 `id`、`state`、`at`。可能附带的字段：

| 字段 | 出现于 | 含义 |
|---|---|---|
| `reason` | `failed` / `throttled` / `given_up` / `retried` / `rejected` | 机器可读原因 |
| `attempt` / `part` | 分段相关状态 | 第几次尝试 / `i/N` 段 |
| `clientId` | 分段相关状态 | 该段稳定客户端 id |
| `ret`, `errcode`, `errmsg`, `httpStatus` | `failed` / `delivered` | 接口返回摘要（`errmsg` 已脱敏） |
| `notBefore` | `throttled` | 何时可再试 |
| `messageId` | `delivered` | 单段：该段 message_id；整条终态使用最后一个分段 |
| `messageIds` | `delivered`（整条终态） | 全部分段的 message_id |
| `dedupeCount` | 状态行 | 已合并的同类条数（决定 `(+N 条同类)` 后缀） |
| `mergedInto` | `deduped` | 主消息 id |
| `dryRun` | 状态行 | 是否 dry-run |
| `mediaName` / `mediaBytes` / `mediaKind` | 媒体行的 `sending` / `delivered` / `given_up` / `throttled` | 审计用：文件 **basename**、字节数、`image`。**绝不出现在状态行里的绝对路径** |

### 1.3 状态机

```
queued ──(可发)──> sending ──(成功)──> delivered(messageId)
   │                  │
   │                  └─(失败)──> failed ──(未到 maxAttempts)──> throttled(reason="backoff") ──> retried ──> sending …
   │                                          └─(到 maxAttempts)──> given_up
   ├─(限流/节流/合并延迟未到点)──> throttled(reason="rate_limit"|"min_interval"|"burst"|"coalesce")
   ├─(同 dedupeKey 窗口内已有主消息)──> deduped(mergedInto=<主消息 id>)
   └─(origin 非法)──> rejected(reason="ungated")   [不可复活]
```

- **成功判定**：`ret` 缺省或 0 且 `errcode` 缺省或 0 且返回里有 `message_id` / `msg_id` / `svr_id` 之一。缺 message_id 记 `failed(no_message_id)`，不算 delivered。
- **`errcode:-14`**（会话过期）：直接 `given_up`，不重试，并记 `auth_invalid`。
- **分段**：每段单独判定；只有全部段都 `delivered`，整条才算终态 delivered（带 `messageIds`）。中间段成功写普通 `delivered` 行（带 `part:"i/N"`），重放时按 `part` 还原。
- **`rejected` 不可复活**：一旦某 id 被写成 `rejected`，后续追加 `queued` / `throttled` / `retried` / `sending` 都会被忽略；只接受其它终态/审计行。
- **`given_up`**：达到 `maxAttempts`、`errcode:-14`、正文超长、正文为空等。`given_up` 后同 id 不可重发（需要新 id）。
- **stale sending**：启动时与运行期检查超过 `staleSendingMs` 的 `sending` 行，恢复为 `retried` 并重发（本进程正在发的不算）。

### 1.4 限流、去重与合并

- **级别配额**：`rateLimits[level]` / `rateLimitWindowMs`（默认 P0=0 不限、P1=6、P2=2）。`0` 表示不限。
- **突发保护**：`burstWindowMs` 内所有级别最多 `burstMax` 次尝试（默认 120s / 15 次），对 P0 同样生效。
- **最小间隔**：两次发送尝试至少间隔 `minSendIntervalMs`。
- **合并延迟**：新消息先等 `coalesceMs`（默认 3s），让同 `dedupeKey` 的突发行到齐后再判定合并/发送。
- **去重**：`dedupeWindowMs`（默认 30 分钟）内，同一 `dedupeKey` 的第二条起记 `deduped`；主消息发送（或已送达后到达的同类）末尾追加 ` (+N 条同类)`。
- **退避**：失败后按 `backoffBaseMs × 2^(attempt-1)` 退避，封顶 `backoffMaxMs`；`throttled(notBefore, reason="backoff")` 到期后写 `retried` 再发。

### 1.5 媒体出站（`media` 字段）

首行**只多一个可选字段** `media`：

```json
{
  "id":"msg_…","level":"P1","project":"微信中台","ref":"inbound:<mid>","type":"reply",
  "dedupeKey":"wechat-inbound-reply:<mid>","title":"","body":"",
  "origin":"gateway","createdAt":"…","state":"queued","clientId":"hub-…",
  "media":[{"path":"<绝对路径，发送白名单目录内>","mime":"image/jpeg","kind":"image"}]
}
```

规则（按顺序）：

1. **形状**：`media` 可选数组；元素为 `{path: string(必填), mime: string(可选，空串=由扩展名推断), kind: 'image'(MVP 唯一值)}`。中台只做「数组 + 截断 + 白名单字段清洗」，不解析任何线上形状。
2. **条数（硬规则）**：`media.length > 1` → 首行即 `given_up(reason:"media_too_many")`，不发送、不消耗配额（MVP 固定单图，没有可配置的条数上限）。
3. **body 可空**：`media` 存在时 `body` 缺省/空字符串合法（不走 `body_empty`）。无 `media` 的行行为不变。
4. **不拆段**：`splitParts` / `maxCharsPerMessage` 只作用于 `body`；`media` 不参与分段。媒体行 `body` 非空且超 `maxCharsPerMessage` → `given_up(reason:"media_text_too_long")`（MVP 不把一张图拆成多段，也不重复发同一张图）。
5. **发送前预检**（全部在 hub 侧完成，不通过即 `given_up`，不落发送日志原文）：文件 **realpath** 必须落在 `media.allowDirs` 之一之下（`..` 段、非绝对路径、符号链接/junction 逃逸一律拒），扩展名 ∈ `media.allowedExt`，大小 ≤ `media.maxBytes`。**UNC / 设备路径**（`\\host\share`、`//host/share`、`\\?\`）在词法层直接拒（不触发任何 fs 调用，避免对远端发起 SMB 连接）。`media.allowDirs` 的**条目**走同一道词法门：只认盘符绝对路径（`C:\…`/`C:/…`，POSIX 平台按 `/abs`），UNC/双斜杠前缀、含 `..` 段、相对路径、drive-less 根路径的条目在加载时告警丢弃。逐条 reason 见 `docs/adapter-api.md` §1.7。
6. **一次调用 = 一次尝试**：hub 对媒体行**绝不自动重试**。失败一律 `given_up`，reason 分类表见 `docs/adapter-api.md` §1.7；成功写 `delivered`（带 `messageId`）。
7. **风控节流**（唯一会产生 `throttled` 的媒体状态）：`media.quotaPerHour`（默认 6，0=不限）→ `throttled(reason:"media_quota")`；`media.minSendIntervalMs`（默认 60000，独立于 `minSendIntervalMs`）→ `throttled(reason:"media_min_interval")`。配额只计「真的调了 `sendMedia`」的次数。
8. **崩溃恢复**：进程死在发送中（最后一行是 `sending`）时，媒体行恢复为 `given_up(reason:"media_stale")`，**不重发**（无法确认图是否已发出，重发会让主人收到两张）。纯文本行的 stale `sending` 仍是原来的 `retried` 行为。
9. **脱敏**：`sending` / `delivered` / `given_up` / `throttled` 行可带 `mediaName`（`path.basename`）、`mediaBytes`（数字）、`mediaKind`；**禁止**出现 `path` 原值。`media[].path` 只存在于首行（生产者写的本地数据文件，与 `body` 原文同级）。
10. **旧行兼容**：无 `media` 的老行=纯文本，行为一字不变。

媒体行的状态机（reason 不在此重复：失败分类表见 `docs/adapter-api.md` §1.7，配额/间隔的 reason 见上面第 7 条）：

```
queued ──> sending ──(成功)──> delivered(messageId, mediaName/mediaBytes/mediaKind)
   │          └─(任何失败)──> given_up
   ├─(媒体配额/间隔未到)──> throttled
   └─(预检不通过)──> given_up（不写 sending，不消耗配额）
```

配置落点（**单源**）：运行参数 `media.dir`（env `WECHAT_HUB_MEDIA_DIR` 覆盖）/`timeoutMs`/`minSendIntervalMs`/`quotaPerHour` 在 `hub.json.media`；3 个策略键 `media.allowDirs`（默认 `[]` = 媒体发送关闭）/`maxBytes`/`allowedExt` **只在 `commands.json.media`**（见 `docs/configuration.md` §1.3/§1.4）。

## 2. `hub-log.jsonl`

必备键：`at`（本地时间带时区）、`event`、`id`（进程级事件为 `null`）。不含正文与凭据。

主要事件：

- 出站：`start` `stop` `bad_line` `dedupe_merged` `deduped` `throttled` `rate_limited` `sending` `delivered` `failed` `retried` `given_up` `window_closed` `auth_invalid` `dry_run_send` `recover` `config_error`
- 入站：`inbound_disabled` `inbound_baseline_start` `inbound_baseline_reset` `inbound_baseline` `inbound_baseline_failed` `inbound_baseline_truncated` `inbound_baseline_archived_notified` `inbound_received` `inbound_poll` `inbound_poll_failed` `inbound_poll_watchdog` `inbound_dispatching` `inbound_dispatched` `inbound_dispatch_failed` `inbound_dispatch_unknown` `inbound_no_handle` `inbound_dispatch_no_bot` `inbound_dispatch_no_chat` `inbound_ack_armed` `inbound_ack_enqueued` `inbound_ack_skipped` `inbound_dropped` `inbound_backpressure` `inbound_backpressure_cleared` `inbound_body_swept` `inbound_loop_stopped` `inbound_auth_invalid` `inbound_state_reset` 等

`bad_line.reason`：`json_parse` | `not_object` | `missing_id` | `bad_id` | `missing_state` | `size_exceeded`（带文件累计行号 `lineNo`，不记原始行）。

`config_error.reason`：`read_failed` | `parse_failed` | `unknown_key` | `invalid_level` | `trust_check_failed` | `already_running` | `account_load_failed` | `api_module_load_failed` | `tick_error` | `daemon_fatal` 等。

证据字段（只写日志，不写 outbox）：`textLen`、`dedupeSuffix`、`windowOk` / `windowReason`、`context` / `contextSource` / `ticketLen`、`dryRun`。

## 3. 入站

### 3.1 `inbox.jsonl`（执行队列）

通用字段：`at` / `action` / `messageId` / `mode`。`action` 枚举：`received` / `dispatching` / `dispatched` / `dispatch_failed` / `download_failed` / `executing` / `executed` / `executed_failed` / `executed_unknown` / `dropped` / `duplicate` / `archived`。

- `text`（原文）只出现在 `received` 行（live 路径）。`archived` 行只写 `textPreview`（≤200 字截断预览）；`dropped` 行不存原文。
- `media`（可选，图片消息）：只记 `{kind:"image", count:1}`，**不记路径、不记 basename、不记线上字段**（见 §3.9）。
- `command` / `commandId`（可选，指令尝试）：canonical 名（`发`/`状态`/`发图`/`提醒`）与 `cmd:<messageId>`（仅日志/恢复用，见 §3.10）。
- 元数据：`clientId`、`createTimeMs`、`messageType`、`messageState`、`groupPresent`、`itemTypes[]`、`fromIdLen`、`fromIdHash8`、`toIdLen`、`toIdHash8`、`toEqSelf`、`textLen`、`contextTokenLen`、`reason`。
- `dispatch` 对象（仅 `dispatching` / `dispatched` / `dispatch_failed`）：
  `{to, chatId, startedAt, bodyFile?, timeoutMs, exitCode?, ms?, orcaMessageId?, timedOut?, stderrTailLen?}`。
- `reason` 枚举：`no_message_id` | `bot_echo` | `state_not_final` | `group_message` | `from_mismatch` | `to_mismatch` | `non_text` | `media_only_unsupported` | `no_items` | `text_too_long` | `duplicate` | `spawn_failed` | `orca_timeout` | `orca_nonzero` | `no_bot_name` | `no_chat_id` | `no_handle`；媒体终态行的 reason：`media_unsupported` | `media_download_failed` | `media_path_escape` | `media_too_large` | `media_bad_ext` | `media_recover_unknown`；指令终态行（`executed_failed` / `executed_unknown`）的 reason：`command_disabled` | `command_parse_failed` | `command_busy` | `command_failed` | `command_exception` | `recover_after_received` | `recover_after_executing` | `/发图` 的 `media_*`；以及忽略原因如 `file_too_large` 等。
- 校验顺序固定：`message id` → 非 bot 回显 → `message_state ∈ {0,2}` → 非群 → `from_user_id === 账号 userId` → `to_user_id`（默认仅观测，不建议开启）→ 有非空文本或图片 → 长度 ≤ `maxInboundChars`（仅文本）→ 幂等。
- 幂等集合 `ID_CONSUMING_ACTIONS` 只收「消耗 id」的 action：`received` / `dispatching` / `dispatched` / `dispatch_failed` / `download_failed` / `executing` / `executed` / `executed_failed` / `executed_unknown`；`dropped` 与 `duplicate` 不消耗 id；`archived` 的 id 由**归档幂等集合**（`inbox-archive.jsonl` 倒读）单独收，不在上述集合里。
- **崩溃恢复**：启动时倒读 `inbox.jsonl` 尾部重建幂等集合；`received` 无终态 → 补分发；`dispatching` 无终态 → 记 `dispatch_unknown` + P0，**不自动重试**；`received` 带 `media` 且无终态 → 写 `download_failed(media_recover_unknown)` + P2，**不补分发也不重新下载**（见 §3.9）；`received` 带 `command` 或 `executing` 无终态 → 写 `executed_unknown` + P0，**不补分发也不重跑**（见 §3.10）。
- **信任边界**：`inbox.jsonl` 没有认证，任何能写这个目录的进程都能伪造 `received` 行（下次启动会被补分发）。只允许中台写。

### 3.2 `inbox-archive.jsonl`

只有 `action:"archived"`；`mode` 为 `baseline` 或 `live`（仅 `dispatchMode:"archive-only"` 时）。只带 `textPreview`，无 `text`；同一 `messageId` 只出现一次。

### 3.3 `inbound-state.json`

```json
{
  "version": 1,
  "getUpdatesBuf": "<opaque cursor; do not print>",
  "bufLen": 104, "bufUpdatedAt": "...",
  "mode": "baseline | live | blocked | stopped | disabled",
  "baselineAt": "...", "baselineRounds": 0, "baselineArchived": 0,
  "lastPollAt": "...", "lastPollOkAt": "...", "lastMsgAt": "...",
  "loopAliveAt": "...", "consecutiveFailures": 0,
  "lastError": { "at": "...", "reason": "network", "failures": 1 },
  "blockedReason": null
}
```

- 启动判据命中 baseline 的 5 种情况：state 不存在 / 损坏 / `mode !== 'live'` / 距 `lastPollOkAt` 超过 `maxGapMs` / `forceBaseline:true`。
- `mode:"blocked"` 是人工闸：跨重启保持；不 poll、不分发、不重跑 baseline。
- `errcode:-14` → `mode:"stopped"`，出站不受影响，等待重新扫码/更新账号后重启。
- `enabled:false` 时不写此文件（`status` 显示 `disabled`）。

### 3.4 `hub-state.json`

```json
{
  "handle": "term_<uuid>",
  "pid": 1234,
  "startedAt": "...",
  "heartbeatAt": "...",
  "lastError": null,
  "inbound": {
    "mode": "live", "loopAliveAt": "...", "lastPollAt": "...", "lastPollOkAt": "...",
    "consecutiveFailures": 0, "pendingDispatch": 0, "bufLen": 104
  }
}
```

- `handle` 取自中台进程的 `ORCA_TERMINAL_HANDLE`（Orca 终端才有）。
- watchdog 判定只看 `pid`、`heartbeatAt`、`inbound.mode`、`loopAliveAt`、`lastPollOkAt`：
  - `process_gone`：pid 不在
  - `heartbeat_stale`：心跳超过 3×`heartbeatIntervalMs`
  - `inbound_stale`：`mode==='live'` 且 `loopAliveAt` 与 `lastPollOkAt` 同时超过 `max(135s, 3×pollTimeoutMs+30s)`（双老才算，避免退避/背压被误杀）

### 3.5 入站模式与 baseline

1. **baseline**：启动后先 drain 服务端积压，只写 `inbox-archive.jsonl`，不调用分发。累计 `maxBaselineRounds` 轮或 `maxBaselineMessages` 条触顶 → `blocked` + P0 告警。
2. baseline 干净结束 → `live`。若期间有归档且 `dispatchMode==='live'` 且 `notifyArchivedOnBaseline:true`，入队一条 P1 通知（只有条数和时间范围）。
3. **live**：新消息进 `inbox.jsonl` 并分发。
4. `blocked` 人工解除步骤：确认 `inbox-archive.jsonl` 内容；停止中台；删除 `inbound-state.json`（或把 `mode` 改为 `live` 并保留有效游标）；重启中台（会重新走 baseline）。代码不会自动解除。
5. `forceBaseline:true` 会让下次启动重跑 baseline（与 blocked 无关）。

### 3.6 分发与回执

- 分发命令：`orca orchestration send --to bot:<botName> --chat <chatId> --type question --subject "微信指令 / yyyy-MM-dd HH:mm" --body-file <tmp> --from <handle> --json`。
- 前置检查：`STATE.handle` 必须匹配 `^term_[0-9a-fA-F-]{36}$`；`dispatch.botName` 非空；`dispatch.chatId` 必须是 GUID。否则写 `dispatch_failed`（`no_handle` / `no_bot_name` / `no_chat_id`）+ 对应 P0 告警。
- 正文临时文件名为 `body-<safeMid>.txt`，写入 `BODY_DIR`，子进程结束后无论成败都删除；主循环启动时清扫全部遗留。
- 分发成功（子进程 exit 0）后启动 `ackDelayMs` 计时器。到期时如果 `outbox.jsonl` 里还没有 `ref="inbound:<messageId>"` 且状态不是 `rejected/given_up` 的有效行，就入队 P1 自动回执「收到，正在处理，稍后回你。」。计时器/限流状态在内存中，重启清零。
- 总机回复必须带同一个 `-Ref "inbound:<messageId>"`；否则中台认为还没回复，会再补发自动回执。`DedupeKey` 建议固定 `wechat-inbound-reply:<messageId>`（30 分钟去重窗内，同 key 的第二条被合并）。
- 入站 `context_token` 只放内存（不落盘）：发送时优先使用，8 分钟（`contextTtlMs`）后或失败后回退 `typing_ticket`/裸发。

### 3.7 失败模式速查

| 情况 | 行为 |
|---|---|
| 网络错误/超时/服务端 `ret!==0` | 退避重试（2s,2s,30s…）；每累计 10 次失败触发一次 `poll_fail` P1（30 分钟去重后手机约每 30 分钟最多看到一条）；累计 >5 分钟追加 `poll_fail_long` |
| `errcode:-14` | 入站 `mode:"stopped"` + P0 `auth_invalid`（每进程一次） |
| 轮询卡死（`getUpdates` 不返回） | 外层 `2×timeoutMs+10s` abort → 记 `inbound_poll_watchdog` + 失败退避 |
| 队列满（`pendingDispatch >= maxPendingDispatch`） | 停 poll（背压），消息留服务端，不丢 |
| 入站主循环崩溃 | `inbound_loop_stopped` + P0 `loop_crashed`（进程仍活，出站正常） |
| 分发失败/超时/非零退出 | `dispatch_failed` + P0；不自动重试（避免重复执行） |
| `dispatching` 无终态（进程中途死） | 重启后 `inbound_dispatch_unknown` + P0；不自动重试 |
| 非文本 / 群消息 / 非本人 / 超长 | 丢弃；按类型聚合告警（P0/P1/P2，带冷却） |
| 入站图片下载/落盘失败（含越界、超限、坏扩展名、适配器未导出 `downloadMedia`） | `download_failed` 消耗终态 + P2；不重试整条、重启后不补分发也不重新下载（§3.9） |
| 语音/文件/视频且无文本 | `dropped(media_only_unsupported)` + P2（与 `non_text` 共用冷却） |
| 指令执行失败（未启用/参数解析失败/白名单/忙） | `executed_failed` 消耗终态 + 用法/忙 回复（P2）；不投会话、不重试 |
| 指令执行中断（`received+command` / `executing` 无终态） | 重启后 `executed_unknown` + P0；不补分发、不重跑 |
| baseline 阶段失败 | 不退出、退避重试；累计 10 次 P0 `baseline_stalled` |
| `--dry-run` | 不 poll、不 spawn，只记 `inbound_disabled reason=dry_run`（测试桩模式除外） |

### 3.8 告警去重口径

中台侧 `alertOnce` 的内存冷却（重启清零）+ 出站 30 分钟 `dedupeKey` 去重两层叠加：

- 逐消息告警（`dedupeKey` 含 `messageId`）：`dispatch_failed:<mid>` / `dispatch_unknown:<mid>` / `no_handle:<mid>` / `no_bot:<mid>` / `no_chat:<mid>` / `body_write_failed:<mid>` / `media_download_failed:<mid>`，每次入队不过中台冷却；但 30 分钟窗口内同 key 的第 2 条起合并为 `deduped`（手机上只会看到第一条）。
- 聚合告警：`from_mismatch` / `to_mismatch` / `group_message` / `non_text` / `media_only_unsupported` / `text_too_long` 按配置的冷却时间；`poll_fail` / `baseline_*` 由触发条件限流。
- 要看真实发生次数请看 `hub-log.jsonl` 与 `inbound-state.json.lastError.failures`，不要看手机收到的条数。
### 3.9 入站媒体（图片，MVP）

**接受范围**：单聊、`from_user_id === 账号 userId`、`item_list` 里带 **`type:2` 图片项**（取第一条）。
文本（`type:1`）同时存在时就是 caption，可缺席。语音/文件/视频（带 `voice_item`/`file_item`/`video_item`，或 `type ∈ {3,4,5}`）且无文本 → `dropped(reason:"media_only_unsupported")` + P2；既无文本又不属于任何已知媒体 → 仍是 `non_text`。

**`received` 行**：`text` 在「仅图片」时写 `""`，有 caption 时写 caption 原文；`media` 为 `{"kind":"image","count":1}`。
原始 `item_list` 元素（`meta.mediaItem`）**只存内存**、只交给 `downloadMedia`，绝不落盘。

**下载与校验**（`media.mjs` 的 `downloadInboundMedia`）：

- 时机：`received` 行落盘之后、`enqueueDispatch` 之前（实际在 `dispatchToBot` 内、写正文之前）；身份校验已在上游 `normalizeInboundMsg` 完成。
- 落盘目录：`<media.dir>/inbound/`（`WECHAT_HUB_MEDIA_DIR` 覆盖 `<repo>/tmp/wechat-media`）；目录由 hub 保证存在；文件名建议 `<safeMid>.<ext>`（`fileName` 只是建议，适配器可自行命名）。
- 返回值校验：`path` 的 realpath 必须落在 `realpath(<media.dir>/inbound)` 之下，否则 `media_path_escape`（越界文件不删）。
- 大小 `> media.inboundMaxBytes`（默认 20MB）→ `media_too_large`；扩展名不在 `media.allowedExt` → `media_bad_ext`。这两种会删掉刚写进 inbound 目录的那个文件。
- 超时用 `media.timeoutMs`（默认 90s，与出站共用；不混 `sendTimeoutMs`）。
- 适配器未导出 `downloadMedia` → `media_unsupported`。

**失败终态**：任一失败都写 `download_failed`（**消耗终态**，在 `ID_CONSUMING_ACTIONS` 里）：

```json
{"at":"…","action":"download_failed","mode":"live","messageId":"…","reason":"media_path_escape",
 "media":{"kind":"image","count":1},"mediaName":"<basename>","mediaBytes":12345}
```

- 不重试整条消息、不写 `dispatching`、重启后不补分发（`download_failed` 消耗 id）。
- 同时发 P2 `media_download_failed`（逐消息 `dedupeKey`，30 分钟窗内合并）；文案只带 reason 枚举，不含路径/原文。
- 日志：失败 `inbound_media_download_failed`（`reason`/`mediaKind`/`mediaName`/`mediaBytes`），成功 `inbound_media_downloaded`（同上 + `mime`）。

**分派正文的附件段**（`buildDispatchBody`，逐字固定；QA 按此断言）：在 `正文字数：N` 之后、第一个 `————————` 之前追加两行：

```
附件（图片，已下载到本机，可直接用 read 工具读取）：
- <abs-path>（<mime>, <bytes> 字节）
```

`<abs-path>` 是下载后的真实绝对路径（bot 要用 `read` 工具读）。它**只存在于该正文临时文件里**（子进程结束即删），绝不进 `inbox.jsonl` / `hub-log.jsonl`。

**脱敏口径**：`inbox.jsonl` 只记 `{kind, count}`；`hub-log.jsonl` 只记 `mediaName`（basename）/`mediaBytes`/`mediaKind`/`mime`；`download_failed` 行可带 basename + bytes。绝对路径只允许出现在两处：出站首行的 `media[].path`（本地数据文件）与上面这个正文临时文件。

**baseline**：只归档不下载（`archived` 行同样只记 `{kind,count}` + `textPreview`）。

**重启恢复**：`received` 带 `media` 且无终态（进程在下载/分发中途死）→ 写 `download_failed(reason:"media_recover_unknown")` + P2，**不补分发也不重新下载**（图片可能在崩溃前已发出，重做只会让主人收到两条）。

**目录清理**（`sweepMediaDir`，`tick()` 里低频调用：启动时先跑一次，之后每 10 分钟最多一次）：

- 按 mtime 删超过 `media.retainDays`（默认 7 天）的文件；
- 再按总量上限 `media.retainMaxBytes`（默认 512MB）从最旧开始删到不超限；
- 只动普通文件（不跟符号链接、不递归），日志只记计数与字节数：`inbound_media_swept` / `inbound_media_sweep_failed`。

### 3.10 指令（A1）与提醒

**子状态机**（与出站/分发正交，见 `docs/configuration.md` §1.4）：

```
received(带 command/commandId) ──> executing ──> executed          （本地执行成功）
                                        │      └─> executed_failed    （命令级失败：未启用/解析/白名单/忙）
                                        └─(进程崩溃)──> executed_unknown （P0，不自动重跑）
```

- **不经过 `dispatchToBot`**：不 spawn `orca orchestration send`、不投会话、0 token；`scheduleAck` 对指令永不触发（它只在分发成功分支被调），所以指令消息**不会有 20 秒兜底回执**。
- **兼容性（重要）**：`commands.json` 存在且可解析时，`/` 或 `@<触发词> ` 开头的入站**纯文本**一律按指令意图处理（未启用/未知命令/解析失败也落 `executed_failed` + 回用法），**不再投给 bot**，且该 `messageId` 被消耗（重投只记 `duplicate`）；**带图片附件的 caption 例外**，一律走原分发路径。退路 = 改名/删除 `commands.json`（它只在**中台启动时读一次**，改完需重启中台才生效）。详见 `docs/configuration.md` §1.4「兼容性」。
- `received` 行带 `command`（canonical 名）与 `commandId`（`cmd:<messageId>`，仅日志/恢复用）；幂等仍以 `messageId` 进 `seen`。
- 回复统一走 outbox：`origin:"gateway"` + `ref:"inbound:<mid>"` + `type:"reply"`，`level` 取命令表（`发` P1 / `发图` P1 / `提醒`、`状态`、用法与忙提示 P2）。`/发` 的正文就是回复本身；`/发图` 入的是一条带 `media` 的回复行（走 §1.5 媒体链路）。
- `executed_failed.reason`：`command_disabled`（未启用）| `command_parse_failed`（未知命令名 / 缺参数 / 超长 / 提醒时间解析失败）| `command_busy`（`acl.denyWhenBusy` 生效时）| `/发图` 的 `media_*`（白名单/超限/坏扩展名/不存在）| `command_failed`（落盘失败）| `command_exception`。
- 未启用/解析失败的回复带该命令的用法；`提醒` 的用法回复固定 `dedupeKey:"微信中台:P2:reminder-usage"`（30 分钟窗内合并）。
- **崩溃恢复**：`received` 带 `command` → 写 `executed_unknown(reason:"recover_after_received")` + P0；`executing` 无终态 → 写 `executed_unknown(reason:"recover_after_executing")` + P0；两者都**不补分发、不重跑**（宁可漏一次，不重复执行）。
- **提醒行**：`tick()` 每轮扫 `reminders.json`，`dueAtMs <= now && status==="pending"` → 入队 outbox：

```json
{"id":"msg_…","level":"<提醒自身 level>","project":"微信中台","ref":"reminder:<id>","type":"reminder",
 "dedupeKey":"微信中台:<level>:reminder:<id>","title":"提醒","body":"<提醒原文>","origin":"hub","state":"queued"}
```

  随即置 `status:"fired"` + `firedAt`（整文件原子写）；`firedAt` 早于 `reminderRetainDays` 的条目在 `tick()` 里清掉。提醒表 schema 见 `docs/configuration.md` §1.5。
- **日志事件**：`commands_loaded` / `reminders_loaded` / `inbound_command_executing` / `inbound_command_executed` / `inbound_command_failed`（带 `command`/`reason`/`replied`）/ `inbound_command_busy` / `inbound_command_unknown` / `reminder_created` / `reminder_fired` / `reminder_write_failed` / `reminder_upsert_failed`。
- **告警**：`executed_unknown`（P0，逐消息）；`command_failed`（P2，逐消息）只在**没能给主人回消息**（落盘失败等）时补发，避免和用法回复重复。
