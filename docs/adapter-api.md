# 适配器接口（`vendor/api.js`）

中台不直接实现 iLink 协议，只通过一个 ESM 模块调用三个必需函数。默认路径是 `<repo>/vendor/api.js`，可用环境变量 `WECHAT_HUB_API_JS` 指向别处（`hub.json.apiJsPath` 必须与之 realpath 相同）。

> 仓库不附带第三方实现。你可以自己实现，或复用你已有的 openclaw-weixin / iLink 客户端（注意其许可证）。适配器加载时中台会设置 `OPENCLAW_LOG_LEVEL=FATAL` 来尽量压住第三方的日志。

## 1. 模块形状

```js
export async function sendMessage({ baseUrl, token, body, timeoutMs }) { ... }
export async function getConfig({ baseUrl, token, ilinkUserId, timeoutMs }) { ... }
export async function getUpdates({ baseUrl, token, get_updates_buf, timeoutMs, abortSignal }) { ... }
```

三个函数都必须存在且为函数，否则中台启动时报 `config_error api_module_load_failed`。

### 1.1 `sendMessage`

请求：

| 参数 | 类型 | 说明 |
|---|---|---|
| `baseUrl` | string | 来自账号 JSON，固定 `https://ilinkai.weixin.qq.com` |
| `token` | string | 账号 token |
| `timeoutMs` | number | `hub.json.sendTimeoutMs` |
| `body` | object | `{ msg: { from_user_id, to_user_id, client_id, message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text } }], context_token? } }` |

期望返回（或抛异常）：

```json
{ "ret": 0, "errcode": 0, "errmsg": "", "message_id": "1234567890" }
```

成功判定：`ret` 缺省或 0，且 `errcode` 缺省或 0，且 `message_id` / `msg_id` / `svr_id` 之一非空。否则中台记 `failed`（`ret_nonzero` / `errcode` / `no_message_id`）并按退避重试。`errcode:-14` 表示会话过期，直接 `given_up`。

### 1.2 `getConfig`

请求：`{ baseUrl, token, ilinkUserId, timeoutMs }`。期望返回至少：

```json
{ "ret": 0, "errcode": 0, "typing_ticket": "..." }
```

中台用 `typing_ticket` 作为无 `context_token` 时的发送上下文（`useTypingTicketFallback`）。拿不到不阻断发送（裸发）。

### 1.3 `getUpdates`

请求：

| 参数 | 说明 |
|---|---|
| `baseUrl` / `token` | 同上 |
| `get_updates_buf` | 上次返回的游标（首次为空串）；不透明字符串，中台原样传回 |
| `timeoutMs` | `inbound.pollTimeoutMs` 或 `baselinePollTimeoutMs` |
| `abortSignal` | `AbortSignal`；中台外层超时或停机时会 abort，请把它传给 `fetch` |

期望返回：

```json
{
  "ret": 0,
  "errcode": 0,
  "errmsg": "",
  "get_updates_buf": "next-cursor",
  "msgs": [ { ...message... } ]
}
```

- `ret` 非 0 或 `errcode` 非 0（`-14` 表示会话过期）→ 中台按失败分类处理。
- 没有新消息时 `msgs: []`，游标可原样返回（空轮询不推进游标也没关系）。
- **被 `abortSignal` 中止时的行为**：中台会把「abort 后返回空响应」判为 `poll_deadline` 失败；如果你的实现使用 `fetch`，直接让 abort 抛出即可（中台会把它识别为 `timeout`）。

`msgs[]` 元素中中台会读取的字段（与 iLink 消息形状一致）：

| 字段 | 说明 |
|---|---|
| `message_id` | 消息 id（缺失时退用 `client_id`） |
| `from_user_id` | 发送者 id；必须与账号的 `userId` 相等，否则 `from_mismatch` |
| `to_user_id` | 收件人 id；默认只观测（`requireToUserId:false`） |
| `group_id` | 非空即视为群消息，丢弃 |
| `message_type` | `2` 视为 bot 回显并丢弃；无法解析也丢弃 |
| `message_state` | 只接受 `0` 或 `2` |
| `create_time_ms` | 毫秒时间戳（用于提示与归档时间范围） |
| `item_list[]` | `{ type: 1, text_item: { text: "..." } }`；中台取第一个文本项 |
| `context_token` | 可选；用于 8 分钟内的上下文回复；**中台只存内存，不落盘** |
| `client_id` | `message_id` 缺失时的后备 id |

> 单聊文本会被执行；图片（`item_list` 里的 `type:2`）需要适配器导出 `downloadMedia` 才能入站（见 §1.5、`docs/protocol.md` §3.9）。语音/文件/视频（MVP）仍以 `media_only_unsupported` 丢弃，其它无法识别的非文本以 `non_text` 丢弃，两者都回一条 P2 提示（带冷却）。

### 1.4 可选导出 `sendMedia`（出站媒体）

> **适配器 v2**。仍然是**可选**导出：不导出它，中台照常启动，只是出站媒体行降级为 `given_up(reason:"media_unsupported")`（见 §1.6）。三个必需导出（§1）不变。

```js
// 本地文件 → 上传 → 发送（一条消息，单图、默认不带 caption）。
// 成功返回必须与 sendMessage 同形、能过同一套成功判定：
//   { ret: 0, errcode: 0, errmsg: "", message_id: "<svr id>" }
// 失败：抛异常或返回非成功对象（中台按 §1.7 分类后落 given_up）。
// 中台对媒体行**不自动重试**：一次调用 = 一次尝试。
// 需要时，适配器可以在本函数内部对「发送」子步骤做有限重试；上传子步骤绝不重试
//（否则会重复上传同一张图并触发风控）。
export async function sendMedia({
  baseUrl, token,        // 同 sendMessage
  to,                    // 收件人 userId（个人号自聊即账号 userId）
  filePath,              // 已通过中台预检的本地绝对路径（白名单目录内）
  text,                  // 正文，MVP 通常为 ""（不带 caption）
  contextToken,          // 可选；空串 = 裸发
  mime,                  // 探测出的 content-type（或空串，由适配器自行路由）
  kind,                  // 'image' | 'file' | 'video'；MVP 只发 'image'
  timeoutMs,             // hub.json.media.timeoutMs（媒体专用，默认 90000），不与 sendTimeoutMs 混用
}) {}
```

中台侧的硬口径：

- **上传/发送不拆开**：只有一个 `sendMedia` 导出，中台不接触媒体线上形状。
- **`timeoutMs` 用媒体的**：`hub.json.media.timeoutMs`（默认 90s），`sendTimeoutMs`（默认 15s）只用于文本。
- **成功判口径与文本一致**：`ret`/`errcode` 缺省或 0 且 `message_id`/`msg_id`/`svr_id` 之一非空；否则不算 `delivered`。
- **路径不进日志**：中台只记 `mediaName`（basename）/`mediaBytes`/`mediaKind`。

预检参数（**只在 `commands.json.media`**，见 `docs/configuration.md` §1.3/§1.4）：`allowDirs`（realpath 白名单）、`maxBytes`、`allowedExt`、`maxItemsPerMessage`（默认 1）。校验规则见 `docs/protocol.md` §1.5。

### 1.5 可选导出 `downloadMedia`（入站媒体）

```js
// 把 item_list 里的一条媒体项下载 + 解密并落盘到 destDir。
// 成功：{ path, mime, bytes, kind }；path 必须是落在 destDir 之下的真实文件（中台会再 realpath 校验）。
export async function downloadMedia({
  baseUrl, token,        // 同上
  item,                  // item_list 的原始元素（含 image_item/media/aeskey 等线上字段）
  destDir,               // 落盘目录（中台保证存在，例如 <media.dir>/inbound）
  fileName,              // 建议文件名（如 `<safeMid>.jpg`）；只是建议，适配器可自行命名
  timeoutMs,             // hub.json.media.timeoutMs
}) {}
```

中台侧的硬口径（详见 `docs/protocol.md` §3.9）：

- **返回值要能过白名单**：`path` 的 realpath 必须落在 `destDir` 之下，否则 `media_path_escape`；不要返回符号链接或目录外路径。
- **失败直接用异常表示**即可，中台按 `media_download_failed`（超时/异常）、`media_too_large`、`media_bad_ext` 分类；下载失败**不重试**。
- **只拿 `item`**：中台不接触媒体线上字段，也不会把 `item` 写盘/写日志。
- **MVP 只处理图片**（`kind: 'image'`）；语音/文件/视频不会被调用。

不导出 `downloadMedia` 时，含图片的入站消息会走 `download_failed(reason:"media_unsupported")` 终态（不重试、重启后不补分发），**纯文本路径完全不受影响**。

### 1.6 能力探测与降级

中台在 `ensureApi()` 里只做 `typeof` 探测，不改三个必需导出的硬性要求：

```js
api.canSendMedia = typeof api.sendMedia === 'function';   // 出站媒体能力
// 入站下载能力在使用点直接 typeof api.downloadMedia === 'function' 判定（不另存字段）
```

| 缺什么 | 中台行为 |
|---|---|
| `sendMedia` | 媒体出站行 `given_up(reason:"media_unsupported")`；不崩、不重试、不消耗重试预算与媒体配额 |
| `downloadMedia` | 含图片的入站消息 `download_failed(reason:"media_unsupported")` + P2 提示 |
| 三个必需导出之一 | 启动即 `config_error api_module_load_failed`（与今天一致） |

### 1.7 媒体失败分类（只决定 `given_up` 的 `reason`，不决定重试）

| reason | 什么时候 |
|---|---|
| `media_unsupported` | 适配器未导出 `sendMedia`（调用前判定） |
| `media_not_allowed` | 路径不在 `media.allowDirs` 白名单内、含 `..`、不是绝对路径，或符号链接逃逸（中台预检；规则见 `docs/protocol.md` §1.5） |
| `media_not_found` | 文件不存在 / 无法 `stat` |
| `media_too_large` | 超过 `media.maxBytes` |
| `media_bad_ext` | 扩展名不在 `media.allowedExt` |
| `media_upload_failed` | 适配器抛错/返回失败且带上传阶段标记（`err.phase='upload'`，或错误文本含 `upload`/`getuploadurl`/`cdn`） |
| `media_upload_timeout` | 同上且是超时 |
| `media_timeout` | 发送阶段超时（无上传标记） |
| `auth_invalid` | `errcode === -14` |
| `config_error` | `err.hubReason === 'config_error'`（适配器模块加载失败） |
| `send_rejected` | 其余非成功（ret/errcode 非 0、缺 message_id 等） |

另有三个**队列级** reason 不来自适配器：`media_too_many`（`media.length > media.maxItemsPerMessage`）、`media_text_too_long`（媒体行 `body` 超 `maxCharsPerMessage`，不拆段）、`media_stale`（进程在发送中崩溃，恢复时无法确认是否已发出，因此不重发）。

**所有媒体出站失败都写 `given_up`**（不写 `failed`/`throttled` 退避）；成功写 `delivered`（带 `messageId`）。唯一的 `throttled` 是风控口径的 `media_quota` / `media_min_interval`（见 `docs/protocol.md` §1.5）。

## 2. 账号文件

`accountFile` 指向的 JSON：

```json
{
  "baseUrl": "https://ilinkai.weixin.qq.com",
  "userId": "account user id",
  "token": "ilink token",
  "typing_ticket": "optional"
}
```

中台加载后构造 `{ baseUrl, userId, token }`，并对 `baseUrl` 做严格校验：协议 `https:`、主机 `ilinkai.weixin.qq.com`、端口空或 `443`。

## 3. 最小 stub（也是测试里用的形状）

```js
// vendor/api.js — 仅用于本地 dry-run/测试；不会真的访问微信
export async function sendMessage({ body }) {
  return { ret: 0, message_id: `local-${Date.now()}` };
}
export async function getConfig() {
  return { ret: 0, typing_ticket: 'local-typing-ticket' };
}
export async function getUpdates() {
  return { ret: 0, msgs: [], get_updates_buf: '' };
}
```

要本地验证出站媒体，再补一个可选导出（放在同一文件即可，不导出也不影响启动）：

```js
export async function sendMedia({ filePath, kind }) {
  return { ret: 0, errcode: 0, errmsg: '', message_id: `local-media-${Date.now()}` };
}
```

`commands.json.media.allowDirs` 必须包含你用它测的那个目录，否则中台预检就把它判 `media_not_allowed`（不会调用 `sendMedia`）。

## 4. 信任锚点与路径校验

中台启动时（以及看门狗兜底直发前）会检查：

- `fs.realpathSync(hub.json.apiJsPath)` 必须等于 `fs.realpathSync(WECHAT_HUB_API_JS || <repo>/vendor/api.js)`（Windows 下不区分大小写/斜杠）；
- `fs.realpathSync(hub.json.accountFile)` 必须以 `WECHAT_HUB_ACCOUNT_DIR || <repo>/accounts/` 开头。

不通过 → `config_error trust_check_failed`（`api_js_path_not_allowed` / `account_path_not_allowed`）并退出 1。测试桩模式（`WECHAT_HUB_TEST_STUB=1`）只放宽第一条，改为允许 `WECHAT_HUB_STUB_DIR` 下的 `api.js`。