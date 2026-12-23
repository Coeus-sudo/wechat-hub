# 架构与流程

## 1. 总览

`wechat-hub` 把微信收发拆成四层，每一层只依赖下一层的抽象：

| 层 | 文件 | 职责 |
|---|---|---|
| 生产者 | `wechat-send.ps1`、`wechat-ask.ps1`、其他脚本 | 往 `outbox.jsonl` 追加 `queued` 行；**不联网、不读账号** |
| 中台 | `wechat-hub.mjs` | 出站状态机 + 入站长轮询 + 闸门 + 限流/去重/重试 + 告警 |
| 适配器 | `vendor/api.js`（可替换） | 唯一接触微信接口的模块：`sendMessage` / `getConfig` / `getUpdates` |
| 守护 | `watchdog.mjs` + `hub-supervisor.ps1` + 登录自启 | 保证中台进程在 Orca 重启后也能回来 |

```
producers ── append ──> outbox.jsonl ── consume ──> wechat-hub.mjs ──> api.js ──> WeChat iLink
                                                             │
                            inbox.jsonl / inbound-state.json │ 长轮询 getUpdates
                                                             ▼
                                                   api.getUpdates
                                                             │
                                              orca orchestration send
                                                             ▼
                                                     「微信总机」bot
                                                             │
                                     wechat-send.ps1 -Origin gateway
                                                             ▼
                                                       outbox.jsonl
```

## 2. 进程模型

### 2.1 中台（`wechat-hub.mjs`）

- **单进程、异步**。出站 tick 与入站长轮询在同一个 Node 事件循环里：`startInbound()` 不 `await`，只返回 `{ stop }` 句柄。
- **单实例守卫**：启动时读 `hub-state.json`，若 `pid` 仍在运行（`kill(pid,0)` 成功/KILL 权限）且心跳不到 `2 × heartbeatIntervalMs`，拒绝启动（`config_error already_running`）。
- **心跳**：每 `heartbeatIntervalMs`（默认 30s）刷新 `hub-state.json.heartbeatAt`；入站状态另写 `inbound-state.json` 与 `hub-state.json.inbound`。
- **信号处理**：`SIGINT` / `SIGTERM` / `SIGHUP` 置 `STOPPING`，abort 在途长轮询，写 `stop` 日志与最后一次心跳，最多等 5 秒让在途发送收尾。
- **启动恢复**：启动时先重放 `outbox.jsonl`（重建内存态）、把超过 `staleSendingMs` 的 `sending` 恢复为可重试、倒读 `inbox.jsonl` 尾部重建幂等集合、清扫 `BODY_DIR` 下遗留的 `body-*.txt`。
- **status 模式**是只读的：不写日志、不创建目录、不发送。

### 2.2 微信总机（可选，运行在 Orca 里）

- 中台把通过校验的入站消息转给 Orca bot（`orca orchestration send --to bot:<botName> --chat <chatId> --from <terminalHandle> --body-file <tmp>`）。
- `--from` 使用中台进程所在 Orca 终端的 `ORCA_TERMINAL_HANDLE`（形如 `term_<uuid>`）；**所以中台必须运行在 Orca 终端里**。在普通 shell / agent 会话里没有这个 handle，入站分发会以 `no_handle` 拒绝（消息仍落盘在 `inbox.jsonl`）。
- 总机 bot 收到后按自己的 SOUL（人设/规则）判断：自己答、转交别的 bot、或只回一句。回复通过 `wechat-send.ps1 -Origin gateway -Ref "inbound:<id>" -DedupeKey "wechat-inbound-reply:<id>"` 入队。中台收到带相同 `Ref` 的回复后，会取消该消息的「慢回复自动回执」。
- `wechat-ask.ps1` 走另一条 `发信请求` chat，把其他会话的「发信请求」交给同一个总机裁定。

### 2.3 守护

```
Windows 登录
  └─ Startup/WeChatHubSupervisor.vbs （用户启动文件夹，隐藏，每 180s）
        └─ hub-supervisor.ps1  （单实例锁 supervisor.lock）
              ├─ 确认 Orca 已就绪（不就绪只记 wait_orca 结束本轮，不启动 Orca）
              ├─ 确保 watchdog.mjs 在跑（无则隐藏启动）
              └─ 可选：确保 mailbox-direct.mjs 在跑（配置了 MAILBOX_DIRECT_* 才启用）

watchdog.mjs （每 30s 一轮，独立于 Orca）
  ├─ 读 hub-state.json，判断 ok / process_gone / heartbeat_stale / inbound_stale
  ├─ 不健康且 Orca 就绪 → orca terminal create（在 orcaWorktree 里启动 wechat-hub.mjs）
  ├─ 连续两次失败 → 绕过中台直连适配器发一条 P0 告警（6 小时最多 1 条）
  └─ Orca 未运行/未就绪 → wait_orca（不告警、不重试，等 Orca 回来）
```

为什么中台不直接由 supervisor 启动？因为只有 `orca terminal create` 创建的终端才带 `ORCA_TERMINAL_HANDLE`，入站分发需要它。看门狗是唯一可以拉起中台的组件；supervisor 只保证看门狗活着，不碰 Orca 的生命周期（Orca 关闭时中台随终端一起停）。

`watchdog.pause` 存在时看门狗什么也不做；`supervisor.pause` 存在时 supervisor 的一轮直接返回 `paused`。

## 3. 出站链路

1. 生产者调用 `wechat-send.ps1` 追加一行 `queued`（含 `id`、`level`、`dedupeKey`、`title`、`body`、`origin`、`clientId` 等）。脚本不校验 `origin`，只负责入队。
2. 中台每 `pollIntervalMs`（默认 1s）读 `outbox.jsonl` 的新行，按 `id` 做 last-wins 状态重放。
3. 对 `queued` / `throttled` 到期 / `retried` 的消息依次判定：
   - **闸门**：`origin` 必须在 `{hub, watchdog, gateway}`；否则写 `rejected(reason:"ungated")` 并不发。
   - **去重**：同 `dedupeKey` 且窗口（默认 30 分钟）内已有主消息 → `deduped`；主消息末尾附 `(+N 条同类)`。
   - **节流**：级别配额（`rateLimits`）、突发保护（`burstWindowMs/burstMax`）、最小间隔（`minSendIntervalMs`）、合并延迟（`coalesceMs`）。节流写 `throttled`，到期自动继续。
   - **分段**：正文超过 `maxCharsPerMessage` 自动切成 `1/N…N/N`，每段有稳定 `clientId=<clientId>-p<n>`。
   - **发送**：写 `sending`；按 `context_token → typing_ticket → 裸发` 选择上下文；调 `api.sendMessage`。
   - **结果**：成功写 `delivered`（带 `messageId` / `messageIds`）；失败按退避重试，达到 `maxAttempts` 写 `given_up`；`errcode:-14` 直接 `given_up` 并记 `auth_invalid`。
4. 状态行由中台追加，追加写是单行 `O_APPEND` 语义，崩溃最多留半行（被忽略）。
5. 启动时若发现 `sending` 行年龄超过 `staleSendingMs`，恢复成 `retried` 重发（进程内正在发的除外）。

详细状态机与字段见 [protocol.md](protocol.md)。

## 4. 入站链路

1. `getUpdates` 长轮询（`pollTimeoutMs`，默认 35s）以 `inbound-state.json.getUpdatesBuf` 为不透明游标。
2. 每批消息做固定 9 项校验：`message id → 非 bot 回显 → message_state ∈ {0,2} → 非群 → from_user_id === 账号 userId → to_user_id（默认仅观测）→ 有文本 → 长度 ≤ maxInboundChars → 幂等`。
3. 启动/停机后的第一轮若命中 baseline 判据（state 缺失/损坏、mode 非 live、停机超过 `maxGapMs`、`forceBaseline`），进入 **baseline**：只把历史消息写进 `inbox-archive.jsonl`（预览截断，不执行），达到 `maxBaselineRounds`/`maxBaselineMessages` 任一上限则进入 `blocked` 人工闸（P0 告警，不自动解除）。
4. baseline 干净清空后转 `live`；积压条数 >0 且 `dispatchMode:"live"` 且 `notifyArchivedOnBaseline:true` 时，经 outbox 发一条 P1 提示（仅条数与时间范围）。
5. `live` 阶段：消息先写 `inbox.jsonl`（`received`）；**命中指令前缀**的走本地指令路由（§7，不 spawn、0 token），其余再串行分发（同一时间一个分发）： 
   - 写临时正文文件（`BODY_DIR/body-<id>.txt`）；
   - 调 `orca orchestration send --from <handle> --to bot:<name> --chat <guid> --subject ... --body-file ... --json`；
   - 成功写 `dispatched`，失败写 `dispatch_failed`（不自动重试，避免重复执行）；`dispatching` 无终态就崩溃的，重启后记 `inbound_dispatch_unknown` + P0，不自动重投。
6. **慢回复自动回执**：分发成功后启动计时器，`ackDelayMs`（默认 20s）内若没有收到带 `ref="inbound:<messageId>"` 的有效出站记录，就入队一条 P1 自动回执「收到，正在处理，稍后回你。」；每次补发受 `ackRateLimitMs`（默认 5 分钟）限流，且每条消息最多一次。
7. **背压**：待分发队列达到 `dispatch.maxPendingDispatch`（默认 20）时暂停 poll（消息留在服务端、游标不前移），不丢弃。
8. **失败退避**：前 2 次失败等 `retryDelayMs`，之后固定 30s；不退出、不重启；同一时间只有一个 `getUpdates` 消费者。

## 5. 持久化文件

| 文件 | 写方 | 内容 | 备注 |
|---|---|---|---|
| `outbox.jsonl` | 生产者 + 中台 | 出站消息与状态行 | append-only，last-wins |
| `hub-log.jsonl` | 中台 | 运行事件（不含正文/凭据） | 无自动轮转 |
| `hub-state.json` | 中台 | pid、handle、心跳、入站快照 | 供 watchdog/status 读 |
| `inbox.jsonl` | 中台 | 入站执行队列（live 行含原文 `text`） | append-only |
| `inbox-archive.jsonl` | 中台 | baseline/只读归档（只有 `textPreview≤200`） | 永不执行 |
| `inbound-state.json` | 中台 | 轮询游标 + 入站 mode/错误 | 包含游标，视为半敏感 |
| `commands.json` | 人（部署侧） | 指令表（开关/别名/白名单） | 不进仓库；读不到 = 指令未启用 |
| `reminders.json` | 中台（单写者） | 提醒表（pending/fired） | 不进仓库；整文件原子写 |
| `<media.dir>/inbound/*` | 中台（下载落盘） | 入站图片 | 不进仓库；按 `retainDays`/`retainMaxBytes` 清理；日志只记 basename |
| `watchdog-state.json` / `watchdog-log.jsonl` | 看门狗 | 重启计数、兜底告警冷却、动作审计 | |
| `supervisor-log.jsonl` | supervisor | 每轮快照与动作 | 512KB 时轮转为 `.1` |

所有文件路径都由 `hub.json` 决定；默认都在脚本目录下。请保证数据目录只对运行用户可写。

## 6. 关键不变量

- 入站历史消息在 baseline 阶段**绝不执行**（代码级不调用分发）。
- `rejected` 的消息不能被后续状态行拉回 `queued/throttled/retried/sending`。
- `blocked` 是人工闸，跨重启保持；只有删/改 `inbound-state.json` 才能恢复。
- 分发中断（`dispatching` 无终态）不自动重试——宁可漏一次，也不重复执行。
- 日志与告警不含 token / typing_ticket / context_token / from_user_id / to_user_id / 账号 userId。
- 入站分发必须带合法 `term_<uuid>` 句柄和合法 GUID chatId；缺失则 fail-closed（`no_handle` / `no_chat`）。
- **指令命中绝不 spawn、绝不投会话**（0 token）：`received → executing → executed|executed_failed`，崩溃恢复落 `executed_unknown` 且不重跑。
- **命令表在代码里固定**（`{发,状态,发图,提醒}`）：`commands.json` 只能开关/改名/调参，不能注入新命令。
- **媒体出站 hub 侧不重试**，失败一律 `given_up(media_*)`；媒体路径不进状态行/日志/inbox（只 basename + bytes + kind）。
- **A2（pi 扩展）不是认证边界**：`event.source` 恒为 `rpc`，无法区分人/agent；硬认证只在 A1。

## 7. A1：指令路由（本机执行，0 token）

入站消息在 `handleLiveBatch` 里过完身份校验后，先做一次**纯字符串前缀解析**（`commands.mjs` 的 `parseCommand`）：

```
原文 ─┬─ 首字符不是 "/" / 也不是配置的 "@触发词 " → 原分发路径（received → dispatching → dispatched）
      └─ 命中触发前缀 → 命中/疑似指令：
            received(带 command/commandId) → executing → executed | executed_failed
```

- **不进 `dispatchToBot`**：不 spawn `orca orchestration send`、不投会话、不调模型 = **0 token**；也没有 20 秒兜底回执（`scheduleAck` 只在分发成功分支被调）。
- 命中后由 `wechat-hub.mjs` 的 `COMMAND_HANDLERS` 本地执行，四种：
  - `/发 <文字>`：入队一条 outbox（`origin:"gateway"`、`ref:"inbound:<mid>"`、`type:"reply"`、`level:"P1"`），走既有出站状态机真的发到微信；
  - `/状态`：只读快照（outbox/入站/提醒计数与状态枚举，无路径、无 id），回一条 P2；
  - `/发图 <路径>`：先过 `validateSendPath`（realpath 白名单 + 扩展名 + 大小），不通过**不入 outbox**，直接 `executed_failed(media_*)` + 用法；通过则入队一条带 `media` 的回复行，交给出站媒体链路；
  - `/提醒 <时间> <事项>`：`parseRemindTime` 解析成绝对时刻后写 `reminders.json`（`pending`）；`tick()` 每轮扫到期项 → 入队 outbox（`ref:"reminder:<id>"`）→ 标 `fired`。**定时器全在中台侧，不依赖 Orca 活着**。
- 未启用/未知命令/参数解析失败 → `executed_failed` + 用法回复；`acl.denyWhenBusy` 时写类命令被拒（回「忙，稍后再试」），只读 `/状态` 不受限。
- 失败与中断：任何下载/执行失败都不重试整条；`received+command` 与 `executing` 在重启时落 `executed_unknown`（P0，不重跑）。
- 细节见 `docs/protocol.md` §3.10、配置见 `docs/configuration.md` §1.4/§1.5。

## 8. A2：pi 扩展（Orca chat 侧拦截，0 token）

`examples/pi-extension/wechat-commands.ts` 注册 pi 的 `input` 事件。判定全部通过时它**自己**完成入队并
`return { action: "handled" }`，pi 因此**不启动 run**——`get_state.messageCount` 不增，**0 token、不联网、不调模型**。

判定顺序（任何一步不通过都 `continue`，即「正常进模型」，绝不吞消息）：

1. 会话空闲（`event.streamingBehavior === undefined`）；
2. 暂停文件不存在；
3. 原文去 BOM/零宽/前导空白后非空；
4. 首字符是 `/` 或配置的 `<trigger> `（整词 + 空白，大小写不敏感）；
5. 不以注入头开头（`──── From:` / `[Orca:` / `[Your MEMORY`）；
6. `ctx.cwd` 在 `WECHAT_HUB_EXT_BOT_DIRS` 白名单内（为空 = 扩展不生效）；
7. 只认 `/发 <非空文本>`（长度 ≤ `WECHAT_HUB_EXT_MAX_TEXT`）；
8. 正文写进 `os.tmpdir()` 的**独占临时文件**（`wx` 创建、`0o600`）成功，且 `WECHAT_HUB_EXT_SEND_PS1` 存在；
9. `spawn wechat-send.ps1 -Origin gateway -Level P1 -Project 微信 -Title 直达 -BodyFile <临时文件> -Ref pi-ext:<sha8> -DedupeKey wechat-pi-ext:<sha8>` 成功（exit 0、未超时）。

要点：

- **正文一律走 `-BodyFile`**：正文**不进 argv**（PowerShell 会把 `-Origin`、`--help` 这类正文当开关）。临时文件用后即删，成功/失败/超时都删。
- **fail-open**：任一门槛不过、脚本失败/超时、`ctx.ui.notify` 抛错都 `continue`。
- **日志只写 stderr**，只含长度与 `sha8` 短哈希，不落正文；另有一个 `cfgSrc: "file" | "env"` 字段，只说这次配置是不是从配置文件补的（不含路径）。
- A2 只做 `/发`（MVP）；`/发图`、`/提醒`、贴图属二期。A2 不构成认证边界（见 `docs/security.md` §5.1）。
- 安装/灰度/一键回滚：`examples/pi-extension/README.md`；环境变量：`docs/configuration.md` §7。

### 8.1 配置来源（env > 配置文件 > 默认值）

扩展的配置有两个来源、**同一套键**：进程环境变量（`WECHAT_HUB_EXT_*`，优先级最高）与配置文件
（`wechat-commands.json`，只补环境变量没给的键）。生效顺序：

```
进程环境变量（非空）  >  配置文件同名键  >  内置默认值
```

配置文件查找顺序（第一个「读到」的为准；**每个 `input` 事件都重新找、重新读**）：

1. `WECHAT_HUB_EXT_CONFIG` 指定的路径——**设了就以它为准**：存在则用；设了但文件不存在 → 空配置 + 一条 stderr 告警，**不再**往下找；
2. `<扩展文件所在目录>/wechat-commands.json`（灰度写这里）；
3. `<pi agent dir>/wechat-commands.json`，其中 `<pi agent dir>` = `PI_CODING_AGENT_DIR`（未设则 `~/.pi/agent`）。

**为什么需要配置文件**：Orca 已经在跑的时候，新设的 User 级环境变量**进不了已在运行的 pi 子进程**——要重启 Orca 才生效，
而灰度常常不能重启。配置文件是每次 `input` 现读、**无缓存**，所以：写/改文件 → 下一条消息立刻生效；删文件 → 立刻停用
（回到「未配置 → 扩展不生效 → 全部 `continue`」）。

**读取规则**（全部 fail-open，绝不抛、绝不吞消息）：

- 文件不存在 = 空配置（不告警，正常状态）；
- JSON 语法错 = 一行告警 + 按空配置处理；
- 未知键 / 类型不对 / 数字键给了非数字 = 每个一行告警并忽略该键，不影响其它键；
- 键名 `camelCase` 或 `WECHAT_HUB_EXT_*` 都认，同一键两种写法都写了 → `camelCase` 优先；
- `botDirs` 是**一个字符串**（多个目录用 `;` 分隔），不是 JSON 数组。

文件 schema、示例与灰度/回滚步骤见 `docs/configuration.md` §7 与 `examples/pi-extension/README.md`。
