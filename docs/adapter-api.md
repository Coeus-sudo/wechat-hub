# 适配器接口（`vendor/api.js`）

中台不直接实现 iLink 协议，只通过一个 ESM 模块调用三个函数。默认路径是 `<repo>/vendor/api.js`，可用环境变量 `WECHAT_HUB_API_JS` 指向别处（`hub.json.apiJsPath` 必须与之 realpath 相同）。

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

> 只有单聊文本会被执行。图片/语音/文件等非文本消息会以 `non_text` 丢弃并回一条 P2 提示（带冷却）。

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

## 4. 信任锚点与路径校验

中台启动时（以及看门狗兜底直发前）会检查：

- `fs.realpathSync(hub.json.apiJsPath)` 必须等于 `fs.realpathSync(WECHAT_HUB_API_JS || <repo>/vendor/api.js)`（Windows 下不区分大小写/斜杠）；
- `fs.realpathSync(hub.json.accountFile)` 必须以 `WECHAT_HUB_ACCOUNT_DIR || <repo>/accounts/` 开头。

不通过 → `config_error trust_check_failed`（`api_js_path_not_allowed` / `account_path_not_allowed`）并退出 1。测试桩模式（`WECHAT_HUB_TEST_STUB=1`）只放宽第一条，改为允许 `WECHAT_HUB_STUB_DIR` 下的 `api.js`。