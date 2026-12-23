# wechat-hub A2：pi 扩展（Orca chat 里 `/发 <文字>` → 0 token 直发）

这个目录是 Issue #3 的 **A2 通道**：一个 pi 扩展（`input` 事件钩子），让「在 Orca 的 chat 里打一条指令」
能**不进模型、0 token** 地把内容交回微信中台发出。

- 走 **A1**（中台侧指令路由）的是**微信里发来的**指令：中台自己解析、自己执行，本来就不进会话。
- 走 **A2**（本目录）的是**在 Orca chat 里打出来的**指令：pi 扩展在 `input` 事件里拦下，直接 spawn
  `wechat-send.ps1` 入队，然后返回 `{ action: "handled" }` —— 不启动 run、会话 `messageCount` 不变。

两条路都 0 token，**互不依赖**：A2 挂了不影响 A1，Orca 挂了不影响 A1。

```
你（Orca chat）──"/发 到家了"──▶ pi input 事件 ──▶ pi 扩展
                                      │ 命中：spawn wechat-send.ps1 -Origin gateway
                                      │       notify("已按指令执行，不走模型") → { action: "handled" }
                                      └ 未命中/异常：{ action: "continue" } → 照常进模型
                                                      （行为与没装扩展完全一致）
```

## 文件

| 文件 | 职责 |
|---|---|
| `wechat-commands.ts` | 扩展入口：`export default function (pi)` 注册 `pi.on('input', …)`；做 I/O（暂停文件检查、写/删正文临时文件、spawn、notify），判定全部委托给 `lib.mjs` |
| `lib.mjs` | **纯逻辑**（不依赖 pi，`node` 可直接 import）：配置读取、去 BOM/零宽、前缀门槛、注入前缀排除、cwd 白名单、`/发` 解析、发送 argv，以及正文临时文件的建立/删除（`writeBodyFile` / `removeBodyFile`） |
| `test-ext.mjs` | 自测：纯逻辑用例 + 一条 `pi --mode rpc` 的 0-token `handled` 端到端（无 `pi` 则打印 `SKIP` 并 exit 0） |
| `README.md` | 本文件：判定顺序 / 配置 / 安装 / 灰度 / 回滚 / 验证 / 残余风险 |
| `wechat-commands.json`（**可选，部署侧生成，不进仓库**） | 可选配置文件（env 的替代/补充，用于「不能重启 Orca」的场景）。默认放在本目录；格式与优先级见「配置文件方式」 |

## 判定顺序（任何一步不通过都 `continue`，绝不吞消息）

| # | 门槛 | 不通过时 |
|---|---|---|
| 0 | `event.streamingBehavior !== undefined`（会话正在跑，`steer`/`followUp`） | `continue`（绝不打断正在跑的 run） |
| 1 | **暂停开关**：暂停文件存在（见下「暂停文件」） | `continue` |
| 2 | 原文去 BOM / 零宽（`\u200b-\u200d\u2060\ufeff`）/ 前导空白后**非空** | `continue` |
| 3 | **前缀门槛**：首字符是 `/`，或 `<trigger>` + 空白（大小写不敏感；`<trigger>` 未配置则该分支不生效） | `continue` |
| 4 | **注入前缀排除**：`──── From: …`、`[Orca: …]`、`[Your MEMORY…` 形态 | `continue` |
| 5 | **cwd 白名单**：`ctx.cwd` 必须落在 `WECHAT_HUB_EXT_BOT_DIRS` 之内（含相等）；白名单为空 = 扩展不生效 | `continue` |
| 6 | **命令解析**：只认 `/发 <非空文本>`（`/发` 空正文、`/发你好` 无空白、`/发图`、`/提醒`、`/状态` 一律不认）；正文长度 ≤ `WECHAT_HUB_EXT_MAX_TEXT` | `continue` |
| 7 | 正文写进 `os.tmpdir()` 独占临时文件成功，且发送脚本存在（`WECHAT_HUB_EXT_SEND_PS1`） | `continue`（临时文件随即删除） |
| 8 | `spawn wechat-send.ps1 -BodyFile <临时文件>` 成功（exit 0）且未超时 | `continue`（fail-open；临时文件同样删除） |
| 9 | 成功 → `ctx.ui.notify("已按指令执行，不走模型", "info")`（try/catch 包住）→ `return { action: "handled" }` | — |

**fail-open 点**（一律回到「正常进模型」，不会静默丢消息）：步骤 1–8 全部、`ctx.ui.notify` 抛错、
以及外层 `catch` 兜底。日志只写 stderr，且**只含长度与 `sha8` 短哈希，不落正文**。

> 为什么第 3 步在注入排除之前：`──── From: …` / `[Orca: …]` 这些注入文本本来就不以 `/` 或触发词开头，
> 第 3 步就会挡掉；第 4 步是纵深防御（防「触发词后紧跟注入头」的形态）。

> **`event.source` 不能用**：Orca 的 chat 走 pi 的 RPC 模式，`event.source` **恒为 `"rpc"`**，
> 人打字、`orca agent send` 投递、扩展注入在事件里看起来一样。所以本扩展**不构成认证边界**。

## 配置

两个来源，**同一个键集合**：进程环境变量（优先级高）与配置文件（补 env 没给的键）。
都有安全默认值；键名、默认值见下表。

| 变量 | 默认 | 说明 |
|---|---|---|
| `WECHAT_HUB_EXT_CONFIG` | 空 | 配置文件路径（**env-only**，配置文件里不认这个键）。设了就以它为准且不再回退；设了但文件不存在 → 空配置 + 一条告警。不设则按下面的顺序找 `wechat-commands.json`。 |
| `WECHAT_HUB_EXT_BOT_DIRS` | 空 | **必填**。允许生效的 bot 主目录白名单，多个用 `;` 分隔（Windows 建议只用 `;`；posix 也可用 `:`）。**为空 = 扩展整体不生效**（灰度先只给一个目录）。目录可以是 bot 主目录（`<bot-cwd>`），也可以是它的子目录（如 `<bot-cwd>/.pi`）。 |
| `WECHAT_HUB_EXT_SEND_PS1` | 扩展同目录的 `wechat-send.ps1` | 中台入队脚本的绝对路径（部署时按实际填，如 `<repo>/wechat-send.ps1`）。不存在则一律 `continue`。 |
| `WECHAT_HUB_EXT_PAUSE_FILE` | 扩展同目录的 `wechat-commands.pause` | **暂停文件**路径。文件存在 → 所有指令直接 `continue`（不卸载扩展也能一步停用）。 |
| `WECHAT_HUB_EXT_TRIGGER` | 空 | 可选触发词（如 `@<trigger>`）。配置后支持 `@<trigger> /发 <文字>` 形态（大小写不敏感、必须是整词 + 空白）。**为空时只认 `/`** —— 公开仓库不放任何具体触发词，也避免与 `mailbox-direct.mjs` 的触发词撞车。 |
| `WECHAT_HUB_EXT_MAX_TEXT` | `4000` | 正文最大字符数（`Array.from` 计，中文按 1 个）。超过 → `continue`。上限夹到 `20000`（argv 长度保护）。 |
| `WECHAT_HUB_EXT_TIMEOUT_MS` | `15000` | 发送脚本超时（毫秒），范围 `1000`–`120000`。超时即 `continue`。 |
| `WECHAT_HUB_EXT_SEND_CMD` | 空 | **仅自测/特殊部署**：覆盖解释器（默认 Windows `powershell.exe`、其它平台 `pwsh`）。设置后 argv 变成 `<SEND_CMD> <SEND_PS1> -Origin gateway …`（不带 `-NoProfile -File`）。 |

入队参数固定为：

```
wechat-send.ps1 -Origin gateway -Level P1 -Project 微信 -Title 直达 -BodyFile <正文临时文件>
                -Ref pi-ext:<sha8> -DedupeKey wechat-pi-ext:<sha8>
```

`sha8` = `sha1("<cwd>:<时间戳>:<正文>")` 前 8 位（只用于去重/回执引用，不泄漏正文）。

### 正文一律走 `-BodyFile`（为什么不用 `-Body`）

PowerShell 会把「形如参数名的正文」当成开关：`-Body -Origin` 会绑定失败（正文被当成参数名），
所以 `/发 -Origin gateway`、`/发 --help` 这类正文如果直接用 `-Body <正文>` 根本发不出去。

本扩展**永远走文件**（不在「以 `-` 开头时才切换」，避免两条行为不一致的路径）：

1. 把正文写进 `os.tmpdir()` 下的**独占临时文件**：文件名 `wechat-hub-ext-body-<16 位随机 hex>.tmp`，
   用 `wx`（`O_CREAT|O_EXCL`）创建 —— 名字撞了就换名，绝不覆盖已有文件；权限请求 `0o600`
   （**POSIX** 上即「仅当前用户可读」；**Windows 上 Node 的 mode 位不生效**（实测 `stat` 是 `0666`），
   隔离靠 `%TEMP%` 的 per-user ACL —— 扩展不做额外 DACL 设置。多用户共享终端或 `%TEMP%` 被放宽时，
   请自行收紧临时目录 ACL，或改用 A1 发）。
2. spawn `wechat-send.ps1 … -BodyFile <该文件>`；`wechat-send.ps1` 读文件时会自行去 BOM。
3. **无论成功、非 0 退出、超时还是 spawn 失败，结束后立刻删除该临时文件**（Windows 上被杀掉时文件
   可能短暂被占用，会重试几次），磁盘上不留正文。

正文本身因此**不进 argv**（argv 里只有参数名、脚本路径、临时文件名和 `sha8` 短哈希）。

## 配置文件方式（推荐用于不能重启 Orca 的场景）

**问题**：Orca 已经在跑的时候，新设的 User 级环境变量**不会**进到已经在跑的 pi 子进程里 —— 必须重启 Orca。
而灰度常常不能重启。

**解法**：配置也支持**文件**。扩展**每次 `input` 都重新找文件、重新读**，所以：

- 写文件 → **下一条消息立刻生效**（不用重启）；
- 改文件 → 立刻生效；
- 删文件 → 立刻停用（回到「未配置 → 扩展不生效 → 全部 `continue`」）。

### 找哪个文件（第一个存在的就用）

| 顺序 | 路径 | 说明 |
|---|---|---|
| ① | `WECHAT_HUB_EXT_CONFIG` 指定的路径 | 环境变量，**设了就以它为准**：存在则用；设了但不存在 → 空配置 + 一条 stderr 告警，**不再**往下找。 |
| ② | `<扩展文件所在目录>/wechat-commands.json` | 即装扩展时复制的那个目录（本机通常是 `~/.pi/agent/extensions/`）。**灰度写这里**。 |
| ③ | `<pi agent dir>/wechat-commands.json` | `<pi agent dir>` = `PI_CODING_AGENT_DIR` 环境变量，未设则 `<home>/.pi/agent`。与同目录的 `session-compact.json` 习惯一致。 |

`②` 与 `③` 都不存在 → 空配置（扩展不生效，不告警）。

### 文件格式

JSON 对象。键可写成**短 camelCase**（`botDirs` …）或**环境变量名**（`WECHAT_HUB_EXT_BOT_DIRS` …），
同一个键两种都写了 → **camelCase 优先**。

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

- `botDirs` 是**一个字符串**，多个目录用 `;` 分隔（不支持 JSON 数组）；路径按本机实际填，仓库里的示例一律用 `<...>` 占位。
- 读取规则（文件不存在 / JSON 错 / 未知键 / 类型错 / 数字键接受数字或数字字符串）**唯一详述**：
  `docs/configuration.md` §7.1（本文件不重复）。

### 优先级（一定要记住这一条）

```
进程环境变量（非空）  >  配置文件同名键  >  内置默认值
```

即：`WECHAT_HUB_EXT_BOT_DIRS` 有值就以 env 为准，文件里那个 `botDirs` 被忽略；env 为空/未设时才用文件值。
（配置文件里同一个键的 camelCase 与 ENV_NAME 两种写法之间：camelCase 优先。）

### 与暂停文件（pauseFile）的关系

- **配置文件**控制「扩展到哪儿生效、用什么参数」；**pauseFile** 是「立刻停用开关」。
- `pauseFile` 必须是**绝对路径**（扩展不做 `~` 展开；写成 `~/...` 会静默失效——这是应急开关，别踩这个坑）。
- 灰度最省事的组合：配置文件里写好 `botDirs`/`sendPs1`（② 路径），再用
  `touch <pauseFile>` / 删掉 `<pauseFile>` 做**秒级开关**，两边都不用重启。
- 想彻底回滚：删掉配置文件（或删 `WECHAT_HUB_EXT_BOT_DIRS`）+ 删扩展文件，见「一键回滚」。

### 不能重启 Orca 时的推荐落地顺序

1. 把 `wechat-commands.ts` + `lib.mjs` 复制进 `<扩展文件所在目录>`；
2. 在**同一目录**写 `wechat-commands.json`（② 路径），`botDirs` 只给一个灰度 bot；
3. **重启对应的 bot chat**（扩展要重启才会被加载；配置本身不需要重启）；
4. 之后调参/停用全靠改文件 + pauseFile，不再需要重启。

## 安装（本机侧执行）

1. 把**两个**文件复制到 pi 的全局扩展目录（不要装 `test-ext.mjs`）：

   ```powershell
   # 目录因发行版而异；默认是 ~/.pi/agent/extensions/
   Copy-Item <repo>\examples\pi-extension\wechat-commands.ts "$env:USERPROFILE\.pi\agent\extensions\"
   Copy-Item <repo>\examples\pi-extension\lib.mjs            "$env:USERPROFILE\.pi\agent\extensions\"
   ```

2. 配置。**两种方式任选**，优先级 env > 配置文件：

   - **推荐（Orca 已在跑、不能重启时）**：在扩展同目录写 `wechat-commands.json`：
     ```json
     {
       "botDirs": "<bot-cwd>",
       "sendPs1": "<repo>/wechat-send.ps1"
     }
     ```
     细节见上面「配置文件方式」。
   - 或者设环境变量（**必须在 Orca 启动前**生效，改完要重启 Orca）：
     ```powershell
     [Environment]::SetEnvironmentVariable('WECHAT_HUB_EXT_BOT_DIRS', '<bot-cwd>', 'User')
     [Environment]::SetEnvironmentVariable('WECHAT_HUB_EXT_SEND_PS1', '<repo>\wechat-send.ps1', 'User')
     ```

3. 重启对应的 bot chat（或重启 Orca），让扩展被重新发现。

> `pi --no-extensions`（`-ne`）会关掉扩展发现。Orca 的 chat 会话**不传**该校验开关，所以扩展会被加载；
> 但如果你在别处手工跑 `pi -ne`，扩展不会被加载，`/发` 会照常进模型。

## 灰度

1. `botDirs`（env `WECHAT_HUB_EXT_BOT_DIRS` 或配置文件里的 `botDirs`）**只给一个** bot 主目录
   （`<bot-cwd>` 的真实路径），不要一次全给。Orca 不能重启时用配置文件（每次 input 现读，改完即生效）。
2. 在该 bot 的 chat 里发一条 `/发 灰度测试`，然后检查：
   - 扩展日志（stderr）出现 `{"event":"enqueued",…}`；
   - 会话 `get_state` 的 `messageCount` **没有增加**（本目录「0-token 验证」）；
   - chat 里出现一行短提示「已按指令执行，不走模型」；
   - 微信侧真的收到（`wechat-send.ps1` 只入队，中台发送）。
3. 再发一条普通文本（如 `ping`），确认它**照常进模型**（扩展没吞正常消息）。
4. 观察一两天，再逐个把其它 bot 目录加进 `WECHAT_HUB_EXT_BOT_DIRS`。

## 一键回滚

回滚 = **删文件 + 改 env**，不留任何状态：

```powershell
Remove-Item "$env:USERPROFILE\.pi\agent\extensions\wechat-commands.ts"   -Force -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\.pi\agent\extensions\lib.mjs"              -Force -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\.pi\agent\extensions\wechat-commands.json" -Force -ErrorAction SilentlyContinue
[Environment]::SetEnvironmentVariable('WECHAT_HUB_EXT_BOT_DIRS', $null, 'User')
# 然后重启对应 bot chat / Orca
```

> 删掉 `wechat-commands.json` 本身就已经让扩展「读到空配置 → 全部 continue」（下一条消息立即生效，不用重启）；
> 删扩展文件是为了彻底卸载。

**更快的临时停用（不重启）**：在暂停文件路径 `WECHAT_HUB_EXT_PAUSE_FILE`（默认扩展同目录的
`wechat-commands.pause`）建个空文件即可；删掉文件立刻恢复。

```powershell
New-Item "$env:USERPROFILE\.pi\agent\extensions\wechat-commands.pause" -ItemType File -Force   # 停用
Remove-Item "$env:USERPROFILE\.pi\agent\extensions\wechat-commands.pause" -Force              # 恢复
```

## 0-token 验证方法（不需要网络、不需要模型）

```bash
# 1) 直接看 RPC 行为：prompt 的 disposition 必须是 handled，随后的 state 里 messageCount 必须是 0
printf '%s\n' '{"id":"r1","type":"prompt","message":"/发 自测"}' '{"id":"r2","type":"get_state"}' | \
  pi --mode rpc --no-session --no-tools -ne -e ./wechat-commands.ts --offline
# 期望看到：
#   {"id":"r1","type":"response","command":"prompt","success":true,"data":{"disposition":"handled"}}
#   {"id":"r2","type":"response","command":"get_state",...,"messageCount":0,...}
```

> 上面的 `/发` 会真的 spawn 发送脚本。想连队都不入就把 `WECHAT_HUB_EXT_SEND_PS1` 指到一个 no-op 桩
> （写 argv 到临时文件、`exit 0`）—— `test-ext.mjs` 就是这么做的。

```bash
# 2) 一键自测（纯逻辑用例 + 一条 RPC 端到端；无 pi 时打印 SKIP 并 exit 0）
node examples/pi-extension/test-ext.mjs
# 或（package.json 配好 test:ext 后）
npm run test:ext
```

日常运行时的 0-token 对比：同一个 chat 里发 `/发 …` 前后各取一次 `get_state.messageCount`（或看用量），
值不变 = 没有起 run = 0 token。

## A2 残余风险（如实声明）

- **A2 不是认证边界**。`orca agent send` 能以人的口吻向会话注入原始文本，而 `event.source` 恒为 `rpc`，
  扩展**无法可靠区分**「主人打字」与「别的 agent 投递」。本扩展只做「省 token + 降低顺手直发的门槛」。
- **硬认证只在 A1**：微信入站是单聊 + `from_user_id` 严格等于账号 userId 才算数。任何需要认证、
  或者能读本机文件 / 触发危险动作的能力，**只能在 A1 侧提供**，不要指望 A2。
- 因此 A2 的 MVP **只有 `/发 <文字>`**：不做 `/发图`（要读本机文件）、不做 `/提醒`、也**不做**附件
  （`event.images` 贴图属二期）。
- 判定是**字符串前缀 + 解析**，不看模型意图：`/发` 后面写什么就发什么，没有二次确认，也没有内容审核
  （出站闸门、限流、去重仍由中台负责）。
- 正文以「像 PowerShell 参数名」的 `-词` 开头（如 `/发 -Origin gateway`、`/发 --help`）**可以正常发送**，
  因为正文走 `-BodyFile`（见上「正文一律走 `-BodyFile`」）。唯一代价是正文会短暂落在 `os.tmpdir()`
  的临时文件里（独占创建、spawn 结束即删；POSIX 上 `0o600` 仅当前用户可读，Windows 上靠 `%TEMP%` 的
  per-user ACL）；若本机 tmp 目录不可信，请改用 A1 发。

## 什么时候该改用 A1

- 发图 / 发文件 / 定时提醒 / 读中台状态：需要路径白名单、文件系统或定时器 → **A1**（中台侧指令路由）。
- 想让「指令只在微信里发才有效」：这是**认证语义** → **A1**。
- 想覆盖「Orca 挂了 / 没有 Orca」的场景：**A1**（中台自己解析，不需要 Orca 和 pi）。
- A2 的正当用途很窄：**人在 Orca chat 里打一条直达消息，不想让它进模型烧 token**。

## 与 `mailbox-direct.mjs` 的关系

`mailbox-direct.mjs`（旧路）是 tail pi 的会话 jsonl —— 消息**已经进过模型**才被拦下，省不了 token，
也不能可靠区分来源。A2 扩展在 `input` 事件层就拦住了，**取代**它的用途；`mailbox-direct.mjs` 只保留
兼容（文件顶部已标注），新部署优先用本扩展。两者触发词不要同时启用，避免一条消息被处理两次。
