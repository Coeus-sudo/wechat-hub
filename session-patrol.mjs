#!/usr/bin/env node
// session-patrol.mjs — 会话上下文巡检（Issue #4 WP-C）：压缩优先，换新会话只作退路。
//
// 主人 2026-12-23 16:22–16:25 微信定稿：「谁让你换成新的了」「我只用旧的，不能新开窗口」
// 「只压缩，不开新窗口」→ 分支①（压缩）是主线，**默认唯一启用**的路径：
//   量 token → 六条 + 暂停跳过判定 → 动前写记忆（MEMORY.md 备份后追加）→
//   `orca agent send <chatId> "<marker> <json>"`（恰好一行）→ 轮询 `session-compact-state.json`
//   → 由 pi 扩展（WP-B `examples/pi-extension/session-compact.ts`）在会话内调 `ctx.compact()`。
// 分支②（换新会话）按主人 16:41「已开票的都做」重新纳入交付，但 `rotate.enabled` 默认 false，
// 由主人部署时决定是否打开；只有分支①连续 `rotate.maxCompactFailures` 次失败（或扩展未装载）才进入，
// 步骤见设计报告 §4（备份 → 建新 chat → 只改 hub.json 白名单两键 → pause 两层 → 停/启中台 →
// 恢复 → 同步 mailbox-direct env → status 三判据 → 通知），任一步失败即回滚 + high 告警。
// 分支①失败时**不改 hub.json、不新建会话**；只有分支②（显式开启后）才会动配置与中台。
//
// 运行模式（详见 docs/session-patrol.md）：
//   --due         默认。读 state 的 lastCheckAt，距上次 >= intervalHours 才跑一轮，跑完即退出
//                 （冻结为单次执行而非 sleep 循环：由 hub-supervisor.ps1 每 180s 拉起一次，天然常驻）。
//   --once        立即跑一轮后退出。
//   --dry-run     只量只打印判定，零写盘零副作用（不发 orca send / 不发微信 / 不写记忆 / 不占锁）。
//   --check-only  供 automation --precheck 用：超阈值且无跳过条件 → exit 0，否则 exit 1（内部错误 2）。
//   --only <inbox|mailbox|home> / --threshold <n> / --config <path> / --help
//
// 数据口径（R7 已在本机实测，2026-12-23）：
//   Orca 会话库 `agent_session_records.record_json` → `providerHandleChain.at(-1).handle.nativeId`
//   → pi session jsonl → 最后一条 `type:"message" && role:"assistant"` 的 `usage`。
//   实测 usage 键为 input/output/cacheRead/cacheWrite/reasoning/totalTokens/cost，
//   `totalTokens` **存在且等于** input+cacheRead+cacheWrite+output（qwen-token-plan 上 `cacheWrite` 恒为 0）。
//   冻结口径：优先 `usage.totalTokens`，缺失时退回四项之和；都拿不到 → hasUsage=false → 跳过该会话。
//
// 安全口径：日志/状态只写会话的 `hash8` 短哈希与标签，不写 chat GUID、不写本机绝对路径、
// 不写 token/凭据；所有外部串进日志前走 safeStr（限长 + 去控制符）。

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------- 常量（契约，勿随手改）
export const LOG_ROTATE_BYTES = 512 * 1024
export const CHAT_KEYS = ['inbox', 'mailbox', 'home']
export const CHAT_LABELS = { inbox: '收信箱', mailbox: '发信箱', home: '主聊天' }
export const CLOSED_ITEM_STATUSES = ['done', 'cancelled', 'canceled', 'closed']
// S1 的真实枚举（2026-12-23 生产只读实测 + 复审）：开放 item 的 status 只有 planned / needs_you。
// 因此判定改为「不是 benign 就算等待中」：needs_you（等主人拍板）当然算；未来新增的状态也默认算，
// 方向保守（宁可跳过）。planned + wait == null 才是唯一的“空闲”形状。
export const BENIGN_ITEM_STATUSES = ['planned', 'done', 'cancelled', 'canceled', 'closed']
export const ACTIVE_AGENT_STATES = ['working', 'waiting']
export const MAX_SESSION_JSONL_BYTES = 64 * 1024 * 1024
export const LOG_FIELD_MAX = 200

export const MEMORY_PROMPT = [
  '【系统维护 · 上下文压缩前整理记忆】',
  '这是系统维护消息，不是主人从微信发来的消息。',
  '请只做一件事：把本会话里尚未记入 MEMORY.md 的长期要点，补充进 MEMORY.md',
  '（一行一条、简短、不重复已有内容、不写密码/凭据/隐私）。',
  '完成后只回复 DONE，不要发送微信、不要调用其他 bot、不要执行其他动作。',
].join('\n')

// ---------------------------------------------------------------- 小工具（纯函数）
export function safeStr(v, max) {
  return String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, max || 80)
}

export function sha1hex(s) {
  return crypto.createHash('sha1').update(String(s), 'utf8').digest('hex')
}

// 会话 id 在日志/状态里只以 hash8 出现（公开仓纪律：零真实 GUID）
export function hash8(s) {
  return sha1hex(s).slice(0, 8)
}

export function iso(d = new Date()) {
  const off = -d.getTimezoneOffset()
  const p = (n) => String(n).padStart(2, '0')
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? '+' : '-'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}

// 备份文件用的紧凑时间戳：yyyyMMdd-HHmmss（沿用 hub.json.bak-<ts> 惯例）
export function stampCompact(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function shortErr(e) {
  return safeStr(String((e && (e.message || e.code)) || e || ''), 120).replace(/\s+/g, ' ')
}

export function isGuid(v) {
  return typeof v === 'string' && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(v)
}

function positiveInt(v, dflt) {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && Number.isInteger(n) && n > 0 ? n : dflt
}

function positiveNumber(v, dflt) {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? n : dflt
}

function nonNegativeInt(v, dflt) {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : dflt
}

function boolOr(v, dflt) {
  return typeof v === 'boolean' ? v : dflt
}

// 日志字段净化：数字/布尔原样，字符串 safeStr，数组取前 10 项
export function sanitizeFields(fields) {
  const out = {}
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === null || v === undefined || v === '') continue
    if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) out[k] = v.slice(0, 10).map((x) => (typeof x === 'number' ? x : safeStr(x, 60)))
    else out[k] = safeStr(v, LOG_FIELD_MAX)
  }
  return out
}

// 通知正文净化：PowerShell 参数里不能出现双引号/反斜杠/控制字符（与 wechat-ask.ps1 同口径）
export function sanitizeArg(text) {
  // 双引号/反斜杠/控制字符 → 空格（PowerShell argv 安全）；再夹一个长度上限兜底
  return String(text ?? '').replace(/["\\\x00-\x1F\x7F]+/g, ' ').trim().slice(0, 2000)
}

// ---------------------------------------------------------------- 配置
// 键名与默认值按设计报告 §2.1。分支② 的 `rotate.*` 保留但 `rotate.enabled` 默认 false；
// `chats.*.hubKey` 已删（不换会话就不需要轮换键，只写死的两个白名单键）。
// 新增 `memory.{enabled,timeoutSec}`（memoryFlush 可配开关/超时）、`compact.pollIntervalMs`
// （轮询间隔可测，默认 2s = 契约）、`compact.extensionPath`（可选：扩展文件路径，用于提前判缺）
// 与 `rotate.{statusPollMs,chatsPollTimeoutMs,startCommand,supervisorPausePath,watchdogPausePath,mailboxEnvFile}`
// （§4 剧本需要的路径/节奏，默认按 hubDir 派生）与 `compact.extensionPath`
// （默认 `~/.pi/agent/extensions/session-compact.ts`，部署必须确认该文件已安装）。
// 运行环境：Node ≥ 22.13（用到 node:sqlite 的 DatabaseSync）。
export const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  thresholdTokens: 100000,
  intervalHours: 8,
  orcaBin: 'orca',
  orcaDbPath: '',
  botName: '',
  hubDir: '',
  hubJsonPath: '',
  hubStatePath: '',
  statePath: '',
  logPath: '',
  lockPath: '',
  pauseFile: '',
  wechatAskPath: '',
  memoryFile: '',
  compact: {
    marker: 'PATROL_COMPACT',
    stateFile: '',
    timeoutSec: 120,
    keepRecentTokens: 20000,
    verifyRatio: 0.6,
    pollIntervalMs: 2000,
    extensionPath: '',
  },
  memory: { enabled: true, timeoutSec: 180 },
  // 分支② 换新会话（设计报告 §4 剧本）。默认关：部署时由主人决定是否打开。
  rotate: {
    enabled: false,
    maxCompactFailures: 1,
    backupFormat: 'hub.json.bak-yyyyMMdd-HHmmss',
    newChatTitle: '微信中台 / {label}（{stamp}）',
    hubStartWaitMs: 45000,
    statusPollMs: 2000,
    chatsPollTimeoutMs: 15000,
    startCommand: 'node wechat-hub.mjs',
    supervisorPausePath: '',
    watchdogPausePath: '',
    mailboxEnvFile: '',
  },
  notify: { enabled: true, urgency: 'normal', alertUrgency: 'high' },
  limits: { maxActionsPerRun: 1, maxConsecutiveFails: 3, minUptimeMs: 600000 },
  chats: {
    inbox: { label: '收信箱', enabled: true },
    mailbox: { label: '发信箱', enabled: true },
    home: { label: '主聊天', enabled: true },
  },
})

const TOP_KEYS = new Set(Object.keys(CONFIG_DEFAULTS))
const OBJECT_KEYS = {
  compact: new Set(Object.keys(CONFIG_DEFAULTS.compact)),
  memory: new Set(Object.keys(CONFIG_DEFAULTS.memory)),
  notify: new Set(Object.keys(CONFIG_DEFAULTS.notify)),
  limits: new Set(Object.keys(CONFIG_DEFAULTS.limits)),
  chats: new Set(CHAT_KEYS),
  rotate: new Set([
    'enabled', 'maxCompactFailures', 'backupFormat', 'newChatTitle',
    'hubStartWaitMs', 'statusPollMs', 'chatsPollTimeoutMs', 'startCommand',
    'supervisorPausePath', 'watchdogPausePath', 'mailboxEnvFile',
  ]),
}

function defaultOrcaDbPath(env) {
  const base = env.ORCA_USER_DATA_PATH && String(env.ORCA_USER_DATA_PATH).trim()
    ? String(env.ORCA_USER_DATA_PATH)
    : path.join(env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca')
  return path.join(base, 'agent-session-domain.db')
}

// 纯函数：校验 + 补默认值。非法值退回默认并产出 config_error；未知键只警告不中断。
export function normalizeConfig(raw, opts = {}) {
  const env = opts.env || process.env
  const configPath = opts.configPath || path.join(HERE, 'session-patrol.json')
  const configDir = path.dirname(path.resolve(configPath))
  const warnings = []
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const bad = (key, reason) => warnings.push({ event: 'config_error', key: safeStr(key, 40), reason: reason || 'invalid_value' })

  const cfg = {}

  cfg.enabled = boolOr(src.enabled, CONFIG_DEFAULTS.enabled)
  if (src.enabled !== undefined && typeof src.enabled !== 'boolean') bad('enabled', 'invalid_type')
  cfg.thresholdTokens = positiveInt(src.thresholdTokens, CONFIG_DEFAULTS.thresholdTokens)
  if (src.thresholdTokens !== undefined && cfg.thresholdTokens !== src.thresholdTokens) bad('thresholdTokens')
  cfg.intervalHours = positiveNumber(src.intervalHours, CONFIG_DEFAULTS.intervalHours)
  if (src.intervalHours !== undefined && cfg.intervalHours !== src.intervalHours) bad('intervalHours')

  cfg.orcaBin = typeof src.orcaBin === 'string' && src.orcaBin.trim() ? src.orcaBin.trim() : CONFIG_DEFAULTS.orcaBin
  cfg.botName = typeof src.botName === 'string' && src.botName.trim() ? src.botName.trim() : ''
  cfg.hubDir = typeof src.hubDir === 'string' && src.hubDir.trim() ? src.hubDir.trim() : configDir
  cfg.orcaDbPath = typeof src.orcaDbPath === 'string' && src.orcaDbPath.trim()
    ? src.orcaDbPath.trim()
    : defaultOrcaDbPath(env)

  const resolvePath = (given, dflt) => (typeof given === 'string' && given.trim() ? given.trim() : dflt)
  cfg.hubJsonPath = resolvePath(src.hubJsonPath, path.join(cfg.hubDir, 'hub.json'))
  cfg.hubStatePath = resolvePath(src.hubStatePath, path.join(cfg.hubDir, 'hub-state.json'))
  cfg.statePath = resolvePath(src.statePath, path.join(cfg.hubDir, 'session-patrol-state.json'))
  cfg.logPath = resolvePath(src.logPath, path.join(cfg.hubDir, 'session-patrol-log.jsonl'))
  cfg.lockPath = resolvePath(src.lockPath, path.join(cfg.hubDir, 'session-patrol.lock'))
  cfg.pauseFile = resolvePath(src.pauseFile, path.join(cfg.hubDir, 'session-patrol.pause'))
  cfg.wechatAskPath = resolvePath(src.wechatAskPath, path.join(cfg.hubDir, 'wechat-ask.ps1'))
  cfg.memoryFile = typeof src.memoryFile === 'string' ? src.memoryFile.trim() : ''

  const compact = src.compact && typeof src.compact === 'object' && !Array.isArray(src.compact) ? src.compact : {}
  const strOr = (v, dflt) => (typeof v === 'string' && v.trim() ? v.trim() : dflt)
  cfg.compact = {
    marker: typeof compact.marker === 'string' && compact.marker.trim() ? compact.marker.trim() : CONFIG_DEFAULTS.compact.marker,
    stateFile: resolvePath(compact.stateFile, path.join(cfg.hubDir, 'session-compact-state.json')),
    timeoutSec: positiveInt(compact.timeoutSec, CONFIG_DEFAULTS.compact.timeoutSec),
    keepRecentTokens: positiveInt(compact.keepRecentTokens, CONFIG_DEFAULTS.compact.keepRecentTokens),
    verifyRatio: (() => {
      const n = Number(compact.verifyRatio)
      return Number.isFinite(n) && n > 0 && n < 1 ? n : CONFIG_DEFAULTS.compact.verifyRatio
    })(),
    pollIntervalMs: positiveInt(compact.pollIntervalMs, CONFIG_DEFAULTS.compact.pollIntervalMs),
    // 默认检查 WP-B 扩展的标准安装位置；部署必须确认该文件存在（见 docs §2）
    extensionPath: strOr(compact.extensionPath, path.join(os.homedir(), '.pi', 'agent', 'extensions', 'session-compact.ts')),
  }
  if (compact.keepRecentTokens !== undefined && cfg.compact.keepRecentTokens !== compact.keepRecentTokens) bad('compact.keepRecentTokens')
  if (compact.timeoutSec !== undefined && cfg.compact.timeoutSec !== compact.timeoutSec) bad('compact.timeoutSec')
  if (compact.verifyRatio !== undefined && cfg.compact.verifyRatio !== compact.verifyRatio) bad('compact.verifyRatio')

  const memory = src.memory && typeof src.memory === 'object' && !Array.isArray(src.memory) ? src.memory : {}
  cfg.memory = {
    enabled: boolOr(memory.enabled, CONFIG_DEFAULTS.memory.enabled),
    timeoutSec: positiveInt(memory.timeoutSec, CONFIG_DEFAULTS.memory.timeoutSec),
  }
  if (memory.enabled !== undefined && typeof memory.enabled !== 'boolean') bad('memory.enabled', 'invalid_type')

  const notify = src.notify && typeof src.notify === 'object' && !Array.isArray(src.notify) ? src.notify : {}
  const urgencyOf = (v, dflt) => (v === 'normal' || v === 'high' ? v : dflt)
  cfg.notify = {
    enabled: boolOr(notify.enabled, CONFIG_DEFAULTS.notify.enabled),
    urgency: urgencyOf(notify.urgency, CONFIG_DEFAULTS.notify.urgency),
    alertUrgency: urgencyOf(notify.alertUrgency, CONFIG_DEFAULTS.notify.alertUrgency),
  }
  if (notify.urgency !== undefined && cfg.notify.urgency !== notify.urgency) bad('notify.urgency')
  if (notify.alertUrgency !== undefined && cfg.notify.alertUrgency !== notify.alertUrgency) bad('notify.alertUrgency')

  const limits = src.limits && typeof src.limits === 'object' && !Array.isArray(src.limits) ? src.limits : {}
  cfg.limits = {
    maxActionsPerRun: positiveInt(limits.maxActionsPerRun, CONFIG_DEFAULTS.limits.maxActionsPerRun),
    maxConsecutiveFails: positiveInt(limits.maxConsecutiveFails, CONFIG_DEFAULTS.limits.maxConsecutiveFails),
    minUptimeMs: nonNegativeInt(limits.minUptimeMs, CONFIG_DEFAULTS.limits.minUptimeMs),
  }
  if (limits.maxActionsPerRun !== undefined && cfg.limits.maxActionsPerRun !== limits.maxActionsPerRun) bad('limits.maxActionsPerRun')
  if (limits.minUptimeMs !== undefined && cfg.limits.minUptimeMs !== limits.minUptimeMs) bad('limits.minUptimeMs')

  // 分支② 换新会话（默认 close）。路径一律按 hubDir 派生，配置里不强制写死任何本机路径。
  const rotate = src.rotate && typeof src.rotate === 'object' && !Array.isArray(src.rotate) ? src.rotate : {}
  cfg.rotate = {
    enabled: boolOr(rotate.enabled, CONFIG_DEFAULTS.rotate.enabled),
    maxCompactFailures: positiveInt(rotate.maxCompactFailures, CONFIG_DEFAULTS.rotate.maxCompactFailures),
    backupFormat: strOr(rotate.backupFormat, CONFIG_DEFAULTS.rotate.backupFormat),
    newChatTitle: strOr(rotate.newChatTitle, CONFIG_DEFAULTS.rotate.newChatTitle),
    hubStartWaitMs: positiveInt(rotate.hubStartWaitMs, CONFIG_DEFAULTS.rotate.hubStartWaitMs),
    statusPollMs: positiveInt(rotate.statusPollMs, CONFIG_DEFAULTS.rotate.statusPollMs),
    chatsPollTimeoutMs: positiveInt(rotate.chatsPollTimeoutMs, CONFIG_DEFAULTS.rotate.chatsPollTimeoutMs),
    startCommand: strOr(rotate.startCommand, CONFIG_DEFAULTS.rotate.startCommand),
    supervisorPausePath: resolvePath(rotate.supervisorPausePath, path.join(cfg.hubDir, 'supervisor.pause')),
    watchdogPausePath: resolvePath(rotate.watchdogPausePath, path.join(cfg.hubDir, 'watchdog.pause')),
    mailboxEnvFile: resolvePath(rotate.mailboxEnvFile, path.join(cfg.hubDir, 'mailbox-direct.env')),
  }
  if (rotate.enabled !== undefined && typeof rotate.enabled !== 'boolean') bad('rotate.enabled', 'invalid_type')
  if (rotate.maxCompactFailures !== undefined && cfg.rotate.maxCompactFailures !== rotate.maxCompactFailures) bad('rotate.maxCompactFailures')
  if (rotate.hubStartWaitMs !== undefined && cfg.rotate.hubStartWaitMs !== rotate.hubStartWaitMs) bad('rotate.hubStartWaitMs')

  const chats = src.chats && typeof src.chats === 'object' && !Array.isArray(src.chats) ? src.chats : {}
  cfg.chats = {}
  for (const key of CHAT_KEYS) {
    const one = chats[key] && typeof chats[key] === 'object' && !Array.isArray(chats[key]) ? chats[key] : {}
    let perChatThreshold = null
    if (one.thresholdTokens !== undefined) {
      const n = positiveInt(one.thresholdTokens, 0)
      if (n > 0) perChatThreshold = n
      else bad(`chats.${key}.thresholdTokens`)
    }
    cfg.chats[key] = {
      label: typeof one.label === 'string' && one.label.trim() ? one.label.trim() : CHAT_LABELS[key],
      enabled: boolOr(one.enabled, CONFIG_DEFAULTS.chats[key].enabled),
      thresholdTokens: perChatThreshold,
    }
    if (one.enabled !== undefined && typeof one.enabled !== 'boolean') bad(`chats.${key}.enabled`, 'invalid_type')
    // chats.*.hubKey 已按主人决定删除（不换会话就不需要轮换键）→ 当未知键记录，不中断
    if (one.hubKey !== undefined) warnings.push({ event: 'config_error', key: safeStr(`chats.${key}.hubKey`, 60), reason: 'unknown_key' })
  }

  for (const k of Object.keys(src)) {
    if (!TOP_KEYS.has(k)) { warnings.push({ event: 'config_error', key: safeStr(k, 40), reason: 'unknown_key' }); continue }
    if (OBJECT_KEYS[k] && src[k] && typeof src[k] === 'object' && !Array.isArray(src[k])) {
      for (const kk of Object.keys(src[k])) {
        if (!OBJECT_KEYS[k].has(kk)) warnings.push({ event: 'config_error', key: safeStr(`${k}.${kk}`, 60), reason: 'unknown_key' })
      }
    }
  }

  // 派生路径（不进配置）：熔断文件与 state 同目录
  cfg.circuitPath = path.join(path.dirname(cfg.statePath), 'session-patrol.circuit')

  return { cfg, warnings }
}

// ---------------------------------------------------------------- 用量口径（纯函数）
// usage.totalTokens 优先；缺失时用 input+cacheRead+cacheWrite+output。0/缺失 → null（= 无用量）。
export function usageTotal(usage) {
  if (!usage || typeof usage !== 'object') return null
  const total = Number(usage.totalTokens)
  if (Number.isFinite(total) && total > 0) return Math.trunc(total)
  const sum = ['input', 'cacheRead', 'cacheWrite', 'output']
    .reduce((acc, k) => acc + (Number(usage[k]) || 0), 0)
  return sum > 0 ? Math.trunc(sum) : null
}

// 解析 pi session jsonl：只认最后一条带 usage 的 assistant message（压缩后上下文被重置，绝不累加）。
// Issue #4（2026-12-24）：压缩之后若还没有新的 assistant usage，最后一条 usage 属于**压缩前**的
// 旧上下文（例如 526314），绝不能当作当前用量 —— 否则会拿它超阈值去压一个已经压过的会话，
// pi 回 "Nothing to compact (session too small)"。此处按行号判 stale：
//   lastCompactionLine > lastAssistantUsageLine → hasUsage=false / tokens=null / usageStaleAfterCompaction=true
// 等压缩后出现新的 assistant usage（行号更大）再恢复为该条 usage 的 totalTokens。
export function parseSessionJsonl(text) {
  let lastUsage = null
  let lastUsageLine = 0
  let messages = 0
  let compactions = 0
  let badLines = 0
  let lineNo = 0
  let lastCompaction = null
  let lastCompactionLine = 0
  for (const line of String(text || '').split('\n')) {
    if (!line) continue
    lineNo++
    let entry
    try { entry = JSON.parse(line) } catch { badLines++; continue }
    if (!entry || typeof entry !== 'object') continue
    if (entry.type === 'message') {
      messages++
      const msg = entry.message
      if (msg && msg.role === 'assistant' && msg.usage) { lastUsage = msg.usage; lastUsageLine = lineNo }
    } else if (entry.type === 'compaction') {
      // compaction 条目自带的 usage 是摘要调用的用量，不是压缩后的上下文大小 → 不当作 tokens。
      compactions++
      lastCompactionLine = lineNo
      const at = entry.timestamp || entry.ts || entry.createdAt || entry.at || entry.time || ''
      lastCompaction = { line: lineNo, at: typeof at === 'string' ? at : '' }
    }
  }
  const rawTokens = usageTotal(lastUsage)
  const usageStaleAfterCompaction = rawTokens !== null && lastCompactionLine > lastUsageLine
  const tokens = usageStaleAfterCompaction ? null : rawTokens
  return {
    hasUsage: tokens !== null,
    tokens,
    usage: lastUsage,
    rawTokens,
    usageStaleAfterCompaction,
    lastAssistantUsageLine: lastUsageLine,
    lastCompactionLine,
    messages, compactions, badLines, lines: lineNo, lastCompaction,
  }
}

// 契约修订（WP-B 实测）：压缩刚结束时 pi 的 getContextUsage() 返回 null，扩展先写
// outcome=success + tokensAfter=estimated + usageVerified=false，之后才可能补写。
// 所以「状态成功但未验证」还要看 jsonl：本次 requestedAt 之后是否新增了 type:"compaction" 条目。
// 判定优先级：compaction 自带时间戳 >= requestedAt；否则用行号（>= 请求前的总行数）；都没有 → 未知。
export function compactionObservedAfter({ lastCompaction, requestedAt, linesBefore }) {
  if (!lastCompaction || typeof lastCompaction !== 'object') return false
  const atMs = Date.parse(lastCompaction.at || '')
  const reqMs = Date.parse(requestedAt || '')
  if (Number.isFinite(atMs) && Number.isFinite(reqMs) && lastCompaction.at) return atMs >= reqMs - 1000
  const line = Number(lastCompaction.line)
  const before = Number(linesBefore)
  if (Number.isFinite(line) && line > 0 && Number.isFinite(before) && before > 0) return line >= before
  return false
}

// ---------------------------------------------------------------- 判定（纯函数）
// 阈值边界：严格大于才算超（= 阈值不动手）。
export function overThreshold(tokens, thresholdTokens) {
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > thresholdTokens
}

// 分会话阈值：命令行 override（只用于手动验收/排障） > chats.<key>.thresholdTokens > 全局 thresholdTokens
export function effectiveThreshold(cfg, key, override = 0) {
  if (Number.isInteger(override) && override > 0) return override
  const chat = cfg && cfg.chats && cfg.chats[key]
  const own = chat && chat.thresholdTokens
  if (Number.isInteger(own) && own > 0) return own
  return cfg.thresholdTokens
}

export function isSameLocalDay(isoText, now = new Date()) {
  if (!isoText) return false
  const d = new Date(isoText)
  if (Number.isNaN(d.getTime())) return false
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
}

export function isDue(lastCheckAt, intervalHours, now = new Date()) {
  if (!lastCheckAt) return true
  const last = new Date(lastCheckAt).getTime()
  if (!Number.isFinite(last)) return true
  const intervalMs = Number(intervalHours) * 3600 * 1000
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return true
  return now.getTime() - last >= intervalMs
}

export function nextDueAt(lastCheckAt, intervalHours) {
  const last = new Date(lastCheckAt).getTime()
  if (!Number.isFinite(last)) return ''
  return iso(new Date(last + Number(intervalHours) * 3600 * 1000))
}

// 跨模块幂等：扩展写回的 lastRequest 必须 runId 与 requestedAt 都等于本次发起值。
export function stateMatchesRequest(lastRequest, wanted) {
  if (!lastRequest || typeof lastRequest !== 'object') return false
  if (!wanted || !wanted.runId) return false
  return String(lastRequest.runId || '') === String(wanted.runId)
    && String(lastRequest.requestedAt || '') === String(wanted.requestedAt)
}

// usageVerified 算式（与扩展侧冻结为同一条）：tokensAfter < tokensBefore*ratio 或 < 阈值。
// Issue #4：tokensAfter 为 null（用量未知 / 压缩后 stale）时绝不能当成 0 判「已回落」
// （Number(null) === 0 会让 `after < before*ratio` 恒真）→ 直接返回 false，调用方保持 pendingVerify。
export function verifyUsageDrop({ tokensBefore, tokensAfter, thresholdTokens, verifyRatio = 0.6 }) {
  if (tokensBefore === null || tokensBefore === undefined || tokensAfter === null || tokensAfter === undefined) return false
  const before = Number(tokensBefore)
  const after = Number(tokensAfter)
  if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0) return false
  if (after < before * verifyRatio) return true
  return Number.isFinite(thresholdTokens) && after < thresholdTokens
}

export function compactVerified(req) {
  return !!req && req.outcome === 'success' && req.usageVerified === true
}

export function makeRunId(now = new Date(), rand = Math.random) {
  const p = (n) => String(n).padStart(2, '0')
  const ts = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}T${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  const r = Math.floor(rand() * 0xffffff).toString(16).padStart(6, '0')
  return `r-${ts}-${r}`
}

// 标记正文**恰好一行**（契约冻结，逐字照做）：
//   PATROL_COMPACT {"runId":"r-<ts>-<rand>","requestedAt":"<ISO8601>","keepRecentTokens":20000}
export function buildMarkerText(cfg, { runId, requestedAt }) {
  const payload = { runId, requestedAt, keepRecentTokens: cfg.compact.keepRecentTokens }
  return `${cfg.compact.marker} ${JSON.stringify(payload)}`
}

// S1：`orca bot item list` 里任何“未完成、且不是 planned”的 item 都算进行中/等待中。
// needs_you = 等主人拍板 → 必须跳过（票面“等待中的结果”）；wait != null 也算。
export function itemsBusy(items) {
  if (!Array.isArray(items)) return false
  for (const it of items) {
    if (!it || typeof it !== 'object') continue
    if (it.closed === true) continue
    const status = String(it.status || '').toLowerCase()
    const waiting = it.wait !== null && it.wait !== undefined && !CLOSED_ITEM_STATUSES.includes(status)
    const notIdle = status !== '' && !BENIGN_ITEM_STATUSES.includes(status)
    if (waiting || notIdle) return true
  }
  return false
}

// S2：三个 chat id（= 各自的 orcaSessionId）里有 state=working/waiting 的
export function agentsBusy(agents, chatIds) {
  if (!Array.isArray(agents) || !Array.isArray(chatIds) || !chatIds.length) return false
  const wanted = new Set(chatIds.filter(Boolean).map((x) => String(x).toLowerCase()))
  for (const a of agents) {
    if (!a || typeof a !== 'object') continue
    if (!wanted.has(String(a.orcaSessionId || '').toLowerCase())) continue
    if (ACTIVE_AGENT_STATES.includes(String(a.state || '').toLowerCase())) return true
  }
  return false
}

// S3：有在跑的 worker（排除巡检自己，若它本身是 Orca worker）
export function workersBusy(workers, selfDispatchId = '') {
  if (!Array.isArray(workers)) return false
  for (const w of workers) {
    if (!w || typeof w !== 'object') continue
    if (String(w.outcome || '') !== 'in_progress') continue
    if (String(w.liveness || '') === 'exited') continue
    if (selfDispatchId && String(w.dispatchId || '') === selfDispatchId) continue
    return true
  }
  return false
}

// S4：中台入站还有未派发完的消息
export function hubPending(hubState) {
  if (!hubState || typeof hubState !== 'object') return false
  const n = Number(hubState.inbound && hubState.inbound.pendingDispatch)
  return Number.isFinite(n) && n > 0
}

// S5：中台刚重启（默认 10 分钟内不动手）
export function hubJustRestarted(hubState, now, minUptimeMs) {
  if (!hubState || typeof hubState !== 'object') return false
  const started = new Date(hubState.startedAt)
  if (Number.isNaN(started.getTime())) return false
  const uptime = now.getTime() - started.getTime()
  const limit = Number(minUptimeMs)
  if (!Number.isFinite(limit) || limit <= 0) return false
  // 时钟回拨 / startedAt 在未来（uptime < 0）也按「刚重启」处理：保守方向，别在可疑时刻动手。
  return uptime < limit
}

// 六条 + 暂停（S7）→ 整轮跳过。任一数据源不可读也跳过（fail-safe，绝不猜）。
export function evalGlobalSkips(input) {
  const reasons = []
  const notes = []
  const now = input.now || new Date()
  const items = input.items || { ok: false }
  const agents = input.agents || { ok: false }
  const workers = input.workers || { ok: false }
  const hubState = input.hubState || { ok: false }

  if (input.pauseExists) reasons.push('paused')                       // S7 全局暂停
  if (input.circuitOpen) reasons.push('circuit_open')                 // 熔断
  if (!input.chatsResolved) reasons.push('resolve_chats')             // 会话 id 解析不出来
  if (!items.ok) reasons.push('items_unreadable')                     // S1 数据源不可读
  else {
    if (itemsBusy(items.items)) reasons.push('items_busy')            // S1 有进行中的事项
    notes.push('item_status_unverified')                             // R1：枚举未验证，只记不阻断
  }
  if (!agents.ok) reasons.push('agents_unreadable')                   // S2 数据源不可读
  else if (agentsBusy(agents.agents, input.chatIds || [])) reasons.push('agent_busy') // S2 会话正在跑
  if (!workers.ok) reasons.push('workers_unreadable')                 // S3 数据源不可读
  else if (workersBusy(workers.workers, input.selfDispatchId || '')) reasons.push('worker_busy') // S3 有在跑的 worker
  if (!hubState.ok) reasons.push('hub_state_unreadable')              // S4/S5 数据源不可读
  else {
    if (hubPending(hubState.data)) reasons.push('hub_pending')        // S4 中台在忙
    if (hubJustRestarted(hubState.data, now, input.minUptimeMs == null ? 600000 : input.minUptimeMs)) reasons.push('hub_fresh') // S5 中台刚重启
  }
  return { skip: reasons.length > 0, reasons, notes }
}

// ---------------------------------------------------------------- 通知文案（纯函数）
export function buildSuccessText({ label, tokensBefore, tokensAfter, thresholdTokens, keepRecentTokens, estimated = false }) {
  const after = tokensAfter == null ? '未知' : `${estimated ? '约 ' : ''}${tokensAfter}${estimated ? '（下一轮复核）' : ''}`
  return [
    '【会话上下文巡检】已按「只压缩」方式处理完一轮。',
    `会话：${label}`,
    `阈值：${thresholdTokens} token；压缩后保留量以 pi settings 的 compaction.keepRecentTokens 为准（本机默认 ${keepRecentTokens}）`,
    `压缩前：${tokensBefore} token → 压缩后：${after} token`,
    '方式：pi compaction（同一会话内压缩，没有新开窗口、没有改任何配置、没有重启中台）',
    '旧对话记录仍在 MEMORY.md 与原会话里，可随时查。',
    '无需操作；如要确认，回「测试」。',
  ].join('\n')
}

export function buildFailureText({ label, stage, reason, tokensBefore }) {
  return [
    '【会话上下文巡检】压缩失败，已停手。',
    `会话：${label}`,
    `失败环节：${stage}${reason ? `（${reason}）` : ''}`,
    tokensBefore == null ? '' : `压缩前：${tokensBefore} token`,
    '已做的保护：没有改 hub.json、没有新建会话、没有重启中台；发送前已备份 MEMORY.md。',
    '需要人工看一眼会话与 pi 扩展后重跑。',
  ].filter(Boolean).join('\n')
}

// ---------------------------------------------------------------- 分支② 换新会话（纯函数）
// 只有在分支①连续 maxCompactFailures 次失败后才允许退到分支②（且 rotate.enabled 必须为 true）。
export function shouldRotate(cfg, consecutiveFails) {
  if (!cfg.rotate || cfg.rotate.enabled !== true) return false
  return nonNegativeInt(consecutiveFails, 0) >= cfg.rotate.maxCompactFailures
}

// 标题模板：{label} / {stamp}
export function fillTitle(format, label, now = new Date()) {
  return String(format || '').replace(/\{label\}/g, label).replace(/\{stamp\}/g, stampCompact(now))
}

// 每个会话只允许写这两个白名单键（设计报告 §4/§9.1）
export function hubKeysForChat(key) {
  if (key === 'inbox') return ['inbound.dispatch.chatId']
  if (key === 'mailbox') return ['gatewayChatId']
  return []
}

// 纯函数：在白名单内改 hub.json 副本（其他键一律不动，Home 不改 hub.json）
export function applyHubKeys(hub, key, newId) {
  const out = JSON.parse(JSON.stringify(hub && typeof hub === 'object' ? hub : {}))
  const keys = hubKeysForChat(key)
  if (!keys.length) return { ok: false, reason: 'no_hub_key', hub: out }
  for (const dotted of keys) {
    if (dotted === 'gatewayChatId') out.gatewayChatId = newId
    else {
      out.inbound = out.inbound && typeof out.inbound === 'object' ? out.inbound : {}
      out.inbound.dispatch = out.inbound.dispatch && typeof out.inbound.dispatch === 'object' ? out.inbound.dispatch : {}
      out.inbound.dispatch.chatId = newId
    }
  }
  return { ok: true, reason: '', hub: out, keys }
}

// 新建会话后的差集识别：返回 beforeIds 之外、未关闭、非 Home 的最新 chat id
// （`orchestration send --chat new --json` 是否回传新 id 未验证，所以不依赖它）
export function diffNewChatId(beforeIds, chats) {
  const before = new Set((beforeIds || []).map((x) => String(x).toLowerCase()))
  const fresh = (chats || []).filter((c) => c && typeof c.id === 'string'
    && !before.has(c.id.toLowerCase()) && c.closed !== true && c.home !== true)
  if (!fresh.length) return ''
  fresh.sort((a, b) => (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0))
  return fresh[0].id
}

// 新建 Home 后的识别：home:true 且 id != 旧 id
export function diffNewHomeId(oldId, chats) {
  const old = String(oldId || '').toLowerCase()
  const home = (chats || []).find((c) => c && c.home === true && c.closed !== true && String(c.id).toLowerCase() !== old)
  return home ? String(home.id) : ''
}

// 换新会话成功文案（设计报告 §5.2：方式/会话/阈值/旧记录可查/中台已恢复/请验收）
export function buildRotateSuccessText({ label, tokensBefore, thresholdTokens, newChatHash, hubPid }) {
  return [
    '【会话上下文巡检】压缩连续失败，已按配置退回「换新会话」。',
    `会话：${label}（新会话标识 ${newChatHash}）`,
    `阈值：${thresholdTokens} token（压缩前 ${tokensBefore == null ? '未知' : tokensBefore} token）`,
    '中台已重启并恢复入站（mode=live、consecutiveFailures=0）；旧会话未关闭，旧记录仍可查。',
    hubPid ? `中台进程：pid ${hubPid}` : '',
    '请回「测试」验收收/发信。',
  ].filter(Boolean).join('\n')
}

export function buildRotateFailureText({ label, stage, reason }) {
  return [
    '【会话上下文巡检】换新会话失败，已回滚并停手。',
    `会话：${label}`,
    `失败环节：${stage}${reason ? `（${reason}）` : ''}`,
    '已做的保护：hub.json 已恢复备份、两层守护 pause 已清理、未新建其他会话。',
    '需要人工介入。',
  ].join('\n')
}

// ---------------------------------------------------------------- 状态 / 锁 / 日志
export function emptyState() {
  return { version: 1, lastCheckAt: '', consecutiveFails: 0, circuitOpen: false, chats: {} }
}

export function normalizeState(raw) {
  const st = emptyState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return st
  if (typeof raw.lastCheckAt === 'string') st.lastCheckAt = raw.lastCheckAt
  st.consecutiveFails = nonNegativeInt(raw.consecutiveFails, 0)
  st.circuitOpen = raw.circuitOpen === true
  if (raw.chats && typeof raw.chats === 'object' && !Array.isArray(raw.chats)) {
    for (const key of CHAT_KEYS) {
      const one = raw.chats[key]
      if (!one || typeof one !== 'object') continue
      st.chats[key] = {
        lastActionAt: typeof one.lastActionAt === 'string' ? one.lastActionAt : '',
        lastAttemptAt: typeof one.lastAttemptAt === 'string' ? one.lastAttemptAt : '',
        lastMode: typeof one.lastMode === 'string' ? one.lastMode : '',
        lastOutcome: typeof one.lastOutcome === 'string' ? one.lastOutcome : '',
        tokensBefore: nonNegativeInt(one.tokensBefore, 0),
        tokensAfter: nonNegativeInt(one.tokensAfter, 0),
        usageVerified: one.usageVerified === true,
        pendingVerify: one.pendingVerify === true,
        pending: one.pending === true,
      }
    }
  }
  return st
}

// 落盘前再过一遍白名单：只有契约里的字段能进 state（不写 chat id、不写路径）
export function serializeState(state) {
  const out = {
    version: 1,
    lastCheckAt: safeStr(state.lastCheckAt, 40),
    consecutiveFails: nonNegativeInt(state.consecutiveFails, 0),
    circuitOpen: state.circuitOpen === true,
    chats: {},
  }
  for (const key of CHAT_KEYS) {
    const one = state.chats[key]
    if (!one) continue
    out.chats[key] = {
      lastActionAt: safeStr(one.lastActionAt, 40),
      lastAttemptAt: safeStr(one.lastAttemptAt, 40),
      lastMode: safeStr(one.lastMode, 20),
      lastOutcome: safeStr(one.lastOutcome, 40),
      tokensBefore: nonNegativeInt(one.tokensBefore, 0),
      tokensAfter: nonNegativeInt(one.tokensAfter, 0),
      usageVerified: one.usageVerified === true,
      pendingVerify: one.pendingVerify === true,
      pending: one.pending === true,
    }
  }
  return out
}

// Issue #4-r2：旧误报残留归位（只针对 "failed:*"，绝不碰真正的 success / pendingVerify）。
// 口径（自洽、可审计）：本轮实测 tokens 已低于阈值（chat.decision='ok'，没发起任何动作）的会话，
// 若 state 里还挂着 failed:* 的旧结论，就按「当前量已正常」归位：
//   lastOutcome='ok'、pendingVerify=false、usageVerified=false、
//   tokensBefore=当前实测 tokens、tokensAfter=0（= 未压缩；0 与既有 state 的「无值」语义一致）；
//   lastActionAt / lastAttemptAt 一律不动（S6「同日一次」与时间线保持原样）。
// 只写 chat key / chatHash / tokens，不写正文。
export function healStaleOutcomes({ state, chats, log }) {
  let healed = 0
  const entries = state && state.chats && typeof state.chats === 'object' ? state.chats : null
  if (!entries || !Array.isArray(chats)) return 0
  for (const chat of chats) {
    if (!chat || chat.decision !== 'ok') continue
    const tokens = Number(chat.tokens)
    if (!Number.isFinite(tokens) || tokens <= 0) continue
    const entry = entries[chat.key]
    if (!entry || typeof entry !== 'object') continue
    const prevOutcome = String(entry.lastOutcome || '')
    if (!prevOutcome.startsWith('failed:')) continue
    entry.lastOutcome = 'ok'
    entry.pendingVerify = false
    entry.usageVerified = false
    entry.tokensBefore = Math.trunc(tokens)
    entry.tokensAfter = 0
    healed++
    if (typeof log === 'function') {
      log('chat_state_healed', {
        chat: chat.key, chatHash: chat.chatHash || '',
        prevOutcome: safeStr(prevOutcome, 40), tokens: Math.trunc(tokens),
      })
    }
  }
  return healed
}

// 「本轮无任何失败动作」的结局：连续失败计数可以归零（不要被 busy/pause/not_due 之类无辜清零）。
const CLEAN_ROUND_OUTCOMES = new Set(['noop', 'compact_ok', 'rotate_ok'])

export function lockIsBusy(existing, pidAlive) {
  if (!existing || typeof existing !== 'object') return false
  const pid = Number(existing.pid)
  if (!Number.isFinite(pid) || pid <= 0) return false
  try { return pidAlive(pid) === true } catch { return false }
}

// 限频告警：同一 key 在 windowMs 内只发一次。窗口时间戳写在 <statePath>.<key>.alert 文件里
// （用文件内容而不是 mtime，跟注入的时钟一致、也可测）。
// 哨兵文件写不了（目录不可写）时仍然发 —— 宁可多一条也不静默。
export async function alertThrottled({ cfg, io, log, key, text, urgency, kind = 'patrol_health', windowMs = 3600_000 }) {
  const flag = `${cfg.statePath}.${safeStr(key, 24)}.alert`
  const nowMs = io.now().getTime()
  const lastMs = Date.parse(String(io.readFileText(flag) || '').trim())
  if (Number.isFinite(lastMs) && nowMs - lastMs >= 0 && nowMs - lastMs < windowMs) {
    log('alert_throttled', { key, windowMs })
    return { ok: true, throttled: true }
  }
  io.writeFileAtomic(flag, `${iso(io.now())}\n`)
  return notifyOwner({ cfg, io, log, text, urgency, kind })
}

export function rotateLogIfNeeded({ cfg, io, maxBytes = LOG_ROTATE_BYTES }) {
  const size = io.fileSize(cfg.logPath)
  if (!size || size <= maxBytes) return false
  try { io.removeFile(`${cfg.logPath}.1`) } catch { /* ignore */ }
  try { io.renameFile(cfg.logPath, `${cfg.logPath}.1`) } catch { return false }
  return true
}

// ---------------------------------------------------------------- 外部 IO（可注入）
// 所有副作用都从这里出去：测试可整体替换 run / resolveUsage / sleep / now / notify。
// readJson 的约定：文件不存在或读到空 → null；文件存在但 JSON 坏了 → 'PARSE_ERROR'（便于区分）。
export function createSystemIo(env = process.env) {
  const io = {
    env,
    now: () => new Date(),
    exists: (file) => {
      try { return fs.existsSync(file) } catch { return false }
    },
    fileSize: (file) => {
      try { return fs.statSync(file).size } catch { return 0 }
    },
    readFileText: (file) => {
      try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch { return null }
    },
    readJson: (file) => {
      const text = io.readFileText(file)
      if (text == null || !text.trim()) return null
      try { return JSON.parse(text) } catch { return 'PARSE_ERROR' }
    },
    ensureDir: (dir) => {
      try { fs.mkdirSync(dir, { recursive: true }); return true } catch { return false }
    },
    writeFileAtomic: (file, text) => {
      const tmp = `${file}.tmp-${process.pid}`
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(tmp, text, 'utf8')
        fs.renameSync(tmp, file)
        return true
      } catch {
        try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
        return false
      }
    },
    appendJsonl: (file, obj) => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8')
        return true
      } catch { return false }
    },
    copyFile: (src, dst) => {
      try { fs.copyFileSync(src, dst); return true } catch { return false }
    },
    removeFile: (file) => {
      try { fs.rmSync(file, { force: true }); return true } catch { return false }
    },
    renameFile: (a, b) => {
      try { fs.renameSync(a, b); return true } catch { return false }
    },
    sha256: (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex'),
    pidAlive: (pid) => {
      try { process.kill(pid, 0); return true } catch (e) { return !!e && e.code === 'EPERM' }
    },
    killPid: (pid) => {
      try { process.kill(pid); return true } catch { return false }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    // 子进程：argv 数组直传（不经 shell），永不抛
    run: (argv, opts = {}) => new Promise((resolve) => {
      const timeoutMs = opts.timeoutMs || 60000
      let child
      let done = false
      const finish = (r) => { if (!done) { done = true; resolve(r) } }
      const timer = setTimeout(() => {
        try { if (child) child.kill() } catch { /* ignore */ }
        finish({ ok: false, code: null, stdout: '', stderr: '', error: 'timeout' })
      }, timeoutMs)
      try {
        // orcaBin 也可以是一个 .mjs/.js 包装器（自测 / 特殊部署）：用当前 node 执行它。
        // 其它情况一律按原样 spawn（生产就是 orca 可执行文件）。
        const bin = String(argv[0] || '')
        const asScript = /\.(mjs|cjs|js)$/i.test(bin)
        child = spawn(
          asScript ? process.execPath : bin,
          asScript ? [bin, ...argv.slice(1)] : argv.slice(1),
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
        )
      } catch (e) {
        clearTimeout(timer)
        return finish({ ok: false, code: null, stdout: '', stderr: '', error: shortErr(e) })
      }
      let out = ''
      let err = ''
      child.stdout.on('data', (b) => { if (out.length < 4 * 1024 * 1024) out += String(b) })
      child.stderr.on('data', (b) => { if (err.length < 64 * 1024) err += String(b) })
      child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, code: null, stdout: out, stderr: err, error: shortErr(e) }) })
      child.on('close', (code) => {
        clearTimeout(timer)
        finish({ ok: code === 0, code, stdout: out.replace(/^\uFEFF/, ''), stderr: err, error: '' })
      })
    }),
    // 只读打开 Orca 会话库 → pi session jsonl → 最后一条 assistant usage
    resolveUsage: (cfg, sessionId) => {
      let db = null
      try {
        db = new DatabaseSync(cfg.orcaDbPath, { readOnly: true })
        const row = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(sessionId)
        if (!row || !row.record_json) return { ok: false, reason: 'record_not_found' }
        const rec = JSON.parse(String(row.record_json))
        const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain : []
        const handle = (chain.length ? chain[chain.length - 1] : {}).handle || {}
        const nativeId = handle.nativeId
        if (typeof nativeId !== 'string' || !nativeId || handle.agent !== 'pi' || !/\.jsonl$/i.test(nativeId)) {
          // 典型：新建的 Home 会话还没有 pi 会话文件（R8：拿不到用量 → 跳过该会话）
          return { ok: false, reason: 'native_id_untrusted' }
        }
        let size = 0
        try { size = fs.statSync(nativeId).size } catch { return { ok: false, reason: 'session_unreadable' } }
        if (size > MAX_SESSION_JSONL_BYTES) return { ok: false, reason: 'session_too_large', bytes: size }
        let text
        try { text = fs.readFileSync(nativeId, 'utf8') } catch { return { ok: false, reason: 'session_unreadable' } }
        const parsed = parseSessionJsonl(text)
        const meta = {
          messages: parsed.messages, lines: parsed.lines, compactions: parsed.compactions, lastCompaction: parsed.lastCompaction,
          lastAssistantUsageLine: parsed.lastAssistantUsageLine, lastCompactionLine: parsed.lastCompactionLine,
        }
        // 压缩后还没有新的 assistant usage：当前用量未知（旧 usage 已不代表当前上下文）→ 不测、不压。
        if (parsed.usageStaleAfterCompaction) return { ok: false, reason: 'stale_after_compaction', stale: true, ...meta }
        if (!parsed.hasUsage) return { ok: false, reason: 'usage_unknown', ...meta }
        return { ok: true, tokens: parsed.tokens, fileHash: hash8(nativeId), ...meta }
      } catch (e) {
        return { ok: false, reason: 'db_error', err: shortErr(e) }
      } finally {
        try { if (db) db.close() } catch { /* ignore */ }
      }
    },
    // PowerShell 发信请求器（唯一合法的通知入口：禁止直调 wechat-send.ps1 / 写 outbox）
    notify: async (cfg, text, why, urgency) => {
      const argv = [
        process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', cfg.wechatAskPath,
        '-Text', sanitizeArg(text), '-Why', sanitizeArg(why),
      ]
      if (urgency === 'high') argv.push('-Urgency', 'high')
      const r = await io.run(argv, { timeoutMs: 30000 })
      return { ok: r.ok, code: r.code, error: r.error || (r.ok ? '' : `exit_${r.code}`) }
    },
  }
  return io
}

// ---------------------------------------------------------------- orca CLI 信封
export function parseJsonOutput(stdout) {
  const text = String(stdout || '').trim()
  if (!text) return null
  try { return JSON.parse(text) } catch { /* 可能带前后日志行 */ }
  const lines = text.split('\n').filter((l) => l.trim().startsWith('{'))
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]) } catch { /* continue */ }
  }
  return null
}

// 统一信封：{id, ok:true, result} / {id, ok:false, error:{code,message}}
export function unwrap(envelope) {
  if (!envelope || typeof envelope !== 'object') return { ok: false, data: null, error: 'no_output' }
  if (envelope.ok === false) return { ok: false, data: null, error: safeStr(envelope.error && envelope.error.message, 120) }
  return { ok: true, data: envelope.result === undefined ? envelope : envelope.result }
}

// 从 agent send 的回执里尽力找 requestId（供 agent wait 用；找不到就只靠文件变化校验）
export function findRequestId(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return ''
  for (const k of ['requestId', 'request_id']) {
    if (typeof obj[k] === 'string' && obj[k]) return obj[k]
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const hit = findRequestId(v, depth + 1)
      if (hit) return hit
    }
  }
  return ''
}

// ---------------------------------------------------------------- 会话 id 解析
// 收信箱/发信箱读 hub.json（唯一事实源）；Home 每轮现查 `home:true`（绝不落配置、绝不猜）。
// 纯函数：hub / botChats 由调用方只读取回，便于测试。
export function resolveChats({ cfg, hub, botChats }) {
  const ids = { inbox: null, mailbox: null, home: null }
  if (!hub || typeof hub !== 'object' || hub === 'PARSE_ERROR') {
    return { ok: false, reason: 'hub_json_unreadable', ids, botName: '' }
  }
  const dispatch = hub.inbound && hub.inbound.dispatch ? hub.inbound.dispatch : {}
  if (isGuid(dispatch.chatId)) ids.inbox = dispatch.chatId
  if (isGuid(hub.gatewayChatId)) ids.mailbox = hub.gatewayChatId
  const botName = String(dispatch.botName || cfg.botName || '')
  if (!botName) return { ok: false, reason: 'bot_name_missing', ids, botName }
  if (!botChats || !botChats.ok) return { ok: false, reason: (botChats && botChats.reason) || 'bot_chats_unreadable', ids, botName }
  const homeChat = (botChats.chats || []).find((c) => c && c.home === true && c.closed !== true)
  if (homeChat && isGuid(homeChat.id)) ids.home = homeChat.id
  return { ok: true, reason: '', ids, botName }
}

// ---------------------------------------------------------------- 引擎
async function orcaJson(io, argv) {
  const r = await Promise.resolve(io.run(argv, { timeoutMs: 30000 }))
  if (r && r.ok === false) return { ok: false, reason: 'command_failed' }
  const env = unwrap(parseJsonOutput(r && r.stdout))
  if (!env.ok) return { ok: false, reason: 'invalid_output' }
  return { ok: true, data: env.data }
}

function listOf(res, key) {
  if (!res || !res.ok) return { ok: false }
  const v = res.data && res.data[key]
  return Array.isArray(v) ? { ok: true, [key]: v } : { ok: false }
}

// 一轮巡检。ctx = { cfg, io, mode, only, thresholdOverride, selfDispatchId }
export async function runRound(ctx) {
  const { cfg, io } = ctx
  const mode = ctx.mode || 'once'
  const readOnly = mode === 'dry_run' || mode === 'check_only'
  const only = ctx.only && CHAT_KEYS.includes(ctx.only) ? ctx.only : ''
  const thresholdOverride = Number.isInteger(ctx.thresholdOverride) && ctx.thresholdOverride > 0 ? ctx.thresholdOverride : 0
  const threshold = thresholdOverride || cfg.thresholdTokens
  const now0 = io.now()

  const result = {
    at: iso(now0),
    mode,
    outcome: 'noop',
    reasons: [],
    notes: [],
    chats: [],
    actions: [],
    logs: [],
    thresholdTokens: threshold,
    readOnly,
  }

  const note = (n) => { if (n && !result.notes.includes(n)) result.notes.push(n) }
  const log = (event, fields = {}) => {
    const rec = { at: iso(io.now()), event, ...sanitizeFields(fields) }
    result.logs.push(rec)
    if (!readOnly) {
      try { rotateLogIfNeeded({ cfg, io }) } catch { /* ignore */ }
      io.appendJsonl(cfg.logPath, rec)
    }
    return rec
  }

  // ---- 状态（损坏 = 保守：本轮先跳过，等人看）
  const stateRaw = io.readJson(cfg.statePath)
  if (stateRaw === 'PARSE_ERROR') {
    // state 损坏 ⇒ S6/熔断/连续失败全部失效，必须让人知道（每日限一次），别静默停摆
    log('state_error', { reason: 'unreadable' })
    result.outcome = 'skipped'
    result.reasons.push('state_corrupt')
    if (!readOnly) {
      await alertThrottled({
        cfg, io, log, key: 'state-corrupt', windowMs: 24 * 3600 * 1000,
        text: `【会话上下文巡检】状态文件损坏，本轮及之后都只会跳过。\n文件：${path.basename(cfg.statePath)}\n处置：删除该文件后巡检会重新开始（审计日志保留）。`,
        urgency: cfg.notify.alertUrgency,
      })
    }
    return result
  }
  const state = normalizeState(stateRaw)

  const finishRound = async (outcome) => {
    result.outcome = outcome
    if (!readOnly) {
      // Issue #4-r2：① 本轮没有任何失败动作（noop / 全部 ok / 动作全成功）→ 连续失败计数归零，
      // 免得陈旧的 streak 让下一次真失败直接凑到熔断阈值；busy/pause/not_due 这类「没测」的轮次不清零。
      if (CLEAN_ROUND_OUTCOMES.has(outcome)) state.consecutiveFails = 0
      // ② 本轮 decision=ok（低于阈值、没动它）的会话：清掉上次误报留下的 failed:* 痕迹。
      // 与是否 clean 无关：这里只是把「实测已正常」如实落盘；真正的 success/pendingVerify 不碰。
      healStaleOutcomes({ state, chats: result.chats, log })
      state.lastCheckAt = iso(io.now())
      state.circuitOpen = cfg.limits.maxConsecutiveFails > 0 && io.exists(cfg.circuitPath)
      const written = io.writeFileAtomic(cfg.statePath, JSON.stringify(serializeState(state), null, 2) + '\n')
      if (!written) {
        // 写不进去 ⇒ lastCheckAt/S6/熔断都不会落盘，supervisor 每 180s 拉起就会重复压缩。
        // 必须让人知道，并以非 0 退出让 supervisor 日志能看到。
        log('state_write_failed', { outcome })
        result.outcome = 'state_write_failed'
        result.reasons.push('state_write_failed')
        result.stateWriteFailed = true
        await alertThrottled({
          cfg, io, log, key: 'state-write', windowMs: 3600_000,
          text: `【会话上下文巡检】状态文件写入失败，本轮的防重/熔断记录没有落盘。\n文件：${path.basename(cfg.statePath)}\n处置：检查部署目录权限/磁盘；在修好前请暂停巡检（建 session-patrol.pause）。`,
          urgency: cfg.notify.alertUrgency,
        })
      }
    }
    return result
  }

  // ---- 到期判定（--due：单次执行，到期才跑）
  if (mode === 'due' && !isDue(state.lastCheckAt, cfg.intervalHours, now0)) {
    result.outcome = 'not_due'
    result.nextDueAt = nextDueAt(state.lastCheckAt, cfg.intervalHours)
    return result
  }

  // ---- 全局开关（dry-run 不短路，好让 --dry-run 仍能打印用量）
  const pauseExists = io.exists(cfg.pauseFile)
  const circuitOpen = io.exists(cfg.circuitPath)
  const earlyReasons = []
  if (!cfg.enabled) earlyReasons.push('disabled')
  if (pauseExists) earlyReasons.push('paused')
  if (circuitOpen) earlyReasons.push('circuit_open')
  if (earlyReasons.length && mode !== 'dry_run') {
    result.reasons = earlyReasons
    log('round_skipped', { reasons: earlyReasons.join(','), mode })
    return await finishRound(mode === 'check_only' ? 'skip' : 'skipped')
  }

  // ---- 数据源（全部只读）
  const hub = io.readJson(cfg.hubJsonPath)
  const hubObj = hub && typeof hub === 'object' && hub !== 'PARSE_ERROR' ? hub : null
  const botName = (hubObj && hubObj.inbound && hubObj.inbound.dispatch && hubObj.inbound.dispatch.botName) || cfg.botName || ''

  let botChats = { ok: false, reason: 'bot_name_missing' }
  if (botName) {
    const r = await Promise.resolve(io.run([cfg.orcaBin, 'bot', 'chats', '--bot', botName, '--json'], { timeoutMs: 30000 }))
    const env = unwrap(parseJsonOutput(r && r.stdout))
    botChats = r && r.ok !== false && env.ok
      ? { ok: true, chats: Array.isArray(env.data && env.data.chats) ? env.data.chats : [] }
      : { ok: false, reason: 'bot_chats_unreadable' }
  }
  const resolved = resolveChats({ cfg, hub: hubObj, botChats })
  const ids = resolved.ids

  const items = botName
    ? listOf(await orcaJson(io, [cfg.orcaBin, 'bot', 'item', 'list', '--bot', botName, '--json']), 'items')
    : { ok: false }
  const agents = listOf(await orcaJson(io, [cfg.orcaBin, 'agent', 'list', '--json']), 'agents')
  const workers = listOf(await orcaJson(io, [cfg.orcaBin, 'orchestration', 'worker-list', '--json']), 'workers')

  const hubStateRaw = io.readJson(cfg.hubStatePath)
  const hubState = hubStateRaw && typeof hubStateRaw === 'object' && hubStateRaw !== 'PARSE_ERROR'
    ? { ok: true, data: hubStateRaw }
    : { ok: false }

  // ---- 量 token（先量再判：--dry-run 要能看到数字与判定）
  for (const key of CHAT_KEYS.filter((k) => !only || k === only)) {
    const chatThreshold = effectiveThreshold(cfg, key, thresholdOverride)
    const chat = {
      key,
      label: cfg.chats[key].label,
      enabled: cfg.chats[key].enabled,
      thresholdTokens: chatThreshold,
      resolved: !!ids[key],
      realId: ids[key] || '',
      chatHash: ids[key] ? hash8(ids[key]) : '',
      tokens: null,
      messages: 0,
      lines: 0,
      decision: 'skip',
      reason: '',
      realTokensAfter: null,
    }
    if (!chat.enabled) { chat.reason = 'chat_disabled'; result.chats.push(chat); continue }
    if (!chat.resolved) {
      chat.reason = key === 'home' ? 'home_not_found' : 'chat_unresolved'
      log('chat_unresolved', { chat: key, reason: chat.reason })
      result.chats.push(chat)
      continue
    }
    const usage = await Promise.resolve(io.resolveUsage(cfg, chat.realId))
    if (!usage || !usage.ok) {
      chat.reason = `usage_${(usage && usage.reason) || 'unknown'}`
      // decision 保持 skip：不压、不 failThen、不动 consecutiveFails、不发 failure 通知。
      if (usage && usage.stale === true) {
        chat.usageStale = true
        log('usage_stale_after_compaction', {
          chat: key, chatHash: chat.chatHash, reason: chat.reason,
          lastAssistantUsageLine: usage.lastAssistantUsageLine || 0,
          lastCompactionLine: usage.lastCompactionLine || 0,
          compactions: usage.compactions || 0, lines: usage.lines || 0,
        })
      }
      log('usage_unavailable', { chat: key, chatHash: chat.chatHash, reason: chat.reason })
      result.chats.push(chat)
      continue
    }
    chat.tokens = usage.tokens
    chat.messages = usage.messages || 0
    chat.lines = usage.lines || 0
    chat.decision = overThreshold(usage.tokens, chat.thresholdTokens) ? 'compact' : 'ok'

    // 契约修订（WP-B）：上一轮「compression 成功但当时拿不到 tokensAfter」的会话，
    // 本轮按 jsonl 最后一条 assistant usage 复量；已回落则回填 usageVerified=true 的审计日志。
    const prev = state.chats[key]
    // Issue #4：用量 stale / 为 null 时不做回落复核，也不动 pendingVerify。
    if (prev && prev.pendingVerify === true && prev.lastOutcome === 'success'
      && usage.tokens !== null && usage.tokens !== undefined && usage.stale !== true) {
      const before = Number(prev.tokensBefore) || 0
      if (verifyUsageDrop({ tokensBefore: before, tokensAfter: usage.tokens, thresholdTokens: chat.thresholdTokens, verifyRatio: cfg.compact.verifyRatio })) {
        prev.pendingVerify = false
        prev.usageVerified = true
        prev.tokensAfter = usage.tokens
        log('verify_backfilled', { chat: key, chatHash: chat.chatHash, tokensBefore: before, tokensAfter: usage.tokens })
      }
    }
    result.chats.push(chat)
  }

  // ---- 六条 + 暂停（+ 数据源不可读）
  const globalSkips = evalGlobalSkips({
    now: now0,
    pauseExists,
    circuitOpen,
    chatsResolved: resolved.ok,
    chatIds: CHAT_KEYS.map((k) => ids[k]).filter(Boolean),
    items,
    agents,
    workers,
    hubState,
    minUptimeMs: cfg.limits.minUptimeMs,
    selfDispatchId: ctx.selfDispatchId || io.env.ORCA_DISPATCH_ID || '',
  })
  for (const n of globalSkips.notes) note(n)
  result.skipReasons = globalSkips.reasons.slice()

  // ---- check-only：超阈值且无跳过条件 → exit 0（零副作用）
  if (mode === 'check_only') {
    const candidate = !globalSkips.skip && result.chats.some((c) => c.decision === 'compact')
    result.outcome = candidate ? 'ok' : 'skip'
    result.reasons = globalSkips.skip ? globalSkips.reasons.slice() : ['under_threshold']
    return result
  }

  if (!cfg.enabled) return await finishRound('disabled')
  if (globalSkips.skip) {
    result.reasons = globalSkips.reasons.slice()
    log('round_skipped', { reasons: globalSkips.reasons.join(','), mode })
    return await finishRound('skipped')
  }

  // ---- S6：每会话当天只动一次（per-chat）
  const candidates = []
  for (const chat of result.chats) {
    if (chat.decision !== 'compact') continue
    const last = state.chats[chat.key]
    if (isSameLocalDay(last && last.lastActionAt, io.now())) {
      chat.decision = 'skip'
      chat.reason = 'same_day_processed'
      log('chat_skipped', { chat: chat.key, chatHash: chat.chatHash, reason: 'same_day_processed' })
      continue
    }
    candidates.push(chat)
  }

  if (mode === 'dry_run') {
    result.outcome = candidates.length ? 'compact_candidate' : 'noop'
    return result
  }
  if (!candidates.length) {
    log('round_noop', { mode, threshold })
    return await finishRound('noop')
  }

  // ---- 单实例锁
  const lock = acquireLock({ cfg, io })
  if (!lock.ok) {
    result.outcome = 'locked'
    result.reasons.push(lock.reason)
    log('lock_busy', { reason: lock.reason })
    return result
  }
  try {
    // ---- 单轮动作预算（默认 1 个会话）
    const budget = cfg.limits.maxActionsPerRun
    for (const chat of candidates.slice(budget)) {
      chat.decision = 'skip'
      chat.reason = 'pending_next_run'
      const pendingEntry = state.chats[chat.key] || (state.chats[chat.key] = {})
      pendingEntry.pending = true
      log('chat_pending', { chat: chat.key, chatHash: chat.chatHash, reason: 'max_actions_per_run' })
    }
    result.pending = candidates.slice(budget).map((c) => c.key)

    let anySuccess = false
    let failed = false
    for (const chat of candidates.slice(0, budget)) {
      if (failed) break
      const action = await compactOne({ cfg, io, chat, state, result, log, threshold: chat.thresholdTokens, runId: makeRunId(io.now()) })
      if (action.ok) { anySuccess = true; chat.decision = 'compact_done' } else { failed = true; chat.decision = 'compact_failed' }
    }
    const rotated = result.actions.some((a) => a.ok && a.mode === 'rotate')
    const outcome = failed ? 'compact_failed' : (rotated ? 'rotate_ok' : (anySuccess ? 'compact_ok' : 'noop'))
    return await finishRound(outcome)
  } finally {
    releaseLock({ cfg, io })
  }
}

export function acquireLock({ cfg, io }) {
  const existing = io.readJson(cfg.lockPath)
  const ownPid = existing && existing !== 'PARSE_ERROR' && Number(existing.pid) === process.pid
  if (!ownPid && existing && existing !== 'PARSE_ERROR' && lockIsBusy(existing, io.pidAlive)) {
    return { ok: false, reason: 'held_by_other_process' }
  }
  const ok = io.writeFileAtomic(cfg.lockPath, JSON.stringify({ pid: process.pid, at: iso(io.now()) }) + '\n')
  return ok ? { ok: true } : { ok: false, reason: 'lock_write_failed' }
}

export function releaseLock({ cfg, io }) {
  const existing = io.readJson(cfg.lockPath)
  if (existing && existing !== 'PARSE_ERROR' && Number(existing.pid) !== process.pid) return false
  return io.removeFile(cfg.lockPath)
}

// ---------------------------------------------------------------- 分支② 剧本（设计报告 §4）
// 只在 rotate.enabled=true 且分支①连续失败 N 次后进入；任一步失败 → rollback + high 告警。
export function buildRotateIntro({ label, sourceSessionId, memoryFileName, oldChatHash }) {
  return [
    '【系统维护 · 会话上下文轮换】',
    `本会话是「${label}」的新会话，由 Issue #4 巡检（压缩优先、换新会话仅作退路）按配置新建。`,
    `来源工作区会话：orca_session_id:${sourceSessionId || '(env not set)'}`,
    `旧会话（${oldChatHash}）未关闭，旧记录仍可查；长期要点已写入 ${memoryFileName || 'MEMORY.md'}。`,
    '此消息只建通道，无需动作；不要发送微信、不要调用其他 bot。',
  ].join('\n')
}

async function botChatsList(io, cfg, botName) {
  const r = await Promise.resolve(io.run([cfg.orcaBin, 'bot', 'chats', '--bot', botName, '--json'], { timeoutMs: 30000 }))
  const env = unwrap(parseJsonOutput(r && r.stdout))
  if (!r || r.ok === false || !env.ok) return { ok: false, chats: [] }
  return { ok: true, chats: Array.isArray(env.data && env.data.chats) ? env.data.chats : [] }
}

async function pollFor(fn, timeoutMs, io, stepMs = 1000) {
  let waited = 0
  for (;;) {
    const v = await fn()
    if (v) return v
    if (waited + stepMs > timeoutMs) return ''
    await Promise.resolve(io.sleep(stepMs))
    waited += stepMs
  }
}

// status 三判据（§4 第 9 步）：pid/startedAt 变新 + inbound.mode=live + consecutiveFailures=0
async function waitHubReady({ cfg, io, oldPid, log }) {
  let waited = 0
  const step = cfg.rotate.statusPollMs
  for (;;) {
    const st = io.readJson(cfg.hubStatePath)
    if (st && typeof st === 'object' && st !== 'PARSE_ERROR') {
      const pid = Number(st.pid) || 0
      const inbound = st.inbound || {}
      if (pid > 0 && pid !== oldPid && inbound.mode === 'live' && Number(inbound.consecutiveFailures || 0) === 0) {
        log('rotate_hub_ready', { pid })
        return { ok: true, pid }
      }
    }
    if (waited + step > cfg.rotate.hubStartWaitMs) return { ok: false, reason: 'hub_not_ready' }
    await Promise.resolve(io.sleep(step))
    waited += step
  }
}

async function rollbackRotate({ cfg, io, log, chat, ref }) {
  try {
    // hub.json 只在白名单两键被改过，且动前一定做了备份 → 直接还原备份
    if (ref.backupPath && hubKeysForChat(chat.key).length && io.exists(ref.backupPath)) {
      if (io.copyFile(ref.backupPath, cfg.hubJsonPath)) log('rotate_rolled_back_hub_json', { backup: path.basename(ref.backupPath) })
      else log('rotate_rollback_failed', { step: 'hub_json' })
    }
    // 恢复守护（先删 watchdog 再删 supervisor）
    io.removeFile(cfg.rotate.watchdogPausePath)
    io.removeFile(cfg.rotate.supervisorPausePath)
    // 中台被我停了又没起来 → 尽力用（已还原的）配置拉起；watchdog 30s 内也会兜底
    if (ref.hubStopped && !ref.hubStarted) {
      const hub = io.readJson(cfg.hubJsonPath)
      const worktree = hub && typeof hub === 'object' && typeof hub.orcaWorktree === 'string' && hub.orcaWorktree ? hub.orcaWorktree : ''
      if (worktree) {
        await Promise.resolve(io.run([cfg.orcaBin, 'terminal', 'create', '--worktree', worktree, '--title', '微信中台', '--command', cfg.rotate.startCommand, '--keep-open', '--json'], { timeoutMs: 60000 }))
        log('rotate_rollback_hub_started', {})
      } else {
        log('rotate_rollback_hub_skipped', { reason: 'worktree_missing' })
      }
    }
  } catch (e) {
    log('rotate_rollback_error', { err: shortErr(e) })
  }
}

async function rotateOne({ cfg, io, chat, state, result, log, threshold }) {
  const entry = state.chats[chat.key] || (state.chats[chat.key] = {})
  entry.lastMode = 'rotate'
  entry.lastAttemptAt = iso(io.now()) // F2：只有成功后写 lastActionAt
  const tokensBefore = chat.tokens
  const needsHub = chat.key !== 'home' // Home 只建会话，不动中台
  const ref = { backupPath: '', hubStopped: false, hubStarted: false }

  const fail = async (stage, reason, extra = {}) => {
    entry.lastOutcome = `rotate_failed:${stage}`
    log('rotate_failed', { chat: chat.key, chatHash: chat.chatHash, stage, reason, ...extra })
    await rollbackRotate({ cfg, io, log, chat, ref })
    await notifyOwner({
      cfg, io, log,
      text: buildRotateFailureText({ label: chat.label, stage, reason }),
      urgency: cfg.notify.alertUrgency,
      kind: 'rotate_failure',
    })
    result.actions.push({ chat: chat.key, ok: false, mode: 'rotate', stage, reason })
    return { ok: false, mode: 'rotate', stage, reason }
  }

  // ① preflight
  const hub = io.readJson(cfg.hubJsonPath)
  if (!hub || typeof hub !== 'object' || hub === 'PARSE_ERROR') return fail('preflight', 'hub_json_unreadable')
  const botName = String((hub.inbound && hub.inbound.dispatch && hub.inbound.dispatch.botName) || cfg.botName || '')
  if (!botName) return fail('preflight', 'bot_name_missing')
  const worktree = typeof hub.orcaWorktree === 'string' ? hub.orcaWorktree : ''
  const terminalTitle = typeof hub.orcaTerminalTitle === 'string' && hub.orcaTerminalTitle ? hub.orcaTerminalTitle : '微信中台'
  if (needsHub && !worktree) return fail('preflight', 'worktree_missing')

  // ② 备份 hub.json（沿用 hub.json.bak-yyyyMMdd-HHmmss 惯例）
  if (needsHub) {
    const backupName = cfg.rotate.backupFormat.replace('yyyyMMdd-HHmmss', stampCompact(io.now()))
    ref.backupPath = path.join(path.dirname(cfg.hubJsonPath), backupName)
    if (!io.copyFile(cfg.hubJsonPath, ref.backupPath)) return fail('backup', 'backup_failed')
    log('rotate_backup', { chat: chat.key, backup: path.basename(ref.backupPath) })
  }

  // ③ 建新 chat（不依赖 --json 回传 id：用前后差集轮询找）
  const before = await botChatsList(io, cfg, botName)
  if (!before.ok) return fail('new_chat', 'bot_chats_unreadable')
  const title = fillTitle(cfg.rotate.newChatTitle, chat.label, io.now())
  let newId = ''
  if (chat.key === 'home') {
    const r = await Promise.resolve(io.run([cfg.orcaBin, 'bot', 'new-chat', '--bot', botName, '--json'], { timeoutMs: 30000 }))
    if (!r || r.ok === false) return fail('new_chat', 'new_chat_failed')
    newId = await pollFor(async () => {
      const l = await botChatsList(io, cfg, botName)
      return l.ok ? diffNewHomeId(chat.realId, l.chats) : ''
    }, cfg.rotate.chatsPollTimeoutMs, io)
  } else {
    const introPath = path.join(os.tmpdir(), `patrol-rotate-${hash8(chat.key)}-${Date.now()}.md`)
    const intro = buildRotateIntro({
      label: chat.label,
      sourceSessionId: io.env.ORCA_AGENT_SESSION_ID || '',
      memoryFileName: cfg.memoryFile ? path.basename(cfg.memoryFile) : 'MEMORY.md',
      oldChatHash: chat.chatHash,
    })
    if (!io.writeFileAtomic(introPath, intro + '\n')) return fail('new_chat', 'intro_write_failed')
    const sendRun = await Promise.resolve(io.run([
      cfg.orcaBin, 'orchestration', 'send', '--to', `bot:${botName}`, '--type', 'question',
      '--chat', 'new', '--subject', title, '--body-file', introPath, '--json',
    ], { timeoutMs: 60000 }))
    io.removeFile(introPath)
    const sendEnv = unwrap(parseJsonOutput(sendRun && sendRun.stdout))
    if (!sendRun || sendRun.ok === false || !sendEnv.ok) return fail('new_chat', 'send_failed')
    newId = await pollFor(async () => {
      const l = await botChatsList(io, cfg, botName)
      return l.ok ? diffNewChatId(before.chats.map((c) => c && c.id), l.chats) : ''
    }, cfg.rotate.chatsPollTimeoutMs, io)
  }
  if (!newId) return fail('new_chat', 'new_chat_id_not_found')
  if (newId.toLowerCase() === String(chat.realId || '').toLowerCase()) return fail('new_chat', 'new_chat_id_unchanged')
  log('rotate_new_chat', { chat: chat.key, newChatHash: hash8(newId) })

  // ④ 只写 hub.json 白名单键（inbox → inbound.dispatch.chatId；mailbox → gatewayChatId）
  if (needsHub) {
    const applied = applyHubKeys(hub, chat.key, newId)
    if (!applied.ok) return fail('hub_write', applied.reason)
    if (!io.writeFileAtomic(cfg.hubJsonPath, JSON.stringify(applied.hub, null, 2) + '\n')) return fail('hub_write', 'write_failed')
    const check = io.readJson(cfg.hubJsonPath)
    const okKey = chat.key === 'inbox'
      ? !!(check && check.inbound && check.inbound.dispatch && check.inbound.dispatch.chatId === newId)
      : !!(check && check.gatewayChatId === newId)
    if (!okKey) return fail('hub_write', 'verify_failed')
    log('rotate_hub_json_updated', { chat: chat.key, keys: applied.keys.join(',') })
  }

  // ⑤ 暂停两层守护 → 停中台 → 直接拉起 → 验收 live → 恢复守护（仅收/发信箱）
  if (needsHub) {
    // 两层 pause 必须都真写进去：写不进去就停在这里（此时中台还在跑，什么都没破坏）
    const pausedSupervisor = io.writeFileAtomic(cfg.rotate.supervisorPausePath, `session-patrol rotate ${iso(io.now())}\n`)
    const pausedWatchdog = io.writeFileAtomic(cfg.rotate.watchdogPausePath, `session-patrol rotate ${iso(io.now())}\n`)
    if (!pausedSupervisor || !pausedWatchdog) {
      io.removeFile(cfg.rotate.watchdogPausePath)
      io.removeFile(cfg.rotate.supervisorPausePath)
      return fail('pause', 'pause_write_failed', { supervisor: pausedSupervisor, watchdog: pausedWatchdog })
    }
    const prevState = io.readJson(cfg.hubStatePath)
    const oldPid = Number(prevState && prevState.pid) || 0
    const handle = prevState && typeof prevState.handle === 'string' ? prevState.handle : ''
    if (handle) {
      const closeRun = await Promise.resolve(io.run([cfg.orcaBin, 'terminal', 'close', '--terminal', handle, '--json'], { timeoutMs: 30000 }))
      if (!closeRun || closeRun.ok === false) log('rotate_terminal_close_failed', { reason: (closeRun && closeRun.error) || 'nonzero' })
    }
    if (oldPid) io.killPid(oldPid)
    ref.hubStopped = true
    log('rotate_hub_stopped', { oldPid })
    const startRun = await Promise.resolve(io.run([
      cfg.orcaBin, 'terminal', 'create', '--worktree', worktree, '--title', terminalTitle,
      '--command', cfg.rotate.startCommand, '--keep-open', '--json',
    ], { timeoutMs: 60000 }))
    if (!startRun || startRun.ok === false) return fail('hub_start', 'terminal_create_failed')
    ref.hubStarted = true
    const ready = await waitHubReady({ cfg, io, oldPid, log })
    if (!ready.ok) return fail('hub_start', ready.reason)
    io.removeFile(cfg.rotate.watchdogPausePath)
    io.removeFile(cfg.rotate.supervisorPausePath)
    log('rotate_resumed', {})
  }

  // ⑥ 发信箱换会话必须同步 mailbox-direct 的会话 id（env 注入，绝不改 .mjs 硬编码）
  if (chat.key === 'mailbox') {
    if (!io.writeFileAtomic(cfg.rotate.mailboxEnvFile, `MAILBOX_DIRECT_SESSION_ID=${newId}\n`)) return fail('mailbox_env', 'write_failed')
    log('rotate_mailbox_env_written', { file: path.basename(cfg.rotate.mailboxEnvFile), newChatHash: hash8(newId) })
  }

  // ⑦ 成功
  const st = io.readJson(cfg.hubStatePath)
  const hubPid = st && typeof st === 'object' && st !== 'PARSE_ERROR' ? Number(st.pid) || 0 : 0
  entry.lastOutcome = 'rotated'
  entry.lastActionAt = iso(io.now())
  entry.tokensAfter = 0
  entry.pending = false
  state.consecutiveFails = 0
  log('rotate_success', { chat: chat.key, oldChatHash: chat.chatHash, newChatHash: hash8(newId), hubPid })
  result.actions.push({ chat: chat.key, ok: true, mode: 'rotate', newChatHash: hash8(newId) })
  await notifyOwner({
    cfg, io, log,
    text: buildRotateSuccessText({ label: chat.label, tokensBefore, thresholdTokens: threshold, newChatHash: hash8(newId), hubPid }),
    urgency: cfg.notify.urgency,
    kind: 'rotate_success',
  })
  return { ok: true, mode: 'rotate', newChatHash: hash8(newId) }
}

// ---------------------------------------------------------------- 单个会话的动作
async function compactOne({ cfg, io, chat, state, result, log, threshold, runId }) {
  const realId = chat.realId
  const requestedAt = iso(io.now())
  const tokensBefore = chat.tokens
  const entry = state.chats[chat.key] || (state.chats[chat.key] = {})
  // F2：lastAttemptAt 记「试过」，lastActionAt 只在真正动作成功（或已动作过）时才写 ——
  // 否则 memory 瞬时失败一次，当天 --once 重试会被 S6 的 same_day_processed 挡掉。
  entry.lastAttemptAt = requestedAt
  entry.lastMode = 'compact'
  entry.tokensBefore = tokensBefore || 0
  entry.pending = false

  // 失败即停手：记日志 +（按需熔断）。是否告警 / 是否退到分支② 由 failThen 决定。
  const fail = async (stage, reason, extra = {}) => {
    entry.lastOutcome = stage === 'timeout' ? 'timeout' : `failed:${stage}`
    state.consecutiveFails = nonNegativeInt(state.consecutiveFails, 0) + 1
    log('compact_failed', { chat: chat.key, chatHash: chat.chatHash, stage, reason, tokensBefore, ...extra })
    if (cfg.limits.maxConsecutiveFails > 0 && state.consecutiveFails >= cfg.limits.maxConsecutiveFails) {
      io.writeFileAtomic(cfg.circuitPath, JSON.stringify({ openedAt: iso(io.now()), fails: state.consecutiveFails, chat: chat.key }) + '\n')
      state.circuitOpen = true
      log('circuit_opened', { fails: state.consecutiveFails })
    }
    return { ok: false, stage, reason }
  }

  // 分支①失败后的分叉：rotate.enabled && 连续失败达 N 且失败属于「压缩类」
  // （契约修订 3：只有 outcome ∈ {failed, unknown, timeout} / 扩展未装载 才允许进分支②；
  //  记忆写入失败、标记投递失败、会话 id 解析失败都不许换会话）。
  const ROTATE_STAGES = new Set(['extension', 'timeout', 'compact'])
  const failThen = async (stage, reason, extra = {}) => {
    const res = await fail(stage, reason, extra)
    if (ROTATE_STAGES.has(stage) && shouldRotate(cfg, state.consecutiveFails)) {
      log('rotate_fallback', { chat: chat.key, chatHash: chat.chatHash, stage, reason, fails: state.consecutiveFails })
      return rotateOne({ cfg, io, chat, state, result, log, threshold })
    }
    await notifyOwner({
      cfg, io, log,
      text: buildFailureText({ label: chat.label, stage, reason, tokensBefore }),
      urgency: cfg.notify.alertUrgency,
      kind: 'failure',
    })
    result.actions.push({ chat: chat.key, ok: false, stage, reason })
    return res
  }

  if (!realId) return failThen('resolve', 'chat_id_missing')

  // 扩展未装载时不必往会话里发标记（那会进模型烧 token）：直接按配置决定退路
  if (cfg.compact.extensionPath && !io.exists(cfg.compact.extensionPath)) {
    log('compact_extension_missing', { chat: chat.key, chatHash: chat.chatHash, file: path.basename(cfg.compact.extensionPath), dirHash: hash8(path.dirname(cfg.compact.extensionPath)) })
    return failThen('extension', 'extension_missing')
  }

  // ---- ① 动前写记忆（备份 + 发整理提示 + 校验确有变化）；失败即中止本轮
  const memory = await flushMemory({ cfg, io, chat, log, runId })
  if (!memory.ok) return failThen('memory', memory.reason)
  if (memory.skipped) log('memory_skipped', { chat: chat.key, reason: memory.reason })
  // 「无新要点」是正常结果：只记一笔继续日志，继续走压缩（不算失败、不进 failThen）
  else if (memory.changed === false) log('memory_unchanged_continue', { chat: chat.key, chatHash: chat.chatHash, runId, reason: memory.reason })

  // ---- ② 发标记（正文恰好一行）
  const markerText = buildMarkerText(cfg, { runId, requestedAt })
  log('compact_request', {
    chat: chat.key, chatHash: chat.chatHash, runId, requestedAt, tokensBefore,
    threshold, keepRecentTokens: cfg.compact.keepRecentTokens,
    markerLen: markerText.length,
  })
  const sendRun = await Promise.resolve(io.run([cfg.orcaBin, 'agent', 'send', realId, markerText, '--json'], { timeoutMs: 30000 }))
  const sendEnv = unwrap(parseJsonOutput(sendRun && sendRun.stdout))
  if (!sendRun || sendRun.ok === false || !sendEnv.ok) {
    return failThen('send', (sendRun && sendRun.error) || (sendEnv && sendEnv.error) || 'send_failed')
  }

  // ---- ③ 轮询 session-compact-state.json（只由扩展写；巡检只读）
  // 幂等：runId 与 requestedAt 都等于本次发起值才算本轮结果。
  const wanted = { runId, requestedAt }
  const timeoutMs = cfg.compact.timeoutSec * 1000
  const pollMs = cfg.compact.pollIntervalMs
  let waited = 0
  let matched = null
  for (;;) {
    const st = io.readJson(cfg.compact.stateFile)
    const lastRequest = st && st !== 'PARSE_ERROR' ? st.lastRequest : null
    if (stateMatchesRequest(lastRequest, wanted)) {
      if (lastRequest.chatId && String(lastRequest.chatId).toLowerCase() !== String(realId).toLowerCase()) {
        // 状态文件是三个会话共用的：chatId 只作审计，不匹配时记一笔继续等
        log('state_chat_mismatch', { chat: chat.key, chatHash: chat.chatHash })
      } else if (lastRequest.outcome === 'success' || lastRequest.outcome === 'failed') {
        matched = lastRequest
        break
      }
      // unknown / timeout / pending = 中间态或扩展自超时：继续等自己的 timeoutSec 兜底
    }
    if (waited + pollMs > timeoutMs) {
      if (stateMatchesRequest(lastRequest, wanted)) matched = { ...lastRequest, outcome: 'timeout' }
      break
    }
    await Promise.resolve(io.sleep(pollMs))
    waited += pollMs
  }

  if (!matched || matched.outcome === 'timeout') {
    log('compact_timeout', {
      chat: chat.key, chatHash: chat.chatHash, runId, waitedMs: waited,
      timeoutSec: cfg.compact.timeoutSec,
      extOutcome: matched ? safeStr(matched.outcome, 20) : '',
      extError: matched ? safeStr(matched.error, 120) : '',
    })
    // 超时/未知 = 失败（可进分支②）
    return failThen('timeout', matched && matched.error ? safeStr(matched.error, 120) : 'compact_state_timeout', { waitedMs: waited })
  }
  if (matched.outcome === 'failed') {
    log('compact_failed_ext', { chat: chat.key, chatHash: chat.chatHash, runId, extError: safeStr(matched.error, 120) })
    return failThen('compact', safeStr(matched.error, 120) || 'compact_failed')
  }

  // ---- ④ success：状态文件 + jsonl 双证复核（安全审计 F25）
  // 只凭状态文件的 usageVerified=true 不认（能写状态文件者可以伪造，patrol 自己的复量必须参与）；
  // 必须同时看到本次 requestedAt 之后新增的 type:"compaction" 条目。
  // 压缩刚结束时 pi 的 getContextUsage() 返回 null，扩展这时写 usageVerified=false ——
  // 那种「成功但未验证」不算失败、不进分支②，记 pendingVerify 等下一轮回填。
  const extBefore = Number(matched.tokensBefore) || tokensBefore || 0
  const extAfter = Number(matched.tokensAfter) || 0
  const verified = matched.usageVerified === true
  const snapshot = await Promise.resolve(io.resolveUsage(cfg, realId))
  const observed = snapshot && snapshot.ok
    ? compactionObservedAfter({ lastCompaction: snapshot.lastCompaction, requestedAt, linesBefore: chat.lines })
    : null
  const ownAfter = snapshot && snapshot.ok ? snapshot.tokens : null
  const ownDropped = ownAfter == null
    ? null
    : verifyUsageDrop({ tokensBefore: extBefore, tokensAfter: ownAfter, thresholdTokens: threshold, verifyRatio: cfg.compact.verifyRatio })
  if (verified && ownDropped === false) {
    log('verify_mismatch', { chat: chat.key, chatHash: chat.chatHash, extAfter, ownAfter, note: 'downgrade_to_unconfirmed' })
  }
  const confirmed = observed === true && (verified ? ownDropped !== false : true)
  if (!confirmed) {
    const reason = observed === null
      ? 'compaction_unverifiable'
      : observed !== true ? 'compaction_not_observed' : 'usage_verified_but_no_drop'
    log('compact_unconfirmed', {
      chat: chat.key, chatHash: chat.chatHash, runId, reason,
      usageVerified: verified, tokensBefore: extBefore, estimatedAfter: extAfter,
      ownAfter: ownAfter == null ? '' : ownAfter,
      sessionReason: snapshot && !snapshot.ok ? safeStr(snapshot.reason, 40) : '',
    })
    entry.lastOutcome = 'success_unconfirmed'
    entry.usageVerified = false
    entry.pendingVerify = false
    entry.tokensAfter = 0
    // 已动作过（可能真的压缩了）：当天不再重试，避免同一会话一天压两次。
    entry.lastActionAt = requestedAt
    // 只告警 + 停手，不进分支②（契约修订 3）
    await notifyOwner({
      cfg, io, log,
      text: buildFailureText({ label: chat.label, stage: 'verify', reason, tokensBefore: extBefore }),
      urgency: cfg.notify.alertUrgency,
      kind: 'verify_unconfirmed',
    })
    result.actions.push({ chat: chat.key, ok: false, stage: 'verify', reason })
    return { ok: false, stage: 'verify', reason }
  }

  entry.lastOutcome = 'success'
  entry.lastActionAt = requestedAt
  entry.usageVerified = verified
  entry.pendingVerify = !verified
  entry.tokensAfter = verified && ownAfter != null ? ownAfter : extAfter
  state.consecutiveFails = 0
  log('compact_success', {
    chat: chat.key, chatHash: chat.chatHash, runId,
    tokensBefore: extBefore, tokensAfter: entry.tokensAfter,
    extAfter,
    ownAfter: ownAfter == null ? '' : ownAfter,
    usageVerified: verified,
    observedCompaction: observed === true,
    pendingVerify: !verified,
    messages: chat.messages,
  })
  result.actions.push({ chat: chat.key, ok: true, tokensBefore: extBefore, tokensAfter: entry.tokensAfter, usageVerified: verified })

  await notifyOwner({
    cfg, io, log,
    text: buildSuccessText({
      label: chat.label,
      tokensBefore: extBefore,
      tokensAfter: entry.tokensAfter,
      thresholdTokens: threshold,
      keepRecentTokens: cfg.compact.keepRecentTokens,
      estimated: !verified,
    }),
    urgency: cfg.notify.urgency,
    kind: 'success',
  })
  return { ok: true, tokensBefore: extBefore, tokensAfter: entry.tokensAfter, usageVerified: verified }
}

// 动前写记忆：备份 MEMORY.md → 发整理提示 → agent wait（尽力）→ 校验确有变化
async function flushMemory({ cfg, io, chat, log, runId }) {
  if (!cfg.memory.enabled) return { ok: true, skipped: true, reason: 'disabled' }
  if (!cfg.memoryFile) return { ok: false, reason: 'memory_unconfigured' } // fail-safe：动前必须能写记忆
  const before = io.readFileText(cfg.memoryFile)
  if (before == null) return { ok: false, reason: 'memory_unreadable' }
  const backup = `${cfg.memoryFile}.bak-${stampCompact(io.now())}`
  if (!io.copyFile(cfg.memoryFile, backup)) return { ok: false, reason: 'memory_backup_failed' }
  const beforeHash = io.sha256(before)

  const sendRun = await Promise.resolve(io.run([cfg.orcaBin, 'agent', 'send', chat.realId, MEMORY_PROMPT, '--json'], { timeoutMs: 30000 }))
  const env = unwrap(parseJsonOutput(sendRun && sendRun.stdout))
  if (!sendRun || sendRun.ok === false || !env.ok) return { ok: false, reason: 'memory_send_failed' }

  const requestId = findRequestId(parseJsonOutput(sendRun.stdout))
  let waitedMs = cfg.memory.timeoutSec * 1000
  if (requestId) {
    const waitSec = Math.max(30, Math.round(cfg.memory.timeoutSec / 2))
    const waitRun = await Promise.resolve(io.run(
      [cfg.orcaBin, 'agent', 'wait', requestId, '--timeout', String(waitSec)],
      { timeoutMs: (waitSec + 15) * 1000 },
    ))
    // timed_out（exit 2）不算致命：接着用文件变化校验兜底
    void waitRun
    waitedMs = 0
  }

  const deadlineMs = cfg.memory.timeoutSec * 1000
  for (;;) {
    const nowText = io.readFileText(cfg.memoryFile)
    if (nowText != null && io.sha256(nowText) !== beforeHash) {
      log('memory_flushed', { chat: chat.key, runId, backup: path.basename(backup), delta: nowText.length - before.length })
      return { ok: true, changed: true, backup }
    }
    if (waitedMs + 2000 > deadlineMs) break
    await Promise.resolve(io.sleep(2000))
    waitedMs += 2000
  }
  // 模型按 prompt「如无新要点就只回复 DONE」是允许的正常结果：原文存在且可读、备份已完成、
  // 提示已送达，只是没有新要点。这种情况必须返回成功语义（changed:false），
  // 否则一次正常的记忆整理会被当成硬失败 → consecutiveFails++ → 熔断 + 失败通知。
  log('memory_unchanged', { chat: chat.key, runId, waitedMs })
  return { ok: true, changed: false, reason: 'memory_unchanged', backup }
}

// 通知主人：只走 wechat-ask.ps1（禁直调 wechat-send.ps1 / 禁写 outbox）。
// 通知失败只记日志，不改变已完成的动作。
// 每类通知的 -Why（F7：换新会话/失败/巡检自检 的文案不能都说「只压缩」）
export const NOTIFY_WHY = {
  success: 'Issue #4：会话上下文已压缩（只压缩不开新窗口）',
  failure: 'Issue #4：会话上下文压缩失败，已停手',
  verify_unconfirmed: 'Issue #4：压缩结果无法确认，需人工检查',
  rotate_success: 'Issue #4：压缩失败后退回换新会话',
  rotate_failure: 'Issue #4：换新会话失败，已回滚',
  patrol_health: 'Issue #4：巡检自检异常（状态文件/数据源）',
}

async function notifyOwner({ cfg, io, log, text, urgency, kind }) {
  if (!cfg.notify.enabled) { log('notify_skipped', { kind, reason: 'disabled' }); return { ok: true, skipped: true } }
  if (!io.exists(cfg.wechatAskPath)) { log('notify_skipped', { kind, reason: 'script_missing' }); return { ok: false, reason: 'script_missing' } }
  const why = NOTIFY_WHY[kind] || NOTIFY_WHY.patrol_health
  const r = await io.notify(cfg, text, why, urgency)
  log(r.ok ? 'notify_sent' : 'notify_failed', {
    kind, urgency,
    code: r.code == null ? '' : r.code,
    error: r.error || '',
  })
  return r
}

// ---------------------------------------------------------------- CLI
// 参数解析。`--only` / `--threshold` 的非法值一律进 errors（main 直接以参数错误退出，
// 不做任何动作、不写 state/log），绝不静默忽略 —— 静默忽略会让 `--only inbx`（拼错）
// 变成“作用于三个会话”，太危险。
export function parseArgs(argv) {
  const out = { mode: 'due', only: '', threshold: 0, configPath: '', help: false, unknown: [], errors: [] }
  // 支持 `--only=inbox` / `--threshold=1` / `--config=<path>` 等号写法（否则 `--only=inbox`
  // 会被当成未知参数而静默退回“三个会话全都处理”，与本次修复的 hazard 同类）。
  const list = []
  for (const raw of argv) {
    const m = /^--(only|threshold|config)=(.*)$/.exec(String(raw))
    if (m) { list.push(`--${m[1]}`, m[2]) } else list.push(raw)
  }
  const take = (i) => (i + 1 < list.length ? list[i + 1] : '')
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--once') out.mode = 'once'
    else if (a === '--dry-run' || a === '--dryrun') out.mode = 'dry_run'
    else if (a === '--check-only' || a === '--precheck') out.mode = 'check_only'
    else if (a === '--due') out.mode = 'due'
    else if (a === '--only') {
      const raw = take(i)
      i++
      const key = String(raw || '').trim().toLowerCase()
      if (!key) out.errors.push('--only 需要一个值：inbox | mailbox | home')
      else if (!CHAT_KEYS.includes(key)) out.errors.push(`--only 只接受 inbox | mailbox | home（收到 "${safeStr(raw, 20)}"）`)
      else out.only = key
    } else if (a === '--threshold') {
      const raw = take(i)
      i++
      const n = Number(raw)
      if (!raw || !raw.trim()) out.errors.push('--threshold 需要一个正整数（token 数）')
      else if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
        out.errors.push(`--threshold 必须是正整数（收到 "${safeStr(raw, 20)}"）`)
      } else out.threshold = n
    } else if (a === '--config') { out.configPath = take(i); i++ }
    else out.unknown.push(a)
  }
  return out
}

export function helpText() {
  return [
    'session-patrol.mjs — 会话上下文巡检（只压缩，不开新窗口）',
    '',
    '用法：',
    '  node session-patrol.mjs --due        默认模式：按 state 的 lastCheckAt 判断是否到期，到期跑一轮后退出',
    '  node session-patrol.mjs --once       立即跑一轮后退出',
    '  node session-patrol.mjs --dry-run    只量只打印判定，零写盘零副作用',
    '  node session-patrol.mjs --check-only 超阈值且无跳过条件 → exit 0，否则 exit 1（供 automation --precheck）',
    '',
    '选项：',
    '  --only <inbox|mailbox|home>  只处理一个会话（大小写不敏感；其它值 = 参数错误）',
    '  --threshold <n>              临时覆盖所有会话的阈值，必须是正整数（不写回配置；其它值 = 参数错误）',
    '  --config <path>              配置文件路径（默认脚本同目录 session-patrol.json）',
    '  --help                       显示本帮助',
    '',
    '配置：thresholdTokens 为全局默认/回退；可在 chats.<inbox|mailbox|home>.thresholdTokens 按会话覆盖。',
    '',
    '分支① 压缩为主；分支② 换新会话仅作退路（rotate.enabled 默认 false，需部署时显式打开）。',
    '退出码：0 正常 / 1 压缩失败或 check-only 不满足 / 2 参数错误或内部错误',
    '参数错误不做任何动作，也不写 state/log/锁。',
  ].join('\n')
}

// 退出码映射（供 main 与测试共用）
export const EXIT_PARAM = 2 // 参数错误（与内部错误同码；两者都不做任何巡检动作）

export function exitCodeFor(mode, outcome) {
  if (mode === 'check_only') return outcome === 'ok' ? 0 : 1
  if (mode === 'dry_run') return 0
  if (outcome === 'compact_failed' || outcome === 'state_write_failed') return 1
  return 0
}

function print(line) {
  try { process.stdout.write(line + '\n') } catch { /* ignore */ }
}

function printErr(line) {
  try { process.stderr.write(line + '\n') } catch { /* ignore */ }
}

async function main(argv) {
  const args = parseArgs(argv)
  // 参数错误：先报错退出（exit 2），不读配置、不建 io、不写 state/log/锁，也绝不动作。
  if (args.errors.length) {
    for (const e of args.errors) printErr(`session-patrol: ${e}`)
    printErr('session-patrol: 用 --help 看用法；非法参数不会执行任何巡检动作。')
    return EXIT_PARAM
  }
  for (const a of args.unknown) printErr(`session-patrol: ignored argument ${safeStr(a, 40)}`)
  if (args.help) {
    print(helpText())
    return 0
  }

  const configPath = args.configPath ? path.resolve(args.configPath) : path.join(HERE, 'session-patrol.json')
  const rawText = (() => {
    try { return fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '') } catch { return null }
  })()
  const loadWarnings = []
  let raw = {}
  if (rawText == null) loadWarnings.push({ event: 'config_error', key: 'config', reason: 'config_missing' })
  else {
    try { raw = JSON.parse(rawText) } catch { loadWarnings.push({ event: 'config_error', key: 'config', reason: 'config_parse_error' }) }
  }

  const { cfg, warnings } = normalizeConfig(raw, { configPath, env: process.env })
  const io = createSystemIo(process.env)
  const readOnly = args.mode === 'dry_run' || args.mode === 'check_only'
  for (const w of [...loadWarnings, ...warnings]) {
    const rec = { at: iso(io.now()), ...w }
    printErr(JSON.stringify(rec))
    if (!readOnly) {
      try { io.appendJsonl(cfg.logPath, rec) } catch { /* ignore */ }
    }
  }

  const result = await runRound({
    cfg, io,
    mode: args.mode,
    only: args.only,
    thresholdOverride: args.threshold || 0,
    selfDispatchId: process.env.ORCA_DISPATCH_ID || '',
  })

  if (args.mode === 'check_only') {
    print(`check-only ${result.outcome}${result.reasons.length ? ` reasons=${result.reasons.join(',')}` : ''}`)
    return exitCodeFor('check_only', result.outcome)
  }

  if (args.mode === 'dry_run') {
    for (const c of result.chats) {
      print(
        `dry-run ${c.key} enabled=${c.enabled ? 1 : 0} resolved=${c.resolved ? 1 : 0}`
        + ` tokens=${c.tokens == null ? 'unknown' : c.tokens} threshold=${c.thresholdTokens}`
        + ` decision=${c.decision}${c.reason ? ` reason=${c.reason}` : ''}`,
      )
    }
    print(JSON.stringify({ outcome: result.outcome, reasons: result.reasons, notes: result.notes }))
    return 0
  }

  if (result.outcome === 'noop') {
    print('noop')
  } else {
    const slim = {
      outcome: result.outcome,
      reasons: result.reasons,
      notes: result.notes,
      pending: result.pending || [],
      chats: result.chats.map((c) => ({ key: c.key, tokens: c.tokens, decision: c.decision, reason: c.reason })),
      actions: result.actions,
    }
    print(JSON.stringify(slim))
  }
  return exitCodeFor(args.mode, result.outcome)
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch((e) => {
    printErr(`session-patrol: fatal ${shortErr(e)}`)
    process.exitCode = 2
  })
}
