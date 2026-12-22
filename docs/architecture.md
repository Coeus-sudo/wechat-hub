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
5. `live` 阶段：消息先写 `inbox.jsonl`（`received`），再串行分发（同一时间一个分发）： 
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