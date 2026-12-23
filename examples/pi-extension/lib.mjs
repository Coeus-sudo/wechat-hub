// lib.mjs — wechat-hub A2 pi 扩展的**纯逻辑库**（不依赖 pi，可被 `node` 直接 import 单测）。
//
// 职责：把「一条 input 文本该不该由扩展接管」这件事做成确定性、可测试的纯函数：
//   配置读取（环境变量）→ 去 BOM/零宽/前导空白 → 前缀门槛（`/` 或触发词）→ 注入前缀排除
//   → cwd 白名单 → 命令解析（只认 `/发 <非空文本>`）→ 生成发送 argv。
//
// 硬口径（见 docs 冻结设计与 README）：
//   * 任何不确定的情况一律 `continue`（fail-open），绝不吞掉正常消息。
//   * `event.source` 在 Orca chat 下恒为 `"rpc"`，**不能**用来区分「人打字」与「agent 投递」；
//     本扩展不构成认证边界（硬认证只在微信中台的 A1 侧）。
//   * 日志绝不落正文原文（只落长度/短哈希）。

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ---------------------------------------------------------------- 常量

// BOM + 零宽字符：判前缀前先清掉，避免「\u200b/发 …」这类静默漏判。
export const ZERO_WIDTH_RE = /[\u200b-\u200d\u2060\ufeff]/g

// Orca 自己注入的邮件/系统消息（已知格式）。本就被前缀门槛挡住，这里再显式排除一层。
export const INJECTED_RE = /^(?:─{4} From: |\[Orca: |\[Your MEMORY\.md changed)/
// 提示块头（带围栏的 [Orca: …] 横幅 / [Your MEMORY.md changed …] 块）
export const PREAMBLE_HEAD_RE = /^\[(?:Orca: |Your MEMORY\.md changed)/
export const FENCE_CLOSE_RE = /^>{3,}\s*$/ // 围栏 3 个及以上 `>`
export const ORCA_NOTE_LINE_RE = /^\[Orca: [\s\S]*\]$/

// MVP 只支持这一个命令（`/发图`、`/提醒` 属二期，`/状态` 亦不在 MVP）。
export const COMMAND_SEND = '发'
export const CMD_SEND_RE = /^\/发(?:\s+([\s\S]*))?$/

export const DEFAULTS = Object.freeze({
  maxText: 4000,    // 正文最大「字符」数（Array.from 计，中文按 1 个）
  timeoutMs: 15000, // 发送脚本超时（毫秒）；超时即 fail-open
})
export const MAX_TEXT_CAP = 20000 // 与中台 maxBodyChars 默认值同源，防止argv过长
export const TIMEOUT_MIN = 1000
export const TIMEOUT_MAX = 120000

// 出站入队参数（与 wechat-send.ps1 / mailbox-direct.mjs 同口径）
export const SEND_ORIGIN = 'gateway'
export const SEND_LEVEL = 'P1'
export const SEND_PROJECT = '微信'
export const SEND_TITLE = '直达'

// ---------------------------------------------------------------- 小工具

function cont(reason) {
  return { action: 'continue', reason: String(reason || 'unknown') }
}

function str(v) {
  return typeof v === 'string' ? v : ''
}

// 非负整数环境变量；非法/缺失 → 默认值，并夹在 [min, max]
function boundedInt(raw, def, min, max) {
  const s = String(raw == null ? '' : raw).trim()
  if (!s) return def
  const n = Number(s)
  if (!Number.isFinite(n)) return def
  const i = Math.floor(n)
  if (i < min) return min
  if (i > max) return max
  return i
}

// 去 BOM/零宽（全局）+ 去前导空白 → 用于判定「首字符」，也用于取正文（零宽本就不可见）。
export function stripInvisible(text) {
  return String(text == null ? '' : text).replace(ZERO_WIDTH_RE, '')
}

// 目录列表：优先 `;` 分隔（Windows 友好）；无 `;` 时在 posix 上按 `:` 分隔。
// Windows 上不再按 `:` 拆（会撞盘符），即「一个目录」或「多个目录用 `;` 连」。
export function splitDirList(value, platform = process.platform) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return []
  let parts
  if (raw.includes(';')) parts = raw.split(';')
  else if (platform === 'win32') parts = [raw]
  else parts = raw.split(':')
  return parts.map((p) => p.trim()).filter(Boolean)
}

// 比较用的规范化路径：绝对化 + 统一 `/` + 去尾斜杠 +（win32）小写。
export function normCmpPath(p, platform = process.platform) {
  const s = String(p == null ? '' : p).trim()
  if (!s) return ''
  let abs = s
  try {
    abs = path.resolve(s)
  } catch {
    abs = s
  }
  abs = abs.replace(/[\\/]+/g, '/').replace(/\/+$/, '')
  if (platform === 'win32') abs = abs.toLowerCase()
  return abs
}

// cwd 是否落在任一白名单目录之内（含「正好等于该目录」）。
// 用 `<dir>/` 前缀比较，天然排除 `…/bots/x2` 被 `…/bots/x` 误判。
export function isUnderAnyDir(cwd, dirs, platform = process.platform) {
  const c = normCmpPath(cwd, platform)
  if (!c) return false
  if (!Array.isArray(dirs) || dirs.length === 0) return false
  for (const d of dirs) {
    const n = normCmpPath(d, platform)
    if (!n) continue
    if (c === n || c.startsWith(n + '/')) return true
  }
  return false
}

// ---------------------------------------------------------------- 注入前缀排除（纯函数重写）
//
// 语义照 mailbox-direct.mjs 的 stripPreamble，但**不 import 对方的运行时代码**：
//   1) 以 `──── From:`（其它会话邮件）开头 → 整条视为注入（isInjected=true）
//   2) 开头的 `[Orca: …]` / `[Your MEMORY.md changed …]` 提示块（可能带 `>>>` 围栏，长度会变）
//      循环剥掉；剥完之后若又出现已知注入头 → 仍视为注入
//   3) 无法识别的 `[Orca:` / `[Your…` 形态 → 视为注入（fail-closed：这样的文本绝不参与命令匹配）
//
// 返回 { rest, isInjected }：isInjected=true → 调用方一律 continue。
export function stripPreamble(text) {
  let s = stripInvisible(String(text == null ? '' : text)).trimStart()
  if (!INJECTED_RE.test(s)) return { rest: s, isInjected: false }
  if (/^─{4} From:/.test(s)) return { rest: '', isInjected: true }
  let guard = 0
  for (;;) {
    if (++guard > 12) return { rest: '', isInjected: true }
    s = s.trimStart()
    if (!s || !PREAMBLE_HEAD_RE.test(s)) break
    const lines = s.split('\n')
    // 带围栏的提示块：取「最后一个」闭合围栏行之后的内容（块内文本全部丢弃）
    let close = -1
    for (let i = lines.length - 1; i >= 0; i--) if (FENCE_CLOSE_RE.test(lines[i])) { close = i; break }
    if (close >= 0) { s = lines.slice(close + 1).join('\n'); continue }
    // 无围栏的单行 `[Orca: …]` 提示：整行丢弃
    const first = lines[0].replace(/\s+$/, '')
    if (first.startsWith('[Orca: ') && ORCA_NOTE_LINE_RE.test(first)) { s = lines.slice(1).join('\n'); continue }
    // 其它形态 → 整条忽略
    return { rest: '', isInjected: true }
  }
  s = s.trimStart()
  if (INJECTED_RE.test(s)) return { rest: '', isInjected: true }
  return { rest: s, isInjected: false }
}

// ---------------------------------------------------------------- 配置
//
// 两个来源，同一个键集合：
//   1) 进程环境变量（WECHAT_HUB_EXT_*）—— 优先级最高
//   2) 配置文件（JSON）—— 只补「环境变量没给」的键
// 为什么要配置文件：Orca 已在运行时，新设的 User 级环境变量要重启 Orca 才会进到 pi 子进程；
// 而配置文件是**每次 input 现读**的 —— 写进去立刻生效，删掉即停用，不用重启。
//
// 配置文件查找顺序（第一个「读到」的用，每个 input 都重新找/重新读）：
//   1) 环境变量 WECHAT_HUB_EXT_CONFIG 指定的路径 —— 设了就以它为准：
//      存在则用；设了但不存在 → 空配置 + 一条 stderr 告警，**不再**往下找。
//   2) <扩展文件所在目录>/wechat-commands.json
//   3) <pi agent dir>/wechat-commands.json，其中 pi agent dir =
//      process.env.PI_CODING_AGENT_DIR || <home>/.pi/agent
//      （与同目录 session-compact.json 的习惯对齐；Orca 会给 pi 设 PI_CODING_AGENT_DIR）
//
// 优先级细则：
//   * env 非空 > 文件里同名键；env 为空/未设 → 用文件值。
//   * 文件里同一键既写了 ENV_NAME 又写了 camelCase → **camelCase 优先**。
//   * 文件不存在 = 空配置（回到「未配置 → 扩展不生效 → continue」）。
//   * 文件 JSON 语法错误 = 告警 + 按空配置处理（fail-open，不抛、不影响 handled）。
//   * 未知键 / 类型不对 / 数字键给了非数字 → 每个只写一行 stderr 告警并忽略该键。

export const CONFIG_FILE_NAME = 'wechat-commands.json'

// camelCase 键 ↔ 环境变量名（一一对应，配置文件两种写法都认）
export const KEY_MAP = Object.freeze({
  trigger: 'WECHAT_HUB_EXT_TRIGGER',
  botDirs: 'WECHAT_HUB_EXT_BOT_DIRS',
  sendPs1: 'WECHAT_HUB_EXT_SEND_PS1',
  pauseFile: 'WECHAT_HUB_EXT_PAUSE_FILE',
  sendCmd: 'WECHAT_HUB_EXT_SEND_CMD',
  maxText: 'WECHAT_HUB_EXT_MAX_TEXT',
  timeoutMs: 'WECHAT_HUB_EXT_TIMEOUT_MS',
})

const ENV_TO_KEY = Object.freeze(
  Object.fromEntries(Object.entries(KEY_MAP).map(([k, v]) => [v, k])),
)

// 数字类键：值必须是数字或数字字符串（其它一律告警 + 忽略）
const NUMERIC_KEYS = new Set(['maxText', 'timeoutMs'])

// 默认告警出口：**一行 stderr**（不落正文、不抛）
function defaultWarn(w) {
  try {
    process.stderr.write(
      `[wechat-commands] config: ignored ${w && w.key ? `key=${w.key}` : 'file'} (${(w && w.reason) || 'invalid'})` +
        `${w && w.file ? ` file=${w.file}` : ''}\n`,
    )
  } catch {
    /* ignore */
  }
}

// 读配置文件。永不抛：返回 { values, warnings, file, existed, failed, ok }
//   values —— 已归一成 camelCase 的原始值（string|number），未做范围夹取
//   warnings —— [{ key, reason }]，由调用方写 stderr
//   existed —— 文件被成功读到（= 这是一个「存在的配置文件」，查找顺序到此为止）
//   failed  —— 文件存在但读失败（权限等）：调用方也应就此停下并告警
// 不缓存的另一个原因：灰度时要「改文件立即生效」。
export function readConfigFile(file) {
  const out = { values: {}, warnings: [], file: String(file || ''), existed: false, failed: false, ok: false }
  if (!out.file) return out
  let raw
  try {
    raw = fs.readFileSync(out.file, 'utf8')
    out.existed = true
  } catch (e) {
    // 不存在 = 空配置（不告警，继续找下一个候选）；其它读错（权限等）告警一行
    if (!e || e.code !== 'ENOENT') {
      out.failed = true
      out.warnings.push({ key: '', reason: `read_failed${e && e.code ? ':' + e.code : ''}` })
    }
    return out
  }
  let obj
  try {
    obj = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
  } catch {
    out.warnings.push({ key: '', reason: 'json_parse_failed' })
    return out
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    out.warnings.push({ key: '', reason: 'not_a_json_object' })
    return out
  }
  out.ok = true
  const sources = {}
  for (const rawKey of Object.keys(obj)) {
    const k = String(rawKey)
    // 键归一：camelCase 或 ENV_NAME 都认
    const camel = KEY_MAP[k] ? k : ENV_TO_KEY[k] || ''
    if (!camel) {
      out.warnings.push({ key: k, reason: 'unknown_key' })
      continue
    }
    const v = obj[rawKey]
    const t = typeof v
    if (NUMERIC_KEYS.has(camel)) {
      // 数字键：接受 number 与「数字字符串」，其它一律告警忽略
      if (t !== 'string' && t !== 'number') {
        out.warnings.push({ key: k, reason: `bad_type:${t}` })
        continue
      }
      const n = Number(String(v).trim())
      if (String(v).trim() === '' || !Number.isFinite(n)) {
        out.warnings.push({ key: k, reason: 'bad_value' })
        continue
      }
    } else if (t !== 'string') {
      // 字符串键（路径 / 目录列表 / 触发词…）：只接受字符串
      out.warnings.push({ key: k, reason: `bad_type:${t}` })
      continue
    }
    // 同一键两种写法都写了 → camelCase 优先（先记 camel，后来的 ENV_NAME 不覆盖）
    const prev = sources[camel]
    if (prev === 'camel' && k !== camel) continue
    out.values[camel] = v
    sources[camel] = k === camel ? 'camel' : 'env'
  }
  return out
}

// pi agent 目录：与同目录习惯保持一致（Orca 会给 pi 子进程设 PI_CODING_AGENT_DIR）
export function piAgentDir(env = process.env) {
  const e = env || {}
  const v = str(e.PI_CODING_AGENT_DIR).trim()
  if (v) return v
  try {
    return path.join(os.homedir(), '.pi', 'agent')
  } catch {
    return ''
  }
}

// 配置文件候选路径（按优先级）。纯函数，便于断言「查找顺序」。
//   { candidates, explicit }
//   explicit=true → 环境变量给了 WECHAT_HUB_EXT_CONFIG，只用它，不再回退
export function configCandidates(env = process.env, here = '') {
  const e = env || {}
  const explicitPath = str(e.WECHAT_HUB_EXT_CONFIG).trim()
  if (explicitPath) return { candidates: [explicitPath], explicit: true }
  const out = []
  if (here) out.push(path.join(here, CONFIG_FILE_NAME)) // ② 扩展文件所在目录
  const agentDir = piAgentDir(e) // ③ pi agent 目录
  if (agentDir) out.push(path.join(agentDir, CONFIG_FILE_NAME))
  return { candidates: out, explicit: false }
}

// 环境变量 + 配置文件 → 配置对象。全部有安全默认值；任何异常都退化成「更保守」的取值。
export function loadConfig(env = process.env, opts = {}) {
  const e = env || {}
  const platform = opts.platform || process.platform
  const here = str(opts.here) // 扩展所在目录；决定 sendPs1 / pauseFile / 配置文件的默认落点
  const onWarn = typeof opts.onWarn === 'function' ? opts.onWarn : defaultWarn

  // 按候选顺序找「第一个存在的」配置文件；读到（或读失败）就停
  const { candidates, explicit } = configCandidates(e, here)
  let cfgFile = ''
  let fromFile = { values: {}, warnings: [], existed: false, failed: false }
  for (const cand of candidates) {
    const r = readConfigFile(cand)
    if (r.existed || r.failed) {
      cfgFile = cand
      fromFile = r
      break
    }
  }
  for (const w of fromFile.warnings || []) onWarn({ ...w, file: cfgFile })
  if (!cfgFile && explicit) {
    // 显式指定了路径却不存在：按空配置处理并告警一次（不再回退到别的候选）
    onWarn({ key: '', reason: 'config_file_missing', file: candidates[0] || '' })
  }

  // 单个键取值：env（非空）> 文件 > 空
  const pick = (key) => {
    const envRaw = str(e[KEY_MAP[key]]).trim()
    if (envRaw) return envRaw
    if (Object.prototype.hasOwnProperty.call(fromFile.values || {}, key)) return fromFile.values[key]
    return ''
  }

  const triggerRaw = str(pick('trigger')).trim()
  const sendPs1Raw = str(pick('sendPs1')).trim()
  const pauseFileRaw = str(pick('pauseFile')).trim()

  return {
    // 触发词：**默认空 = 只认 `/` 前缀**（公开仓库不放任何具体触发词，且不与 mailbox-direct 撞车）。
    // 设置后大小写不敏感，必须是「整词 + 空白」形态（`@trig /发 …`）。
    trigger: triggerRaw,
    // bot 主目录白名单：为空 = 扩展整体不生效（fail-open）。
    botDirs: splitDirList(str(pick('botDirs')), platform),
    // 发送脚本：默认扩展同目录的 wechat-send.ps1（部署时按实际路径覆盖）。
    sendPs1: sendPs1Raw || (here ? path.join(here, 'wechat-send.ps1') : ''),
    // 暂停文件：存在即整条 continue（不关 chat 也能一步停用）。
    pauseFile: pauseFileRaw || (here ? path.join(here, 'wechat-commands.pause') : ''),
    // 解释器覆盖（自测桩用；生产默认 powershell.exe / pwsh）。
    sendCmd: str(pick('sendCmd')).trim(),
    maxText: boundedInt(pick('maxText'), DEFAULTS.maxText, 1, MAX_TEXT_CAP),
    timeoutMs: boundedInt(pick('timeoutMs'), DEFAULTS.timeoutMs, TIMEOUT_MIN, TIMEOUT_MAX),
    // 元信息：本次实际用到的配置文件（调试/灰度排查用，不含任何敏感内容）
    configFile: cfgFile,
    configFileExists: !!fromFile.existed,
    configExplicit: explicit,
    paused: false, // 由调用方用 isPaused() 填；classify 本身是纯的
    platform,
  }
}

// 暂停开关：文件存在即暂停。读不到/异常一律当作「未暂停」（fail-open，不误停）。
export function isPaused(pauseFile) {
  if (!pauseFile) return false
  try {
    return fs.existsSync(pauseFile)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- 命令解析

// 只认 `/发 <非空文本>`：`/发`（无正文）→ empty_body；`/发你好`（无空白）→ unknown_command。
export function parseCommand(head) {
  const m = CMD_SEND_RE.exec(String(head == null ? '' : head))
  if (!m) return { ok: false, reason: 'unknown_command' }
  const text = String(m[1] == null ? '' : m[1]).trim()
  if (!text) return { ok: false, reason: 'empty_body' }
  return { ok: true, command: COMMAND_SEND, text }
}

// 触发词形态：`<trigger>` + 空白 + 余下（大小写不敏感）。`@testing …` 不算命中 `@test`。
export function startsWithTrigger(head, trigger) {
  const t = String(trigger == null ? '' : trigger).trim()
  const s = String(head == null ? '' : head)
  if (!t || !s) return false
  if (s.length <= t.length) return false // 只有触发词、没有正文 → 不算命中（无空白分隔）
  if (s.slice(0, t.length).toLowerCase() !== t.toLowerCase()) return false
  const next = s.charAt(t.length)
  return next === ' ' || next === '\t' || next === '\r' || next === '\n'
}

// ---------------------------------------------------------------- 判定顺序（核心纯函数）
//
// 顺序（与 README / 冻结设计一致；任何一步不通过都返回 action:'continue'）：
//   ① paused（暂停文件存在）
//   ② 去 BOM/零宽/前导空白后为空 → continue
//   ③ 前缀门槛：首字符必须是 `/`，或 `trigger` + 空白 → 否则 continue
//   ④ 注入前缀排除：`──── From:` / `[Orca: …]` / `[Your MEMORY…` → continue
//   ⑤ cwd 白名单：`ctx.cwd` 必须落在 botDirs 之内；botDirs 为空 = 不生效 → continue
//   ⑥ 命令解析：只认 `/发 <非空文本>`，超 maxText → continue
//   通过 → { action:'send', command:'发', text }
//
// 注意 ③ 在 ④ 之前：`──── From: …` 这类注入文本本来就不以 `/`/trigger 开头，第 ③ 步即被挡住；
// 第 ④ 步是纵深防御（防 `[Orca:` 提示块后紧跟命令的形态被误判）。
export function classify(text, cwd, config) {
  const cfg = config || {}
  const platform = cfg.platform || process.platform
  if (cfg.paused === true) return cont('paused')

  const clean = stripInvisible(String(text == null ? '' : text))
  const head = clean.trimStart()
  if (!head) return cont('empty')

  // ③ 前缀门槛
  let after
  if (head.charAt(0) === '/') {
    after = head
  } else {
    const trig = str(cfg.trigger).trim()
    if (!trig) return cont('no_prefix')
    if (!startsWithTrigger(head, trig)) return cont('no_prefix')
    after = head.slice(trig.length).trimStart()
  }

  // ④ 注入前缀排除（纵深防御）
  if (INJECTED_RE.test(head)) return cont('injected')
  if (INJECTED_RE.test(after)) return cont('injected')
  if (stripPreamble(after).isInjected) return cont('injected')

  // ⑤ cwd 白名单
  const dirs = Array.isArray(cfg.botDirs) ? cfg.botDirs : []
  if (dirs.length === 0) return cont('no_whitelist')
  if (!isUnderAnyDir(cwd, dirs, platform)) return cont('cwd_not_allowed')

  // ⑥ 命令解析
  if (after.charAt(0) !== '/') return cont('trigger_without_command')
  const parsed = parseCommand(after)
  if (!parsed.ok) return cont(parsed.reason)
  const len = Array.from(parsed.text).length
  if (len > (cfg.maxText || DEFAULTS.maxText)) return cont('too_long')
  return { action: 'send', command: parsed.command, text: parsed.text, chars: len }
}

// ---------------------------------------------------------------- 正文临时文件
//
// 为什么不用 `-Body <正文>`：PowerShell 会把「形如参数名的正文」（如 `-Origin`）当成开关，
// `-Body -Origin` 直接绑定失败。所以**永远走文件**：正文写进 os.tmpdir() 下的独占临时文件，
// 再传 `-BodyFile <临时文件>`（wechat-send.ps1 本来就支持，且会自行去 BOM）。
// 口径：随机名 + 'wx'（独占创建，已存在就换名）+ mode 0o600。
//   0o600 的可读性保证只在 POSIX 成立（mode 位被强制执行）；Windows 上 Node 的 mode 位不生效
//   （实测 stat 仍是 0666），隔离依赖 %TEMP% 本身的 per-user ACL —— 本扩展不做额外的 DACL 设置。
//   调用方必须在 spawn 结束（成功/失败/超时）后删掉它，磁盘上不留正文。
export const BODY_FILE_PREFIX = 'wechat-hub-ext-body-'
export const BODY_FILE_TMP_RE = /^wechat-hub-ext-body-[0-9a-f]{16}\.tmp$/

// 返回临时文件绝对路径；失败抛错（调用方据此 fail-open）。
export function writeBodyFile(text, opts = {}) {
  const dir = (opts && opts.dir) || os.tmpdir()
  const body = String(text == null ? '' : text)
  for (let i = 0; i < 5; i++) {
    const file = path.join(dir, BODY_FILE_PREFIX + crypto.randomBytes(8).toString('hex') + '.tmp')
    try {
      // 'wx' = O_CREAT|O_EXCL：名字撞了就报 EEXIST，绝不覆盖别人的文件
      fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      return file
    } catch (e) {
      if (e && e.code === 'EEXIST') continue
      throw e
    }
  }
  throw new Error('body_file_create_failed')
}

// best-effort 删除：删掉或本来就不存在都算成功；其它错误（如 Windows 上文件仍被占用）返回 false。
export function removeBodyFile(file) {
  if (!file) return true
  try {
    fs.unlinkSync(file)
    return true
  } catch (e) {
    return !!(e && e.code === 'ENOENT')
  }
}

// ---------------------------------------------------------------- 发送 argv

// 去重短哈希：`<cwd>:<timestamp>:<text>` 前 8 位（Ref / DedupeKey 用，不泄漏正文）。
export function dedupeHash(cwd, timestampMs, text) {
  return crypto
    .createHash('sha1')
    .update(`${String(cwd == null ? '' : cwd)}:${String(timestampMs == null ? '' : timestampMs)}:${String(text == null ? '' : text)}`, 'utf8')
    .digest('hex')
    .slice(0, 8)
}

// 生成 { cmd, args, sha8 }：
//   生产（win32）：powershell.exe -NoProfile -ExecutionPolicy Bypass -File <wechat-send.ps1> …
//   posix：pwsh -File <wechat-send.ps1> …
//   sendCmd 覆盖时：<sendCmd> <wechat-send.ps1> …（自测桩用 node 跑 no-op 脚本）
// 注意：正文只经 `-BodyFile <临时文件>` 传递，argv 里**永不出现**正文（也不出现 `-Body`）。
export function buildSendArgv(cfg, text, opts = {}) {
  const c = cfg || {}
  const platform = c.platform || process.platform
  const sha8 = dedupeHash(opts.cwd, opts.now == null ? Date.now() : opts.now, text)
  const bodyFile = String(opts.bodyFile == null ? '' : opts.bodyFile)
  const tail = [
    // -Origin gateway 是出站闸门白名单之一；-Ref 让同一消息将来有人工重投时正确抑制兜底回执
    ...(c.sendCmd ? [] : ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File']),
    String(c.sendPs1 || 'wechat-send.ps1'),
    '-Origin', SEND_ORIGIN,
    '-Level', SEND_LEVEL,
    '-Project', SEND_PROJECT,
    '-Title', SEND_TITLE,
    '-BodyFile', bodyFile,
    '-Ref', `pi-ext:${sha8}`,
    '-DedupeKey', `wechat-pi-ext:${sha8}`,
  ]
  const cmd = c.sendCmd || (platform === 'win32' ? 'powershell.exe' : 'pwsh')
  return { cmd, args: tail, sha8 }
}
