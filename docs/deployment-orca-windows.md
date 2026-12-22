# Windows / Orca 部署（含微信总机）

本文描述本仓库代码在一台 Windows 机器上与 Orca（本地 AI agent 编排器）配合的完整部署方式。只使用中台核心（出站/入站 + 自己的调用方）时，可以跳过 Orca 相关小节。

## 0. 角色与前置条件

- **中台进程**：`wechat-hub.mjs`。必须运行在 **Orca 终端**里——只有 Orca 终端提供 `ORCA_TERMINAL_HANDLE`（`term_<uuid>`），入站分发才合法。
- **看门狗**：`watchdog.mjs`。必须运行在 **Orca 之外**（后台进程），这样 Orca 重启时它还活着，Orca 一恢复就能把中台拉回来。
- **supervisor**：`hub-supervisor.ps1`。每 180 秒检查一次：Orca 就绪时维护看门狗（可选 mailbox-direct），Orca 不就绪就只记一条 `wait_orca` 等下一轮。它**从不启动 Orca，也不启动中台**——关掉 Orca，中台就随终端一起停。
- **微信总机 bot**（可选）：运行在 Orca 里的 bot，负责对入站消息分流、撰写回复，并对 `wechat-ask.ps1` 的发信请求做裁定。
- 前置：Node.js ≥ 22；Windows PowerShell 5.1；Orca 已安装且 `orca` CLI 可用（通常 `D:\Program Files\Orca\resources\bin\orca.exe`，可设 `ORCA_BIN`）。

## 1. 安装仓库与配置

```powershell
git clone https://github.com/Coeus-sudo/wechat-hub.git C:\wechat-hub
cd C:\wechat-hub
Copy-Item examples\hub.example.json hub.json
```

编辑 `hub.json`：把所有 `C:/path/to/wechat-hub/...` 改成实际绝对路径，设置 `accountFile`、`apiJsPath`、`orcaBin`、`orcaWorktree`、`orcaTerminalTitle`、`gatewayChatId`、`inbound.dispatch.*`。把适配器放到 `vendor\api.js`、账号文件放到 `accounts\account.json`（或设置 `WECHAT_HUB_API_JS` / `WECHAT_HUB_ACCOUNT_DIR`）。详见 [configuration.md](configuration.md) 与 [adapter-api.md](adapter-api.md)。

## 2. 给中台一个固定的 Orca 工作区（「机房」）

中台窗口不要开在某个代码项目的工作区里。建一个独立的空目录作为 Orca 文件夹工作区：

```powershell
mkdir D:\WeChatHub
& 'D:\Program Files\Orca\resources\bin\orca.exe' repo add --path D:\WeChatHub --kind folder --json
# 可选：给它一个中文名，便于在 Orca 侧栏识别
& 'D:\Program Files\Orca\resources\bin\orca.exe' worktree set --worktree 'path:D:\WeChatHub' --display-name '微信中台机房' --json
```

在 `hub.json` 里设置：

```json
"orcaWorktree": "path:D:/WeChatHub",
"orcaTerminalTitle": "微信中台"
```

## 3. 创建微信总机 bot 与两个固定通道

1. **建 bot**：在 Orca 里创建名为 `微信总机` 的 bot（Claude/Codex/pi 等 agent 均可，推荐能读本地文件与跑 Orca CLI 的 agent）。也可以让已有 bot 发起卡片：`orca bot create --offer --name 微信总机 --purpose "<一句话>"`，由主人在卡片上确认。
2. **写 SOUL**：参考 [examples/gateway-soul.zh.md](../examples/gateway-soul.zh.md)，替换 `{{HUB_DIR}}`、`{{LEADER_BOT}}` 等占位符，保存到该 bot 主目录的 `SOUL.md`（通常在 `~/.orca/bots/<bot目录>/SOUL.md`，不要改 Orca 管理的 `bot.json`）。
3. **建两个固定 chat**：
   ```powershell
   # 主人来信（中台转发的入口）
   orca orchestration send --to bot:微信总机 --chat new --type handoff --subject "主人来信" --body-file <说明.txt> --json
   # 发信请求（各会话 wechat-ask.ps1 的投递口）
   orca orchestration send --to bot:微信总机 --chat new --type question --subject "发信请求" --body-file <说明.txt> --json
   # 查看 id（--chat 只接受 id）
   orca bot chats --bot 微信总机 --json
   ```
   chat 标题可用 `orca chat rename` 改为「微信总机 / 主人来信（中台自动转发）」「微信总机 / 发信请求（各会话投递）」。
4. **填 `hub.json`**：
   - `inbound.dispatch.botName`: `"微信总机"`
   - `inbound.dispatch.chatId`: `<主人来信 chat id>`
   - `gatewayChatId`: `<发信请求 chat id>`
5. **确认 `orcaBin` 正确**（`warehouse` 的机器上默认 `D:/Program Files/Orca/resources/bin/orca.exe` 可用；否则填你的 `orca.exe` 绝对路径）。

## 4. 启动中台（在 Orca 终端里）

```powershell
& 'D:\Program Files\Orca\resources\bin\orca.exe' terminal create `
  --worktree 'path:D:\WeChatHub' `
  --title '微信中台' `
  --command 'node C:/wechat-hub/wechat-hub.mjs' `
  --keep-open --json
```

- `--keep-open` 必填：否则从 orchestration worker 创建的终端会随 worker 退出而关闭。
- 该终端会设置 `ORCA_TERMINAL_HANDLE`，中台启动日志 `start` 的 `handleMissing` 应为 `false`。
- 验证：`node C:\wechat-hub\wechat-hub.mjs status`，或 `hub-state.json` 的 `handle` 是 `term_<uuid>`。
- 如果 `inbound.enabled: true` 且第一次启动，会先进入 **baseline**（历史消息只归档不执行）。详见 [protocol.md](protocol.md)。

## 5. 看门狗与 supervisor（后台常驻）

### 5.1 看门狗（Orca 外）

看门狗**不要**放在 Orca 终端里运行。由 supervisor 或你手动以后台方式启动：

```powershell
# 手动方式（隐藏窗口）
Start-Process -FilePath 'C:\Program Files\nodejs\node.exe' `
  -ArgumentList '"C:\wechat-hub\watchdog.mjs"' -WindowStyle Hidden
```

看门狗会：
- 每 30 秒读 `hub-state.json`，健康则 `ok`；
- 中台掉线（进程不在/心跳停滞/入站循环僵死）且 Orca 就绪 → `orca terminal create` 在 `orcaWorktree` 重新拉起中台（重新获得新 `term_<uuid>` 句柄）；
- Orca 没运行或不就绪 → `wait_orca`（不告警、不重试，等 Orca 回来）；
- 连续两次拉起失败 → 绕过中台直连适配器发一条 P0 兜底告警（6 小时最多 1 条）。

### 5.2 登录自启 supervisor

```powershell
powershell -ExecutionPolicy Bypass -File C:\wechat-hub\deploy\install-startup.ps1
```

它会在当前用户启动文件夹生成 `WeChatHubSupervisor.vbs`：登录后隐藏运行、每 180 秒调一次 `hub-supervisor.ps1`（脚本路径自动填成实际目录）。`hub-supervisor.ps1` 每轮：
- `supervisor.pause` 存在 → 记 `paused` 并结束本轮（什么都不做）；
- 查 `orca status`：**Orca 未就绪就记 `wait_orca` 结束本轮**，不打开 Orca、也不碰看门狗；
- Orca 就绪时才确保 `watchdog.mjs` 在跑（无则隐藏启动，`watchdog.pause` 存在则跳过）；
- 如果设置了 `MAILBOX_DIRECT_SESSION_ID`/`MAILBOX_DIRECT_NATIVE_ID`，确保 `mailbox-direct.mjs` 在跑；
- 绝不以任何方式直接启动中台（只由看门狗拉起）。

### 5.3 生命周期：中台跟着 Orca 起落

中台进程必须在 Orca 终端里跑（要 `ORCA_TERMINAL_HANDLE`），所以它和 Orca 是同生共死的：

- **Orca 就绪 → 中台自动回来**：看门狗每 30 秒看一次，Orca 一恢复它就在 `orcaWorktree` 里用 `orca terminal create` 把中台拉回来，supervisor 顺手补齐看门狗 / mailbox-direct。
- **Orca 关闭 → 中台随之停**：supervisor 不再主动拉起 Orca，关掉 Orca 就是真的关掉了（不会几分钟后又把 Orca 弹回来）；这段时间微信消息仍会进微信侧，但中台的**入站暂时收不进来**，出站队列在本地等恢复后自动补发。
- **重启电脑后想自动恢复**：得让 **Orca 自己随登录启动**——用 Orca 自身设置里的开机 / 登录自启选项（若有），或在当前用户启动文件夹放一个 `orca.exe` 的快捷方式。只装 `install-startup.ps1` 不够：它只管拉起 supervisor，而 supervisor 只等 Orca。

### 5.4 验证守护链

```powershell
node C:\wechat-hub\watchdog.mjs --once --dry-run   # 应输出 {"action":"ok","pid":...}
powershell -ExecutionPolicy Bypass -File C:\wechat-hub\hub-supervisor.ps1 -DryRun
Get-Content C:\wechat-hub\watchdog-log.jsonl -Tail 5
Get-Content C:\wechat-hub\supervisor-log.jsonl -Tail 5
```

## 6. 手工维护与暂停

```powershell
# 暂停看门狗自动拉起（维护中台前必建）
New-Item C:\wechat-hub\watchdog.pause
# 暂停 supervisor 所有动作
New-Item C:\wechat-hub\supervisor.pause
# ... 维护/改配置/重启中台 ...
Remove-Item C:\wechat-hub\watchdog.pause
Remove-Item C:\wechat-hub\supervisor.pause
```

- 停中台：在 Orca 里关闭「微信中台」终端，或按 `hub-state.json.pid` 结束进程（先建 `watchdog.pause`）。
- 彻底停掉整条链：先 `New-Item supervisor.pause`，再 `New-Item watchdog.pause`，最后关掉 Orca（supervisor 不会再把 Orca 拉回来）。恢复时删掉两个暂停文件并启动 Orca。
- 重启中台：在 Orca 终端里手动 `node C:/wechat-hub/wechat-hub.mjs`，或删掉 `watchdog.pause` 后等看门狗 30 秒内拉起。
- Orca 自己重启：看门狗不受影响；Orca 就绪后它下一轮会用 `orca terminal create` 把中台拉回机房。如果 Orca 重启时把旧终端也恢复了，旧标签页可能留下一个已退出的空壳（单实例守卫会拒绝第二份中台），可手动关闭。

## 7. 可选：mailbox-direct 旁路

用途：把某个 Orca 会话里以触发词（默认 `@owner`）开头的用户消息，直接经 `wechat-send.ps1 -Origin gateway` 入队后发到手机（跳过总机裁定；只建议在完全可信的本机会话里用）。

```powershell
# 找到要监听的会话 id：orca agent list / orca bot chats
$env:MAILBOX_DIRECT_SESSION_ID = '<orca chat session id>'
# 可选：$env:MAILBOX_DIRECT_TRIGGER = '@owner'
node C:\wechat-hub\mailbox-direct.mjs --dry-run --once   # 只跑一轮，不真入队
```

也可以直接设 `MAILBOX_DIRECT_NATIVE_ID=<某个 pi 会话 .jsonl 的绝对路径>`（必须在 `MAILBOX_DIRECT_SESSIONS_PREFIX` 之下）。不设置这两个变量时 `mailbox-direct.mjs` 会记 `not_configured` 并退出；supervisor 也不会启动它。环境变量完整列表见 [configuration.md](configuration.md#5-可选mailbox-direct)。

## 8. 排障速查

| 症状 | 检查 | 处理 |
|---|---|---|
| 中台起不来，日志 `config_error` | `hub-log.jsonl` 的 `reason` | `trust_check_failed` → 检查 `WECHAT_HUB_API_JS`/`WECHAT_HUB_ACCOUNT_DIR` 与 `hub.json` 路径；`already_running` → 已有实例；`account_load_failed` → 账号 JSON 缺 `userId`/`token` |
| 发微信被拒收 | `outbox.jsonl` 是否有 `rejected` 行 | 写方必须带 `-Origin hub/watchdog/gateway`；`rejected` 的 id 不能复活，重新入队要用新 id |
| 手机收到「中台掉线已自动恢复」 | 看 `watchdog-log.jsonl` | 正常恢复通知；不需要处理 |
| 入站 `no_handle` | `hub-state.json.handle` 是否 `term_...` | 中台必须用 Orca 终端启动（`orca terminal create`），不能在普通 shell 里裸跑 |
| 入站 `no_bot` / `no_chat` | `hub.json.inbound.dispatch` | 填 `botName` 与合法的 chat GUID |
| 入站不回复 / 一直 `mode=baseline` | `node wechat-hub.mjs status` / `inbound-state.json` | 首次接管正在归档历史；触顶会 `blocked`（人工解除见 protocol.md §3.5） |
| `mode=stopped` + `auth_invalid` | 账号可能被踢下线 | 重新扫码登录/更新账号文件后重启中台 |
| 同一话题收到多条回复 | 检查总机 `DedupeKey`/`Ref` | 回复必须带 `-Ref inbound:<id>` 与固定 `DedupeKey`，30 分钟内同 key 会被合并 |
| 关掉 Orca 后中台也停了 | 预期行为（`supervisor-log.jsonl` 里是 `wait_orca`） | 中台只能活在 Orca 终端里，Orca 关就一起停；启动 Orca 后看门狗 30 秒内把中台拉回来 |
| Orca 重启后中台未恢复 | `watchdog-log.jsonl` 是否有 `wait_orca_start`、`restarted` | 看门狗在等 Orca 就绪；Orca 起来后 30 秒内自动拉起；若 Orca 没开机自启，先打开 Orca（supervisor 不会替你打开） |

## 9. 卸载

```powershell
powershell -ExecutionPolicy Bypass -File C:\wechat-hub\deploy\install-startup.ps1 -Uninstall
```

再关掉 Orca 里的「微信中台」终端、结束 `watchdog.mjs`（以及 `mailbox-direct.mjs`，如启用）。数据文件（`outbox.jsonl`、`hub-log.jsonl`、`inbox.jsonl` 等）与 `accounts/` 如含隐私，请自行安全删除。
