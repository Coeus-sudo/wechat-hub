// session-compact.ts — wechat-hub Issue #4 WP-B：pi 扩展（巡检 `PATROL_COMPACT` 标记 → `ctx.compact()` 0-token 压缩）。
//
// 装法：把本文件复制到 `<pi agent dir>/extensions/`（Windows 常见为 `~/.pi/agent/extensions/`），
// 细节见同目录 README.md。本文件**自包含**，不依赖 lib.mjs 等任何兄弟文件。
//
// 用途：上下文巡检（session-patrol）需要「只压缩、不换会话、不重启中台」时，向 chat 投递一行
//   PATROL_COMPACT {"runId":"r-...","requestedAt":"<ISO8601>","keepRecentTokens":20000}
// 本扩展在 pi 的 `input` 事件里拦住这一行（`{action:'handled'}`：不进模型、0 token、messageCount 不变），
// 转而调用 `ctx.compact()` 让 pi 在**同一会话内**压缩，并把这一次请求的结果**整体原子写**到状态文件，
// 供巡检按 `runId` + `requestedAt` 匹配。
//
// 硬口径：
//   * 只有「正文恰好一行、且首个空格前的 token 与标记完全相等」才动作；其余一律 `{action:'continue'}`（fail-open，
//     绝不吞正常消息、绝不把普通聊天当命令）。
//   * 解析前**先剥 Orca 注入前缀**（`[Orca: your other chats active …]` + `<<<`…`>>>` banner 块、单行 `[Orca: …]`）：
//     Issue #4 就是 marker 被前缀顶成多行 → 拦不住 → 标记进模型（note_marker_leaked）。剥离严格 fail-closed：
//     形态不完整/不合规则不剥、原样放行；前缀块内的 `PATROL_COMPACT` 字面行也绝不算命中。
//   * 命中后**一律** `handled`（即使压缩失败也不把标记泄漏给模型白烧 token）。
//   * 不新建会话、不切会话、不重启、不发任何外部消息、不调 orca CLI、不改任何其他文件、不读 token/凭据。
//   * 日志/状态只写结构化短字段：不落正文、不落正文长度以外的隐私内容；错误串限长 + 去控制符。
//
// 部署配置（**仓库副本里不出现任何本机绝对路径 / 真实 chat GUID**，全部由环境变量或可选配置文件给出）：
//   SESSION_COMPACT_CONFIG       可选配置文件路径；默认 `<agent dir>/session-compact.json`
//   SESSION_COMPACT_STATE_FILE   状态文件路径（部署侧必须设置；未设置则退回 `<本扩展所在目录>/session-compact-state.json` 并记 warn 日志）
//   SESSION_COMPACT_KEEP_RECENT  保留最近 token 数（默认 20000）
//   SESSION_COMPACT_THRESHOLD    判定「压缩后已足够小」的阈值（默认 100000）
//   SESSION_COMPACT_LOG          可选 JSONL 日志路径（未设置则只写 stderr，不落盘）
// 可选配置文件（JSON，字段全部可缺）：
//   { "keepRecentTokens": 20000, "thresholdTokens": 100000, "stateFile": "<path>", "logPath": "<path>",
//     "marker": "PATROL_COMPACT", "chatLabel": "<部署侧标签，如 收信箱>", "requestTimeoutMs": 150000 }
//
// chatId 取值（**审计字段，但巡检会拿它做「这是不是我这条 chat 的结果」的比对**）：
//   ① `ORCA_AGENT_SESSION_ID`（Orca 给 agent 子进程的实际环境变量，值就是 `orca agent list` 里的 orcaSessionId，
//      即 `orca bot chats` 打印的 chat id；2026-12-23 实测本机 pi 子进程只有它，**没有** `ORCA_PANE_KEY`）；
//   ② `ORCA_PANE_KEY`（形如 `structured-agent-session-<chatId>:<nonce>`）中间那段；
//   ③ pi 的 sessionId（前两个都取不到时的兼容回落；巡检会因此记 `state_chat_mismatch` 并一直等到 timeout）。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const TAG = '[session-compact]'
const HERE = path.dirname(fileURLToPath(import.meta.url)) // 本扩展所在目录
const DEFAULT_MARKER = 'PATROL_COMPACT'
const DEFAULT_KEEP_RECENT = 20000
const DEFAULT_THRESHOLD = 100000
const DEFAULT_REQUEST_TIMEOUT_MS = 150000
const DEDUPE_WINDOW_MS = 300000 // 同一 runId+requestedAt 在 5 分钟内重复到达 → 只处理一次
const MAX_FIELD = 120
const MAX_ERROR = 300
const MAX_LOG_LINE = 1024

// 控制符/换行统一压成空格；再按长度截断（日志与状态文件都不落正文）。
function safeStr(v: any, max: number = MAX_FIELD): string {
  let s = typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v)
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return s.length > max ? s.slice(0, max) : s
}

function toInt(v: any): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.floor(n)
}

// ---------------------------------------------------------------------------
// 配置解析
// ---------------------------------------------------------------------------

function resolveConfig() {
  const env = process.env || {}
  const configPath = safeStr(env.SESSION_COMPACT_CONFIG, 512) || path.join(HERE, '..', 'session-compact.json')
  let fileCfg: any = {}
  let configRead = false
  try {
    const txt = fs.readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(txt)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      fileCfg = parsed
      configRead = true
    }
  } catch {
    // 配置文件是**可选的**：读不到 / 解析失败一律用默认值，不阻断。
    configRead = false
  }

  const marker = safeStr(env.SESSION_COMPACT_MARKER, 64) || safeStr(fileCfg.marker, 64) || DEFAULT_MARKER
  const stateFile =
    safeStr(env.SESSION_COMPACT_STATE_FILE, 512) ||
    safeStr(fileCfg.stateFile, 512) ||
    path.join(HERE, 'session-compact-state.json') // 占位默认：部署侧应显式设置 SESSION_COMPACT_STATE_FILE
  const logPath = safeStr(env.SESSION_COMPACT_LOG, 512) || safeStr(fileCfg.logPath, 512) || ''
  const keepRecentTokens =
    toInt(env.SESSION_COMPACT_KEEP_RECENT) ?? toInt(fileCfg.keepRecentTokens) ?? DEFAULT_KEEP_RECENT
  const thresholdTokens = toInt(env.SESSION_COMPACT_THRESHOLD) ?? toInt(fileCfg.thresholdTokens) ?? DEFAULT_THRESHOLD
  const requestTimeoutMs =
    toInt(env.SESSION_COMPACT_REQUEST_TIMEOUT_MS) ?? toInt(fileCfg.requestTimeoutMs) ?? DEFAULT_REQUEST_TIMEOUT_MS
  const chatLabel = safeStr(fileCfg.chatLabel, 64)

  return {
    marker,
    stateFile,
    logPath,
    keepRecentTokens,
    thresholdTokens,
    requestTimeoutMs,
    chatLabel,
    configPath,
    configRead,
    stateFileIsDefault: !(safeStr(env.SESSION_COMPACT_STATE_FILE, 512) || safeStr(fileCfg.stateFile, 512)),
    logConfigured: Boolean(logPath),
  }
}

// ---------------------------------------------------------------------------
// 日志（可选落盘 JSONL；限长、不含正文）
// ---------------------------------------------------------------------------

function makeLogger(cfg: any) {
  let warned = false
  return function log(fields: any) {
    let line = ''
    try {
      const payload: any = { ts: new Date().toISOString(), ext: 'session-compact' }
      for (const k of Object.keys(fields || {})) payload[k] = typeof fields[k] === 'string' ? safeStr(fields[k], MAX_ERROR) : fields[k]
      line = JSON.stringify(payload)
      if (line.length > MAX_LOG_LINE) line = line.slice(0, MAX_LOG_LINE)
    } catch {
      line = `${TAG} {"ts":"${new Date().toISOString()}","ext":"session-compact","event":"log_error"}`
    }
    try {
      process.stderr.write(`${TAG} ${line}\n`)
    } catch {
      /* ignore */
    }
    if (!cfg.logConfigured) return
    try {
      fs.mkdirSync(path.dirname(cfg.logPath), { recursive: true })
      fs.appendFileSync(cfg.logPath, `${line}\n`, 'utf8')
    } catch (e: any) {
      if (warned) return
      warned = true
      try {
        process.stderr.write(`${TAG} ${JSON.stringify({ ts: new Date().toISOString(), event: 'log_file_error', error: safeStr(e && e.message, MAX_ERROR) })}\n`)
      } catch {
        /* ignore */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 状态文件（整文件读改写 + tmp/rename 原子落盘）
// ---------------------------------------------------------------------------

function readState(file: string): any {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function emptyLastRequest(): any {
  return {
    runId: '',
    chatId: '',
    chatLabel: '',
    marker: DEFAULT_MARKER,
    requestedAt: '',
    outcome: 'unknown',
    tokensBefore: 0,
    tokensAfter: 0,
    usageVerified: false,
    error: '',
  }
}

// 只保留契约里的字段；数字统一成非负整数；字符串限长去控制符。
function normalizeLastRequest(r: any): any {
  const base = emptyLastRequest()
  const src = r && typeof r === 'object' ? r : {}
  const outcome = ['success', 'failed', 'timeout', 'unknown'].includes(src.outcome) ? src.outcome : 'unknown'
  return {
    runId: safeStr(src.runId, 200),
    chatId: safeStr(src.chatId, 200),
    chatLabel: safeStr(src.chatLabel, 64),
    marker: safeStr(src.marker, 64) || base.marker,
    requestedAt: safeStr(src.requestedAt, 64),
    outcome,
    tokensBefore: Math.max(0, toInt(src.tokensBefore) || 0),
    tokensAfter: Math.max(0, toInt(src.tokensAfter) || 0),
    usageVerified: src.usageVerified === true,
    error: safeStr(src.error, MAX_ERROR),
  }
}

function writeState(cfg: any, lastRequest: any, log: any): boolean {
  const payload = { lastRequest: normalizeLastRequest(lastRequest) }
  const file = cfg.stateFile
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    if (cfg.stateFileIsDefault) log({ event: 'state_default_path_warn' })
    return true
  } catch (e: any) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* ignore */
    }
    log({ event: 'state_write_failed', error: safeStr(e && e.message, MAX_ERROR) })
    return false
  }
}

// ---------------------------------------------------------------------------
// Orca 注入前缀剥离
// ---------------------------------------------------------------------------
//
// 现场（Issue #4）：Orca 会在 user 消息**前面**注入提示块，导致「正文恰好一行」的 marker 变成多行，
// parseMarker 返回 null → fail-open continue → 标记进了模型（note_marker_leaked）+ 上下文不压缩。
// 实测三种注入形态：
//   ① banner 块：`[Orca: your other chats active in the last 48 h …]` + `<<<` 行 + 若干 `chat:` 行 + `>>>` 行；
//   ② 单行提示：一整行 `[Orca: …]`（以 `]` 结尾）；
//   ③ 二者可叠加，之后才是「真正文」（marker 或普通 prompt）。
//
// 规则严格 fail-closed：形态不完整/不符合预期 → **不剥**（原样返回），于是 parseMarker 不匹配 → continue。
// 只剥「开头连续」的注入块；正文中间出现的 `[Orca:` 一律不动。返回的是**剩余正文**（已 trimStart）。

const ORCA_BANNER_HEAD = '[Orca: your other chats active'
const ORCA_BANNER_MAX_LINES = 16 // banner 块内非空行（每行 `chat:` 开头）上限

// 返回 { text, strippedLines, strippedLen }：strippedLines=0 表示没剥（text 与入参**逐字符一致**）。
function stripOrcaPrefix(text: any): any {
  const raw = String(text === undefined || text === null ? '' : text)
  // 保留行尾换行地切行：拼回去与原文一致（不把 CRLF 改成 LF）。
  const lines: string[] = raw.match(/[^\n]*\n|[^\n]+$/g) || []
  if (!lines.length) return { text: raw, strippedLines: 0, strippedLen: 0 }
  const bodyOf = (i: number): string => lines[i].replace(/\r?\n$/, '')

  let i = 0
  // trimStart：跳过开头空行（只有真剥过才计入 stripped）
  while (i < lines.length && bodyOf(i).trim() === '') i++

  let stripped = false
  while (i < lines.length) {
    const line = bodyOf(i)
    const bt = line.trimStart()

    // ① banner 块：必须以 `[Orca: your other chats active` 开头，且结构完整合规
    if (bt.startsWith(ORCA_BANNER_HEAD)) {
      let lt = -1
      for (let j = i + 1; j < lines.length; j++) {
        if (bodyOf(j).trim() === '<<<') {
          lt = j
          break
        }
      }
      if (lt < 0) break // 有头无 `<<<` → 不剥
      let gt = -1
      for (let j = lines.length - 1; j > lt; j--) {
        if (bodyOf(j).trim() === '>>>') {
          gt = j // 块尾取**最后**一个 `>>>`（同 mailbox-direct 的 CB-G1 教训）
          break
        }
      }
      if (gt < 0) break // 有 `<<<` 无 `>>>` → 不剥
      let ok = true
      let cnt = 0
      for (let j = lt + 1; j < gt; j++) {
        const inner = bodyOf(j)
        if (inner.trim() === '') continue
        cnt++
        if (cnt > ORCA_BANNER_MAX_LINES || !/^chat:/.test(inner)) {
          ok = false // 块内有非 `chat:` 行 / 行数超限 → 不剥
          break
        }
      }
      if (!ok) break
      i = gt + 1
      stripped = true
      while (i < lines.length && bodyOf(i).trim() === '') i++ // 含其后空白
      continue
    }

    // ② 单行提示：该行以 `[Orca: ` 开头并以 `]` 结尾
    const oneLine = bt.trimEnd()
    if (oneLine.startsWith('[Orca: ') && oneLine.endsWith(']')) {
      i++
      stripped = true
      while (i < lines.length && bodyOf(i).trim() === '') i++
      continue
    }

    break // ③ 其它内容 → 停止
  }

  if (!stripped) return { text: raw, strippedLines: 0, strippedLen: 0 }
  const rest = lines.slice(i).join('').replace(/^\s+/, '')
  return { text: rest, strippedLines: i, strippedLen: raw.length - rest.length }
}

// ---------------------------------------------------------------------------
// 标记解析
// ---------------------------------------------------------------------------

// 返回 null = 不匹配（必须 continue）；返回对象 = 命中（必须 handled）。
function parseMarker(text: any, cfg: any): any {
  const raw = String(text === undefined || text === null ? '' : text)
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (/[\r\n]/.test(trimmed.replace(/[\r\n]+$/, ''))) return null // 正文不是「恰好一行」→ 不当作命令
  const firstLine = trimmed.replace(/[\r\n]+$/, '')
  if (/[\r\n]/.test(firstLine)) return null
  const sp = firstLine.indexOf(' ')
  const head = sp === -1 ? firstLine : firstLine.slice(0, sp)
  if (head !== cfg.marker) return null // 前缀不同（含 PATROL_COMPACT_X）→ 放行
  const rest = sp === -1 ? '' : firstLine.slice(sp + 1).trim()

  let body: any = null
  if (rest) {
    try {
      const parsed = JSON.parse(rest)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
    } catch {
      body = null // JSON 解析失败：仍按标记处理（runId 用 adhoc-*，keepRecentTokens 用配置默认）
    }
  }
  const runId = safeStr(body && body.runId, 200) || `adhoc-${Date.now()}`
  const requestedAt = safeStr(body && body.requestedAt, 64) || new Date().toISOString()
  const keepRecentFromCmd = toInt(body && body.keepRecentTokens)
  return {
    marker: cfg.marker,
    runId,
    requestedAt,
    keepRecentTokens: keepRecentFromCmd, // null = 用配置默认
    jsonOk: Boolean(body),
  }
}

// ---------------------------------------------------------------------------
// 扩展主体
// ---------------------------------------------------------------------------

export default function (pi: any) {
  let cfg: any = null // 懒加载：load 期不读盘，首个事件再读（配置改动无需 reload 进程即可生效）
  let log: any = (fields: any) => {
    try {
      process.stderr.write(`${TAG} ${JSON.stringify(fields)}\n`)
    } catch {
      /* ignore */
    }
  }

  function ensureCfg(): any {
    if (cfg) return cfg
    cfg = resolveConfig()
    log = makeLogger(cfg)
    log({
      event: 'loaded',
      pid: process.pid,
      marker: cfg.marker,
      keepRecentTokens: cfg.keepRecentTokens,
      thresholdTokens: cfg.thresholdTokens,
      configRead: cfg.configRead,
      stateFileConfigured: !cfg.stateFileIsDefault,
      logConfigured: cfg.logConfigured,
    })
    return cfg
  }

  // 当前在飞的请求（一次只允许一个；并发的第二个标记只 handled、不二次压缩）。
  let inFlight: any = null
  let lastDone: any = null // {sig, at, outcome}
  let pendingVerify: any = null // {runId, requestedAt, tokensBefore, threshold} —— 下一轮有真实 usage 时补写
  let lastCtx: any = null
  let timer: any = null

  function clearTimer() {
    if (timer) {
      try {
        clearTimeout(timer)
      } catch {
        /* ignore */
      }
      timer = null
    }
  }

  function chatIdOf(ctx: any): string {
    // ① ORCA_AGENT_SESSION_ID：Orca 给 agent 子进程的 chat id（= `orca bot chats` 里的 chat id）
    try {
      const sid = safeStr(process.env && process.env.ORCA_AGENT_SESSION_ID, 200)
      if (sid) return sid
    } catch {
      /* ignore */
    }
    // ② ORCA_PANE_KEY = `structured-agent-session-<chatId>:<nonce>`
    try {
      const paneKey = safeStr(process.env && process.env.ORCA_PANE_KEY, 300)
      if (paneKey) {
        const m = /^structured-agent-session-([0-9a-fA-F-]{8,64}):/.exec(paneKey)
        if (m) return safeStr(m[1], 200)
      }
    } catch {
      /* ignore */
    }
    try {
      const sm = ctx && ctx.sessionManager
      const id = sm && typeof sm.getSessionId === 'function' ? sm.getSessionId() : ''
      if (id) return safeStr(id, 200)
    } catch {
      /* ignore */
    }
    return ''
  }

  // 压缩后立刻取用量：pi 在「最新 compaction 之后还没有 assistant 回复」时按设计返回 tokens:null，
  // 所以这里拿到的多半是 null —— 那就退回 onComplete 的 estimatedTokensAfter，并把 usageVerified 置 false。
  function measureTokens(ctx: any): number | null {
    try {
      const usage = ctx && typeof ctx.getContextUsage === 'function' ? ctx.getContextUsage() : undefined
      const t = usage && typeof usage.tokens === 'number' ? usage.tokens : null
      return typeof t === 'number' && t > 0 ? Math.floor(t) : null
    } catch {
      return null
    }
  }

  function verify(tokensAfter: number, tokensBefore: number, threshold: number): boolean {
    if (!tokensAfter) return false
    if (tokensBefore > 0 && tokensAfter < tokensBefore * 0.6) return true
    return tokensAfter < threshold
  }

  function finish(req: any, outcome: string, fields: any) {
    if (!req || req.finished) return
    req.finished = true
    clearTimer()
    const state = {
      runId: req.runId,
      chatId: req.chatId,
      chatLabel: req.chatLabel,
      marker: req.marker,
      requestedAt: req.requestedAt,
      outcome,
      tokensBefore: fields.tokensBefore || req.tokensBefore || 0,
      tokensAfter: fields.tokensAfter || 0,
      usageVerified: fields.usageVerified === true,
      error: fields.error || '',
    }
    writeState(cfg, state, log)
    log({
      event: `result_${outcome}`,
      runId: state.runId,
      requestedAt: state.requestedAt,
      tokensBefore: state.tokensBefore,
      tokensAfter: state.tokensAfter,
      usageVerified: state.usageVerified,
      error: state.error,
    })
    lastDone = { sig: req.sig, at: Date.now(), outcome }
    if (inFlight === req) inFlight = null
    if (outcome === 'success' && state.tokensBefore > 0) {
      pendingVerify = {
        runId: state.runId,
        requestedAt: state.requestedAt,
        tokensBefore: state.tokensBefore,
        threshold: cfg.thresholdTokens,
      }
    }
  }

  function startCompaction(hit: any, ctx: any) {
    const c = ensureCfg()
    const keepRecentTokens = hit.keepRecentTokens ?? c.keepRecentTokens
    const req: any = {
      runId: hit.runId,
      requestedAt: hit.requestedAt,
      marker: hit.marker,
      chatId: chatIdOf(ctx),
      chatLabel: c.chatLabel,
      keepRecentTokens,
      sig: `${hit.runId}|${hit.requestedAt}`,
      tokensBefore: 0,
      startedAt: Date.now(),
      finished: false,
      eventSuccess: false,
      estimateAfter: 0,
    }
    inFlight = req
    log({ event: 'hit', runId: req.runId, requestedAt: req.requestedAt, keepRecentTokens, jsonOk: hit.jsonOk !== false })

    // 先写一条「已收到、处理中」的状态，避免巡检在压缩期间读到上一条结果。
    writeState(c, { ...req, outcome: 'unknown', tokensBefore: 0, tokensAfter: 0, usageVerified: false, error: '' }, log)

    // 自超时兜底：压缩迟迟不返回时写 unknown，让巡检按自己的 timeoutSec 判 timeout（不假装成功）。
    req.timerMs = c.requestTimeoutMs
    timer = setTimeout(() => {
      timer = null
      if (!inFlight || inFlight !== req || req.finished) return
      finish(req, 'unknown', { tokensBefore: req.tokensBefore, tokensAfter: 0, usageVerified: false, error: 'extension_timeout' })
    }, req.timerMs)
    try {
      if (timer && typeof timer.unref === 'function') timer.unref()
    } catch {
      /* ignore */
    }

    const options: any = {
      // 旧版本 pi 的 CompactOptions 只有 customInstructions/onComplete/onError，keepRecentTokens 会被忽略；
      // 这里仍按协议带上（新版本若支持即生效），生效值来自 settings 的 compaction.keepRecentTokens。
      keepRecentTokens,
      onComplete: (result: any) => {
        try {
          const tokensBefore = Math.max(0, toInt(result && result.tokensBefore) || req.tokensBefore || 0)
          const estimateAfter = Math.max(0, toInt(result && result.estimatedTokensAfter) || 0)
          req.estimateAfter = estimateAfter
          req.tokensBefore = tokensBefore
          const measured = measureTokens(ctx)
          const tokensAfter = measured ?? estimateAfter
          finish(req, 'success', {
            tokensBefore,
            tokensAfter,
            usageVerified: measured === null ? false : verify(measured, tokensBefore, c.thresholdTokens),
          })
        } catch (e: any) {
          finish(req, 'success', { tokensBefore: req.tokensBefore, tokensAfter: req.estimateAfter, usageVerified: false, error: safeStr(e && e.message, MAX_ERROR) })
        }
      },
      onError: (error: any) => {
        const msg = safeStr(error && error.message ? error.message : error, MAX_ERROR) || 'compact_error'
        finish(req, 'failed', { tokensBefore: req.tokensBefore, tokensAfter: 0, usageVerified: false, error: msg })
      },
    }
    try {
      ctx.compact(options) // 设计：不 await 完成；结果走 onComplete/事件
    } catch (e: any) {
      finish(req, 'failed', { tokensBefore: req.tokensBefore, tokensAfter: 0, usageVerified: false, error: safeStr(e && e.message, MAX_ERROR) || 'compact_throw' })
    }
  }

  // --- 事件：会话启动（loaded 心跳，供部署后核对某 chat 是否已加载本扩展） ---
  pi.on('session_start', async (event: any, ctx: any) => {
    try {
      lastCtx = ctx
      const c = ensureCfg()
      log({ event: 'session_start', reason: safeStr(event && event.reason, 32), chatId: chatIdOf(ctx) })
    } catch {
      /* ignore */
    }
  })

  // --- 输入拦截：唯一的动作入口 ---
  pi.on('input', async (event: any, ctx: any) => {
    let hit: any = null
    try {
      ensureCfg()
      lastCtx = ctx
      // 先剥 Orca 注入前缀（banner 块 / 单行 `[Orca: …]`），再按「恰好一行」解析 marker。
      // 剥不动（形态不完整/非预期）就原样交给 parseMarker → 自然 continue，不额外记日志噪声。
      const stripped = stripOrcaPrefix(event && event.text)
      if (stripped.strippedLines > 0) {
        log({ event: 'prefix_stripped', strippedLines: stripped.strippedLines, strippedLen: stripped.strippedLen })
      }
      hit = parseMarker(stripped.text, cfg)
    } catch {
      log({ event: 'parse_error' })
      return { action: 'continue' }
    }
    if (!hit) return { action: 'continue' } // 不匹配：原样放行（fail-open）

    // 命中后：任何情况下都返回 handled，绝不把标记送进模型。
    try {
      // ① 上一条请求仍在处理中（压缩期间会话一定不是 idle）：只去重，不二次压缩，也不覆盖它的状态。
      if (inFlight) {
        log({ event: 'dedupe_inflight', runId: hit.runId, requestedAt: hit.requestedAt, inflightRunId: inFlight.runId })
        return { action: 'handled' }
      }

      // ② 会话正忙（steer/followUp 或仍有 run）：不打断它，也不把标记送模型。
      const busy = (event && event.streamingBehavior !== undefined) || (typeof ctx.isIdle === 'function' && ctx.isIdle() === false)
      if (busy) {
        log({ event: 'skip_busy', runId: hit.runId, requestedAt: hit.requestedAt })
        writeState(
          cfg,
          {
            ...hit,
            chatId: chatIdOf(ctx),
            chatLabel: cfg.chatLabel,
            outcome: 'failed',
            tokensBefore: 0,
            tokensAfter: 0,
            usageVerified: false,
            error: 'session_busy',
          },
          log,
        )
        return { action: 'handled' }
      }

      const sig = `${hit.runId}|${hit.requestedAt}`
      if (lastDone && lastDone.sig === sig && Date.now() - lastDone.at < DEDUPE_WINDOW_MS) {
        log({ event: 'dedupe_recent', runId: hit.runId, requestedAt: hit.requestedAt, outcome: lastDone.outcome })
        return { action: 'handled' }
      }
      // 跨进程/重启幂等：状态文件里已有同一 runId+requestedAt 的终态 → 不再二次压缩。
      const prev = readState(cfg.stateFile)
      const prevReq = prev && prev.lastRequest
      if (
        prevReq &&
        safeStr(prevReq.runId, 200) === hit.runId &&
        safeStr(prevReq.requestedAt, 64) === hit.requestedAt &&
        ['success', 'failed', 'timeout'].includes(prevReq.outcome)
      ) {
        log({ event: 'dedupe_state', runId: hit.runId, outcome: prevReq.outcome })
        return { action: 'handled' }
      }

      startCompaction(hit, ctx)
      return { action: 'handled' }
    } catch (e: any) {
      // 命中后抛错：仍然 handled（0 token），并把失败写进状态文件供巡检判定。
      log({ event: 'hit_error', error: safeStr(e && e.message, MAX_ERROR) })
      try {
        writeState(
          cfg,
          {
            ...hit,
            chatId: chatIdOf(ctx),
            chatLabel: cfg.chatLabel,
            outcome: 'failed',
            tokensBefore: 0,
            tokensAfter: 0,
            usageVerified: false,
            error: safeStr(e && e.message, MAX_ERROR) || 'hit_error',
          },
          log,
        )
      } catch {
        /* ignore */
      }
      return { action: 'handled' }
    }
  })

  // --- 压缩开始：记 tokensBefore（getContextUsage 优先；缺失留 0） ---
  pi.on('session_before_compact', async (event: any, ctx: any) => {
    try {
      if (!inFlight || inFlight.finished) return undefined
      if (!event || event.reason !== 'manual') return undefined
      const measured = measureTokens(ctx)
      const prepTokens = toInt(event.preparation && event.preparation.tokensBefore)
      inFlight.tokensBefore = measured === null ? prepTokens || 0 : measured
      const effKeepRecent = event.preparation && event.preparation.settings ? toInt(event.preparation.settings.keepRecentTokens) : null
      log({
        event: 'before_compact',
        runId: inFlight.runId,
        requestedAt: inFlight.requestedAt,
        reason: safeStr(event.reason, 16),
        tokensBefore: inFlight.tokensBefore,
        keepRecentTokensRequested: inFlight.keepRecentTokens,
        keepRecentTokensEffective: effKeepRecent,
      })
    } catch {
      /* ignore */
    }
    return undefined // 不注入自定义摘要、不取消：交给 pi 默认压缩
  })

  // --- 压缩成功事件：与 onComplete 互为兜底（事件先到，onComplete 后到） ---
  pi.on('session_compact', async (event: any) => {
    try {
      if (!inFlight || inFlight.finished) return
      if (!event || event.reason !== 'manual') return
      inFlight.eventSuccess = true
      const fromEntry = Math.max(0, toInt(event.compactionEntry && event.compactionEntry.tokensBefore) || 0)
      if (fromEntry > 0) inFlight.tokensBefore = fromEntry
      log({ event: 'compact_event_success', runId: inFlight.runId, requestedAt: inFlight.requestedAt, reason: safeStr(event.reason, 16), tokensBefore: inFlight.tokensBefore })
      // 兜底：若 onComplete 因版本差异没有回调，250ms 后自行落盘（用量只能给估计值/0）。
      setTimeout(() => {
        try {
          if (!inFlight || inFlight.finished) return
          const measured = measureTokens(lastCtx)
          finish(inFlight, 'success', {
            tokensBefore: inFlight.tokensBefore,
            tokensAfter: measured ?? inFlight.estimateAfter ?? 0,
            usageVerified: measured === null ? false : verify(measured, inFlight.tokensBefore, cfg.thresholdTokens),
          })
        } catch {
          /* ignore */
        }
      }, 250)
    } catch {
      /* ignore */
    }
  })

  // --- 压缩失败事件 ---
  pi.on('session_compact_failed', async (event: any) => {
    try {
      if (!inFlight || inFlight.finished) return
      if (!event || event.reason !== 'manual') return
      const msg = safeStr(event.errorMessage, MAX_ERROR) || (event.aborted ? 'aborted' : 'compact_failed')
      finish(inFlight, 'failed', { tokensBefore: inFlight.tokensBefore, tokensAfter: 0, usageVerified: false, error: msg })
    } catch {
      /* ignore */
    }
  })

  // --- 迟到复核：压缩后第一次有真实 assistant 用量时，把 tokensAfter/usageVerified 补写进同一份状态 ---
  pi.on('turn_end', async (_event: any, ctx: any) => {
    try {
      if (!pendingVerify) return
      const used = ctx && typeof ctx.getContextUsage === 'function' ? ctx.getContextUsage() : undefined
      const t = used && typeof used.tokens === 'number' ? used.tokens : null
      if (typeof t !== 'number' || t <= 0) return // 还没有压缩后的 assistant 用量 → 等下一轮
      const prev = readState(cfg.stateFile)
      const prevReq = prev && prev.lastRequest
      if (
        !prevReq ||
        safeStr(prevReq.runId, 200) !== pendingVerify.runId ||
        safeStr(prevReq.requestedAt, 64) !== pendingVerify.requestedAt
      ) {
        pendingVerify = null // 状态已被别的请求覆盖 → 放弃补写
        return
      }
      const before = pendingVerify.tokensBefore
      const state = {
        ...prevReq,
        tokensAfter: Math.floor(t),
        usageVerified: verify(t, before, pendingVerify.threshold),
      }
      writeState(cfg, state, log)
      log({
        event: 'late_verify',
        runId: state.runId,
        requestedAt: state.requestedAt,
        tokensBefore: state.tokensBefore,
        tokensAfter: state.tokensAfter,
        usageVerified: state.usageVerified,
      })
      pendingVerify = null
    } catch {
      /* ignore */
    }
  })
}
