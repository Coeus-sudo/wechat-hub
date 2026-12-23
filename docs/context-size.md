# 会话上下文大小检查（`tools/context-size.mjs`）

`tools/context-size.mjs` 是一个**只读**工具：读取一个或多个 pi session JSONL 文件，报告每个会话当前的上下文大小（token 数），用于配合部署侧的定时健康检查（例如每 12 小时检查一次若干会话，超过阈值后由部署侧换新会话）。

本仓库只提供读取与统计工具，不包含任何本机配置、真实 chat id、会话文件或自动化换会话代码。

## 口径

上下文大小按以下规则计算：

1. 顺序扫描 JSONL 文件，只关心 `type:"message"` 且 `message.role === "assistant"` 的记录；
2. 取**最后一条** assistant 消息的 `message.usage`；
3. `contextTokens = usage.totalTokens`（首选口径；`totalTokens` 存在且为非负数值时直接使用）；
4. 若 `totalTokens` 缺失或不是合法数值，则回退为 `input + cacheRead + cacheWrite + output`，缺失字段按 `0` 计，并在输出中标注 `fallback: true`；
5. 文件里没有任何 assistant 消息（或最后一条 assistant 没有 usage）时，`contextTokens` 为 `0`、`hasUsage` 为 `false`，不会报错；
6. 空行与无法解析的损坏行会被跳过，损坏行数量记入 `malformedLines`。

`breakdown` 展示 `input` / `cacheRead` / `cacheWrite` / `output` / `totalTokens` 原值（缺失记 0）；`totalTokens` 是首选口径，只有回退求和时才把 `cacheWrite` 计入。

## 用法

```powershell
# 单个会话
node tools/context-size.mjs session.jsonl

# 多个会话 + 阈值（超过 100000 标记 overThreshold）
node tools/context-size.mjs session-a.jsonl session-b.jsonl session-c.jsonl --threshold 100000

# 结构化 JSON 输出，便于脚本消费
node tools/context-size.mjs session-a.jsonl session-b.jsonl --threshold 100000 --json

# 帮助
node tools/context-size.mjs --help
```

人类可读输出示例（每行一个文件）：

```text
   session-a.jsonl: contextTokens=275 (totalTokens=275 input=200 cacheRead=50 output=25 cacheWrite=0) assistantMessages=2 hasUsage=true fallback=false overThreshold=false threshold=100000
```

### JSON 输出

```json
{
  "threshold": 100000,
  "files": [
    {
      "path": "session-a.jsonl",
        "contextTokens": 275,
        "breakdown": {
          "totalTokens": 275,
          "input": 200,
          "cacheRead": 50,
          "output": 25,
          "cacheWrite": 0
        },
      "assistantMessages": 2,
      "hasUsage": true,
      "fallback": false,
      "malformedLines": 0,
      "emptyLines": 1,
      "overThreshold": false,
      "threshold": 100000
    }
  ]
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `path` | 传入的文件路径（原样回显） |
| `contextTokens` | 按上文口径算出的上下文 token 数 |
| `breakdown.input` / `cacheRead` / `output` / `cacheWrite` / `totalTokens` | 最后一条 assistant 的 `usage` 各字段原值（缺失记 0；回退求和时为 `input + cacheRead + cacheWrite + output`） |
| `assistantMessages` | 文件里 assistant 消息条数 |
| `hasUsage` | 最后一条 assistant 是否带有可用的 usage 字段 |
| `fallback` | `totalTokens` 缺失，是否回退使用 `input + cacheRead + cacheWrite + output` |
| `malformedLines` | 跳过的损坏行数 |
| `emptyLines` | 跳过的空行数 |
| `overThreshold` | `contextTokens > threshold` 时为 `true`；未提供 `--threshold` 时为 `null` |
| `threshold` | 本次检查使用的阈值；未提供时为 `null` |

阈值判定是**严格大于**：`contextTokens === threshold` 不算超限。

## 退出码

| 退出码 | 含义 |
|---|---|
| `0` | 所有文件都成功读取（无论是否超过阈值） |
| `1` | 至少有一个文件不存在或不可读；错误写到 stderr，其他可读文件仍会输出 |
| `2` | 命令行用法错误（缺少文件参数、`--threshold` 非法、未知选项等） |

是否超过阈值只体现在 `overThreshold` 字段/输出中，不改变退出码，避免定时任务把「超阈值」当成执行失败。

## 接到部署侧定时检查（概念）

部署侧（不在本仓库）可以按以下思路使用本工具：

1. 定时任务（例如每 8 小时）用 `--json` 运行本工具，传入需要关注的几个会话文件路径；
2. 解析输出，对每个文件查看 `contextTokens`（或 `overThreshold`）；
3. 若 `contextTokens` 超过阈值（例如 100000），由部署侧按自己的策略为该会话换新会话；
4. 若进程退出码非 0，按部署侧告警流程处理（文件缺失/路径变化等），不要与「超阈值」混淆。

本仓库不提供调度、会话替换脚本、`hub.json` 或任何本机路径/chat id 配置。

## 隐私说明

- pi session JSONL 文件包含聊天原文（用户消息、assistant 内容、工具调用等）。本工具**只读取** `type` / `message.role` / `message.usage`，**不会打印也不会保存**任何消息正文、prompt 或工具参数；输出里只有路径、计数与 usage 数字。
- 工具对文件只读，不会修改会话文件。
- **不要把真实会话 JSONL 提交到仓库**，也不要把包含会话内容的输出粘贴到公开 issue 或外部服务。测试用的 fixture 由 `tests/context-size.mjs` 在系统临时目录动态生成并在结束时删除。
