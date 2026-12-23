// [兼容说明] 本文件已被 pi 扩展取代（examples/pi-extension/wechat-commands.ts，input 事件层拦截、0 token），只保留兼容；新部署优先用扩展，不要两套触发词同时启用。
// mailbox-direct.mjs — Orca「发信箱」直达手机（旁路 tail 指定会话的 pi 会话 jsonl）。
// 消息以 TRIGGER（环境变量 MAILBOX_DIRECT_TRIGGER，默认 @owner）开头，
// 后跟至少一个空白与正文；只有匹配的消息会经 wechat-send.ps1 -Origin gateway 入队。
//
// 用法（细节见 docs/deployment-orca-windows.md）：
//   node mailbox-direct.mjs            常驻（默认 1s 轮询）
//   node mailbox-direct.mjs --once     只跑一轮（测试用）
//   node mailbox-direct.mjs --dry-run  正常 tail/匹配/记日志，但不调用 wechat-send.ps1
//
// 硬口径：只读 Orca 会话库与 pi 会话文件；只经 wechat-send.ps1 -Origin gateway 入队；
// 日志不写正文、不写完整 entry id；状态文件只存短哈希（targetHash / seen）与字节水位。
// 有意不做：单行长度上限 / 读块上限（本机 pi 追加写，实测最大行 ~56KB）；发送期间阻塞轮询。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const argv = process.argv.slice(2)
const ONCE = argv.includes('--once')
const DRY = argv.includes('--dry-run')

// ---- 配置（全部通过环境变量覆盖；必须显式指定要 tail 的会话） ----
const DEFAULT_ORCA_DATA = process.env.ORCA_USER_DATA_PATH
  || path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca')
const ORCA_DB = process.env.MAILBOX_DIRECT_DB
  || path.join(DEFAULT_ORCA_DATA, 'agent-session-domain.db')
const SESSION_ID = process.env.MAILBOX_DIRECT_SESSION_ID || '' // 指定要 tail 的 Orca chat 会话 id
const NATIVE_ID = process.env.MAILBOX_DIRECT_NATIVE_ID || '' // 直接指定会话 jsonl（跳过 DB）
const SEND_PS1 = process.env.MAILBOX_DIRECT_SEND_PS1 || path.join(HERE, 'wechat-send.ps1')
const STATE_DIR = process.env.MAILBOX_DIRECT_STATE_DIR || HERE
const TRIGGER = (process.env.MAILBOX_DIRECT_TRIGGER || '@owner').trim()
const POLL_MS = (() => {
  const v = Number(process.env.MAILBOX_DIRECT_POLL_MS)
  return Number.isFinite(v) && v >= 200 ? v : 1000
})()
const STATE_PATH = path.join(STATE_DIR, 'mailbox-direct-state.json')
const LOG_PATH = path.join(STATE_DIR, 'mailbox-direct-log.jsonl')
const LOCK_PATH = path.join(STATE_DIR, 'mailbox-direct.lock')
const BODY_TMP_RE = /^mailbox-direct-body-[0-9a-f]+\.tmp$/
// nativeId 必须落在这个目录下（只允许 tail 本机 pi 会话文件；测试可覆盖）
const SESSIONS_PREFIX = (process.env.MAILBOX_DIRECT_SESSIONS_PREFIX
  || path.join(os.homedir(), '.pi', 'agent', 'sessions')).replace(/\\/g, '/').replace(/\/?$/, '/')

// 出站正文上限与中台同源（hub.json.maxBodyChars；中台 processMessage 用它判 body_too_long）
const MAX_TEXT = (() => {
  const env = Number(process.env.MAILBOX_DIRECT_MAX_TEXT)
  if (Number.isFinite(env) && env > 0) return env
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(HERE, 'hub.json'), 'utf8').replace(/^\uFEFF/, ''))
    const v = Number(cfg.maxBodyChars)
    if (Number.isFinite(v) && v > 0) return v
  } catch { /* 落到下面的默认值 */ }
  return 20000 // 与当前 hub.json 一致；仅在 hub.json 读不到时兜底
})()

const RESOLVE_MS = 30_000   // 每 30s 重读 DB 取当前会话文件
const HEARTBEAT_MS = 2000   // 无新数据时刷新 lastPollOkAt 的最小间隔
const MAX_SEEN = 500        // seen 有界（只装已匹配处理的条目）
const SEND_TIMEOUT_MS = 60_000
const LOG_THROTTLE_MS = 60_000

try { fs.mkdirSync(STATE_DIR, { recursive: true }) } catch { /* ignore */ }

// ---------------------------------------------------------------- 小工具
function iso(d = new Date()) {
  const off = -d.getTimezoneOffset()
  const p = (n) => String(n).padStart(2, '0')
  const abs = Math.abs(off)
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${off >= 0 ? '+' : '-'}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}
function sha1(s) {
  return crypto.createHash('sha1').update(s, 'utf8').digest('hex')
}
// 目标短哈希：用来在 state/日志里代表会话文件（不写路径、不写文件里的会话 UUID）
function targetHashOf(file) {
  return sha1(path.resolve(file).replace(/\\/g, '/')).slice(0, 12)
}
// 子进程退出码在 Windows 上常以无符号大数出现（如 4294770688）；统一给有符号值 + 十六进制
function exitInfo(status) {
  const u = status == null ? 0xffffffff : status >>> 0
  return { exitCode: u > 0x7fffffff ? u - 0x100000000 : u, exitCodeHex: '0x' + u.toString(16).padStart(8, '0') }
}
function short(e) {
  return String((e && e.message) || e || '').replace(/\s+/g, ' ').slice(0, 120)
}
function log(event, fields = {}) {
  const rec = { at: iso(), event, ...fields }
  try { fs.appendFileSync(LOG_PATH, JSON.stringify(rec) + '\n', 'utf8') } catch { /* 日志失败不影响主流程 */ }
  if (!ONCE) {
    try { process.stdout.write(JSON.stringify(rec) + '\n') } catch { /* ignore */ }
  }
}
let throttleKey = ''
let throttleAt = 0
// 同一原因 60s 内只记一次（stat 失败是每秒都会发生的）
function logThrottled(event, reason, fields = {}) {
  const now = Date.now()
  const key = event + '|' + reason
  if (key === throttleKey && now - throttleAt < LOG_THROTTLE_MS) return
  throttleKey = key
  throttleAt = now
  log(event, { reason, ...fields })
}

// ---------------------------------------------------------------- 目标解析
// 只读 DB：取最新一环（chain 末位）的 pi 会话文件，并校验它是本 session 的 .jsonl
function resolveTarget(now) {
  if (NATIVE_ID) return NATIVE_ID
  if (target.file && now - target.at < RESOLVE_MS) return target.file
  target.at = now
  let db = null
  try {
    db = new DatabaseSync(ORCA_DB, { readOnly: true })
    const row = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?').get(SESSION_ID)
    if (!row || !row.record_json) { target.file = ''; logThrottled('target_unresolved', 'record_not_found'); return '' }
    const rec = JSON.parse(String(row.record_json))
    const chain = Array.isArray(rec.providerHandleChain) ? rec.providerHandleChain
      : (rec.providerHandleChain ? [rec.providerHandleChain] : [])
    const last = chain[chain.length - 1] || {}
    const handle = last.handle || {}
    const nativeId = handle.nativeId
    const ok = typeof nativeId === 'string' && nativeId
      && (rec.sessionId == null || rec.sessionId === SESSION_ID)
      && handle.agent === 'pi'
      && path.resolve(nativeId).replace(/\\/g, '/').startsWith(SESSIONS_PREFIX)
      && nativeId.endsWith('.jsonl')
    if (!ok) { target.file = ''; logThrottled('target_unresolved', 'untrusted_native_id'); return '' }
    target.file = nativeId
    return nativeId
  } catch (e) {
    target.file = ''
    logThrottled('target_unresolved', 'db_error', { err: short(e) })
    return ''
  } finally {
    try { if (db) db.close() } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- 状态
function loadState() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8').replace(/^\uFEFF/, ''))
    if (!st || typeof st !== 'object') return null
    if (!Array.isArray(st.seen)) st.seen = []
    // r3 之前只有秒级 cutoffAt：按「该秒起始」换算成毫秒（原地升级，不改变行为方向）
    if (!Number.isFinite(st.cutoffMs)) {
      const legacy = Date.parse(st.cutoffAt || '')
      st.cutoffMs = Number.isFinite(legacy) ? legacy : 0
      if (st.cutoffMs) log('cutoff_upgraded', { from: 'cutoffAt(second)', cutoffMs: st.cutoffMs })
    }
    delete st.cutoffAt
    // 老状态（v1）里存过完整 entry id（含 36 位会话 UUID）：只保留本版口径的 12 位短哈希
    const kept = st.seen.filter((x) => typeof x === 'string' && /^[0-9a-f]{12}$/.test(x))
    if (kept.length !== st.seen.length) {
      log('seen_migrated', { dropped: st.seen.length - kept.length, kept: kept.length })
      st.seen = kept
    }
    if (!Number.isFinite(st.offset) || st.offset < 0) st.offset = 0
    return st
  } catch {
    return null // 缺失或损坏 → 当作首次启动（attach 到文件末尾，不发历史）
  }
}
function saveState(st) {
  if (st.seen.length > MAX_SEEN) st.seen = st.seen.slice(st.seen.length - MAX_SEEN)
  const tmp = STATE_PATH + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(st) + '\n', 'utf8')
    fs.renameSync(tmp, STATE_PATH)
    return true
  } catch (e) {
    logThrottled('state_write_failed', 'rename_failed', { err: short(e) })
    return false
  }
}

// ---------------------------------------------------------------- 消息
function textOf(msg) {
  const c = msg && msg.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  let out = ''
  for (const b of c) if (b && b.type === 'text' && typeof b.text === 'string') out += b.text
  return out
}
// TRIGGER 大小写不敏感；后面要么什么都没有（空正文，不发），要么至少一个空白 + 正文
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
const DIRECT_RE = new RegExp('^' + escapeRe(TRIGGER) + '(?:\\s+([\\s\\S]*))?$', 'i')
// Orca 自己注入的邮件/系统消息（已知格式）。它们本就被 ^ 锚定挡住，这里再显式忽略一层。
const INJECTED_RE = /^(?:─{4} From: |\[Orca: |\[Your MEMORY\.md changed)/
// Orca 在用户正文前会注入若干提示块（随版本/内容变化）：
//   1) 「其它会话活跃」横幅 [Orca: your other chats active …] + 围栏块 <<<…>>>（围栏长度会变：3 个以上）
//   2) 单行 [Orca: …] 提示（判已答、Needs you 等）
//   3) [Your MEMORY.md changed outside this chat …] + 围栏块
// 处理：循环剥掉开头的这些提示块（带围栏的取「最后一个」闭合围栏行之后的内容；
// 无围栏的单行 [Orca: …] 提示整行丢弃），剩下的才是用户正文。
// 其余注入（──── From: 邮件、无法识别的 [Orca:/[Your… 形态）→ 整条忽略（fail-closed）。
// 块内文本（含其它会话 last reply / MEMORY 内容）绝不参与 TRIGGER 匹配 —— 整块先剥掉再说。
const PREAMBLE_HEAD_RE = /^\[(?:Orca: |Your MEMORY\.md changed)/
const FENCE_CLOSE_RE = /^>{3,}\s*$/   // 围栏长度 3 个及以上（>>> 或 >>>> 等）；行尾空白容忍，前置不容忍
const ORCA_NOTE_LINE_RE = /^\[Orca: [\s\S]*\]$/
// 纯函数：返回 { rest, isInjected }
//   isInjected=true → 本条整条忽略（其它注入、提示块不完整/形态不符）
//   isInjected=false → rest 为待匹配正文（已剥提示块、已 trimStart）
function stripPreamble(text) {
  let s = String(text == null ? '' : text).trimStart()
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
    // 无围栏的单行 [Orca: …] 提示：整行丢弃
    const first = lines[0].replace(/\s+$/, '')
    if (first.startsWith('[Orca: ') && ORCA_NOTE_LINE_RE.test(first)) { s = lines.slice(1).join('\n'); continue }
    // 其它形态 → 整条忽略（fail-closed）
    return { rest: '', isInjected: true }
  }
  s = s.trimStart()
  if (INJECTED_RE.test(s)) return { rest: '', isInjected: true }
  return { rest: s, isInjected: false }
}

// ---------------------------------------------------------------- 发送
function sendDirect(body, dirHash, textLen) {
  const h8 = dirHash.slice(0, 8)
  if (DRY) { log('enqueue_dryrun', { textLen, entryHash8: h8 }); return }
  const bodyFile = path.join(STATE_DIR, `mailbox-direct-body-${dirHash}.tmp`)
  try {
    fs.writeFileSync(bodyFile, body, 'utf8')
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SEND_PS1,
      '-Origin', 'gateway',
      '-Level', 'P1',
      '-Project', '微信',
      '-Title', '直达',
      '-BodyFile', bodyFile,
      '-Ref', `mailbox:${dirHash}`,
      '-Type', 'reply',
      '-DedupeKey', `wechat-mailbox-direct:${dirHash}`,
    ], { timeout: SEND_TIMEOUT_MS, windowsHide: true })
    const ex = exitInfo(r.status)
    const out = String(r.stdout || '')
    const stderrLen = Buffer.byteLength(String(r.stderr || ''), 'utf8')
    if (ex.exitCode === 0) {
      const m = out.match(/enqueued id=(\S+)/)
      log('enqueued', { ...ex, outboxId: m ? m[1] : '', textLen, entryHash8: h8 })
    } else {
      // 安全口径：stderr 可能含参数/正文片段 → 只记长度，不落原文
      log('send_failed', { ...ex, stderrLen, textLen, entryHash8: h8 })
    }
  } catch (e) {
    log('send_failed', { ...exitInfo(-1), stderrLen: 0, textLen, entryHash8: h8, err: short(e) })
  } finally {
    try { fs.unlinkSync(bodyFile) } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- 处理一行
function handleLine(st, seen, line) {
  let entry
  try { entry = JSON.parse(line) } catch { return }
  if (!entry || entry.type !== 'message' || !entry.message || entry.message.role !== 'user') return

  const banner = stripPreamble(textOf(entry.message))
  if (banner.isInjected) return
  const head = banner.rest.trimStart()
  const m = head.match(DIRECT_RE)
  if (!m) {
    // 以 TRIGGER 字面开头但没通过（零宽字符、全角@…）→ 记一笔以便排查，不发
    // 先剥零宽/BOM（\u200b..\u200d \u2060 \ufeff）再判断，否则「\u200b@owner …」会静默漏掉观测
    const visible = head.replace(/[\u200b-\u200d\u2060\ufeff]/g, '').trimStart()
    const trigLower = TRIGGER.toLowerCase()
    if (head.toLowerCase().startsWith(trigLower) || visible.toLowerCase().startsWith(trigLower)) {
      log('skipped', { reason: 'near_miss', entryHash8: sha1(visible || head).slice(0, 8) })
    }
    return
  }

  const body = (m[1] || '').trim()
  const textLen = Array.from(body).length
  // 跨轮转稳定：只用 entry id + 时间戳，不掺会话文件名/会话 UUID
  const entryId = typeof entry.id === 'string' && entry.id ? entry.id : 'h:' + sha1(line).slice(0, 16)
  const dirHash = sha1(entryId + ':' + (entry.timestamp || '')).slice(0, 12)
  const h8 = dirHash.slice(0, 8)
  if (seen.has(dirHash)) return
  log('matched', { textLen, entryHash8: h8 })

  if (textLen === 0) { log('skipped', { reason: 'empty', entryHash8: h8 }); return }
  if (textLen > MAX_TEXT) { log('skipped', { reason: 'too_long', textLen, max: MAX_TEXT, entryHash8: h8 }); return }
  // 水位之外的兜底：早于本次 attach 时刻（毫秒精度）的条目一律不发（防 offset 被回退后重放历史）。
  // 没有可解析 timestamp 的条目无法证明「新」→ 同样按 stale 处理（只影响构造数据）。
  const ts = Date.parse(entry.timestamp || '')
  if (st.cutoffMs) {
    if (!Number.isFinite(ts) || ts < st.cutoffMs) {
      log('skipped', { reason: 'stale_entry', textLen, entryHash8: h8, tsMissing: !Number.isFinite(ts) })
      return
    }
  }

  // 先落盘再发：失败不重试，重启后靠 seen 不重发；落盘失败则 fail-closed 不发（否则重启会双发）
  seen.add(dirHash)
  st.seen.push(dirHash)
  if (!saveState(st)) return
  sendDirect(body, dirHash, textLen)
}

// ---------------------------------------------------------------- 附着 / 读取
// 唯一入口：把游标钉到文件末尾，一条历史都不发。首次启动、换文件、文件变短都走这里。
function attach(st, file, size, why) {
  st.targetHash = targetHashOf(file)
  st.offset = size
  st.cutoffMs = Date.now()
  saveState(st)
  log('attach', { why, offset: size, targetHash: st.targetHash })
}

function readChunk(st, seen, file, size) {
  let buf
  try {
    const fd = fs.openSync(file, 'r')
    try {
      buf = Buffer.alloc(size - st.offset)
      fs.readSync(fd, buf, 0, buf.length, st.offset)
    } finally {
      fs.closeSync(fd)
    }
  } catch (e) {
    logThrottled('read_failed', 'open_or_read', { err: short(e) })
    return
  }
  const end = buf.lastIndexOf(0x0a) + 1 // 只吃完整行，半行留到下一轮
  if (end <= 0) return
  for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
    if (line.trim()) {
      try { handleLine(st, seen, line) } catch (e) { log('line_error', { err: short(e) }) }
    }
  }
  st.offset += end
  saveState(st)
}

function pollOnce(st, seen) {
  const now = Date.now()
  const file = resolveTarget(now)
  if (!file) return
  let size
  try {
    size = fs.statSync(file).size
  } catch (e) {
    logThrottled('target_unresolved', 'stat_failed', { err: short(e && e.code) })
    return
  }
  const targetHash = targetHashOf(file)
  if (!st.targetHash || st.targetHash !== targetHash) {
    if (st.targetHash) log('target_changed', { from: st.targetHash, to: targetHash })
    attach(st, file, size, st.targetHash ? 'target_changed' : 'start')
    return
  }
  if (st.offset > size) {
    log('truncated', { offset: st.offset, size })
    attach(st, file, size, 'truncated')
    return
  }
  if (size > st.offset) { readChunk(st, seen, file, size); return }
  // 没有新数据：按心跳刷新 lastPollOkAt（运维用它判断进程活着）
  if (now - target.beat >= HEARTBEAT_MS) {
    target.beat = now
    st.lastPollOkAt = iso()
    saveState(st)
  }
}

// ---------------------------------------------------------------- 单实例锁
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}
let lockOwned = false
function createLock() {
  const fd = fs.openSync(LOCK_PATH, 'wx') // 原子创建：独占失败即已存在
  try {
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: iso() }) + '\n')
  } finally {
    fs.closeSync(fd)
  }
}
function readLock(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {} } catch { return {} }
}
// 抢锁：wx 原子创建；已存在则判活；死锁用「原子重命名夺取」而不是「先删再建」——
// 重命名只会有一个进程成功，赢家再决定丢弃还是把别人的活锁放回去，从而关掉
// 「A 刚建好锁、B 把它当死锁删掉」的窄竞态（R-1）。
function acquireLock() {
  for (let round = 0; round < 3; round++) {
    try {
      createLock()
      lockOwned = true
      return true
    } catch (e) {
      if (e.code !== 'EEXIST') { log('lock_write_failed', { err: short(e) }); return false }
    }
    const held = readLock(LOCK_PATH)
    if (pidAlive(Number(held.pid))) {
      log('lock_held', { pid: Number(held.pid), startedAt: held.startedAt || '' })
      return false
    }
    const grab = LOCK_PATH + '.grab-' + process.pid + '-' + Date.now()
    let grabbed = false
    try { fs.renameSync(LOCK_PATH, grab); grabbed = true } catch { grabbed = false } // 被别人先夺走/已不存在
    if (!grabbed) continue
    const stolen = readLock(grab)
    if (pidAlive(Number(stolen.pid))) {
      // 夺到的是别人的活锁（对方刚好换上）：放回去，按「已在运行」退出
      try { fs.renameSync(grab, LOCK_PATH) } catch { /* 已经有人建了新锁，放弃 */ }
      log('lock_held', { pid: Number(stolen.pid), restored: true })
      return false
    }
    try { fs.unlinkSync(grab) } catch { /* ignore */ }
    log('lock_stale', { pid: Number(stolen.pid) || 0 })
  }
  log('lock_lost', { rounds: 3 })
  return false
}
function releaseLock() {
  if (!lockOwned) return
  try {
    const held = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'))
    if (Number(held && held.pid) === process.pid) fs.unlinkSync(LOCK_PATH)
  } catch { /* ignore */ }
  lockOwned = false
}

// ---------------------------------------------------------------- 启动
// 本次进程的运行时状态（不在 state 文件里）
const target = { file: '', at: 0, beat: 0 }

// 硬 kill 可能留下含正文的 body 临时文件：启动时清掉
function sweepBodyTmp() {
  let n = 0
  try {
    for (const f of fs.readdirSync(STATE_DIR)) {
      if (!BODY_TMP_RE.test(f)) continue
      try { fs.unlinkSync(path.join(STATE_DIR, f)); n++ } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  if (n) log('body_tmp_swept', { count: n })
}

function main() {
  if (!SESSION_ID && !NATIVE_ID) {
    log('not_configured', { hint: 'set MAILBOX_DIRECT_SESSION_ID or MAILBOX_DIRECT_NATIVE_ID' })
    return
  }
  if (!acquireLock()) return // 已有活实例：静默退出 0（不重发、不写状态）
  sweepBodyTmp()
  const loaded = loadState()
  // 只保留本版 schema 的字段（老版本的 nativeId / baselineDone 等一律丢掉，避免把路径或残字段写回）
  const st = {
    version: 3,
    targetHash: (loaded && loaded.targetHash) || '',
    offset: (loaded && loaded.offset) || 0,
    seen: (loaded && loaded.seen) || [],
    cutoffMs: (loaded && loaded.cutoffMs) || 0,
    lastPollOkAt: (loaded && loaded.lastPollOkAt) || '',
  }
  const seen = new Set(st.seen)
  log('start', {
    pid: process.pid, mode: ONCE ? 'once' : 'loop', dryRun: DRY,
    pollMs: POLL_MS, maxText: MAX_TEXT, stateDir: STATE_DIR, hasState: !!loaded, seen: st.seen.length,
  })
  // 测试注入面被使用时要留痕（R-4）：只记短哈希与长度，不记路径
  if (NATIVE_ID) log('env_override', { env: 'MAILBOX_DIRECT_NATIVE_ID', hash8: sha1(NATIVE_ID).slice(0, 8), len: NATIVE_ID.length });

  const tick = () => {
    try { pollOnce(st, seen) } catch (e) { log('poll_error', { err: short(e) }) }
  }
  tick()
  if (ONCE) {
    log('stop', { reason: 'once' })
    releaseLock()
    return
  }
  const timer = setInterval(tick, POLL_MS)
  const shutdown = (sig) => {
    clearInterval(timer)
    log('stop', { reason: sig })
    releaseLock()
    process.exit(0)
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main()
