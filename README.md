# wechat-hub（微信中台）

把 AI agent 的主动通知和你的微信消息，收口成一个**可审计、可限流、可回滚的唯一出入口**。

`wechat-hub` 是一个本地优先（local-first）的微信网关：agent 不直接碰微信接口，只往一个 `outbox.jsonl` 队列追加事件；中台进程统一负责发送、限流、去重、重试和审计。入站方向，中台长轮询微信消息，做身份校验后转交给一个「微信总机」bot（在 Orca 里）分流处理。

> 本项目不是微信官方 API。它通过可插拔的适配器（`api.js`）调用 iLink 协议（常见实现：OpenClaw / openclaw-weixin 系列）。请自行确认使用场景、账号风控与合规要求；仅建议个人自用。

## 特性

- **出站唯一出口**：所有 agent 只写 `outbox.jsonl`，由中台统一发；`origin` 闸门只允许 `hub` / `watchdog` / `gateway` 三类写入方，缺失或非法来源直接 `rejected` 且不可复活。
- **分级限流 + 去重 + 重试**：P0/P1/P2 三档配额、突发保护、30 分钟去重窗口、指数退避、超长自动分段、失败 `given_up`。
- **入站长轮询**：`getUpdates` 游标持久化、首次接管/停机后的 **baseline 只归档不执行**、九项身份校验、崩溃恢复、回执 `context_token → typing_ticket → 裸发`。
- **慢回复自动回执**：转交后 20 秒内没有收到回复，中台自动补一句「收到，正在处理，稍后回你。」（带 5 分钟限流）。
- **本机指令（A1，0 token）**：微信里发 `/发 <文字>`、`/状态`、`/发图 <白名单内路径>`、`/提醒 <时间> <事项>`，中台**本机执行**——不 spawn Orca、不投会话、不调模型；命中指令的消息根本不进 bot。开关/别名/白名单在部署侧 `commands.json`（不进仓库），命令表在代码里固定。**注意行为变化**：`commands.json` 存在时，`/` 开头的**纯文本**一律按指令处理（未启用/未知命令也拦下并回用法，不再进 bot；带图片的 caption 不受影响）——想恢复旧行为就把 `commands.json` 改名或删掉并**重启中台**（它只在启动时读一次），详见 [docs/configuration.md](docs/configuration.md) §1.4「兼容性」。
- **图片收发**：入站图片下载到 `<media.dir>/inbound/` 并把绝对路径写进分派正文（bot 用 `read` 工具看）；出站图片只允许 `media.allowDirs` realpath 白名单内的文件，hub 侧**不自动重试**（失败即 `given_up(media_*)`）。语音/文件/视频仍不支持。
- **人机分流（可选）**：一个名为「微信总机」的 bot，按规则决定自己答、转交别的 bot、还是只回一句；`wechat-ask.ps1` 让其他会话把「想发到主人手机的话」交给总机裁定，而不是绕过闸门直发。
- **Orca chat 里 0 token 直达（A2，可选）**：`examples/pi-extension/` 在 pi 的 `input` 事件层拦下 `/发 <文字>`，直接入队并发 `handled`，**不启动 run、不进模型**（`messageCount` 不变）。它**不是认证边界**（见 [docs/security.md](docs/security.md) §5.1）。
- **守护**：`watchdog.mjs` 监控中台心跳并自动拉起（Orca 重启后也能恢复）；`hub-supervisor.ps1` 在 Windows 登录后守护看门狗（只在 Orca 已就绪时补进程，**从不主动拉起 Orca**，所以关掉 Orca 就真的关了）；支持 `watchdog.pause` / `supervisor.pause` 安全维护。
- **隐私默认值**：日志/状态里不落 token、typing_ticket、context_token、from_user_id 等原值；正文临时文件启动清扫；所有告警文案只含字段名/长度/条数。
- **零 npm 依赖**：中台核心、看门狗、执行脚本都只用 Node 内置模块和 Windows PowerShell 5.1。

## 架构一览

```mermaid
flowchart LR
  subgraph producers[消息来源]
    A[各 agent / 脚本] -->|wechat-send.ps1| O[(outbox.jsonl)]
    W[watchdog.mjs] -->|告警| O
    G[微信总机 bot] -->|回复 -Origin gateway| O
  end
  O --> H[wechat-hub.mjs<br/>出站状态机]
  H -->|api.sendMessage| I[适配器 api.js] --> WX[微信 iLink]
  WX -->|api.getUpdates 长轮询| H
  H -->|inbox.jsonl → orca orchestration send| GB[微信总机 bot 会话]
  GB -->|wechat-ask.ps1 → 发信请求 chat| H
  WD[watchdog.mjs] -.心跳+自动拉起.-> H
  SUP[hub-supervisor.ps1] -.保证.-> WD
```

更细的流程、状态机与不变量见 [docs/architecture.md](docs/architecture.md)。

## 快速开始

环境要求：

- **Node.js ≥ 22.13**（核心中台仅用内置模块；`mailbox-direct.mjs` 需要 `node:sqlite`）
- **Windows PowerShell 5.1**（`.ps1` 脚本；在 Linux/macOS 上可只用 Node 部分，脚本需自行移植）
- 可选：Orca（本地 AI agent 编排器）—— 只有使用「微信总机 bot」入站分发 / 看门狗自动拉起时才需要

### 1. 准备配置

```powershell
git clone https://github.com/Coeus-sudo/wechat-hub.git
cd wechat-hub
Copy-Item examples\hub.example.json hub.json
```

编辑 `hub.json`：

- `accountFile`、`apiJsPath`、`outboxPath`、`logPath`、`statePath`、`windowLogPath`、`inbound.*Path` 改成你机器上的绝对路径；
- `inbound.dispatch.botName` / `chatId` 填「微信总机」bot 名与「主人来信」chat 的 GUID（不用 Orca 可先留空并设 `inbound.enabled:false`）；
- `gatewayChatId` 填「发信请求」chat 的 GUID（`wechat-ask.ps1` 用）；
- `orcaBin` / `orcaWorktree` / `orcaTerminalTitle` 按你的 Orca 安装调整。

路径约定（**信任锚点**，不写进 `hub.json`）：

| 位置 | 含义 |
|---|---|
| `vendor/api.js`（或 `WECHAT_HUB_API_JS`） | 微信适配器；`hub.json.apiJsPath` 必须 realpath 指向它 |
| `accounts/`（或 `WECHAT_HUB_ACCOUNT_DIR`） | 账号文件目录；`hub.json.accountFile` 必须 realpath 落在它下面 |

`accounts/account.json` 的格式见 [examples/account.example.json](examples/account.example.json)。

### 2. 准备适配器

在 `vendor/api.js` 放你的 iLink 适配器，导出三个函数：`sendMessage`、`getConfig`、`getUpdates`。接口和最小 stub 见 [docs/adapter-api.md](docs/adapter-api.md)。

> 仓库不包含任何第三方插件的源码或真实凭据。`vendor/`、`accounts/` 已在 `.gitignore` 中。

### 3. 先干跑

```powershell
node wechat-hub.mjs --dry-run
```

`--dry-run` 不联网、不发真实消息，但会完整走配置校验、状态机和 outbox 消费。

### 4. 入队并查看状态

```powershell
# 入队一条 P1 通知（标题/正文都请自己写进 -Body）
powershell -ExecutionPolicy Bypass -File .\wechat-send.ps1 `
  -Origin hub -Level P1 -Project demo -Title "hello" -Body "这是第一行正文"

node wechat-hub.mjs status
node wechat-hub.mjs status --json
```

`-Origin` 只接受 `hub` / `watchdog` / `gateway`；漏传会被闸门拒收（`rejected/ungated`）并触发一条 P1 告警。

### 5. 跑起来

```powershell
node wechat-hub.mjs
```

如果要用入站分发（`inbound.enabled: true`），中台进程**必须运行在 Orca 的终端里**，这样才有 `ORCA_TERMINAL_HANDLE` 身份去调用 `orca orchestration send --from <handle>`。完整部署（微信总机 bot、看门狗、开机自启）见 [docs/deployment-orca-windows.md](docs/deployment-orca-windows.md)。

## 使用微信总机（可选）

「微信总机」是运行在 Orca 里一个 bot，职责是：

- **主人来信**：中台把微信消息转给它；它决定自己答 / 转交别的 bot / 只回一句，并用 `wechat-send.ps1 -Origin gateway -Ref "inbound:<id>" -DedupeKey "wechat-inbound-reply:<id>"` 回复。
- **发信请求**：其他会话调用 `wechat-ask.ps1` 把请求投进「发信请求」chat；总机按「该不该打扰、是否重复、能否合并、夜间静默」规则裁定。

配置三步：

1. 在 Orca 里创建名为 `微信总机` 的 bot，把 [examples/gateway-soul.zh.md](examples/gateway-soul.zh.md) 改成你的版本放进它的 `SOUL.md`。
2. 建两个固定 chat：`主人来信`（收到 `hub.json.inbound.dispatch.chatId`）和 `发信请求`（收到 `hub.json.gatewayChatId`）。用 `orca bot chats --bot 微信总机 --json` 查各自的 id。
3. 在 `hub.json` 写入 `inbound.dispatch.botName: "微信总机"`、上面两个 GUID，以及 `orcaBin` / `orcaWorktree`。

步骤、原始命令与注意事项见 [docs/deployment-orca-windows.md](docs/deployment-orca-windows.md)。

## 配置参考

完整配置项、默认值与环境变量见 **[docs/configuration.md](docs/configuration.md)**。最常用的环境变量：

| 环境变量 | 作用 |
|---|---|
| `WECHAT_HUB_API_JS` | 适配器文件信任锚（默认 `<repo>/vendor/api.js`） |
| `WECHAT_HUB_ACCOUNT_DIR` | 账号目录信任锚（默认 `<repo>/accounts`） |
| `ORCA_BIN` | Orca CLI 可执行文件（覆盖 `hub.json.orcaBin`） |
| `WECHAT_HUB_BODY_DIR` | 入站正文临时目录（默认 `<repo>/tmp/wechat-inbound`） |
| `WECHAT_HUB_MEDIA_DIR` | 媒体根目录（覆盖 `hub.json.media.dir`，默认 `<repo>/tmp/wechat-media`） |
| `WECHAT_HUB_EXT_*` | 可选 A2 pi 扩展（`BOT_DIRS` 为空即不生效，见 configuration §7） |
| `WECHAT_HUB_TEST_STUB=1` | 仅测试用：允许加载桩适配器（生产不要设） |
| `WECHAT_HUB_WORKTREE` / `WECHAT_HUB_TERMINAL_TITLE` | 看门狗拉起中台时用的 Orca 工作区 / 窗口标题 |
| `MAILBOX_DIRECT_*` | 可选的 `mailbox-direct.mjs`（见下） |

## Windows 部署与守护

```powershell
# 生成并安装登录自启（无需管理员，写入当前用户启动文件夹）
powershell -ExecutionPolicy Bypass -File .\deploy\install-startup.ps1
```

- `watchdog.mjs`：每 30 秒检查 `hub-state.json`；进程消失/心跳停滞/入站循环僵死 → 通过 `orca terminal create` 拉起中台；连续两次失败走兜底直发（6 小时最多 1 条）。Orca 没在跑时只等（`wait_orca`），不误告警。
- `hub-supervisor.ps1`：登录后每 180 秒跑一次；Orca 未就绪时只记一条 `wait_orca` 等下一轮（它**不打开 Orca**）；Orca 就绪时保证 `watchdog.mjs` 在跑（以及可选启动 `mailbox-direct.mjs`）。它**从不直接启动中台**——中台只由看门狗经 `orca terminal create` 启动（这样才有终端句柄）。
- 中台跟着 Orca 的命走：需要开机/登录自动恢复时，把 **Orca 自己**配成登录自启（Orca 没起来，看门狗只会等）；想长期停掉中台就先建 `supervisor.pause` + `watchdog.pause` 再关 Orca。
- 维护前先建暂停文件：`watchdog.pause` / `supervisor.pause`，改完删除。
- 操作与排障详见 [docs/deployment-orca-windows.md](docs/deployment-orca-windows.md)。

### 可选组件：`mailbox-direct.mjs`（只保留兼容）

> **已被 `examples/pi-extension/wechat-commands.ts` 取代**：旧路是 tail pi 会话 jsonl（消息已进过模型，省不了 token），新路在 `input` 事件层拦截（0 token）。**两套触发词不要同时启用**。

一个 Orca 专用旁路：tail 指定会话的 pi jsonl，遇到以 `MAILBOX_DIRECT_TRIGGER`（默认 `@owner`）开头的用户消息，就把正文经 `wechat-send.ps1 -Origin gateway` 入队。必须设置 `MAILBOX_DIRECT_SESSION_ID`（或 `MAILBOX_DIRECT_NATIVE_ID`）才会启用；不配置时直接记一条 `not_configured` 退出。细节见 [docs/configuration.md](docs/configuration.md#可选mailbox-direct)。

## 安全模型（摘要）

- **信任边界**：`outbox.jsonl` 与 `inbox.jsonl` 都没有写方认证。只允许本机可写目录里的受信脚本写它们；不要把目录权限放给不可信用户/进程。
- **出站闸门**：`origin` 不在 `{hub, watchdog, gateway}` → `rejected(reason:"ungated")`，不可重建。
- **信任锚点**：`apiJsPath` 必须等于 `WECHAT_HUB_API_JS` 的真实路径；`accountFile` 必须落在 `WECHAT_HUB_ACCOUNT_DIR` 下，避免配置被改后读取任意文件或加载任意模块。
- **凭据不落盘**：日志、状态、告警里不出现 token / typing_ticket / context_token / from_user_id / 账号 userId 原值；`inbox.jsonl` 的 live 行会含消息原文（需要你自己限制目录权限与轮转）。
- **原文临时文件**：`BODY_DIR` 下的 `body-*.txt` 在启动时全量清扫、转发结束即删。
- **指令与媒体**：命中指令只做「入队一条消息 / 写提醒表 / 读快照」；`/发图` 只能发 `media.allowDirs` 里的图片（realpath 白名单 + 扩展名 + 大小，条数固定 1）。媒体路径只出现在出站首行与分派正文临时文件里；`inbox.jsonl` 只记 `{kind, count}`（**连 basename 都不记**），`hub-log.jsonl` 与下载失败审计行只有 basename + bytes + kind。
- **A2 不是认证边界**：`event.source` 恒为 `rpc`，`orca agent send` 能伪造原始文本；需要认证或读本机文件的能力只在 A1（唯一详述：[docs/security.md](docs/security.md) §5.1）。

完整威胁模型与运维建议（含日志轮转、`blocked` 人工闸、`given_up` 处理）见 **[docs/security.md](docs/security.md)** 与 [docs/protocol.md](docs/protocol.md)。

## 测试

```powershell
npm test
```

测试不联网、不需要真实凭据、不需要 Orca；会在系统临时目录里建桩适配器与假账号。`npm test` 依次跑
`tests/smoke.mjs`（配置/信任锚/出队/看门狗/脚本）、`tests/smoke-inbound.mjs`（入站分发 e2e + 回执）、
`tests/smoke-media.mjs`（媒体出站 + 入站图片）、`tests/smoke-commands.mjs`（指令/提醒/崩溃恢复/`.gitignore`）。
另有 `npm run test:ext`（A2 pi 扩展自测：纯逻辑 + 一条 `pi --mode rpc` 的 0-token 端到端；本机没有 `pi` 时打印 SKIP 并退出 0）。

## 目录

```
wechat-hub.mjs             核心中台：出站状态机 + 入站长轮询
watchdog.mjs               中台看门狗（自动拉起 + 兜底直发）
wechat-send.ps1            入队器（任何 agent 都走它）
wechat-ask.ps1             发信请求器（把「想发到主人手机的话」交给微信总机）
hub-supervisor.ps1         Windows 守护 supervisor（每 180s 一次，由登录自启脚本驱动）
mailbox-direct.mjs         可选：Orca「发信箱」旁路直发（默认不启用）
deploy/install-startup.ps1 生成登录自启的 WeChatHubSupervisor.vbs
examples/                  示例配置、账号格式、微信总机 SOUL 模板
docs/                      架构、配置、协议、安全、适配器、部署文档
tests/smoke.mjs            无网络冒烟测试
```

## 文档

- [架构与流程](docs/architecture.md)
- [配置参考](docs/configuration.md)
- [协议与状态机](docs/protocol.md)
- [安全模型](docs/security.md)
- [适配器接口](docs/adapter-api.md)
- [Windows / Orca 部署（含微信总机）](docs/deployment-orca-windows.md)
- [会话上下文大小检查](docs/context-size.md)

## English summary

`wechat-hub` is a local-first WeChat gateway for AI agents: producers enqueue messages into an append-only `outbox.jsonl`, the hub enforces allow-listed origins, rate limits, dedupe, retries and redaction, and a long-polling inbound loop verifies and hands messages to a human-in-the-loop "switchboard" bot. A watchdog and an optional Windows supervisor keep it alive across Orca restarts. No npm dependencies; Node.js ≥ 22 and Windows PowerShell 5.1 for the bundled scripts.

## License

MIT © Coeus-sudo
