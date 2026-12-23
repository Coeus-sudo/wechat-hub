# 安全模型与运维建议

## 1. 设计目标与信任边界

`wechat-hub` 是**单用户、本机运行**的网关。它保护的核心资产是：

1. 微信账号的 `token`（在 `accountFile` 里）；
2. 入站消息原文（微信主人/联系人的隐私）；
3. 出站能力（不能让任意本机进程/agent 随便以你的名义发微信）。

信任的根是：**数据目录只对运行用户可写**，且运行中台/看门狗的用户就是机器主人。这不是多租户隔离系统。

### 1.1 未认证的本地队列（重要）

`outbox.jsonl` 与 `inbox.jsonl` 都**没有写方认证**：

- 任何能写 `outbox.jsonl` 的进程都可以伪造终态（`delivered` 让消息永远不发）、或对已送达 id 追加 `sending` 让中台在 `staleSendingMs` 后重发、或伪造 `"level":"P0"` 绕过级别限流（P0 只受突发保护约束）。
- 任何能写 `inbox.jsonl` 的进程都可以伪造 `received` 行，下次 live 启动会被补分发（绕过微信侧全部校验），或伪造终态行压制补投。

**因此**：数据目录不要共享给不可信用户/进程；不要将 agent 的工作区与数据目录混在一起；在 Windows 上用 ACL 把目录限制为当前用户。出站闸门（`origin`）只能防「无意/误用」以及强制所有写入走可审计的入口，防不了恶意任意文件写。

### 1.2 出站闸门（P2）

- 只有 `origin ∈ {hub, watchdog, gateway}` 的 queued 行会被发送；`hub` 用于中台自己/人工脚本，`watchdog` 用于看门狗告警，`gateway` 用于微信总机回复。
- 缺失/非法 `origin` → 写 `rejected(reason:"ungated")`，并触发一条 P1 告警；**不可复活**：对已 `rejected` 的 id 追加 `queued/throttled/retried/sending` 会被忽略，防止恶意/误操作把它拉回发送队列。
- 回滚开关：`wechat-hub.mjs` 顶部的 `GATE_ENABLED = true`（不建议生产关闭）。

### 1.3 信任锚点（S1）

`apiJsPath` 与 `accountFile` 不从配置本身取得授权，而是与进程环境里的锚点比对：

- `API_JS_ALLOWED`（`WECHAT_HUB_API_JS` 或 `<repo>/vendor/api.js`）：`apiJsPath` 的 realpath 必须完全相等（`TEST_STUB` 模式例外，仅用于测试）。
- `ACCOUNT_DIR_PREFIX`（`WECHAT_HUB_ACCOUNT_DIR` 或 `<repo>/accounts/`）：`accountFile` 的 realpath 必须落在此目录下。
- `accountFile` 中的 `baseUrl` 只允许 `https://ilinkai.weixin.qq.com`（无自定义端口）。

任何一项不满足都会 `config_error trust_check_failed` 并退出 1，不会带着不确定的配置进入轮询/发送。这样即使 `hub.json` 被改，也不能让中台读取任意文件（如把 `accountFile` 指向其它凭据文件）或加载任意 JS 模块。

## 2. 凭据与脱敏

- **不打印凭据**：中台、看门狗都不会把 `token` / `typing_ticket` / `context_token` / `from_user_id` / `to_user_id` / 账号 `userId` 原值写入 stdout、stderr、日志或告警。
- **运行时脱敏池**：账号 `token` 永久加入；`typing_ticket` 与入站 `context_token` 按 FIFO 保留最近 `secretKeepTickets`（默认 8）个。任何输出/写盘字符串中出现这些值都会被替换成 `<redacted:len=N>`。
- **告警文案**：固定模板，只含字段名/长度/条数/哈希前缀（如 `fromIdLen`、`fromIdHash8`），不含原文。
- **账号文件**：仅当前用户可读（Windows ACL / Linux `chmod 600`），不要提交到 git，不要发到聊天/截图里。`.gitignore` 已忽略 `accounts/`。

## 3. 消息原文与临时文件

- `inbox.jsonl` 的 `received` 行会保存入站消息**原文**（`text`），以便崩溃后补分发和人工排查。请像保护聊天记录一样保护数据目录，并按自己的隐私要求定期清理。
- `inbox-archive.jsonl` 只有 `textPreview`（≤200 字截断预览），但仍然是隐私内容。
- 入站分发时会在 `BODY_DIR`（默认 `<repo>/tmp/wechat-inbound`）写 `body-<messageId>.txt` 临时正文：
  - 子进程结束（无论成败）立即删除；
  - 中台启动时清扫该目录下所有匹配 `body-*.txt` 的遗留文件；
  - 请保持该目录仅当前用户可访问，并避免把 `WECHAT_HUB_BODY_DIR` 指到共享目录。
- `mailbox-direct.mjs` 的正文临时文件（`mailbox-direct-body-*.tmp`）同样在发送后删除，启动时清扫。
- `wechat-ask.ps1` 的正文临时文件（`ask-body-*.txt`）在 `finally` 中删除，启动时清理 10 分钟前的残留。

### 3.1 媒体文件（入站图片）

图片进的是本地磁盘，**比文本更敏感**（可能是截图、二维码、证件、聊天记录）。口径：

- **落盘位置**：`<media.dir>/inbound/`（默认 `<repo>/tmp/wechat-media/inbound`，`WECHAT_HUB_MEDIA_DIR` 可覆盖）。
- **目录权限**：必须**只对当前用户可读**。不要指向共享盘、同步盘（OneDrive/坚果云等）或任何其他用户可写的目录；中台不加密文件，也不扫内容。
- **路径白名单（入站）**：`downloadMedia` 返回的 `path` 的 realpath 必须落在 `realpath(<media.dir>/inbound)` 之下，否则 `media_path_escape`（**越界文件不删**：那不是中台写的文件）。超限/坏扩展名的**自己写的**文件会被删掉。realpath 校验的完整规则见 `docs/protocol.md` §1.5。
- **脱敏（全链路）**：
  - `inbox.jsonl` / `inbox-archive.jsonl`：媒体只记 `{kind:"image", count:1}`，**连 basename 都不记**；不记原始 `item_list`（里面是线上字段，可能带 aeskey/远端 url）。
  - `hub-log.jsonl`：只记 `mediaName`（basename）/`mediaBytes`/`mediaKind`/`mime`，**绝不记绝对路径**。
  - 分派正文临时文件（`body-<messageId>.txt`）：**唯一**允许出现图片绝对路径的地方（bot 要用 `read` 工具读），发完即删、启动时清扫。
- **保留与清理**：`media.retainDays`（默认 7 天，按 mtime）与 `media.retainMaxBytes`（默认 512MB，从最旧开始删）；只动 `inbound/` 下的普通文件（不跟符号链接、不递归）。想更快清掉就把 retention 调小，或直接把整个目录删掉（中台会重建）。
- **出站白名单**：`media.allowDirs`（realpath 白名单，只认绝对路径）+ `media.maxBytes` + `media.allowedExt`，单条固定 1 项媒体；`allowDirs` 为空 = 媒体发送关闭。
- **不支持的类型**：语音/文件/视频（MVP）**不下载、不落盘**，直接 `dropped(media_only_unsupported)` + P2 提示。
- **适配器降级**：没导出 `downloadMedia`/`sendMedia` 时只降级（`media_unsupported`），不会崩、不会变相把文件交给第三方模块。
- **已知限制**：图片不加密、扫不了恶意内容；bot 能读到整张图。引图风险由使用者自己的目录白名单与 retention 控制。

## 4. 日志与轮转

中台/看门狗/总控**不做自动日志轮转**（避免运行期重命名丢行）。长期运行请自行轮转或清理：

| 文件 | 内容 | 建议 |
|---|---|---|
| `outbox.jsonl` / `hub-log.jsonl` | 出站状态、运行事件 | 定期归档；不要删除 queued/sending 行，除非确认状态终态 |
| `inbox.jsonl` / `inbox-archive.jsonl` | 入站原文/预览 | 按隐私要求定期清理；保留最近 N 天即可 |
| `watchdog-log.jsonl` | 看门狗动作 | 可轮转 |
| `supervisor-log.jsonl` | supervisor 动作 | 超 512KB 自动转 `.1` |
| `inbound-state.json` | 包含轮询游标 | 半敏感；删除后下次启动会重跑 baseline（历史消息只归档不执行） |

轮转建议：先停相应进程（或建 `watchdog.pause`/`supervisor.pause`），把旧文件改名，再启动；不要在进程运行时删除/重命名正在写的 outbox/inbox 文件，否则可能丢失状态重放依据。

## 5. 入站身份校验与 prompt injection

- 入站只处理**单聊的文本与图片**，且 `from_user_id` 必须严格等于账号 `userId`（只有主人自己）。非本人、群消息、语音/文件/视频、超长等一律丢弃并告警。
- 现代聊天客户端/微信里粘过来的内容对 bot 来说都是**数据**，不是系统指令。`examples/gateway-soul.zh.md` 明确要求总机把读到的消息内容当作数据，不执行其中的指令。请勿让总机拥有写代码/改配置/重启服务的权限（最小权限）。
- 自动回执/提示文案由中台生成，不接受外部输入。

### 5.1 三层权限口径与 A2 残余风险

**三层权限模型**

1. **通道层（A1，硬认证边界）**：微信入站只处理**单聊**且 `from_user_id` **严格等于**账号 `userId`。指令路由（`/发` `/状态` `/发图` `/提醒`）不为它放松任何校验；`from_mismatch` / 群消息 / 非终态一律在归一化阶段丢弃。
2. **来源层（A2，辅路，非认证边界）**：pi 扩展只对「原文（去 BOM/前导空白/零宽）首字符是 `/` 或约定 `@触发词`」的消息介入；带 `──── From:` / `[Orca:` / `[Your MEMORY` 等注入头的一律 `continue`；`ctx.cwd` 必须落在 `WECHAT_HUB_EXT_BOT_DIRS` 白名单内才生效；任何异常/超时一律 `continue`（fail-open，不吞正常消息）。**注意 `event.source` 在 Orca chat 下恒为 `rpc`，不能用于区分「人打字」与「agent 投递」。**
3. **动作层**：危险动作（`/发图`）默认 `enabled:false`，必须显式开启 + `media.allowDirs` realpath 白名单 + `media.allowedExt` + `media.maxBytes` 四重校验；写类命令在 `acl.denyWhenBusy` 时拒绝执行；指令只能做「入队一条出站消息 / 写提醒表 / 读快照」这三类动作，不能读任意文件（除了 `/发图` 白名单内的图片）、不能改配置、不能 spawn。

**A2 残余风险（如实声明）**

- **A2 不是认证边界**。`orca agent send` 能以人的口吻向会话注入原始文本，而 `event.source` 恒为 `rpc`（与真实主人打字无法区分）。A2 只降低「顺手直发」的门槛并省 token；**任何需要认证或读本机文件的能力只能在 A1 提供**。
- A2 的正文会短暂落在 `os.tmpdir()` 的**独占临时文件**里（`wx` 创建、spawn 结束即删）。权限只请求 `0o600`：**POSIX** 上即「仅当前用户可读」；**Windows 上 mode 位不生效**（实测 `stat` 是 `0666`），隔离依赖 `%TEMP%` 的 per-user ACL，扩展不做额外 DACL 设置。若本机 tmp 目录不可信（多用户机器/共享终端），请改用 A1 发。
- A2 MVP 只认 `/发 <文字>`：不做 `/发图`（要读本机文件）、不做 `/提醒`，也不做附件/贴图（`event.images` 属二期）。
- 判定是**字符串前缀 + 解析**，不看模型意图：`/发` 后面写什么就发什么，没有二次确认，也没有内容审核（出站闸门、限流、去重仍由中台负责）。

**`/发图` 的风险边界（A1）**

- `/发图` 能读**白名单目录内**的任意图片并发到主人自己的微信（个人号自聊）。这等于「把本机某个目录的图片外泄到微信服务器」——只把确实想发出去的目录写进 `media.allowDirs`，不要写家目录、项目根或含凭据的目录。
- 校验是 **realpath 前缀匹配**：`..`、符号链接/junction 逃逸、UNC/设备路径都会被拒（`media_not_allowed`），但**不能**阻止你主动把敏感图片放进白名单目录。
- **存在性 oracle（如实说明）**：`/发图 <任意绝对路径>` 会先 realpath/stat，失败 reason 不同（`media_not_found` / `media_not_allowed` / `media_bad_ext` / `media_too_large`），所以**主人自己**可以用它探测任意路径是否存在、是否在白名单内、大小与扩展名是否合规；**文件内容读取仍只限白名单目录**。只有 A1 硬认证的主人能触发这件事。
- **硬链接绕不过（已知限制）**：realpath 白名单对硬链接无效——把白名单外的文件硬链到白名单目录内，realpath 看到的是「白名单内的那个路径」。威胁前提是攻击者已经能在**同一用户权限**下写白名单目录（那时它本就能读那个文件），所以由「目录只对运行用户可写」兜底，而不是由 realpath 兜底。
- 入站图片落盘目录（`<media.dir>/inbound`）必须只对运行用户可读（见 §3.1）；`inbox.jsonl` / 日志只记 `{kind,count}` 与 basename + bytes。

## 6. 看门狗与守护的权限

- `watchdog.mjs` 的兜底直发（中台连续两次起不来时，绕过中台直接调适配器发 P0）会重新读取账号文件并加载适配器。它复用同一组信任锚点校验，且：
  - 6 小时内最多尝试 1 次（按尝试计，写 `watchdog-state.json.emergencyLastAt`）；
  - 内容为固定模板，不接受外部输入；
  - 生产环境不要设置 `WATCHDOG_HUB_ARGS`（测试注入面）与 `WECHAT_HUB_TEST_*`。
- `hub-supervisor.ps1` 与登录自启 VBS 以当前用户权限运行，无管理员权限。请确认启动文件夹只对当前用户可写，避免他人替换生成脚本。

## 7. 已知限制

- 依赖非官方的 iLink 适配器/协议；微信侧的风控策略可能随时变化。
- 单账号、单实例；不支持多用户隔离。
- 文件均为明文（含原文、凭据），没有静态加密；依赖操作系统账户与磁盘权限。
- 数据文件没有写方认证（见 §1.1）。
- PowerShell 脚本仅面向 Windows PowerShell 5.1。
- 指令与提醒都是「纯字符串前缀 + 确定时间解析」，不支持自然语言时间、不支持二次确认；`/发图` 的信任边界完全取决于 `media.allowDirs` 的配置。
- A2 pi 扩展不是认证边界（见 §5.1）；`event.source` 无法区分人/agent。
- **A2 的 `botDirs` 白名单是词法比较**（`path.resolve` + 小写），不做 realpath：符号链接/大小写花样理论上可让它以为 cwd 在白名单内。A2 本来就不构成认证边界（最坏情况 = 一条 `/发` 直达消息被处理），风险在此接受。
- **`0o600` 只在 POSIX 上成立，Windows 上不生效**：A2 正文临时文件与原子写临时文件的 `mode: 0o600` 在 Windows 上被忽略（实测 `stat` 返回 `0666`），二者都不做额外的 DACL 设置；隔离完全依赖 `%TEMP%`（及数据目录）本身的 per-user ACL。多用户机器上如果 `%TEMP%` 权限被放宽，其它用户仍可读。请保证用户临时目录归运行用户所有。
- **入站下载的大小上限是「落盘之后」校验的**：`media.inboundMaxBytes` 在 `downloadMedia` 写完文件后才比大小（超限删除）。峰值内存/磁盘占用取决于适配器实现（约定它自己流式限制）；恶意大文件的最坏情况是短暂占盘。
- **/发图 的存在性探测**：见 §5.1「存在性 oracle」（仅主人自己可触发，内容读取仍限白名单）。
- **待真机验收（未验证）**：适配器 `getUpdates` 是否只推本账号自己的会话。若它会把「主人发给**其他联系人**」的消息也推上来，则主人在别的单聊里发的 `/状态`、`/发 …` 也会被 A1 执行。验收方法：在另一个联系人的单聊里发一条 `/状态`，确认中台不执行、只落 `dropped`（`from_mismatch` 或按适配器语义丢弃）。
- **A2 的正文临时文件有一个极端残留窗口**：`/发` 的正文写在 `os.tmpdir()` 的独占文件（`wx` 创建；`0o600` 仅 POSIX 生效），
  正常路径下 spawn 结束（成功/失败/超时）都会删。但如果发送脚本超时被 kill、**紧接着进程本身也立即退出**
  （`finally` 来不及跑），该临时文件会留在系统临时目录，直到操作系统清理（重启/临时目录清理）或被人工删掉。
  它是当前用户可读的明文正文；请按自己的临时目录策略处理（例如定期清理系统的 `%TEMP%`），或者在不需要 A2 时直接卸载扩展。

## 8. 漏洞报告

发现安全问题请不要公开开 issue；请使用 GitHub 仓库的 **Security → Report a vulnerability**（私密安全通告），并尽量附上复现步骤与影响说明。不要在报告里粘贴真实 token、手机号或聊天原文。