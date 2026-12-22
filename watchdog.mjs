// watchdog.mjs — 微信中台的看门狗。
//
// 解决三件事：
//   1. 中台进程挂了 / 心跳停了 → 自动拉起，拉起成功后通过中台发一条微信告诉你。
//   2. 连续两次拉起失败 → 走「兜底直发」：不再依赖中台，自己调 iLink 发一条告警（
//      严格限流：6 小时内最多 1 条），因为此时中台死了，别的渠道都到不了你手机。
//   3. 有消息进入 given_up（重试耗尽、放弃投递）→ 通过中台发 P0 告警。
//
// 用法：
//   node watchdog.mjs                 常驻监控（默认 30s 一轮）
//   node watchdog.mjs --once          只检查一轮，退出码 0=健康 10=不健康已处置
//   node watchdog.mjs --once --dry-run  只判断不动作（不重启、不发消息）
//   node watchdog.mjs --config <hub.json>
//
// 停止自动重启：在本目录新建 watchdog.pause（内容随意）。删掉即恢复。
// 这一条很重要——手工维护中台时先建 pause 文件，否则你刚停它就被拉起来。
//
// 安全：绝不打印 token / typing_ticket / context_token 的值，只记是否存在与长度。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const argv = process.argv.slice(2)
const argOf = (name, dflt) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const ONCE = argv.includes('--once')
const DRY = argv.includes('--dry-run')
const NO_EMERGENCY = argv.includes('--no-emergency')
const CONFIG_PATH = argOf('--config', path.join(HERE, 'hub.json'))
const PAUSE_FILE = argOf('--pause-file', path.join(HERE, 'watchdog.pause'))
// 测试用：把 watchdog 自己的日志/状态写到指定目录（默认就在本目录，生产不要传）
const LOG_DIR = argOf('--log-dir', HERE)
// SL-14：兜底直发前复用的信任面常量（与 wechat-hub.mjs 的 S1 常量一致）
const ILINK_HOST = 'ilinkai.weixin.qq.com'
// 与 wechat-hub.mjs 的 validateTrustSurface 同源（watchdog 独立进程，不能 import 中台）：
// 改这三个锚点时两处必须同步，否则兜底直发会被自己的校验拒掉（fail-closed）。
const API_JS_ALLOWED = process.env.WECHAT_HUB_API_JS || path.join(HERE, 'vendor', 'api.js')
const ACCOUNT_DIR_PREFIX = (process.env.WECHAT_HUB_ACCOUNT_DIR || path.join(HERE, 'accounts'))
  .replace(/[\\/]+$/, '') + '/'

const CFG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
const ORCA = process.env.ORCA_BIN || CFG.orcaBin
  || (process.platform === 'win32' ? 'D:/Program Files/Orca/resources/bin/orca.exe' : 'orca')
const STATE_PATH = CFG.statePath
const LOG_PATH = CFG.logPath
const OUTBOX_PATH = CFG.outboxPath
const WD_LOG = path.join(LOG_DIR, 'watchdog-log.jsonl')
const WD_STATE = path.join(LOG_DIR, 'watchdog-state.json')
try { fs.mkdirSync(LOG_DIR, { recursive: true }) } catch { /* ignore */ }

// ---- 阈值 ----
const LOOP_MS = 30_000
const STALE_MS = 3 * (CFG.heartbeatIntervalMs || 30_000) // 心跳超过 3 个周期没更新 = 不健康
// P1：入站循环僵死阈值。默认配置（pollTimeoutMs=35s）下 = 135s，与 R1 冻结值一致；
// 若运维调大 pollTimeoutMs，阈值随之放大，避免「单轮长轮询比阈值还长」造成误杀。
// 只在 hub-state.json.inbound.mode === 'live' 时使用（blocked/stopped/baseline/disabled 永不触发）。
const POLL_TIMEOUT_MS = (() => {
  const v = Number(CFG.inbound && CFG.inbound.pollTimeoutMs)
  return Number.isFinite(v) && v >= 1000 ? v : 35_000
})()
const INBOUND_STALE_MS = Math.max(135_000, 3 * POLL_TIMEOUT_MS + 30_000)
const START_WAIT_MS = 60_000
const MAX_RESTARTS = 2
const EMERGENCY_COOLDOWN_MS = 6 * 3600_000

// ---------------------------------------------------------------- 小工具
function isoLocal(d = new Date()) {
  const off = -d.getTimezoneOffset()
  const s = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${s}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
}
function toMs(v) {
  if (!v) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : null
}
function say(line) {
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false })
  console.log(`[${stamp}] ${line}`)
}
function wlog(obj) {
  try {
    fs.appendFileSync(WD_LOG, JSON.stringify({ at: isoLocal(), ...obj }) + '\n', 'utf8')
  } catch { /* 日志失败不影响主流程 */ }
}
function readJson(p, dflt) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) } catch { return dflt }
}
function loadWdState() {
  return readJson(WD_STATE, { restarts: 0, lastAlertAt: null, emergencyLastAt: null, alertedGivenUp: [] })
}
function saveWdState(st) {
  try { fs.writeFileSync(WD_STATE, JSON.stringify(st, null, 2), 'utf8') } catch { }
}
function pidAlive(pid) {
  const n = Number(pid)
  if (!n || !Number.isFinite(n)) return false
  try { process.kill(n, 0); return true } catch (e) { return e && e.code === 'EPERM' }
}
// 只读 hub-log 尾部，找最后一条事件。用于区分「主动停止」与「崩溃」。
function tailEvents(n = 40) {
  let buf
  try {
    const st = fs.statSync(LOG_PATH)
    const start = Math.max(0, st.size - 256 * 1024)
    const fd = fs.openSync(LOG_PATH, 'r')
    try {
      buf = Buffer.alloc(st.size - start)
      fs.readSync(fd, buf, 0, buf.length, start)
    } finally { fs.closeSync(fd) }
  } catch { return [] }
  const out = []
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch { /* 半行，跳过 */ }
  }
  return out.slice(-n)
}
function outboxStates() {
  const map = new Map()
  let text
  try { text = fs.readFileSync(OUTBOX_PATH, 'utf8') } catch { return map }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row && row.id && row.state) map.set(row.id, row)
  }
  return map
}

// ---------------------------------------------------------------- 健康判断
function probe() {
  const state = readJson(STATE_PATH, null)
  if (!state) return { healthy: false, reason: 'no_state_file', state: null }
  const hbAge = Date.now() - (toMs(state.heartbeatAt) ?? 0)
  const alive = pidAlive(state.pid)
  const events = tailEvents()
  const last = events.length ? events[events.length - 1] : null
  const startedMs = toMs(state.startedAt) ?? 0
  const stoppedGracefully =
    last && last.event === 'stop' && (toMs(last.at) ?? 0) >= startedMs
  if (alive && hbAge <= STALE_MS) {
    const inb = state.inbound
    if (inb && inb.mode === 'live') {
      // F2/SL-3：判据是「循环本身不转了」，不是「poll 没成功」。
      // 断网退避与背压停 poll 期间循环仍在跑（loopAliveAt 每轮刷新），必须不触发；
      // 只有 loopAliveAt 与 lastPollOkAt 双双老化（真僵死）才判 stale。
      const now = Date.now()
      const lastOk = toMs(inb.lastPollOkAt) ?? 0
      const loopAt = toMs(inb.loopAliveAt) ?? 0
      if (now - loopAt > INBOUND_STALE_MS && now - lastOk > INBOUND_STALE_MS) {
        return {
          healthy: false, reason: 'inbound_stale', state, hbAge, alive, last,
          loopAgeMs: now - loopAt, inboundAgeMs: now - lastOk,
        }
      }
    }
    // R2-6：baseline 长期滞留不再由 watchdog 告警（中台侧每累计 FAIL_ALERT_AT 次失败发 P0，
    //       循环整体崩溃也有 inbound_loop_stopped + loop_crashed P0）；watchdog 只负责 live 僵死。
    return { healthy: true, reason: 'ok', state, hbAge, alive, last }
  }
  if (!alive) {
    return {
      healthy: false,
      reason: stoppedGracefully ? 'graceful_stop' : 'process_gone',
      state, hbAge, alive, last,
    }
  }
  return { healthy: false, reason: 'heartbeat_stale', state, hbAge, alive, last }
}

// ---------------------------------------------------------------- 入队（走中台）
// 不自己拼微信请求；写 outbox，由中台去送。字段与 wechat-send.ps1 同一套。
function enqueue({ level, project, title, body, ref = '', type = '' }) {
  const p = (n) => String(n).padStart(2, '0')
  const d = new Date()
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  const id = `msg_${stamp}_${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`
  const row = {
    id,
    level,
    project,
    ref,
    type,
    gateId: '',
    dedupeKey: `${project}:${level}:watchdog:${title}`,
    title,
    body,
    createdAt: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`,
    state: 'queued',
    clientId: `hub-${id.slice(4)}`,
    // P2（契约 G1）：watchdog 的写入口固定带 origin:'watchdog'，否则会被闸门拒收
    origin: 'watchdog',
  }
  fs.appendFileSync(OUTBOX_PATH, JSON.stringify(row) + '\n', 'utf8')
  return id
}

// ---------------------------------------------------------------- 兜底直发
// 只有「中台死了 + 两次拉起都失败」才会走到这里。此时没有别的渠道能到你手机，
// 所以这里允许直接调 iLink —— 代价是重新出现一处凭据读取面，故用硬限流压制：
// 6 小时最多 1 条，且内容固定模板，不接受外部输入。
let apiMod = null
function recordEmergencyAttempt() {
  const st = loadWdState()
  st.emergencyLastAt = isoLocal()
  saveWdState(st)
}
// SL-14：兜底直发不经过 hub 的 validateTrustSurface，这里复用同一组白名单常量
function emergencyTrustCheck(acct) {
  const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase()
  try {
    const apiReal = norm(fs.realpathSync(CFG.apiJsPath))
    if (apiReal !== norm(API_JS_ALLOWED)) return 'api_js_path_not_allowed'
    const accReal = norm(fs.realpathSync(CFG.accountFile))
    if (!accReal.startsWith(norm(ACCOUNT_DIR_PREFIX))) return 'account_path_not_allowed'
    const u = new URL(String(acct.baseUrl || `https://${ILINK_HOST}`))
    if (u.protocol !== 'https:' || u.hostname !== ILINK_HOST) return 'baseUrl_not_allowed'
    if (u.port && u.port !== '443') return 'baseUrl_port_not_allowed'
    return null
  } catch { return 'trust_check_error' }
}

async function emergencySend(text) {
  const st = loadWdState()
  const lastMs = toMs(st.emergencyLastAt) ?? 0
  if (Date.now() - lastMs < EMERGENCY_COOLDOWN_MS) {
    const waitMin = Math.ceil((EMERGENCY_COOLDOWN_MS - (Date.now() - lastMs)) / 60000)
    return { ok: false, reason: 'cooldown', waitMin }
  }
  if (DRY) return { ok: false, reason: 'dry_run' }
  let acct
  try {
    acct = JSON.parse(fs.readFileSync(CFG.accountFile, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return { ok: false, reason: 'account_unreadable' }
  }
  if (!acct.token || !acct.userId) return { ok: false, reason: 'account_incomplete' }
  const trust = emergencyTrustCheck(acct)
  if (trust) {
    wlog({ event: 'emergency_blocked', reason: trust })
    return { ok: false, reason: 'trust_check_failed', detail: trust }
  }
  // R2-5：前置校验（账号可读 + 信任面）通过后才记 6h 冷却 —— 误配置不会把冷却窗烧掉。
  // 冷却按「尝试」记（不按成功），避免一发失败就疯狂重试把账号打爆。
  recordEmergencyAttempt()
  try {
    if (!apiMod) {
      process.env.OPENCLAW_LOG_LEVEL = 'FATAL'
      apiMod = await import(pathToFileURL(CFG.apiJsPath).href)
    }
    let contextToken = ''
    try {
      const r = await apiMod.getConfig({
        baseUrl: acct.baseUrl, token: acct.token, ilinkUserId: acct.userId, timeoutMs: 10000,
      })
      if (r && typeof r.typing_ticket === 'string' && r.typing_ticket) contextToken = r.typing_ticket
    } catch { /* 拿不到 ticket 就裸发 */ }
    const msg = {
      from_user_id: '',
      to_user_id: acct.userId,
      client_id: `watchdog-${Date.now()}`,
      message_type: 2,
      message_state: 2,
      item_list: [{ type: 1, text_item: { text } }],
    }
    if (contextToken) msg.context_token = contextToken
    const resp = await apiMod.sendMessage({
      baseUrl: acct.baseUrl, token: acct.token, body: { msg }, timeoutMs: 15000,
    })
    // 判定与中台 judgeResponse 完全对齐：ret/errcode 非 0 才算失败；
    // 缺 message_id 算失败。ret 为 undefined 不等于失败（实测 iLink 有时不回 ret）。
    const ret = resp && resp.ret !== undefined && resp.ret !== null ? Number(resp.ret) : null
    const errcode = resp && resp.errcode !== undefined && resp.errcode !== null ? Number(resp.errcode) : null
    const mid = resp ? (resp.message_id ?? resp.msg_id ?? resp.svr_id) : null
    if ((ret === null || ret === 0) && (errcode === null || errcode === 0) && mid) {
      wlog({ event: 'emergency_sent', messageId: String(mid), ticket: Boolean(contextToken), ret })
      return { ok: true, messageId: String(mid) }
    }
    wlog({ event: 'emergency_failed', ret, errcode, hasMessageId: Boolean(mid) })
    return { ok: false, reason: 'bad_response', ret, errcode }
  } catch (err) {
    wlog({ event: 'emergency_failed', err: String(err && err.message || err).slice(0, 200) })
    return { ok: false, reason: 'exception' }
  }
}

// ---------------------------------------------------------------- 重启
function killOld(pid) {
  if (!pidAlive(pid)) return true
  try { process.kill(Number(pid), 'SIGTERM') } catch { }
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 300'], { stdio: 'ignore', windowsHide: true })
  }
  try { process.kill(Number(pid), 'SIGKILL') } catch { }
  const hard = Date.now() + 3000
  while (Date.now() < hard) {
    if (!pidAlive(pid)) return true
    spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 300'], { stdio: 'ignore', windowsHide: true })
  }
  return !pidAlive(pid)
}

function startHub() {
  const hub = path.join(HERE, 'wechat-hub.mjs').replace(/\\/g, '/')
  const worktree = process.env.WECHAT_HUB_WORKTREE || CFG.orcaWorktree || ''
  const title = process.env.WECHAT_HUB_TERMINAL_TITLE || CFG.orcaTerminalTitle || '微信中台'
  if (!worktree) return { ok: false, handle: '', out: 'orca_worktree_not_configured' }
  // 测试用：把额外的 hub 参数塞进启动命令（例如 --config <临时配置>），生产不用。
  // SL-13：这是 env -> 命令行的注入面，只在本机已可写环境下有意义；生产请勿设置该变量。
  const extra = process.env.WATCHDOG_HUB_ARGS || ''
  const args = [
    'terminal', 'create',
    '--worktree', worktree,
    '--title', title,
    '--command', `node ${hub}${extra ? ` ${extra}` : ''}`,
    '--keep-open',
    '--json',
  ]
  const r = spawnSync(ORCA, args, { encoding: 'utf8', timeout: 45000, windowsHide: true })
  const out = `${r.stdout || ''}${r.stderr || ''}`
  const m = /term_[0-9a-f-]{36}/i.exec(out)
  return { ok: r.status === 0, handle: m ? m[0] : '', out: out.slice(0, 400) }
}

// 第三层守护用：Orca 没在跑 / 还没就绪时，中台本来就不可能活着，别把这种情况
// 当成「中台故障」去连拉两次再发 P0；等 Orca 回来（Orca 重启或开机后用户打开它）。
function orcaReady() {
  try {
    const r = spawnSync(ORCA, ['status', '--json'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    if (!r || r.status !== 0) return false
    const text = String(r.stdout || '').trim()
    if (!text) return false
    const o = JSON.parse(text)
    const res = o && o.result
    if (!res) return false
    const app = res.app || {}
    const runtime = res.runtime || {}
    return app.running === true && runtime.reachable === true && runtime.state === 'ready'
  } catch { return false }
}

function waitForHealthy(oldPid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 500'], { stdio: 'ignore', windowsHide: true })
    const p = probe()
    if (p.healthy && p.state && Number(p.state.pid) !== Number(oldPid)) return p
  }
  return null
}

// ---------------------------------------------------------------- 一轮
const alertedGivenUp = new Set()
let waitOrcaSince = null

async function tick() {
  if (fs.existsSync(PAUSE_FILE)) {
    return { action: 'paused', healthy: null }
  }
  const p = probe()
  const st = loadWdState()

  // --- 1) given_up 告警（中台活着时才谈得上入队送达）---
  const now = Date.now()
  if (p.healthy) {
    const map = outboxStates()
    for (const [id, row] of map) {
      if (row.state !== 'given_up') continue
      if (alertedGivenUp.has(id) || st.alertedGivenUp.includes(id)) continue
      const body = [
        '【P0 需决策】有一条微信消息放弃投递',
        '项目：微信中台',
        '事项：watchdog',
        '类型：given_up',
        '————————',
        `消息 id：${id}`,
        `原因：${row.reason || '未知'}`,
        `尝试次数：${row.attempt ?? '未知'}`,
        '————————',
        '这条内容没有送达。看详情：node wechat-hub.mjs status --id ' + id,
      ].join('\n')
      if (!DRY) {
        enqueue({ level: 'P0', project: '微信中台', title: '消息放弃投递', body, type: 'given_up', ref: id })
        st.alertedGivenUp.push(id)
        saveWdState(st)
        wlog({ event: 'given_up_alerted', id })
      }
      alertedGivenUp.add(id)
      return { action: DRY ? 'would_alert_given_up' : 'alerted_given_up', id }
    }
  }

  if (p.healthy) {
    if (st.restarts > 0) { st.restarts = 0; saveWdState(st) }
    return { action: 'ok', hbAge: p.hbAge, pid: p.state.pid }
  }

  // 不健康但 Orca 不在：不是中台故障，等 Orca 回来再拉起（只在开始时记一条日志，防刷屏）
  if (!orcaReady()) {
    if (!waitOrcaSince) {
      waitOrcaSince = Date.now()
      wlog({ event: 'wait_orca_start', reason: p.reason })
      say('Orca 未运行或未就绪，等待 Orca 回来后拉起中台')
    }
    return { action: 'wait_orca', reason: p.reason }
  }
  if (waitOrcaSince) {
    wlog({ event: 'wait_orca_end', waitedMs: Date.now() - waitOrcaSince })
    waitOrcaSince = null
  }

  // --- 2) 不健康 ---
  say(`不健康：${p.reason}（心跳 ${p.hbAge === undefined ? '?' : Math.round(p.hbAge / 1000)}s 前，进程${p.alive ? '在' : '不在'}）`)
  if (DRY) {
    wlog({ event: 'dry_would_restart', reason: p.reason })
    return { action: 'would_restart', reason: p.reason }
  }

  const oldPid = p.state ? p.state.pid : null
  // 掉线起点用「最后一次心跳」，不能用 startedAt —— startedAt 是进程启动时间，
  // 一个跑了几小时才崩的进程会算出「掉线 176 分钟」这种明显错误。
  const downSinceMs = p.state && p.state.heartbeatAt ? toMs(p.state.heartbeatAt) : null
  let restarted = null
  let lastErr = ''

  for (let i = 1; i <= MAX_RESTARTS; i += 1) {
    wlog({ event: 'restart_attempt', n: i, reason: p.reason, oldPid })
    if (p.alive && (p.reason === 'heartbeat_stale' || p.reason === 'inbound_stale')) {
      const killed = killOld(oldPid)
      wlog({ event: 'killed_hung', oldPid, killed, reason: p.reason })
    }
    const s = startHub()
    if (!s.ok) {
      lastErr = s.out
      wlog({ event: 'start_failed', n: i, out: s.out })
      say(`第 ${i} 次拉起失败：${s.out.slice(0, 120)}`)
      continue
    }
    const hp = waitForHealthy(oldPid, START_WAIT_MS)
    if (hp) {
      restarted = { pid: hp.state.pid, handle: s.handle }
      break
    }
    lastErr = 'started_but_no_heartbeat'
    wlog({ event: 'start_no_heartbeat', n: i, handle: s.handle })
    say(`第 ${i} 次拉起了但心跳没回来`)
  }

  if (restarted) {
    st.restarts = (st.restarts || 0) + 1
    st.lastAlertAt = isoLocal()
    saveWdState(st)
    const downSec = downSinceMs ? Math.max(1, Math.round((Date.now() - downSinceMs) / 1000)) : null
    const downText = downSec === null ? null
      : downSec < 120 ? `掉线约：${downSec} 秒`
      : `掉线约：${Math.round(downSec / 60)} 分钟`
    const queued = outboxStates()
    const pending = [...queued.values()].filter((r) => r.state === 'queued').length
    const body = [
      '【P1 进展】微信中台掉线，已自动恢复',
      '项目：微信中台',
      '事项：watchdog',
      '类型：alert',
      '————————',
      `原因：${p.reason === 'graceful_stop' ? '被正常停止' : p.reason === 'heartbeat_stale' ? '进程卡死（心跳停滞）' : p.reason === 'inbound_stale' ? '入站轮询僵死' : '进程消失（崩溃/被杀）'}`,
      downText,
      `处置：已自动拉起，pid ${restarted.pid}`,
      `影响：期间排队 ${pending} 条，正在投递`,
      '————————',
      '本条由 watchdog 自动发出，无需回复。',
    ].filter(Boolean).join('\n')
    enqueue({ level: 'P1', project: '微信中台', title: p.reason === 'inbound_stale' ? '入站轮询僵死已自动恢复' : '中台掉线已自动恢复', body, type: 'alert' })
    wlog({ event: 'restarted', pid: restarted.pid, handle: restarted.handle, reason: p.reason })
    say(`已拉起：pid ${restarted.pid}`)
    return { action: 'restarted', pid: restarted.pid }
  }

  // 拉起失败期间 Orca 自己没了/正在重启 → 不算中台故障，等下一轮
  if (!orcaReady()) {
    wlog({ event: 'orca_lost_during_restart', reason: p.reason, lastErr: String(lastErr).slice(0, 200) })
    say('拉起期间 Orca 不可用，等待 Orca 回来后重试')
    return { action: 'wait_orca', reason: p.reason }
  }

  // --- 3) 拉不起来 → 兜底直发 ---
  wlog({ event: 'restart_exhausted', reason: p.reason, lastErr })
  say('两次拉起都失败，走兜底直发')
  const text = [
    '【P0 需决策】微信中台已经连续两次拉起失败',
    '项目：微信中台',
    '————————',
    `原因：${p.reason}`,
    `最近错误：${String(lastErr).slice(0, 120) || '未知'}`,
    '',
    '这条消息由 watchdog 绕过中台直接发出，因为中台已经起不来。',
    '请回到电脑前检查，或直接跟 agent 说话。',
  ].join('\n')
  const e = NO_EMERGENCY ? { ok: false, reason: 'disabled' } : await emergencySend(text)
  wlog({ event: 'emergency_result', ...e })
  return { action: 'restart_failed', emergency: e }
}

// ---------------------------------------------------------------- 主循环
if (ONCE) {
  const r = await tick()
  console.log(JSON.stringify(r, null, 2))
  process.exit(r.action === 'ok' || r.action === 'paused' || r.action === 'would_restart' ||
    r.action === 'would_alert_given_up' || r.action === 'wait_orca' ? 0 : 10)
}

say(`watchdog 启动：每 ${LOOP_MS / 1000}s 检查一次，心跳阈值 ${STALE_MS / 1000}s，入站僵死阈值 ${INBOUND_STALE_MS / 1000}s，配置 ${CONFIG_PATH}`)
wlog({ event: 'watchdog_start', loopMs: LOOP_MS, staleMs: STALE_MS })
let busy = false
setInterval(async () => {
  if (busy) return
  busy = true
  try {
    const r = await tick()
    if (r.action !== 'ok') say(`动作：${r.action}`)
  } catch (err) {
    wlog({ event: 'tick_error', err: String(err && err.message || err).slice(0, 300) })
    say(`检查出错：${err && err.message}`)
  } finally {
    busy = false
  }
}, LOOP_MS)
await tick()
