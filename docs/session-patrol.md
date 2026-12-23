# 会话上下文巡检（`session-patrol.mjs`，Issue #4）

一个**独立进程**的巡检器：量三个 Orca 会话的上下文用量，超阈值时**优先压缩**（pi compaction），
压缩连续失败才可能退回「换新会话」（**默认关闭**，需部署时显式打开）。它不改中台代码、不进
`wechat-hub.mjs`，只读 Orca 会话库/会话文件与中台状态文件。

**运行要求：Node ≥ 22.13**（用到 `node:sqlite` 的 `DatabaseSync`；与 `package.json` 的 `engines` 一致）。
旧 Node 上会直接 import 失败 —— 方向是安全的（巡检整体不跑），但部署前请先 `node -v` 确认。

## 0. 主人决定（最高优先级）

- 2026-12-23 16:10：「三个窗口规则一样，都要有压缩功能」。
- 2026-12-23 16:22–16:25 微信原话：「谁让你换成新的了」「我只用旧的，不能新开窗口」「只压缩，不开新窗口」。
  → **分支①（压缩）是主线且默认唯一启用**；分支②（换新会话）只是配置里默认关闭的退路。
- 2026-12-23 16:41：「已开票的都做」→ 分支②按设计报告 §4 剧本**实现并测到**，但 `rotate.enabled`
  默认 `false`，是否打开由主人部署时决定。
- 2026-12-23 19:21：压缩阈值按会话分设——收信箱 `100000`、发信箱 `300000`、主聊天 `500000`；
  仍每 8 小时统一检查三个会话，各自超阈值才压（「不定时」= 以上次检查时间为起点的滚动 8 小时，不是整点定时）。

## 1. 运行模式

| 参数 | 行为 |
|---|---|
| `--due`（默认） | 读 `session-patrol-state.json` 的 `lastCheckAt`，距上次 ≥ `intervalHours` 才跑一轮，跑完退出。**冻结为单次执行**（不 sleep 循环）：由 `hub-supervisor.ps1` 每 180s 拉起一次，天然常驻（调度归 WP-D）。 |
| `--once` | 立即跑一轮后退出（手动验收/排障）。它同样会推进 `lastCheckAt`（见 §5 尾注）。 |
| `--dry-run` | 只量只打印判定：**零写盘零副作用**（不发 `orca agent send`、不写记忆、不发微信、不占锁、不写 state/log）。 |
| `--check-only` | 供 Orca automation 的 `--precheck` 用：超阈值且没有跳过条件 → `exit 0`；否则 `exit 1`（内部错误 `2`）。同样零副作用。 |
| `--only <inbox\|mailbox\|home>` | 只处理一个会话。**只接受这三个值**（大小写不敏感；支持 `--only=inbox` 等号写法）；其它值（含拼写错误、`inbox,home` 这种多值）→ **参数错误**：stderr 报错 + 提示 `--help`，退出码 `2`，**不做任何动作、不写 state/log/锁**。 |
| `--threshold <n>` | 临时覆盖**所有会话**的阈值（不写回配置）。**必须是正整数**（`1e3` 这种能解析成整数的写法也接受）；`abc`/`10万`/`0`/`-5`/`1.5` 等 → **参数错误**，退出码 `2`，同样零动作零写盘。 |
| `--config <path>` | 配置文件路径，默认脚本同目录的 `session-patrol.json`。 |
| `--help` | 帮助。 |

退出码：`0` 正常 / `1` 压缩失败或 `--check-only` 不满足或 state 写失败 / `2` **参数错误或内部错误**。

> 参数错误（上面 `--only` / `--threshold` 的非法值）在**读配置之前**就退出：不读配置、不建 io、
> 不写 `state`/日志/锁、不调用任何 `orca` 命令 —— 所以「参数写错」绝不会变成「对三个会话动手」。

三个会话（同一套规则、统一 8 小时滚动检查；阈值可按会话分设，未设时回退全局阈值）：

| 键 | 会话 | id 来源 |
|---|---|---|
| `inbox` | 收信箱 | `hub.json` → `inbound.dispatch.chatId` |
| `mailbox` | 发信箱 | `hub.json` → `gatewayChatId` |
| `home` | 主聊天 | **每轮现查** `orca bot chats --bot <botName> --json` 的 `home:true`，绝不落配置 |

任一 id 解析不出来 → 该会话跳过（`chat_unresolved` / `home_not_found`）；`hub.json` 或 `bot chats`
读不到 → **整轮跳过**（`resolve_chats`），绝不猜 id。

## 2. 配置项（`session-patrol.json`）

配置文件放**部署目录**（与 `hub.json` 同目录），**不进仓库**；仓库只有
`examples/session-patrol.example.json`（全占位）。

未知键只记 `config_error reason=unknown_key`，不中断；非法值退回默认并记 `config_error`（与中台同风格）。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关；`false` = 整轮跳过（`skipped` + `round_skipped` 日志） |
| `thresholdTokens` | `100000` | 全局默认/回退阈值（严格大于才算超）；会话可用 `chats.<key>.thresholdTokens` 覆盖 |
| `chats.<inbox\|mailbox\|home>.thresholdTokens` | 空 = 回退 `thresholdTokens` | 会话级压缩阈值（正整数，严格大于才算超）；本机部署值：收 `100000` / 发 `300000` / 主聊天 `500000` |
| `intervalHours` | `8` | 巡检间隔（`--due` 用） |
| `orcaBin` | `orca` | Orca CLI 可执行文件（PATH 里能直接跑 `orca` 时留空/写 `orca`；否则写绝对路径）。也可以指向一个 `.mjs`/`.js` **包装器**（用当前 `node` 执行它；自测与特殊部署用，`tests/smoke-patrol.mjs` 的 CLI 用例就是这么做的） |
| `orcaDbPath` | 空 = `%APPDATA%\orca\agent-session-domain.db`（或 `ORCA_USER_DATA_PATH`） | Orca 会话库（只读） |
| `botName` | 空（优先取 `hub.json.inbound.dispatch.botName`） | 微信总机 bot 名 |
| `hubDir` | 配置文件所在目录 | 中台部署目录 |
| `hubJsonPath` | `<hubDir>/hub.json` | 中台配置（只读，分支② 才写白名单两键） |
| `hubStatePath` | `<hubDir>/hub-state.json` | 中台状态（只读） |
| `statePath` | `<hubDir>/session-patrol-state.json` | 巡检自己的状态（本程序写） |
| `logPath` | `<hubDir>/session-patrol-log.jsonl` | 审计日志（append-only，> 512KB 轮转 `.1`） |
| `lockPath` | `<hubDir>/session-patrol.lock` | 单实例锁（pid 存活判定） |
| `pauseFile` | `<hubDir>/session-patrol.pause` | 存在即整轮跳过 |
| `wechatAskPath` | `<hubDir>/wechat-ask.ps1` | 唯一合法通知入口 |
| `memoryFile` | 空 | `MEMORY.md` 路径；**动前必须能写记忆**，为空则不动作（`memory_unconfigured`） |
| `compact.marker` | `PATROL_COMPACT` | 触发标记（正文首行前缀） |
| `compact.stateFile` | `<hubDir>/session-compact-state.json` | **只由扩展写**，巡检只读 |
| `compact.timeoutSec` | `120` | 等待扩展写回结果的超时 |
| `compact.keepRecentTokens` | `20000` | 随标记下发的**请求值**。**当前 pi 版本的 `CompactOptions` 没有 `keepRecentTokens` 入参**（只有 `customInstructions/onComplete/onError`），真正生效的是 pi `settings.json` 的 `compaction.keepRecentTokens`（本机默认 20000）。巡检只是把该值随标记带下去，便于日后 pi 支持时生效/便于日志比对 |
| `compact.verifyRatio` | `0.6` | **只用于巡检侧**的回填/复核判定（`tokensAfter < tokensBefore * ratio` 或 `< 阈值`）。扩展侧自己判 `usageVerified` 时用的是它自己的常量（当前写死 0.6），两侧口径相同但不联动 |
| `compact.pollIntervalMs` | `2000` | 轮询状态文件间隔 |
| `compact.extensionPath` | `~/.pi/agent/extensions/session-compact.ts` | WP-B 扩展文件路径。**默认就会检查**：文件不存在 → 直接按「扩展未装载」处理（不往会话里发标记，避免白烧 token）。部署必须确认该文件已安装；换装位置时改这个键 |
| `memory.enabled` | `true` | 动前写记忆开关 |
| `memory.timeoutSec` | `180` | 等 MEMORY.md 出现变化的超时 |
| `notify.enabled` | `true` | 是否发微信 |
| `notify.urgency` | `normal` | 成功通知的 `-Urgency` |
| `notify.alertUrgency` | `high` | 失败/熔断/换新会话失败的 `-Urgency` |
| `limits.maxActionsPerRun` | `1` | 单轮最多动作几个会话（其余标 `pending` 下轮）；三会话同一轮达标就压的部署可设 `3` |
| `limits.maxConsecutiveFails` | `3` | 连续失败上限 → 熔断文件 + high 告警 |
| `limits.minUptimeMs` | `600000` | 中台启动后多少毫秒内不动手（10 分钟） |
| `chats.inbox/mailbox/home.enabled` | `true` | 每会话灰度开关；`label` 只是通知里的显示名（默认为收信箱/发信箱/主聊天） |
| `rotate.enabled` | **`false`** | 分支② 换新会话总开关（**默认关**，部署时由主人决定） |
| `rotate.maxCompactFailures` | `1` | 分支①连续失败几次才允许进分支② |
| `rotate.backupFormat` | `hub.json.bak-yyyyMMdd-HHmmss` | 改 `hub.json` 前的备份名 |
| `rotate.newChatTitle` | `微信中台 / {label}（{stamp}）` | 新会话标题模板 |
| `rotate.hubStartWaitMs` | `45000` | 拉起中台后等 `status` 就绪的上限 |
| `rotate.statusPollMs` | `2000` | 轮询中台状态间隔 |
| `rotate.chatsPollTimeoutMs` | `15000` | 建新会话后按差集找新 id 的上限 |
| `rotate.startCommand` | `node wechat-hub.mjs` | `orca terminal create --command` 的内容 |
| `rotate.supervisorPausePath` | `<hubDir>/supervisor.pause` | 暂停 supervisor 的开关 |
| `rotate.watchdogPausePath` | `<hubDir>/watchdog.pause` | 暂停 watchdog 的开关 |
| `rotate.mailboxEnvFile` | `<hubDir>/mailbox-direct.env` | 发信箱换会话后写 `MAILBOX_DIRECT_SESSION_ID`（env 注入，**绝不改 `.mjs` 硬编码**） |

派生路径（不进配置）：熔断文件 `<statePath 同目录>/session-patrol.circuit`；限频告警哨兵
`<statePath>.<key>.alert`（内容是上次告警的 ISO 时间，用于 1 小时/24 小时去重）。

> **权限提醒（配置即权力）**：`session-patrol.json` 视同 root 权限文件 —— `orcaBin`、`wechatAskPath`、
> `rotate.startCommand` 与所有路径键都能决定「跑哪个二进制/脚本、写到哪里」。部署目录必须**仅主人可写**。

## 3. 用量口径（R7 已实测）

1. 只读打开 Orca 会话库（`node:sqlite` `DatabaseSync({readOnly:true})`）：
   `SELECT record_json FROM agent_session_records WHERE session_id = ?`
2. 取 `record_json.providerHandleChain.at(-1).handle.nativeId`（必须是 `.jsonl` 且 `agent === 'pi'`）。
3. 读 pi session jsonl，**只认最后一条** `type:"message" && role:"assistant"` 的 `usage`
   （压缩后上下文会被重置，**绝不能累加**）。
4. `tokens = usage.totalTokens`；缺失时用 `input + cacheRead + cacheWrite + output`；
   都拿不到（`hasUsage=false`）→ 该会话跳过（`skip_reason=usage_unknown`）。

**R7 结论（2026-12-23 本机实测，qwen-token-plan 模型）**：
`usage` 键为 `input/output/cacheRead/cacheWrite/reasoning/totalTokens/cost`；
`totalTokens` **存在**且等于四项之和；`cacheWrite` **恒为 0**（所以旧读数没有偏小问题）。
新建的 Home 会话可能还没有 pi 会话文件 → `native_id_untrusted` → `hasUsage=false` → 跳过（R8）。

## 4. 触发压缩（跨模块契约，逐字冻结）

巡检用 `orca agent send <chatId> '<标记>' --json` 投递，正文**恰好一行**：

```
PATROL_COMPACT {"runId":"r-<ts>-<rand>","requestedAt":"<ISO8601>","keepRecentTokens":20000}
```

`marker` 取 `compact.marker`；`requestedAt` 必须与巡检本轮记录一致。扩展（WP-B
`examples/pi-extension/session-compact.ts`，部署到 `~/.pi/agent/extensions/`）在 `input` 事件里拦下，
调 `ctx.compact()`，然后写 `session-compact-state.json`。

### 4.1 `session-compact-state.json` schema（扩展写、巡检只读）

```jsonc
{
  "lastRequest": {
    "runId": "r-...", "chatId": "...", "chatLabel": "收信箱",
    "marker": "PATROL_COMPACT", "requestedAt": "ISO",
    "outcome": "success|failed|timeout|unknown",
    "tokensBefore": 0, "tokensAfter": 0,
    "usageVerified": false,
    "error": ""
  }
}
```

### 4.2 本轮结果匹配（幂等）

每 `compact.pollIntervalMs` 读一次状态文件，**`runId` 与 `requestedAt` 都等于本次发起值**才算本轮结果
（防止上一轮/别人的请求被误认）。`unknown` / `pending` 是中间态，继续等；到 `compact.timeoutSec`
仍无 `success|failed` → `outcome=timeout`。`chatId` 仅作审计（状态文件三会话共用）：不一致时记
`state_chat_mismatch` 并继续等，不采用别人的结果。

### 4.3 成功判据（WP-B 实测修订，2026-12-23）

**压缩刚结束时 pi 的 `getContextUsage()` 返回 `tokens:null`**，扩展只能先写
`outcome=success` + `tokensAfter=estimatedTokensAfter` + `usageVerified=false`。因此：

成功 = `outcome==="success"` **且必须**满足：

- **(a) 必要条件**：pi session jsonl 中**本次 `requestedAt` 之后**新增了 `type:"compaction"` 条目
  （判定：compaction 自带时间戳 ≥ `requestedAt`；没有时间戳时用行号 ≥ 请求前的行数）。
  也就是说**只凭状态文件的 `usageVerified=true` 不算成功**——能写状态文件的本机主体可以伪造，
  巡检必须自己在会话文件里看到压缩真的发生了（安全审计 F25）。
- **(b) 加分项（决定是否「已复核」）**：`usageVerified === true` 且巡检自己复量的用量确实回落
  （`tokensAfter < tokensBefore × verifyRatio` 或 `< 阈值`）。若扩展说 `usageVerified=true` 但复量
  没回落 → 记 `verify_mismatch` 并**降级为未确认**。

结果分三种：

1. (a) 成立 + (b) 成立 → `lastOutcome=success`、`usageVerified=true`，正常通知，写 `lastActionAt`。
2. (a) 成立 + `usageVerified=false`（压缩刚结束时 `getContextUsage()` 返回 null 的常态）→
   **算成功但待复核**：state 记 `{lastOutcome:"success", usageVerified:false, pendingVerify:true}`，
   **不告警、不进分支②**，通知文案写「约 N（下一轮复核）」；下一轮巡检按 jsonl 最后一条 assistant
   usage 复量，已回落则回填 `usageVerified=true`（日志 `verify_backfilled`）。仍超阈值且当天已处理过 →
   走 S6 跳过（同日不会再压）。
3. (a) 不成立（看不到 compaction 条目 / 会话文件读不到）或 (b) 明确不成立 → **不能当成功**：
   记 `compact_unconfirmed` + `success_unconfirmed`，发 high 告警并停手，**不进分支②**、不累加失败计数；
   但写 `lastActionAt`（可能真的压过，当天不再重试，避免一天两次压缩）。

`outcome=failed`（含扩展报 `session_busy` 等）→ 失败；`timeout`/`unknown`（含扩展自超时
`extension_timeout`）→ 失败。只有失败才可能进分支②。

## 5. 跳过条件（任一命中即整轮跳过；数据源不可读也跳过）

| # | 条件 | 数据源（只读） | 判定 |
|---|---|---|---|
| S1 | 有进行中的事项 / 等主人拍板 | `orca bot item list --bot <bot> --json` | `wait != null`，**或** `status ∉ {planned, done, cancelled, canceled, closed}`（真实开放枚举只有 `planned` / `needs_you`：`needs_you` = 等主人拍板 ⇒ 必须跳过；未来新增状态也默认算“忙”，方向保守）。仍记 `item_status_unverified` 审计日志（不阻断） |
| S2 | 会话正在跑 | `orca agent list --json` | 三个 chat id 任一命中 `orcaSessionId` 且 `state ∈ {working, waiting}` |
| S3 | 有在跑的 worker | `orca orchestration worker-list --json` | 任意 `outcome === "in_progress"`（`liveness=exited` 不算；可用 `ORCA_DISPATCH_ID` 排除自己） |
| S4 | 中台在忙 | `hub-state.json` | `inbound.pendingDispatch > 0` |
| S5 | 中台刚重启 | `hub-state.json.startedAt` | `now - startedAt < limits.minUptimeMs`（默认 10 分钟） |
| S6 | 当天已处理过 | `session-patrol-state.json` | 该会话 `lastActionAt` 与今天同日 → **只跳过该会话**。`lastActionAt` **只在动作真正成功（或已动作过：`success` / `success_unconfirmed` / `rotated`）时**写；失败/中止只写 `lastAttemptAt`，所以当天可以重试 |
| S7 | 全局暂停 | `pauseFile` | 文件存在即整轮跳过（`paused`） |
| — | 熔断 | `<statePath 同目录>/session-patrol.circuit` | 存在即整轮跳过（`skipped` + `circuit_open`），直到人工删文件 |
| — | 用量未知 | pi session jsonl | `hasUsage=false` → 跳过该会话（`usage_*`） |

fail-safe 总则：**数据源读不到一律跳过，绝不猜**。

> 节拍：**每一轮跑完（含 `--once`、被跳过、noop）都会把 `lastCheckAt` 推进到当前时间**，
> 也就是「8 小时一拍」。所以手动 `--once` 之后，下一次 `--due` 也要等满 `intervalHours`；
> 想连着手动跑就用 `--once` 再跑一次（同日同会话有 S6 兜底，不会重复压两次）。

> 自检告警：`state` 文件损坏（`state_corrupt`）每日最多发 1 条 high 告警；`state` 写入失败
> （`state_write_failed`）每小时最多 1 条 high 告警，并以退出码 `1` 结束（让 supervisor 日志能看到）。

## 6. 动作序列（分支① 压缩）

1. **动前写记忆**：备份 `MEMORY.md` → `MEMORY.md.bak-yyyyMMdd-HHmmss`，用固定维护提示让该会话把长期要点
   追加进 `MEMORY.md`（`orca agent send` + 尽力 `orca agent wait`），并**校验文件确有变化**（sha256 比对）。
   失败 → 中止本轮 + high 告警（不压缩）。
2. 发标记（上面 §4）。
3. 轮询 `session-compact-state.json` 判定（§4.2/4.3）。
4. 成功 → 复量 jsonl 口径做审计比对（仅告警日志 `verify_mismatch`，不改变结论）→ 写 state → 发微信。
5. 失败/超时 → 记日志 + high 告警 + 停手；**不改 `hub.json`、不新建会话**。

## 7. 分支② 换新会话（`rotate.enabled`，默认 false）

**只有**分支①返回 `failed` / `timeout` / `unknown`（含扩展未装载）**连续** `rotate.maxCompactFailures`
次（默认 1）才进入。记忆写入失败、标记投递失败、会话 id 解析失败、`success_unconfirmed` 都**不会**进分支②。

剧本（设计报告 §4）：

1. 备份 `hub.json` → `hub.json.bak-yyyyMMdd-HHmmss`（收到 `backup` 失败即停）。
2. 建新会话：`orca orchestration send --to bot:<bot> --type question --chat new --subject <标题>
   --body-file <临时 intro>`（intro 带来源会话 + 旧会话已归档 + 要点在 MEMORY.md + 无需动作）；
   用 `orca bot chats` **前后差集**找新 id（≤ `chatsPollTimeoutMs`）。Home 用 `orca bot new-chat`
   并对 `home:true && id != 旧` 轮询。
3. **只写白名单两键**：收信箱 `inbound.dispatch.chatId`、发信箱 `gatewayChatId`（原子写 + 读回自检）；
   Home 不改 `hub.json`。
4. 暂停两层守护（`supervisor.pause`、`watchdog.pause`）→ 停中台（`orca terminal close` + 兜底 kill pid）
   → `orca terminal create --worktree <hub.json.orcaWorktree> --title <oraTerminalTitle>
   --command "node wechat-hub.mjs" --keep-open` → 轮询 `status` 三判据（pid 变新 / `inbound.mode=live` /
   `consecutiveFailures=0`）→ 恢复守护（先删 watchdog 再删 supervisor）。
5. 发信箱：写 `rotate.mailboxEnvFile` = `MAILBOX_DIRECT_SESSION_ID=<新 id>`。**巡检绝不改
   `mailbox-direct.mjs`**（部署侧由 supervisor 用该 env 拉起——归 WP-D，见 §11 遗留）。
6. 成功 → state `lastOutcome=rotated` + 微信通知（旧会话未关闭、可查、请回「测试」）。
7. **任一步失败 → 回滚**：`hub.json` 还原备份 → 清两层 pause → 中台没起来就尽力拉起 → high 告警。
   新会话不删（留着无害），不继续换下一个会话。

## 8. 安全保护

- `limits.maxActionsPerRun`（默认 1）：单轮最多动 N 个会话，其余写 state `pending:true` 留待下轮；
  本机三会话统一检查的部署设 `3`，同一轮可依次处理所有达标会话。
- 熔断：连续 `limits.maxConsecutiveFails`（默认 3）次失败 → 写 `session-patrol.circuit` + high 告警；
  之后每轮跳过（`skipped` + `circuit_open`），直到**人工删除熔断文件**。
- 日志脱敏：会话 id 只写 `hash8` 短哈希 + 标签；不写 chat GUID、不写本机绝对路径（备份/扩展路径只写
  basename 或 `hash8(目录)`）、不写正文/token/凭据；所有串过 `safeStr`（限长 + 去控制符）。
  日志 append-only，> 512KB 轮转 `.1`。
- 公开仓零私密：本文件与示例配置只有 `REPLACE_WITH_*` 占位，不含真实 GUID / 本机路径 / token。
- 通知只走 `wechat-ask.ps1 -Text ... -Why ... [-Urgency high]`；`-Why` 按场景区分（已压缩 / 压缩失败 /
  结果无法确认 / 换新会话成功 / 换新会话失败 / 巡检自检异常）。**禁止**直调 `wechat-send.ps1`、
  禁写 outbox、禁止只在 Orca 聊天里问主人（`AGENTS.md`）。
- 自检：`state` 损坏 → 每日 1 条 high 告警；`state` 写失败 → 每小时 1 条 high 告警 + 退出码 1。

### 8.1 部署目录的 `.gitignore` 清单（归 WP-E，本轮不改 `.gitignore`）

如果巡检是在**仓库检出目录**里跑（缺省 config 时 `hubDir` 就是脚本目录），下面这些本机文件必须被
`.gitignore` 挡住，否则 `git add -A` 会把含 GUID/本机路径的文件提交进公开仓：

```text
/session-patrol.json
/session-patrol-state.json
/session-patrol-state.json.*.alert
/session-patrol-log.jsonl
/session-patrol-log.jsonl.*
/session-patrol.lock
/session-patrol.circuit
*.jsonl.1
/session-compact-state.json
/session-compact-log.jsonl
/session-compact-log.jsonl.*
/hub.json.bak-*
/MEMORY.md.bak-*
```

（`*.bak-*`、`*.jsonl`、`*.lock`、`*.pause`、`/hub.json`、`/hub-state.json` 仓库已有规则覆盖；
`*.jsonl` **不匹配** `*.jsonl.1`，所以轮转文件要单独列。）

## 9. 验收 / 手动触发

```bash
# ① 只量不写（对真实部署安全，只做只读 orca 查询与文件读）
node session-patrol.mjs --dry-run --config <部署目录>/session-patrol.json
#   期望：每个会话一行 `dry-run <key> ... tokens=<n> threshold=<n> decision=ok|compact`

# ② 只测一个会话、把阈值压到 1（真会压缩，会写记忆、发微信）
node session-patrol.mjs --once --threshold 1 --only inbox --config <部署目录>/session-patrol.json

# ③ 未超阈值什么都不做：stdout 只有 noop，日志里没有任何 action 事件（enabled=false / 暂停 / 熔断 会是 skipped）
node session-patrol.mjs --once --config <部署目录>/session-patrol.json

# ④ 供 automation --precheck
node session-patrol.mjs --check-only --config <部署目录>/session-patrol.json   # exit 0 = 该跑

# ⑤ 参数写错必须“拒绝执行”，而不是退回默认（exit 2，零动作零写盘）
node session-patrol.mjs --dry-run --only inbx --config <部署目录>/session-patrol.json   # exit 2
node session-patrol.mjs --dry-run --threshold abc --config <部署目录>/session-patrol.json # exit 2
node session-patrol.mjs --dry-run --only inbox --threshold 1 --config <部署目录>/session-patrol.json  # exit 0，只涉及 inbox
```

压缩成功后应看到：`session-compact-state.json` 的 `lastRequest.outcome=success`；
`session-patrol-log.jsonl` 有 `compact_request` / `compact_success`（可能带 `pendingVerify:true`）；
`session-patrol-state.json` 该会话 `lastOutcome=success`；`MEMORY.md` 追加了要点且有 `.bak-*`；
主人微信收到一条「已按只压缩方式处理」。

## 10. 回滚

1. **停巡检**：创建 `pauseFile`（`session-patrol.pause`）→ 之后每轮都是 `skipped`（`round_skipped` 日志，
   不发任何 orca 动作、不发微信）。
2. **恢复 MEMORY.md**：`MEMORY.md` 旁边有 `MEMORY.md.bak-yyyyMMdd-HHmmss`，需要时可覆盖回去。
3. **恢复 hub.json（只与分支②有关）**：`hub.json.bak-yyyyMMdd-HHmmss` 复制回 `hub.json`，然后重启中台。
4. **解除熔断**：删除 `session-patrol.circuit`。
   排障时另见 `<statePath>.*.alert`（限频告警哨兵，内容是上次告警时间，可随手删）。
5. **清状态**：删除 `session-patrol-state.json`（下次当作从未处理过）；审计日志保留。
6. **换新会话回退**：把旧 chat id 写回 `hub.json` 的 `inbound.dispatch.chatId` / `gatewayChatId` 并重启中台；
   旧会话本来就未关闭（`orca bot chats --all` 可查）；`mailbox-direct.env` 里的 id 一并改回。

## 11. 遗留 / 未验证点

1. **`orca orchestration send --chat new --json` 是否直接回传新 chat id**：未验证（不依赖）：实现用
   `bot chats` 前后差集找新 id。`orca bot new-chat` 是**隐藏子命令**（`orca bot --help` 不列，2026-12-23 实测存在），
   帮助里写 *"Run from a bot's Home Chat it starts that bot's, once its owner asks"* —— 用 `--bot <name>`
   从外部调用时由原型脚本实跑成功过（2026-12-23 16:17），但**自动化前建议在部署侧手验一次不弹卡片**。
2. **`orca bot item list` 的 status 全枚举**：2026-12-23 只读实测开放 item 的 status 只有
   `planned` / `needs_you`（后台另有 `done` / `canceled`）。S1 已按「`needs_you` 或任何非
   `{planned,done,cancelled,canceled,closed}` 都算忙」实现，并记 `item_status_unverified`（不阻断）。
   未来 Orca 若新增“自动可处理”的 status，会被保守地当成忙。
3. **`orca agent wait` 的 requestId 回执形状**：未逐字段验证，实现里"尽力提取"，取不到就只靠
   MEMORY.md 变化校验（仍满足"确有变化才继续"）。
4. **分支② 中台重启剧本**：`orca terminal close` + `terminal create --worktree` 需要在部署侧
   用真 `hub.json.orcaWorktree` / `orcaTerminalTitle` 验证；本仓库测试只用 fake io 覆盖了步骤与回滚。
5. **`mailbox-direct.env` 的消费方归 WP-D**：`hub-supervisor.ps1` 需要读该 env 文件并用
   `MAILBOX_DIRECT_SESSION_ID` 拉起 `mailbox-direct.mjs`；本 WP 只写文件 + 记日志。
6. **pi 扩展的部署**（`~/.pi/agent/extensions/session-compact.ts`）归 WP-B/部署步骤；
   本文件只按契约投递与轮询。`compact.extensionPath` 默认就指向该路径，**扩展没装时巡检会直接
   `extension_missing`（不往会话发标记，避免白烧 token）**，所以部署时请先装扩展或显式改这个键。
7. **压缩成本**：一次压缩 = 一次大输入摘要调用（10 万+ token 时按百万级输入计费），首轮建议只开一个会话。
8. **CLI 参数校验（修复轮 2）**：`--only` 只认 `inbox|mailbox|home`（大小写不敏感）、`--threshold` 只认正整数，
   非法值一律 exit `2` 且零副作用。`tests/smoke-patrol.mjs` 用 fake Orca 包装器 + 假 Orca 会话库跑**真实 CLI**
   覆盖了「未超阈值 → noop 且无任何动作」「`--only inbox/home` 只碰指定会话」「非法参数 exit 2 且零写盘」。

## 12. 调度落点（归 WP-D）

`hub-supervisor.ps1` 每 180s 保证 `session-patrol.mjs --due` 有一个实例（本程序的 `lockPath` 保证
单实例）；`--due` 自己按 `lastCheckAt + intervalHours` 决定是否真跑。可选冗余：Orca automation
`0 */8 * * *` + `--precheck` 指向同一个 `--check-only`（不需要动手时 0 token）。
