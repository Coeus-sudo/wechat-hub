#!/usr/bin/env node
// wechat-hub.mjs — 微信中台（WeChat Hub）：出站队列 + 入站长轮询。
//
// 出站：消费 outbox.jsonl 的 queued 事件 → 调适配器 sendMessage → 回写状态。
// 入站（hub.json.inbound.enabled 开关，默认 false）：长轮询适配器 getUpdates
//   → 落 inbox.jsonl → 身份校验 → 串行转发给 Orca bot；回执优先用入站 context_token。
//
// 文档：README.md、docs/architecture.md、docs/configuration.md、docs/protocol.md、docs/security.md
// 绝不打印 token / typing_ticket / context_token / from_user_id / to_user_id / 账号 userId 的值。
//
//   node wechat-hub.mjs [--config <hub.json>] [--dry-run]
//   node wechat-hub.mjs status [--id <msg_id>] [--json] [--config <hub.json>]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { attemptSendMedia, validateSendPath, downloadInboundMedia, sweepMediaDir, inboundDirOf } from './media.mjs';
import {
  COMMAND_TABLE, parseCommand, parseRemindTime, splitRemindArgs, formatUsage, loadCommands,
} from './commands.mjs';
import {
  loadReminders, saveReminders, dueReminders, upsertReminder, cleanReminders, pendingCount, emptyReminders,
} from './reminders.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = path.join(SCRIPT_DIR, 'hub.json');
const LEVEL_RANK = { P0: 0, P1: 1, P2: 2 };
const RESUMABLE = new Set(['queued', 'throttled', 'retried']);
const MAINDEDUPE_STATES = new Set(['queued', 'throttled', 'sending', 'retried', 'delivered']);
// ------------------------------------------------------- P2 出站闸门常量（契约 §2/§3）
// 白名单：只有这三类写入方允许发微信。回滚到「不校验」= 把下一行 GATE_ENABLED 改成 false。
const ORIGIN_ALLOWLIST = new Set(['hub', 'watchdog', 'gateway']);
const GATE_ENABLED = true;
// P2：ack 出站行的 ref 前缀（原先是 5 处手拼 `inbound:`）
const ACK_REF_PREFIX = 'inbound:';
// 安全 S1 双保险：已被闸门拒收的 id 不得通过「追加状态行」拉回这些可发送状态。
// 只对这 4 个状态生效（queued/throttled/retried 在 RESUMABLE 里、sending 直通 attemptPart），
// 不影响 deduped / given_up / delivered / rejected 等既有 last-wins 语义。
const REJECTED_REVIVE_STATES = new Set(['queued', 'throttled', 'retried', 'sending']);

// S1 信任面常量：不取自 hub.json，避免「改配置即改信任边界」。
// 可用环境变量覆盖（部署文档见 docs/configuration.md）。
const ILINK_HOST = 'ilinkai.weixin.qq.com';
const API_JS_ALLOWED = process.env.WECHAT_HUB_API_JS || path.join(SCRIPT_DIR, 'vendor', 'api.js');
const ACCOUNT_DIR_PREFIX = (process.env.WECHAT_HUB_ACCOUNT_DIR || path.join(SCRIPT_DIR, 'accounts'))
  .replace(/[\\/]+$/, '') + '/';
// S5 id 字符集（出站行 id 由 wechat-send.ps1 生成，符合此集合）
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

// ------------------------------------------------------- P1 入站常量（契约 §3.5/§3.9）
// Orca CLI：与 watchdog.mjs 的 ORCA 常量保持一致
const ORCA_PATH = process.env.ORCA_BIN || (process.platform === 'win32' ? 'D:/Program Files/Orca/resources/bin/orca.exe' : 'orca');
// --from 必须是 term_ 前缀 + 36 字符 UUID（G2：STATE.handle 已含 term_ 前缀，禁止再拼一次）
const HANDLE_RE = /^term_[0-9a-fA-F-]{36}$/;
// --chat 必须是 GUID（G6：为空/非法即拒分发，绝不回退到“新开 chat”或省略该参数）
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// 媒体落地目录覆盖（§1.7：路径覆盖，不是信任锚；白名单权限来自配置里的 allowDirs）
const MEDIA_DIR_OVERRIDE = process.env.WECHAT_HUB_MEDIA_DIR || '';
// 分发正文临时文件目录（启动时 mkdir，spawn 终态后清理）
const BODY_DIR = process.env.WECHAT_HUB_BODY_DIR || path.join(SCRIPT_DIR, 'tmp', 'wechat-inbound');
// RS2 测试逃生门只允许这一个桩目录（SL-5：agent 可写的工作区目录一律不在白名单内；
// 验收脚本启动前把 api.js / fake-orca.mjs 复制到该目录）
const STUB_DIR = (process.env.WECHAT_HUB_STUB_DIR || path.join(SCRIPT_DIR, 'tmp', 'stub')) + path.sep;
// SL-5：测试用假 orca 固定此路径，不再接受任意命令字符串
const TEST_ORCA_SCRIPT = path.join(STUB_DIR, 'fake-orca.mjs');

// 入站配置默认值（契约 §3.3，默认值即契约；hub.json 只增不改）
const INBOUND_DEFAULTS = {
  enabled: false,
  inboxPath: path.join(SCRIPT_DIR, 'inbox.jsonl'),
  inboxArchivePath: path.join(SCRIPT_DIR, 'inbox-archive.jsonl'),
  inboundStatePath: path.join(SCRIPT_DIR, 'inbound-state.json'),
  dispatchMode: 'live',
  pollTimeoutMs: 35000,
  baselinePollTimeoutMs: 5000,
  maxBaselineRounds: 30,
  maxBaselineMessages: 500,
  maxGapMs: 600000,
  retryDelayMs: 2000,
  // R1 修订：删 backoffMaxMs —— 退避固定 30s（常量 BACKOFF_FIXED_MS），避免与 watchdog 阈值冲突
  maxInboundChars: 4000,
  contextTtlMs: 480000,
  dedupeCapacity: 4096,
  requireToUserId: false,
  forceBaseline: false,
  // P2（契约 §4.3/§5）：慢回复自动回执的时间参数（毫秒），测试里用 hub.json 覆盖成小值
  ackDelayMs: 20000,
  ackRateLimitMs: 300000,
  // F4：baseline 结束时若有归档，经 outbox 入队一条 P1 提示（只含条数与时间范围，不含原文）
  notifyArchivedOnBaseline: true,
  nonTextReplyCooldownMs: 600000,
  groupAlertCooldownMs: 3600000,
  fromMismatchAlertCooldownMs: 3600000,
  dispatch: {
    botName: '',
    chatId: '',
    timeoutMs: 30000,
    maxPendingDispatch: 20,
  },
};

const CFG = {
  accountFile: '',
  apiJsPath: '',
  outboxPath: '',
  logPath: '',
  statePath: '',
  windowLogPath: '',
  windowSampleMaxAgeMs: 7200000,
  dedupeWindowMs: 1800000,
  coalesceMs: 3000,
  pollIntervalMs: 1000,
  heartbeatIntervalMs: 30000,
  minSendIntervalMs: 1500,
  burstWindowMs: 120000,
  burstMax: 15,
  rateLimitWindowMs: 3600000,
  rateLimits: { P0: 0, P1: 6, P2: 2 },
  maxAttempts: 5,
  backoffBaseMs: 30000,
  backoffMaxMs: 1800000,
  staleSendingMs: 90000,
  maxCharsPerMessage: 1500,
  sendTimeoutMs: 15000,
  useTypingTicketFallback: true,
  dryRun: false,
  // S4 / S5 / CX18：输入上限与脱敏保留量（可增，不是新契约键）
  maxLineBytes: 1048576,
  maxBodyChars: 20000,
  maxIdLen: 64,
  secretKeepTickets: 8,
  // 以下键供配套组件（watchdog / wechat-ask.ps1）读取；在此登记，避免 unknown_key 告警
  orcaBin: '',
  orcaWorktree: '',
  orcaTerminalTitle: '微信中台',
  gatewayChatId: '',
  // WP3：指令集与提醒表（路径默认脚本同目录；deploy 侧文件不进仓库）
  commandsPath: path.join(SCRIPT_DIR, 'commands.json'),
  remindersPath: path.join(SCRIPT_DIR, 'reminders.json'),
  reminderRetainDays: 7,
  // P1：入站配置（loadConfig 会把 hub.json.inbound 浅合并进来；嵌套 dispatch 单独合并）
  inbound: { ...INBOUND_DEFAULTS, dispatch: { ...INBOUND_DEFAULTS.dispatch } },
  // 媒体（hub.json.media 浅合并；env WECHAT_HUB_MEDIA_DIR 覆盖 dir）。
  // 下列带 * 的 4 个策略键是**内置默认值**，部署侧**只能**在 commands.json.media 里配（单源，复审 C2）；
  // 在 hub.json.media 里写它们会被告警并忽略（见 loadConfig）。
  media: {
    dir: path.join(SCRIPT_DIR, 'tmp', 'wechat-media'),
    timeoutMs: 90000,
    inboundMaxBytes: 20971520,
    retainDays: 7,
    retainMaxBytes: 536870912,
    minSendIntervalMs: 60000,
    quotaPerHour: 6,
    // * 策略键：内置默认值，只能在 commands.json.media 覆盖（allowDirs 默认空 = 媒体发送 fail-closed）
    //   单条媒体数固定 1（mediaMaxItems 是常量），没有 maxItemsPerMessage 配置键
    allowDirs: [],
    maxBytes: 10485760,
    allowedExt: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'],
  },
};
// 只能出现在 commands.json.media 的 4 个策略键（复审 C2）
const MEDIA_POLICY_KEYS = ['allowDirs', 'maxBytes', 'allowedExt'];
// hub.json.media 里允许出现的运行参数键（其余一律按 unknown_key 告警，与 commands.json 的未知键口径一致）
const MEDIA_RUNTIME_KEYS = ['dir', 'timeoutMs', 'inboundMaxBytes', 'retainDays', 'retainMaxBytes', 'minSendIntervalMs', 'quotaPerHour'];

// ---------------------------------------------------------------- CLI args
const ARGV = process.argv.slice(2);
const ARGS = { cmd: 'run', config: null, dryRun: false, id: null, json: false };
for (let i = 0; i < ARGV.length; i += 1) {
  const a = ARGV[i];
  if (a === 'status') { ARGS.cmd = 'status'; continue; }
  if (a === '--config') { ARGS.config = ARGV[++i] ?? null; continue; }
  if (a === '--dry-run' || a === '--dryRun') { ARGS.dryRun = true; continue; }
  if (a === '--id') { ARGS.id = ARGV[++i] ?? null; continue; }
  if (a === '--json') { ARGS.json = true; continue; }
  if (a === '--help' || a === '-h') { ARGS.cmd = 'help'; continue; }
}
const CONFIG_PATH = ARGS.config ? path.resolve(ARGS.config) : DEFAULT_CONFIG_PATH;

// ------------------------------------------------------- secrets / redaction
// S8 + RX7：单数组脱敏。下标 0 固定放 token（永久），其后是最近 N 个 typing_ticket（FIFO）。
const SECRETS = [];
function addSecret(v) {
  if (typeof v === 'string' && v.length >= 8) SECRETS[0] = v;
}
function addTicket(v) {
  if (typeof v !== 'string' || v.length < 8) return;
  if (SECRETS.indexOf(v) !== -1) return;
  SECRETS.push(v);
  while (SECRETS.length > 1 + CFG.secretKeepTickets) SECRETS.splice(1, 1);
}
function redactStr(s) {
  let out = String(s);
  for (const sec of SECRETS) {
    if (sec && out.includes(sec)) out = out.split(sec).join(`<redacted:len=${sec.length}>`);
  }
  return out;
}
function redactDeep(v) {
  if (typeof v === 'string') return redactStr(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v)) o[k] = redactDeep(v[k]);
    return o;
  }
  return v;
}
// S5 + RS1：外部可控串进 stdout 前一律过滤控制字符并限长（防终端 ANSI 欺骗）。
function safeStr(v, max) {
  return String(v ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, max || 80);
}
function safeId(v) { return safeStr(v, CFG.maxIdLen); }
// P1：sha256 前 8 位（仅用于跨消息比对“是否同一人”，不可逆，不落原值）
function hash8(v) {
  try { return crypto.createHash('sha256').update(String(v ?? ''), 'utf8').digest('hex').slice(0, 8); } catch { return null; }
}
function emit(line) {
  try { process.stdout.write(redactStr(line) + '\n'); } catch { /* ignore */ }
}
function warn(line) {
  try { process.stderr.write(redactStr(line) + '\n'); } catch { /* ignore */ }
}

// ------------------------------------------------------------------- utils
function pad2(n) { return String(n).padStart(2, '0'); }
function isoLocal(d) {
  const t = d instanceof Date ? d : new Date(d ?? Date.now());
  const off = -t.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}T` +
    `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function toMs(v) { const n = Date.parse(v); return Number.isFinite(n) ? n : null; }
function parsePart(s) {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(String(s ?? ''));
  return m ? { n: Number(m[1]), total: Number(m[2]) } : null;
}
function normPath(p) { return String(p).replace(/\\/g, '/').toLowerCase(); }

// ------------------------------------------------------------- config / account
let ACCT = null;
function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch {
    warn('config_error reason=read_failed');
    return false;
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    warn('config_error reason=parse_failed');
    return false;
  }
  const warnings = [];
  for (const k of Object.keys(j)) {
    // RS4：不做原型链注入（`__proto__` 赋值会走 Object.prototype setter）
    if (k === '__proto__' || k === 'constructor' || k === 'prototype' || k.startsWith('__')) {
      warnings.push({ event: 'config_error', id: null, reason: 'unknown_key', key: safeStr(k, 40) });
      continue;
    }
    if (k === 'rateLimits' && j[k] && typeof j[k] === 'object') {
      CFG.rateLimits = { ...CFG.rateLimits, ...j[k] };
    } else if (k === 'media' && j[k] && typeof j[k] === 'object') {
      // 复审 C2：媒体策略 3 键**单源**在 commands.json.media（冻结 §1.4）。hub.json.media 只放运行参数
      // （dir/timeoutMs/inboundMaxBytes/retainDays/retainMaxBytes/minSendIntervalMs/quotaPerHour）。
      //   写策略键 → unknown_key_media_policy_moved + 忽略（fail-closed：allowDirs 不会因此变宽）；
      //   写别的未知子键（比如已删除的 maxItemsPerMessage）→ unknown_key + 忽略（与 commands.json 同口径）。
      const raw = { ...j[k] };
      for (const sub of Object.keys(raw)) {
        if (MEDIA_RUNTIME_KEYS.includes(sub)) continue;
        const moved = MEDIA_POLICY_KEYS.includes(sub);
        warnings.push({
          event: 'config_error', id: null,
          reason: moved ? 'unknown_key_media_policy_moved' : 'unknown_key',
          key: `media.${sub}`, source: 'hub.json.media',
        });
        delete raw[sub];
      }
      CFG.media = { ...CFG.media, ...raw };
    } else if (k === 'inbound' && j[k] && typeof j[k] === 'object') {
      // P1：inbound 整体合并入默认值（缺键用默认值，未知子键只落值不报错）
      const raw = j[k];
      const dispatch = (raw.dispatch && typeof raw.dispatch === 'object')
        ? { ...INBOUND_DEFAULTS.dispatch, ...raw.dispatch }
        : { ...INBOUND_DEFAULTS.dispatch };
      CFG.inbound = { ...INBOUND_DEFAULTS, ...raw, dispatch };
    } else {
      // CX11：未知键留痕（不退出，仅告警）；MX1：QUIET（status）不记
      if (!(k in CFG)) warnings.push({ event: 'config_error', id: null, reason: 'unknown_key', key: safeStr(k, 40) });
      CFG[k] = j[k];
    }
  }
  if (ARGS.dryRun) CFG.dryRun = true;
  // 环境变量覆盖媒体目录（§1.7）；放最后，优先级最高
  if (MEDIA_DIR_OVERRIDE) CFG.media.dir = MEDIA_DIR_OVERRIDE;
  // MX3 变体：配置告警等所有键都赋完（logPath 已就位）再落盘，否则会因 logPath 为空而丢日志
  for (const w of warnings) logEvent(w);
  return true;
}
function loadAccount() {
  const a = JSON.parse(fs.readFileSync(CFG.accountFile, 'utf8'));
  ACCT = {
    baseUrl: String(a.baseUrl || `https://${ILINK_HOST}`),
    userId: String(a.userId || ''),
    token: String(a.token || ''),
  };
  addSecret(ACCT.token);
  addTicket(a.typing_ticket);
  if (!ACCT.token || !ACCT.userId) throw new Error('account_incomplete');
}
// RS2：`WECHAT_HUB_TEST_STUB=1` 的唯一判定处（validateTrustSurface 里置位）。
// 置位时允许 apiJsPath 指向 `WECHAT_HUB_STUB_DIR`（默认 <repo>/tmp/stub）下的桩模块，
// 并在 start / config_error 里留痕 stubMode:true。**生产启动绝不要设这个变量**（docs/security.md）。
let TEST_STUB = false;
// S1：配置面三道校验。返回 null 表示通过，否则返回机器可读的拒绝原因。
function validateTrustSurface() {
  let u;
  try { u = new URL(ACCT.baseUrl); } catch { return 'baseUrl_invalid'; }
  if (u.protocol !== 'https:') return 'baseUrl_scheme_not_https';
  if (u.hostname !== ILINK_HOST) return 'baseUrl_host_not_allowed';
  if (!(u.port === '' || u.port === '443')) return 'baseUrl_port_not_allowed'; // RS6
  let apiReal;
  try { apiReal = normPath(fs.realpathSync(CFG.apiJsPath)); } catch { return 'api_js_missing'; }
  TEST_STUB = process.env.WECHAT_HUB_TEST_STUB === '1';
  if (TEST_STUB) {
    // RS2 / SL-5：即使是测试逃生门，也只允许指向唯一的生产桩目录
    if (!apiReal.startsWith(normPath(STUB_DIR))) return 'api_js_stub_path_not_allowed';
  } else if (apiReal !== normPath(API_JS_ALLOWED)) {
    return 'api_js_path_not_allowed';
  }
  let accReal;
  try { accReal = normPath(fs.realpathSync(CFG.accountFile)); } catch { return 'account_file_missing'; }
  if (!accReal.startsWith(normPath(ACCOUNT_DIR_PREFIX))) return 'account_path_not_allowed';
  return null;
}

// ------------------------------------------------------------------ log/state
// MX1：QUIET 由 `status` 子命令置位——status 必须严格只读（不写 hub-log、不污染 stdout）。
let QUIET = false;
let logWriteFailed = false;
function logEvent(ev) {
  if (QUIET) return;
  const row = { at: isoLocal(), event: ev.event, id: ev.id ?? null, ...ev };
  let fileOk = false;
  try {
    const fd = fs.openSync(CFG.logPath, 'a');
    try { fs.writeSync(fd, JSON.stringify(redactDeep(row)) + '\n'); } finally { fs.closeSync(fd); }
    fileOk = true;
  } catch { fileOk = false; }
  // MX3：落盘失败（典型：数据目录尚未创建）降级为 stderr + stdout，保证运维至少能在终端看到
  if (!fileOk && !logWriteFailed) {
    logWriteFailed = true;
    warn('log_write_failed reason=file_unavailable (config_error 可能只在 stdout)');
  }
  emit(`[hub] ${row.event}${row.id ? ' id=' + safeId(row.id) : ''}${row.reason ? ' reason=' + safeStr(row.reason, 40) : ''}`);
}
function appendOutbox(obj) {
  // 与入站共用同一写盘路径（脱敏 + 单行 append）；目录由 daemon 启动时创建
  appendJsonl(CFG.outboxPath, obj);
}

let STATE = { handle: '', pid: process.pid, startedAt: isoLocal(), heartbeatAt: isoLocal(), lastError: null, inbound: null };
// P1：原子写 JSON（从 writeState 抽出，契约 §3.2）。tmp+rename（3 次重试 50ms）+ 直写降级。
function atomicWriteJson(file, obj, failReason) {
  const body = JSON.stringify(obj);
  // 安全 L-c：临时名**随机** + `wx`（O_EXCL）独占创建，撞名就换一个名字（与媒体/正文临时文件同策略）。
  // 旧写法 `<file>.tmp-<pid>` 可预测：本机其它进程可以预先占位（或放一个指向别处的符号链接）把写入引走。
  let tmp = '';
  let fd = null;
  try {
    for (let i = 0; i < 5 && fd === null; i += 1) {
      tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
      try {
        fd = fs.openSync(tmp, 'wx', 0o600);
      } catch (e) {
        if (e && e.code === 'EEXIST') continue;
        throw e;
      }
    }
    if (fd === null) throw new Error('tmp_create_failed');
    fs.writeSync(fd, body);
    fs.closeSync(fd);
    fd = null;
    for (let i = 0; i < 3; i += 1) {
      try { fs.renameSync(tmp, file); tmp = ''; return true; } catch {
        if (i === 2) break;
        sleepSync(50);
      }
    }
  } catch { /* fallthrough */ }
  if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  logEvent({ event: 'config_error', id: null, reason: failReason || 'state_write_rename_failed', fallback: 'direct_overwrite' });
  let ok = false;
  try { fs.writeFileSync(file, body, 'utf8'); ok = true; } catch { ok = false; }
  if (tmp) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } }
  return ok;
}
function writeState() {
  const body = {
    handle: STATE.handle,
    pid: STATE.pid,
    startedAt: STATE.startedAt,
    heartbeatAt: STATE.heartbeatAt,
    ...(STATE.lastError ? { lastError: redactDeep(STATE.lastError) } : {}),
    // P1：入站健康度（watchdog 只看 mode==='live' 时的 lastPollOkAt）；绝不写上游游标值
    ...(STATE.inbound ? { inbound: redactDeep(STATE.inbound) } : {}),
  };
  atomicWriteJson(CFG.statePath, body, 'state_write_rename_failed');
}

// ---------------------------------------------------------------- msg state
// 内存态只保留投递需要的东西；outbox 行里的 project/title/ref/type/gateId
// 是给人和 status 看的元数据，hub 自身不消费（CX7）。
const msgs = new Map();
let inflight = null;
// P2（契约 G4 / 安全 S3）：ref -> 最近一次 state（last-wins per ref）。由 applyLine 统一维护
// （replay 与增量读都走它），供「20 秒内是否已有同 ref 的有效出站行」判定使用。
// 与仓库先例一致做有界（复杂度 S10）。
const refState = boundedMap(() => CFG.inbound.dedupeCapacity);
function hasReplyRef(ref) {
  // rejected = 从未发出；deduped = 正文被合并、同样从未发出（安全 S3：两者都不抑制兜底 ack）
  if (!refState.has(ref)) return false;
  const st = refState.get(ref);
  return st !== 'rejected' && st !== 'deduped';
}

function normalizeLevel(raw, replay) {
  if (LEVEL_RANK[raw] !== undefined) return raw;
  // CX11：非法 level 归一化到 P2，并留痕（不静默降级）；
  // MX1：冷重放（status / daemon 重启重建）不重复记，避免每重启/每次 status 刷一条
  if (!replay) logEvent({ event: 'config_error', id: null, reason: 'invalid_level', level: safeStr(raw, 20) });
  return 'P2';
}
// WP1（§1.2）：首行 media 只做「数组 + 截断 + 白名单字段清洗」，不解析任何线上形状。
// 截断条数固定 1（L-a）；原始条数另记在 msg.mediaCount 上（> 1 即 media_too_many，整行拒发）。
function mediaMaxItems() {
  // L-a：MVP 硬规则——单条消息只发 1 项媒体。`media.length > 1` 一律整行 media_too_many
  //（不再允许靠配置放宽后只发第一张却标 delivered）。
  return 1;
}
function sanitizeMedia(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, mediaMaxItems())) {
    if (!item || typeof item !== 'object') continue;
    const p = typeof item.path === 'string' ? safeStr(item.path, 1024) : '';
    if (!p) continue;
    out.push({
      path: p,
      mime: typeof item.mime === 'string' ? safeStr(item.mime, 64) : '',
      kind: (typeof item.kind === 'string' && item.kind) ? safeStr(item.kind, 16) : 'image',
    });
  }
  return out;
}

function newMsg(line, replay) {
  return {
    id: line.id,
    level: normalizeLevel(line.level, replay),
    dedupeKey: line.dedupeKey || '',
    body: typeof line.body === 'string' ? line.body : '',
    clientId: line.clientId || `hub-${String(line.id).replace(/^msg_/, '')}`,
    createdAtRaw: line.createdAt || isoLocal(),
    createdAtMs: toMs(line.createdAt) ?? Date.now(),
    state: 'queued',
    dedupeCount: 0,
    sentSuffix: 0, // T8/RX8：最近一条 sending 行携带的 dedupeCount（= 实际发出的后缀数）
    notBeforeMs: 0,
    lastThrottleReason: '',
    messageId: null,
    messageIds: [],
    mergedInto: null,
    parts: new Map(),
    attempt: 0,
    lastAt: 0,
    inFlight: false,
    coalesceMarked: false,
    countedDedupe: false,
    retryReason: null,
    // P2（契约 §2.1/G4）：origin 只从首发 queued 行固定（不可变，闸门每次重算它）
    origin: typeof line.origin === 'string' ? line.origin : '',
    // ref 同样只存首发行（状态行不重复 ref）；供 applyLine 把 rejected/deduped 写回 refState
    ref: typeof line.ref === 'string' ? line.ref : '',
    // WP1（§1.2）：出站媒体。media 为清洗后的数组（≤ 1 项，见 L-a），
    // mediaCount 为原始条数（> 上限即 media_too_many），mediaContextToken 发送时才填。
    media: sanitizeMedia(line.media),
    mediaCount: Array.isArray(line.media) ? line.media.length : 0,
    mediaContextToken: '',
  };
}

function findMain(m) {
  let best = null;
  for (const c of msgs.values()) {
    if (c.id === m.id) continue;
    if (!c.dedupeKey || c.dedupeKey !== m.dedupeKey) continue;
    if (!MAINDEDUPE_STATES.has(c.state)) continue;
    if (c.createdAtMs > m.createdAtMs) continue;
    if (m.createdAtMs - c.createdAtMs > CFG.dedupeWindowMs) continue;
    if (!best || c.createdAtMs < best.createdAtMs ||
      (c.createdAtMs === best.createdAtMs && String(c.id) < String(best.id))) best = c;
  }
  return best;
}

function inferDedupe(m, write) {
  if (!m.dedupeKey) return false;
  const main = findMain(m);
  if (!main) return false;
  m.dedupeCount = 0;
  m.mergedInto = main.id;
  m.state = 'deduped';
  m.countedDedupe = true;
  main.dedupeCount += 1;
  if (write) {
    appendOutbox({ id: m.id, state: 'deduped', at: isoLocal(), mergedInto: main.id, dedupeCount: 0 });
    logEvent({ event: 'dedupe_merged', id: main.id, mergedId: m.id, dedupeCount: main.dedupeCount });
    logEvent({ event: 'deduped', id: m.id, mergedInto: main.id, dedupeCount: 0 });
  }
  return true;
}

// applyLine 同时服务三种输入，别把它当「只处理新写入的行」：
//   1) 轮询读到的新行（opts.replay=false，会触发 dedupe 判定并写 deduped 行）
//   2) 自己刚写出去、下一轮又读回来的状态行（幂等，countedDedupe 防止重复计数）
//   3) 启动/status 的冷重放（opts.replay=true，只建内存态，绝不写文件）
function applyLine(line, opts) {
  const replay = !!(opts && opts.replay);
  if (!line || typeof line !== 'object' || typeof line.id !== 'string' || !line.id) return;
  if (!ID_RE.test(line.id)) return;
  // P2 r4（安全 S1 双保险 / 安全复核 STEP-LOCAL-2）：被拒 id 的复活行必须**在 refState 更新之前**退出，
  // 否则带 ref 的复活行会把 refState[ref] 覆写成 'queued'，错误抑制兜底 ack（惰性副作用）。
  // 只对 rejected 生效；deduped/given_up/delivered 等既有 last-wins 语义不变。
  // MX1 先例：冷重放（status / 重启重建）不重复记该事件。
  const existing = msgs.get(line.id);
  if (existing && existing.state === 'rejected' && line.state && REJECTED_REVIVE_STATES.has(line.state)) {
    if (!replay) logEvent({ event: 'rejected_revive_blocked', idLen: String(line.id).length, toState: safeStr(line.state, 20) });
    return;
  }
  // P2（契约 G4）：ref 索引 last-wins per ref；rejected 也会被记下，判定时由 hasReplyRef 排除
  if (typeof line.ref === 'string' && line.ref) refState.set(line.ref, line.state);
  let m = existing;
  const isFirst = !m;
  let mergedNow = false;
  if (isFirst) {
    m = newMsg(line, replay);
    msgs.set(m.id, m);
    if (!replay) mergedNow = inferDedupe(m, true);
  }
  if (Array.isArray(line.messageIds) && line.messageIds.length) m.messageIds = line.messageIds.slice(0, 50).map((x) => safeStr(x, 80));
  if (line.messageId) m.messageId = safeStr(line.messageId, 80);
  if (typeof line.attempt === 'number' && line.attempt > 0) m.attempt = Math.max(m.attempt, line.attempt);
  if (line.state === 'sending' && typeof line.dedupeCount === 'number') m.sentSuffix = line.dedupeCount;
  if (line.part) {
    const pi = parsePart(line.part);
    if (pi) {
      let p = m.parts.get(pi.n);
      if (!p) { p = { state: 'queued', messageId: null, attempt: 0 }; m.parts.set(pi.n, p); }
      if (line.state === 'sending') { p.state = 'sending'; p.attempt = typeof line.attempt === 'number' ? line.attempt : p.attempt; }
      else if (line.state === 'delivered') { p.state = 'delivered'; if (line.messageId) p.messageId = String(line.messageId); }
      else if (line.state === 'failed') { p.state = 'failed'; if (typeof line.attempt === 'number') p.attempt = line.attempt; }
      else if (line.state === 'given_up' || line.state === 'throttled') { p.state = line.state; }
    }
  }
  if (line.state && !mergedNow) {
    if (line.state === 'deduped') {
      if (!m.countedDedupe) {
        m.countedDedupe = true;
        m.mergedInto = line.mergedInto || m.mergedInto;
        const main = line.mergedInto ? msgs.get(line.mergedInto) : null;
        if (main) main.dedupeCount += 1;
      }
      m.state = 'deduped';
    } else if (line.state === 'delivered') {
      // CX10：`partial` 字段已删，改为由 part 的 n/total 推导「整条是否终结」
      const pi = parsePart(line.part);
      m.state = (pi && pi.n < pi.total) ? 'retried' : 'delivered';
    } else {
      m.state = line.state;
    }
  }
  const nb = toMs(line.notBefore);
  m.notBeforeMs = nb ?? 0;
  m.lastAt = toMs(line.at) ?? Date.now();
  // P2（契约 G4 / 安全 S3）：rejected/deduped 的状态行本身不带 ref，这里写回索引；
  // 否则该 ref 会一直停留在首行的 queued 上，让 hasReplyRef 误判“已回复”而不补 ack。
  if ((line.state === 'rejected' || line.state === 'deduped') && m.ref) refState.set(m.ref, line.state);
  if (line.state === 'sending') m.coalesceMarked = true;
  // T3 + CX12：节流态重建在重放时一次算完（不再二次全量 parse）。
  //   attempts[] 只数 `sending`（契约：一次 sendMessage = 一条 sending 行）；
  //   lastAttemptAt 取 sending|failed 的最大 at（RX6：dry-run 以 `sending` + dryRun:true 落盘，
  //   所以 dry_run_send 不是 outbox 状态，那个析取项是死的，已删）。
  if (replay) {
    const at = toMs(line.at);
    if (at !== null) {
      if (line.state === 'sending') attempts.push({ at, level: m.level });
      if ((line.state === 'sending' || line.state === 'failed') && at > lastAttemptAt) {
        lastAttemptAt = at;
      }
    }
  }
}

// --------------------------------------------------- incremental outbox reader
let readOffset = 0;
let readLineNo = 0; // CX2：文件累计行号（readOffset 归零时同步归零）
const READ_CHUNK = 4 * 1024 * 1024;

// 跳过一条超限行：从 from 起按块前扫到下一个 '\n'（含）或 EOF
function skipToNextNewline(from) {
  const BLK = 64 * 1024;
  let pos = from;
  let fd;
  try { fd = fs.openSync(CFG.outboxPath, 'r'); } catch { return from; }
  try {
    const size = fs.fstatSync(fd).size;
    while (pos < size) {
      const n = Math.min(BLK, size - pos);
      const b = Buffer.allocUnsafe(n);
      fs.readSync(fd, b, 0, n, pos);
      const idx = b.indexOf(0x0a);
      if (idx >= 0) return pos + idx + 1;
      pos += n;
    }
    return pos;
  } finally { fs.closeSync(fd); }
}

function readNewLines(opts) {
  let size = 0;
  try { size = fs.statSync(CFG.outboxPath).size; } catch { return 0; }
  if (size < readOffset) { readOffset = 0; readLineNo = 0; } // 文件被轮转/清空
  if (size === readOffset) return 0;
  const want = Math.min(size - readOffset, READ_CHUNK);
  let buf;
  const fd = fs.openSync(CFG.outboxPath, 'r');
  try {
    buf = Buffer.allocUnsafe(want);
    const n = fs.readSync(fd, buf, 0, buf.length, readOffset);
    buf = buf.subarray(0, n);
  } finally { fs.closeSync(fd); }
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) {
    if (want < READ_CHUNK) return 0; // 半行：等下一轮续读
    // S4：窗口内没有任何 '\n' → 当前行超过 maxLineBytes，跳过它而不是整块吞下
    readLineNo += 1;
    logEvent({ event: 'bad_line', id: null, reason: 'size_exceeded', lineNo: readLineNo, limitBytes: CFG.maxLineBytes });
    readOffset = skipToNextNewline(readOffset + want);
    return 0;
  }
  const chunk = buf.subarray(0, lastNl + 1).toString('utf8');
  readOffset += lastNl + 1;
  const lines = chunk.split('\n');
  for (const raw of lines) {
    if (!raw) continue;
    const trimmed = raw.replace(/\r$/, '');
    if (!trimmed.trim()) continue;
    readLineNo += 1;
    if (Buffer.byteLength(trimmed, 'utf8') > CFG.maxLineBytes) {
      logEvent({ event: 'bad_line', id: null, reason: 'size_exceeded', lineNo: readLineNo, limitBytes: CFG.maxLineBytes });
      continue;
    }
    let obj;
    try { obj = JSON.parse(trimmed); } catch {
      logEvent({ event: 'bad_line', id: null, reason: 'json_parse', lineNo: readLineNo });
      continue;
    }
    if (!obj || typeof obj !== 'object') {
      logEvent({ event: 'bad_line', id: null, reason: 'not_object', lineNo: readLineNo });
      continue;
    }
    if (typeof obj.id !== 'string' || !obj.id) {
      logEvent({ event: 'bad_line', id: null, reason: 'missing_id', lineNo: readLineNo });
      continue;
    }
    if (!ID_RE.test(obj.id)) {
      logEvent({ event: 'bad_line', id: null, reason: 'bad_id', lineNo: readLineNo });
      continue;
    }
    if (!obj.state) {
      logEvent({ event: 'bad_line', id: obj.id, reason: 'missing_state', lineNo: readLineNo });
      continue;
    }
    applyLine(obj, opts || {});
  }
}

// ------------------------------------------------------------- window sample
let windowCache = { at: 0, value: null };
let lastWindowClosedSig = '';
function windowStatus() {
  const now = Date.now();
  if (windowCache.value && now - windowCache.at < 30000) return windowCache.value;
  let result = { ok: false, reason: 'missing_sample', sampleAt: null, elapsedMin: null, sampleAgeMs: null };
  try {
    const raw = fs.readFileSync(CFG.windowLogPath, 'utf8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const t = lines[i].trim();
      if (!t) continue;
      let o;
      try { o = JSON.parse(t); } catch { continue; }
      if (!o || typeof o !== 'object' || !o.at) continue;
      const at = toMs(o.at);
      if (at === null) continue;
      const age = now - at;
      const ticketed = o.ticketed === true;
      const retVal = (o.ret === undefined || o.ret === null) ? 0 : Number(o.ret);
      result = {
        sampleAt: o.at,
        elapsedMin: typeof o.elapsedMin === 'number' ? o.elapsedMin : null,
        sampleAgeMs: age,
        ticketed,
        ret: o.ret ?? null,
      };
      if (!ticketed) { result.ok = false; result.reason = 'not_ticketed'; }
      else if (retVal !== 0) { result.ok = false; result.reason = 'ret_nonzero'; }
      else if (age > CFG.windowSampleMaxAgeMs) { result.ok = false; result.reason = 'stale'; }
      else result.ok = true;
      break;
    }
    if (result.sampleAt === null) result.reason = 'no_valid_sample';
  } catch {
    result.reason = 'read_error';
  }
  windowCache = { at: now, value: result };
  return result;
}
function noteWindow() {
  const w = windowStatus();
  if (w.ok) return w;
  const sig = `${w.reason}|${w.sampleAt}`;
  if (sig === lastWindowClosedSig) return w;
  lastWindowClosedSig = sig;
  logEvent({
    event: 'window_closed', id: null, reason: w.reason,
    sampleAt: w.sampleAt, elapsedMin: w.elapsedMin, sampleAgeMs: w.sampleAgeMs,
  });
  return w;
}

// ---------------------------------------------------------------- throttling
const attempts = [];
let lastAttemptAt = 0;
function pruneAttempts(now) {
  const keep = Math.max(CFG.burstWindowMs, CFG.rateLimitWindowMs) + 60000;
  while (attempts.length && now - attempts[0].at > keep) attempts.shift();
}
function checkThrottle(level) {
  const now = Date.now();
  pruneAttempts(now);
  const lim = Number((CFG.rateLimits && CFG.rateLimits[level]) || 0);
  // 突发保护（对 P0 同样生效）
  const burst = attempts.filter((a) => now - a.at < CFG.burstWindowMs);
  if (burst.length >= CFG.burstMax) {
    const oldest = burst[0];
    return { ok: false, reason: 'burst', notBefore: oldest.at + CFG.burstWindowMs + 1000 };
  }
  if (lim > 0) {
    const inWin = attempts.filter((a) => a.level === level && now - a.at < CFG.rateLimitWindowMs);
    if (inWin.length >= lim) {
      return { ok: false, reason: 'rate_limit', notBefore: inWin[0].at + CFG.rateLimitWindowMs + 1000 };
    }
  }
  if (lastAttemptAt && now - lastAttemptAt < CFG.minSendIntervalMs) {
    return { ok: false, reason: 'min_interval', notBefore: lastAttemptAt + CFG.minSendIntervalMs };
  }
  return { ok: true };
}

// WP1（§1.7 / 接线点 #17）：媒体专用限流，与文本 checkThrottle 正交（风控缓解）。
// 媒体超出配额/间隔一律 throttled（不是 failed，不会烧重试预算）：配额按每小时计，
// 间隔按「上一次真的调了 sendMedia」计。
const mediaAttempts = [];
function checkMediaThrottle() {
  const now = Date.now();
  const quota = Number(CFG.media && CFG.media.quotaPerHour);
  const minI = Number(CFG.media && CFG.media.minSendIntervalMs);
  while (mediaAttempts.length && now - mediaAttempts[0].at > CFG.rateLimitWindowMs) mediaAttempts.shift();
  if (Number.isFinite(quota) && quota > 0 && mediaAttempts.length >= quota) {
    return { ok: false, reason: 'media_quota', notBefore: mediaAttempts[0].at + CFG.rateLimitWindowMs + 1000 };
  }
  if (Number.isFinite(minI) && minI > 0 && mediaAttempts.length) {
    const last = mediaAttempts[mediaAttempts.length - 1];
    if (now - last.at < minI) return { ok: false, reason: 'media_min_interval', notBefore: last.at + minI };
  }
  return { ok: true };
}

// --------------------------------------------------------------- text split
function buildText(m) {
  let text = m.body || '';
  if (m.dedupeCount > 0) {
    text = text.replace(/\s+$/, '');
    text += `\n(+${m.dedupeCount} 条同类)`;
  }
  return text;
}
function splitParts(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return [text];
  const mk = (k, total) => `\n（未完，接下一段 ${k}/${total}）`;
  const est = Math.ceil(chars.length / max);
  const parts = [];
  let idx = 0;
  while (idx < chars.length) {
    if (chars.length - idx <= max) {
      parts.push(chars.slice(idx).join(''));
      idx = chars.length;
      break;
    }
    const sLen = Array.from(mk(parts.length + 1, est)).length;
    const take = Math.max(1, max - sLen);
    parts.push(chars.slice(idx, idx + take).join('') + mk(parts.length + 1, est));
    idx += take;
  }
  const total = parts.length;
  if (total !== est) {
    for (let i = 0; i < total - 1; i += 1) {
      parts[i] = parts[i].replace(/\n（未完，接下一段 \d+\/\d+）$/, '') + mk(i + 1, total);
    }
  }
  return parts;
}

// --------------------------------------------------------------- API access
let api = null;
async function ensureApi() {
  if (api) return api;
  try {
    // S3：先静音插件 logger，再 import（logger.js 在模块加载时读这个环境变量），
    // 避免 api.js 的 logger.error 把未脱敏的原始响应体写进 ~/.dsh/weixin/logs/。
    process.env.OPENCLAW_LOG_LEVEL = 'FATAL';
    const mod = await import(pathToFileURL(CFG.apiJsPath).href);
    // 3 个必需导出仍是硬不变量（老适配器行为完全不变）
    if (typeof mod.sendMessage !== 'function' || typeof mod.getConfig !== 'function' || typeof mod.getUpdates !== 'function') {
      throw new Error('api_module_invalid');
    }
    // WP1（§1.1）：媒体能力只做 typeof 探测，缺谁降级谁（media_unsupported），绝不变必需。
    // 注意：ESM 模块命名空间对象不可写（sealed），所以拷到普通对象上再加探测位。
    api = { ...mod, canSendMedia: typeof mod.sendMedia === 'function' };
    return api;
  } catch {
    // T6：模块加载/形状错误不是网络错误
    const err = new Error('api_module_load_failed');
    err.hubReason = 'config_error';
    throw err;
  }
}

async function fetchTypingTicket() {
  const a = await ensureApi();
  const resp = await a.getConfig({
    baseUrl: ACCT.baseUrl,
    token: ACCT.token,
    ilinkUserId: ACCT.userId,
    timeoutMs: Math.min(CFG.sendTimeoutMs, 10000),
  });
  const ret = resp && resp.ret !== undefined ? resp.ret : null;
  const errcode = resp && resp.errcode !== undefined ? resp.errcode : null;
  const ticket = resp && typeof resp.typing_ticket === 'string' ? resp.typing_ticket : '';
  addTicket(ticket);
  return { ticket, ret, errcode };
}

function judgeResponse(resp) {
  const ret = (resp && resp.ret !== undefined && resp.ret !== null) ? Number(resp.ret) : null;
  const errcode = (resp && resp.errcode !== undefined && resp.errcode !== null) ? Number(resp.errcode) : null;
  const errmsg = resp && resp.errmsg ? String(resp.errmsg) : null;
  const mid = resp ? (resp.message_id ?? resp.msg_id ?? resp.svr_id) : null;
  if (ret !== null && ret !== 0) return { ok: false, reason: 'ret_nonzero', ret, errcode, errmsg, httpStatus: 200 };
  if (errcode !== null && errcode !== 0) return { ok: false, reason: 'errcode', ret, errcode, errmsg, httpStatus: 200 };
  if (mid === null || mid === undefined || mid === '') {
    return { ok: false, reason: 'no_message_id', ret, errcode, errmsg, httpStatus: 200 };
  }
  return { ok: true, reason: null, ret, errcode, errmsg, httpStatus: 200, messageId: String(mid) };
}
// T6：只有真正的 fetch/timeout 异常才算 network/timeout；模块加载错误与
// 认不出的错误形状分别归到 config_error / bad_response。
function judgeError(err) {
  if (err && err.hubReason) return { ok: false, reason: err.hubReason, ret: null, errcode: null, errmsg: null, httpStatus: null };
  const name = err && err.name ? String(err.name) : '';
  const msgText = err && err.message ? String(err.message) : '';
  if (/abort/i.test(name)) return { ok: false, reason: 'timeout', ret: null, errcode: null, errmsg: null, httpStatus: null };
  const httpM = /\s(\d{3}):\s/.exec(msgText) || /^[A-Za-z]+ (\d{3}):/.exec(msgText);
  if (httpM) return { ok: false, reason: `http_${httpM[1]}`, ret: null, errcode: null, errmsg: null, httpStatus: Number(httpM[1]) };
  const retM = /ret=(-?\d+)/.exec(msgText);
  const errmsgM = /errmsg=(.*)$/.exec(msgText);
  const errcodeM = /errcode=(-?\d+)/.exec(msgText);
  if (retM || errcodeM) {
    return {
      ok: false,
      reason: retM ? 'ret_nonzero' : 'errcode',
      ret: retM ? Number(retM[1]) : null,
      errcode: errcodeM ? Number(errcodeM[1]) : null,
      errmsg: errmsgM ? errmsgM[1].trim() : null,
      httpStatus: null,
    };
  }
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket/i.test(msgText)) {
    return { ok: false, reason: 'network', ret: null, errcode: null, errmsg: null, httpStatus: null };
  }
  return { ok: false, reason: 'bad_response', ret: null, errcode: null, errmsg: null, httpStatus: null };
}

// ------------------------------------------------------------------- sending
// CX13：只有 backoff 需要带真实分段，其余原因（coalesce/rate_limit/burst/min_interval）不带 part。
function appendThrottled(m, pn, total, reason, notBeforeMs, extra) {
  const notBefore = isoLocal(new Date(notBeforeMs));
  const p = (pn && m.parts.get(pn)) || { attempt: 0 };
  // 同一原因、同一或更晚的 notBefore 已记过就不重复追加（避免每轮轮询都写一行）
  if (m.state === 'throttled' && m.lastThrottleReason === reason && notBeforeMs <= m.notBeforeMs) {
    m.notBeforeMs = notBeforeMs;
    return;
  }
  m.lastThrottleReason = reason;
  const row = {
    id: m.id, state: 'throttled', at: isoLocal(), reason, notBefore,
    attempt: p.attempt || 0, dedupeCount: m.dedupeCount,
  };
  if (pn && total) row.part = `${pn}/${total}`;
  appendOutbox(Object.assign(row, extra || {}));
  if (reason === 'rate_limit') {
    logEvent({ event: 'rate_limited', id: m.id, level: m.level, reason, notBefore });
  }
  logEvent({ event: 'throttled', id: m.id, level: m.level, reason, notBefore });
  m.state = 'throttled';
  m.notBeforeMs = notBeforeMs;
}

// RX3：given_up 的唯一写入点。`extra` 承载 part / errcode / attempt 等分段相关字段。
// WP1：媒体行的审计字段 mediaName/mediaBytes/mediaKind 也走这里（**只 basename，绝无 path**）。
function giveUp(m, reason, extra) {
  const ex = extra || {};
  const attempt = typeof ex.attempt === 'number' ? ex.attempt : (m.attempt || 0);
  const row = { id: m.id, state: 'given_up', at: isoLocal(), reason, attempt, dedupeCount: m.dedupeCount };
  if (ex.part) row.part = ex.part;
  if (typeof ex.errcode === 'number') row.errcode = ex.errcode;
  if (ex.mediaName) row.mediaName = ex.mediaName;
  if (typeof ex.mediaBytes === 'number') row.mediaBytes = ex.mediaBytes;
  if (ex.mediaKind) row.mediaKind = ex.mediaKind;
  appendOutbox(row);
  logEvent({
    event: 'given_up', id: m.id, level: m.level, reason, attempt,
    ...(ex.part ? { part: ex.part } : {}),
    ...(ex.mediaName ? { mediaName: ex.mediaName, mediaBytes: typeof ex.mediaBytes === 'number' ? ex.mediaBytes : null, mediaKind: ex.mediaKind || null } : {}),
  });
  m.state = 'given_up';
  m.notBeforeMs = 0;
}
// WP1：媒体行的 given_up（审计字段从 outcome / 首行 media 里抽取，仍不含 path）
function mediaAuditOf(m, extra) {
  const ex = extra || {};
  const first = (Array.isArray(m.media) && m.media.length) ? m.media[0] : null;
  let name = ex.mediaName || null;
  if (!name && first) { try { name = path.basename(String(first.path || '')) || null; } catch { name = null; } }
  return {
    mediaName: name,
    mediaBytes: typeof ex.mediaBytes === 'number' ? ex.mediaBytes : null,
    mediaKind: ex.mediaKind || (first && first.kind) || 'image',
  };
}
function giveUpMedia(m, reason, extra) {
  const ex = extra || {};
  const audit = mediaAuditOf(m, ex);
  giveUp(m, reason, {
    ...ex,
    mediaName: audit.mediaName,
    ...(typeof audit.mediaBytes === 'number' ? { mediaBytes: audit.mediaBytes } : {}),
    mediaKind: audit.mediaKind,
  });
}

async function attemptPart(m, parts, pn) {
  const total = parts.length;
  const text = parts[pn - 1];
  const clientId = `${m.clientId}-p${pn}`;
  let p = m.parts.get(pn);
  if (!p) { p = { state: 'queued', messageId: null, attempt: 0 }; m.parts.set(pn, p); }

  p.attempt = (p.attempt || 0) + 1;
  if (p.attempt > 1) {
    // T7：retried 只由这里写，且带上真实分段与本次重试原因
    appendOutbox({
      id: m.id, state: 'retried', at: isoLocal(), attempt: p.attempt,
      part: `${pn}/${total}`, clientId, dedupeCount: m.dedupeCount,
      reason: m.retryReason || 'backoff',
    });
    logEvent({ event: 'retried', id: m.id, level: m.level, attempt: p.attempt, part: `${pn}/${total}`, reason: m.retryReason || 'backoff' });
    m.retryReason = null;
  }
  const win = noteWindow();

  // context_token：优先用入站带来的（P1 新增，唯一触碰 P0 发送路径的点），过期/缺失走 typing_ticket 兜底
  let contextToken = '';
  let contextSource = 'none';
  let ticketLen = 0;
  if (!CFG.dryRun && inboundContext && (Date.now() - inboundContext.receivedAt) <= CFG.inbound.contextTtlMs) {
    contextToken = inboundContext.token;
    contextSource = 'inbound';
    ticketLen = inboundContext.tokenLen;
  } else if (!CFG.dryRun && CFG.useTypingTicketFallback) {
    try {
      const r = await fetchTypingTicket();
      ticketLen = r.ticket ? r.ticket.length : 0;
      if (r.ticket) { contextToken = r.ticket; contextSource = 'typing_ticket'; }
      else if (r.errcode !== null && r.errcode !== 0) {
        logEvent({ event: 'failed', id: m.id, reason: 'getconfig_errcode', errcode: r.errcode, part: `${pn}/${total}`, attempt: p.attempt });
      }
    } catch { /* 拿不到 ticket 就裸发，不阻断 */ }
  }

  appendOutbox({
    id: m.id, state: 'sending', at: isoLocal(), attempt: p.attempt,
    part: `${pn}/${total}`, clientId, dedupeCount: m.dedupeCount,
    context: Boolean(contextToken), contextSource, ticketLen, dryRun: CFG.dryRun,
  });
  // CX6：内存态与刚写出的行保持一致
  m.state = 'sending';
  logEvent({
    event: 'sending', id: m.id, level: m.level, attempt: p.attempt, part: `${pn}/${total}`,
    context: Boolean(contextToken), contextSource, ticketLen, dedupeCount: m.dedupeCount, dryRun: CFG.dryRun,
    textLen: Array.from(text).length, dedupeSuffix: m.dedupeCount > 0,
  });

  attempts.push({ at: Date.now(), level: m.level });
  lastAttemptAt = Date.now();

  let outcome;
  if (CFG.dryRun) {
    outcome = { ok: true, reason: null, ret: 0, errcode: null, errmsg: null, httpStatus: null, messageId: `dryrun:${m.id}:${pn}` };
  } else {
    try {
      const a = await ensureApi();
      const msg = {
        from_user_id: '',
        to_user_id: ACCT.userId,
        client_id: clientId,
        message_type: 2,
        message_state: 2,
        item_list: [{ type: 1, text_item: { text } }],
      };
      if (contextToken) msg.context_token = contextToken;
      const resp = await a.sendMessage({ baseUrl: ACCT.baseUrl, token: ACCT.token, body: { msg }, timeoutMs: CFG.sendTimeoutMs });
      outcome = judgeResponse(resp);
    } catch (err) {
      outcome = judgeError(err);
      if (outcome.reason === 'config_error') {
        logEvent({ event: 'config_error', id: m.id, reason: 'api_module_load_failed', part: `${pn}/${total}` });
      }
    }
  }

  const at = isoLocal();
  const common = {
    ret: outcome.ret ?? null,
    errcode: outcome.errcode ?? null,
    errmsg: outcome.errmsg ?? null,
    httpStatus: outcome.httpStatus ?? null,
    context: Boolean(contextToken),
    contextSource,
    ticketLen,
    dedupeCount: m.dedupeCount,
    textLen: Array.from(text).length,
    dedupeSuffix: m.dedupeCount > 0,
    dryRun: CFG.dryRun,
  };

  if (outcome.ok) {
    p.state = 'delivered';
    p.messageId = outcome.messageId;
    let allDelivered = true;
    for (let i = 1; i <= total; i += 1) {
      const q = m.parts.get(i);
      if (!q || q.state !== 'delivered') { allDelivered = false; break; }
    }
    const messageIds = [];
    for (let i = 1; i <= total; i += 1) {
      const q = m.parts.get(i);
      if (q && q.messageId) messageIds.push(q.messageId);
    }
    appendOutbox({
      id: m.id, state: 'delivered', at, attempt: p.attempt, part: `${pn}/${total}`,
      clientId, messageId: outcome.messageId,
      ...(allDelivered ? { messageIds } : {}),
      dedupeCount: m.dedupeCount, dryRun: CFG.dryRun,
    });
    m.messageId = outcome.messageId;
    m.messageIds = messageIds;
    m.state = allDelivered ? 'delivered' : 'retried';
    m.notBeforeMs = 0;
    m.lastThrottleReason = '';
    logEvent({
      event: CFG.dryRun ? 'dry_run_send' : 'delivered',
      id: m.id, level: m.level, attempt: p.attempt, part: `${pn}/${total}`,
      messageId: outcome.messageId, ...common, windowOk: win.ok, windowReason: win.ok ? null : win.reason,
    });
    return 'delivered';
  }

  // 失败
  // G7：入站 context 被服务端拒绝（nonce/时钟偏差/提前过期）→ 立即清除，后续 attempt 自然走 typing_ticket，
  //     避免坏 token 烧掉 5 次重试预算（网络错误不在此列）
  if (contextSource === 'inbound' &&
      (outcome.errcode !== null || outcome.ret !== null)) {
    inboundContext = null;
    logEvent({ event: 'inbound_context_cleared', id: m.id, reason: outcome.reason, errcode: outcome.errcode ?? null });
  }
  p.state = 'failed';
  appendOutbox({
    id: m.id, state: 'failed', at, attempt: p.attempt, part: `${pn}/${total}`,
    clientId, reason: outcome.reason, ret: outcome.ret ?? null, errcode: outcome.errcode ?? null,
    errmsg: outcome.errmsg ?? null, httpStatus: outcome.httpStatus ?? null,
    context: Boolean(contextToken), contextSource, ticketLen, dedupeCount: m.dedupeCount, dryRun: CFG.dryRun,
  });
  logEvent({
    event: 'failed', id: m.id, level: m.level, attempt: p.attempt, part: `${pn}/${total}`,
    reason: outcome.reason, ...common,
  });
  STATE.lastError = {
    at, id: m.id, reason: outcome.reason,
    ret: outcome.ret ?? null, errcode: outcome.errcode ?? null, httpStatus: outcome.httpStatus ?? null,
  };
  writeState();

  const isAuth = outcome.errcode !== null && Number(outcome.errcode) === -14;
  if (isAuth) {
    logEvent({ event: 'auth_invalid', id: m.id, errcode: -14, reason: 'session_timeout', part: `${pn}/${total}` });
    giveUp(m, 'auth_invalid', { attempt: p.attempt, part: `${pn}/${total}`, errcode: -14 });
    return 'given_up';
  }
  if (outcome.reason === 'config_error') {
    giveUp(m, 'config_error', { attempt: p.attempt, part: `${pn}/${total}` });
    return 'given_up';
  }
  if (p.attempt >= CFG.maxAttempts) {
    giveUp(m, 'max_attempts', { attempt: p.attempt, part: `${pn}/${total}` });
    return 'given_up';
  }
  const backoff = Math.min(CFG.backoffBaseMs * Math.pow(2, p.attempt - 1), CFG.backoffMaxMs);
  appendThrottled(m, pn, total, 'backoff', Date.now() + backoff, { lastReason: outcome.reason });
  return 'throttled';
}

// P2（契约 §2.2/G2）：闸门拒收 = 追加一行 state:"rejected"（last-wins），绝不 rewrite。
// 安全 S1：这里不再置任何“已过闸门”标记（原 m.gated=true 会让被拒行被重新拾取后跳闸）。
// 单行隔离：appendOutbox 的 try/catch 只包真实失败面（磁盘/句柄）；alertOnce 自身已包落盘。
function rejectUngated(m) {
  m.state = 'rejected';
  const origin = m.origin;
  try {
    appendOutbox({ id: m.id, state: 'rejected', at: isoLocal(), reason: 'ungated', origin });
  } catch {
    logEvent({ event: 'rejected_write_failed', idLen: String(m.id).length, level: m.level, reason: 'ungated' });
  }
  logEvent({ event: 'rejected', idLen: String(m.id).length, level: m.level, reason: 'ungated', originLen: Array.from(origin).length });
  alertOnce('ungated', 'ungated', {}, 3600000);
}

// WP1（§1.1/§1.2）：出站媒体
//   - 一次调用 = 一次尝试：失败一律 given_up（reason 按 media 分类），hub 侧绝不重试；
//   - 媒体行不拆段、不跑 splitParts；body 可空；
//   - 状态行/日志只写 mediaName（basename）/ mediaBytes / mediaKind，绝不写 path。
function freshInboundContextToken() {
  if (inboundContext && (Date.now() - inboundContext.receivedAt) <= CFG.inbound.contextTtlMs) {
    return inboundContext.token;
  }
  return '';
}
function writeMediaSending(m, info) {
  const attempt = 1;
  m.state = 'sending';
  m.attempt = Math.max(m.attempt || 0, attempt);
  appendOutbox({
    id: m.id, state: 'sending', at: isoLocal(), attempt,
    mediaName: info.name, mediaBytes: typeof info.bytes === 'number' ? info.bytes : null,
    mediaKind: info.kind || 'image', dryRun: CFG.dryRun,
  });
  logEvent({
    event: 'sending', id: m.id, level: m.level, attempt, media: true,
    mediaName: info.name, mediaBytes: typeof info.bytes === 'number' ? info.bytes : null,
    mediaKind: info.kind || 'image', mime: info.mime || null,
    timeoutMs: info.timeoutMs ?? null, dryRun: CFG.dryRun,
  });
  // 媒体配额只算「真的调了适配器」的次数（预检失败不消耗）
  mediaAttempts.push({ at: Date.now() });
}

async function sendMediaPass(m) {
  let apiMod = null;
  try {
    apiMod = await ensureApi();
  } catch {
    logEvent({ event: 'config_error', id: m.id, reason: 'api_module_load_failed', media: true });
    giveUpMedia(m, 'config_error');
    return 'given_up';
  }
  if (!apiMod.canSendMedia) {
    // 适配器没导出 sendMedia：降级为 media_unsupported（不崩、不重试、不消耗配额）
    giveUpMedia(m, 'media_unsupported');
    return 'given_up';
  }
  const th = checkMediaThrottle();
  if (!th.ok) {
    // appendThrottled 内部已写 state=throttled 行与 throttled 日志（带 reason/notBefore）
    appendThrottled(m, null, null, th.reason, th.notBefore);
    return 'throttled';
  }

  m.mediaContextToken = freshInboundContextToken();
  let outcome;
  if (CFG.dryRun) {
    // dry-run 不调适配器，但仍走同一套白名单校验（否则测试与真机行为会分叉）
    const first = m.media[0];
    const v = validateSendPath(first.path, CFG.media.allowDirs, CFG.media.maxBytes, CFG.media.allowedExt);
    if (!v.ok) {
      giveUpMedia(m, v.reason);
      return 'given_up';
    }
    let name = null;
    try { name = path.basename(v.abs); } catch { name = null; }
    const info = { name, bytes: v.bytes, kind: first.kind || 'image', mime: v.mime, timeoutMs: null };
    writeMediaSending(m, info);
    outcome = { ok: true, reason: null, messageId: `dryrun:${m.id}:1:media`, ...info, ret: 0, errcode: null };
  } else {
    outcome = await attemptSendMedia({
      api: apiMod, m, acct: ACCT, cfg: CFG, judge: judgeResponse,
      onAttempt: (info) => writeMediaSending(m, info),
    });
  }

  const media = {
    mediaName: outcome.name || null,
    ...(typeof outcome.bytes === 'number' ? { mediaBytes: outcome.bytes } : {}),
    mediaKind: outcome.kind || 'image',
  };
  if (outcome.ok) {
    appendOutbox({
      id: m.id, state: 'delivered', at: isoLocal(), attempt: 1,
      messageId: outcome.messageId, ...media,
      ret: outcome.ret ?? null, errcode: outcome.errcode ?? null, dryRun: CFG.dryRun,
    });
    m.state = 'delivered';
    m.messageId = outcome.messageId;
    m.messageIds = [outcome.messageId];
    m.notBeforeMs = 0;
    m.lastThrottleReason = '';
    logEvent({
      event: CFG.dryRun ? 'dry_run_send' : 'delivered', id: m.id, level: m.level, attempt: 1,
      media: true, ...media, messageId: outcome.messageId,
      textLen: Array.from(String(m.body || '')).length, dedupeCount: m.dedupeCount, dryRun: CFG.dryRun,
    });
    return 'delivered';
  }

  // 媒体失败一律终态（given_up），hub 不重试
  if (outcome.reason === 'auth_invalid') {
    logEvent({ event: 'auth_invalid', id: m.id, errcode: -14, reason: 'session_timeout', media: true });
  }
  STATE.lastError = {
    at: isoLocal(), id: m.id, reason: outcome.reason,
    ret: outcome.ret ?? null, errcode: outcome.errcode ?? null, httpStatus: outcome.httpStatus ?? null,
  };
  writeState();
  giveUpMedia(m, outcome.reason, { ...media, ...(typeof outcome.errcode === 'number' ? { errcode: outcome.errcode } : {}) });
  return 'given_up';
}

async function processMessage(m) {
  if (m.inFlight) return 'busy';
  // P2（契约 §2.1 / 安全 S1）：出站闸门。每次进 processMessage 都重算（origin 不可变、结果稳定），
  // 不缓存到 m 上 —— 被“复活”或重入的行也必然重新过闸。位置在 body 检查与 checkThrottle 之前：
  // 被拒行不消耗限流配额、不写 retried/sending、不影响其它行（rejectUngated 内全隔离）。
  if (GATE_ENABLED && !ORIGIN_ALLOWLIST.has(m.origin)) { rejectUngated(m); return 'rejected'; }
  const isMedia = Array.isArray(m.media) && m.media.length > 0;
  if (isMedia) {
    // WP1（§1.2）：媒体行不走 body_empty / body_too_long / splitParts
    if ((m.mediaCount || m.media.length) > mediaMaxItems()) { giveUpMedia(m, 'media_too_many'); return 'given_up'; }
    if (m.body && Array.from(m.body).length > CFG.maxCharsPerMessage) { giveUpMedia(m, 'media_text_too_long'); return 'given_up'; }
    m.inFlight = true;
    inflight = m;
    try {
      return await sendMediaPass(m);
    } finally {
      m.inFlight = false;
      inflight = null;
    }
  }
  // CX8 / S4：空正文与超长正文整条拒收——不截断、不消耗发送配额
  if (!m.body || !String(m.body).trim()) { giveUp(m, 'body_empty'); return 'given_up'; }
  if (Array.from(m.body).length > CFG.maxBodyChars) { giveUp(m, 'body_too_long'); return 'given_up'; }

  m.inFlight = true;
  inflight = m;
  try {
    const parts = splitParts(buildText(m), CFG.maxCharsPerMessage);
    const total = parts.length;
    let sentAny = false;
    for (let pn = 1; pn <= total; pn += 1) {
      const p = m.parts.get(pn);
      if (p && p.state === 'delivered') continue;
      const th = checkThrottle(m.level);
      if (!th.ok) {
        appendThrottled(m, null, null, th.reason, th.notBefore);
        return 'throttled';
      }
      const r = await attemptPart(m, parts, pn);
      sentAny = true;
      if (r !== 'delivered') return r;
    }
    if (!sentAny) {
      // 所有分段都已 delivered，仅补齐整条终态（手写 outbox 才会走到）
      const messageIds = [];
      for (let i = 1; i <= total; i += 1) {
        const q = m.parts.get(i);
        if (q && q.messageId) messageIds.push(q.messageId);
      }
      appendOutbox({
        id: m.id, state: 'delivered', at: isoLocal(), part: `${total}/${total}`,
        messageIds, messageId: messageIds.length ? messageIds[messageIds.length - 1] : null,
        dedupeCount: m.dedupeCount, dryRun: CFG.dryRun,
      });
      m.state = 'delivered';
      logEvent({ event: 'delivered', id: m.id, part: `${total}/${total}`, dedupeCount: m.dedupeCount });
    }
    return 'delivered';
  } finally {
    m.inFlight = false;
    inflight = null;
  }
}

// ------------------------------------------------------------- main pipeline
function coalescePass() {
  const now = Date.now();
  for (const m of msgs.values()) {
    if (m.state !== 'queued' || m.inFlight || m.coalesceMarked) continue;
    const readyAt = m.createdAtMs + CFG.coalesceMs;
    if (now >= readyAt) continue;
    m.coalesceMarked = true;
    appendThrottled(m, null, null, 'coalesce', readyAt);
  }
}

// T7 / CX5 / MX2：stale `sending` 恢复。只做内存态转换 + `recover` 事件，
// **不写 outbox**（`retried` 行统一定义在 attemptPart 里写，带真实 part/clientId）。
// 启动时与 tick 开头各跑一次：因为本项目的重启方式是 `orca terminal close` 硬终止，
// 紧接着几秒内重建，正好落在 staleSendingMs（90s）窗口内，只在启动时跑会导致消息永久卡死。
function recoverStalePass() {
  const ids = [];
  const now = Date.now();
  for (const m of msgs.values()) {
    if (m.state !== 'sending') continue;
    if (m.inFlight || inflight === m) continue; // 本进程正在发的不算 stale
    const staleMs = now - (m.lastAt || 0);
    if (staleMs <= CFG.staleSendingMs) continue;
    // WP1：媒体行崩溃恢复不重发。一次调用 = 一次尝试，且崩溃时无法知道图是否已发出，
    // 重发会重复上传同一张图（风控 + 主人手机收到两张）。宁可漏一次 —— 落消耗终态 given_up。
    if (Array.isArray(m.media) && m.media.length) {
      logEvent({ event: 'recover', id: m.id, reason: 'media_stale', staleMs, media: true });
      giveUpMedia(m, 'media_stale', {});
      ids.push(m.id);
      continue;
    }
    m.state = 'retried';
    m.notBeforeMs = 0;
    m.retryReason = 'restart_recover';
    logEvent({ event: 'recover', id: m.id, reason: 'restart_recover', staleMs, dedupeCount: m.dedupeCount });
    ids.push(m.id);
  }
  return ids;
}

function pickCandidate() {
  const now = Date.now();
  let best = null;
  for (const m of msgs.values()) {
    if (!RESUMABLE.has(m.state)) continue;
    if (m.inFlight) continue;
    if (m.state === 'throttled' && m.notBeforeMs > now) continue;
    if (!best) { best = m; continue; }
    const d = (LEVEL_RANK[m.level] ?? 3) - (LEVEL_RANK[best.level] ?? 3);
    if (d < 0) { best = m; continue; }
    if (d > 0) continue;
    if (m.createdAtMs < best.createdAtMs) best = m;
    else if (m.createdAtMs === best.createdAtMs && String(m.id) < String(best.id)) best = m;
  }
  return best;
}

// WP2（§1.7/#15）：入站媒体目录清理。挂在 tick() 上做低频检查（启动时先跑一次，之后每 10 分钟最多一次）。
// 只删过期/超量的普通文件，日志只记计数与字节数（不记任何文件名）。
const MEDIA_SWEEP_INTERVAL_MS = 10 * 60 * 1000;
let lastMediaSweepAt = 0;
function sweepInboundMediaDir() {
  const now = Date.now();
  if (lastMediaSweepAt && now - lastMediaSweepAt < MEDIA_SWEEP_INTERVAL_MS) return;
  lastMediaSweepAt = now;
  const dir = inboundDirOf(CFG);
  if (!dir) return;
  try {
    const r = sweepMediaDir(dir, CFG.media.retainDays, CFG.media.retainMaxBytes);
    if (r.removedExpired || r.removedForSize) {
      logEvent({
        event: 'inbound_media_swept', id: null, removedExpired: r.removedExpired,
        removedForSize: r.removedForSize, kept: r.kept, keptBytes: r.bytes, failed: r.failed,
      });
    } else if (r.failed) {
      logEvent({ event: 'inbound_media_sweep_failed', id: null, failed: r.failed });
    }
  } catch { /* 清理失败不影响主循环 */ }
}

async function tick() {
  sweepInboundMediaDir();
  scanDueReminders();
  readNewLines();
  recoverStalePass(); // MX2：运行期也恢复 stale sending（排除自身在途）
  coalescePass();
  let guard = 0;
  while (!STOPPING && guard < 50) {
    guard += 1;
    const cand = pickCandidate();
    if (!cand) break;
    await processMessage(cand);
    if (cand.state === 'throttled' && cand.notBeforeMs > Date.now() + 500) break;
  }
}

// ============================================================================
// P1 入站（依据：contract §3.1–§3.9 + R1 修订）
//   R1 修订（Lead 拍板）：
//     ① blocked 人工闸跨重启持久（读到 blocked 就保持 blocked，不 poll / 不重跑 baseline）
//     ② watchdog 判「循环本身不转」而不是「poll 没成功」（loopAliveAt + lastPollOkAt 双老）
//        入站退避改固定 30s（删 backoffMaxMs）
//     ③ 验收夹具不再落 PII（owner id 走 env 注入）
//     ④ baseline 归档后经 outbox 发一条 P1 提示（notifyArchivedOnBaseline，默认 true）
// 铁律：禁用同步阻塞式子进程（只用 spawn + 超时 + kill）；不改 P0 发送状态机；
//       不落盘任何凭据/准凭据原值。
// ============================================================================

// ---- 集中常量（避免魔数散落）----
const TAIL_CHUNK_BYTES = 1024 * 1024;            // 倒读单块大小
const TAIL_MAX_BYTES = 16 * 1024 * 1024;         // 倒读总上限（覆盖 4096 行长行）
const POLL_DEADLINE_EXTRA_MS = 10000;            // 外层硬超时 = 2*timeoutMs + 本值
const LOOP_SLICE_MS = 100;                       // sleepStop 切片（保证 8s 内可退出）
const HUB_PUBLISH_MIN_MS = 10000;                // hub-state 入站段最小写间隔
const FAIL_ALERT_AT = 10;                        // 连续失败 N 次告警
const LONG_OFFLINE_MS = 5 * 60 * 1000;           // 累计失败超过它再补一条告警
const BACKOFF_FIXED_MS = 30000;                  // 连续失败 3 次起固定 30s 退避
const BACKOFF_GRACE_FAILURES = 2;                // 前 2 次用 retryDelayMs
const ALERT_COOLDOWN_MAX = 512;                  // 告警冷却 Map 上限（R2-4）
const PREVIEW_CHARS = 200;                       // 归档 textPreview 长度

// 入站回执上下文：只存内存、只保留最新一条、绝不落盘（契约 §3.6）
let inboundContext = null;

// P2（契约 G5）：慢回复自动回执的两个独立状态 + 计时器表。
//   ackTimers：mid -> setTimeout（用于退出清理，均 unref）
//   ackedMids：只补一次（in-memory，重启清空；被 5 分钟限流跳过的也计入 = 不再补）
//   lastAckAtMs：全局 ack 限流（与 alertOnce 的按 kind 冷却语义正交，禁止复用）
const ackTimers = new Map();
const ackedMids = boundedSet(() => CFG.inbound.dedupeCapacity);
let lastAckAtMs = 0;

// ---------------------------------------------------------------- 告警文案表
// 统一维护：kind -> {level, title, body}。正文只允许字段名/长度/条数，禁止原文与 PII。
const ALERTS = {
  auth_invalid: { level: 'P0', title: '微信会话已过期，入站已停止', body: () => '项目：微信中台\n类型：inbound_auth_invalid\n————————\n服务端返回 errcode=-14（会话过期），入站轮询已停止；出站大概率也会失败。\n处置：重新扫码登录后重启中台。' },
  poll_fail: { level: 'P1', title: '微信入站轮询连续失败', body: (v) => `项目：微信中台\n类型：inbound_poll_failed\n————————\n已累计连续失败 ${v.failures} 次，最近原因：${safeStr(v.reason, 40)}。\n入站可能收不到消息，出站不受影响。` },
  poll_fail_long: { level: 'P1', title: '微信入站掉线已超过 5 分钟', body: (v) => `项目：微信中台\n类型：inbound_poll_failed\n————————\n入站已连续失败 ${v.failures} 次、持续超过 5 分钟，最近原因：${safeStr(v.reason, 40)}。\n出站不受影响；网络恢复后入站会自动继续。` },
  baseline_stalled: { level: 'P0', title: '微信入站基线阶段持续失败，接管未完成', body: (v) => `项目：微信中台\n类型：inbound_baseline_failed\n————————\n基线（只归档不执行）阶段已累计失败 ${v.failures} 次，最近原因：${safeStr(v.reason, 40)}。\n入站暂不可用（不会执行任何历史积压），出站不受影响。\n处置：查网络后重启中台。` },
  loop_crashed: { level: 'P0', title: '入站循环异常退出', body: (v) => `项目：微信中台\n类型：inbound_loop_stopped\n————————\n入站主循环因未捕获异常退出（退出时 mode=${safeStr(v.mode, 20)}）。\n出站不受影响；入站不再收消息，需重启中台（重启后按 mode 决定 baseline/live/blocked）。` },
  baseline_blocked: { level: 'P0', title: '微信入站基线积压超上限，已停止接管', body: (v) => `项目：微信中台\n类型：inbound_baseline_truncated\n————————\n${v.rounds} 轮内已归档 ${v.archived} 条历史消息，超过上限（${v.maxRounds} 轮 / ${v.maxMessages} 条）。\n为避免把历史积压当新指令执行，入站已停在 blocked，未进入 live。\n处置：核对 inbox-archive.jsonl 后，删除 inbound-state.json 并重启中台（详见 README §14.6.1）。` },
  baseline_archived: { level: 'P1', title: '有历史消息已归档未执行', body: (v) => `项目：微信中台\n类型：inbound_baseline_archived\n————————\n共 ${v.archived} 条消息已归档，未作为指令执行（首次接管或停机期间收到的历史消息）。\n覆盖时间：${safeStr(v.firstAt || '-', 40)} ~ ${safeStr(v.lastAt || '-', 40)}\n如需查看：inbox-archive.jsonl（只存预览，非全文）。` },
  from_mismatch: { level: 'P0', title: '有非本人向这个微信账号发了消息', body: (v) => `项目：微信中台\n类型：inbound_dropped/from_mismatch\n————————\n有非主人本人的用户给这个账号发了消息，已丢弃、未执行（fromIdLen=${v.fromIdLen}, fromIdHash8=${v.fromIdHash8}）。\n若这是意外泄露，建议检查登录设备。` },
  to_mismatch: { level: 'P1', title: '入站消息收件人与账号不符，已丢弃', body: (v) => `项目：微信中台\n类型：inbound_dropped/to_mismatch\n————————\n已启用 to_user_id 强校验，一条收件人不符的消息被丢弃（toIdLen=${v.toIdLen}）。` },
  group_message: { level: 'P2', title: '收到群消息已丢弃', body: () => '项目：微信中台\n类型：inbound_dropped/group_message\n————————\n收到一条群消息，入站只处理单聊，已丢弃。' },
  non_text: { level: 'P2', title: '入站暂不支持这类消息', body: () => '项目：微信中台\n类型：inbound_dropped/non_text\n————————\n收到暂不支持的非文字消息，入站目前只处理文字与图片，请用文字描述或发图片。' },
  text_too_long: { level: 'P2', title: '入站消息过长未处理', body: (v) => `项目：微信中台\n类型：inbound_dropped/text_too_long\n————————\n收到 ${v.textLen} 字，超过上限 ${v.max}，未执行。请拆分后重发。` },
  // WP2（§1.3/#16）：入站媒体（图片）两条固定文案。无原文、无路径，只可能含 closed 枚举 reason。
  media_only_unsupported: { level: 'P2', title: '入站暂不支持这类媒体', body: () => '项目：微信中台\n类型：inbound_dropped/media_only_unsupported\n————————\n收到语音/文件/视频消息，入站目前只支持文字与图片，已丢弃。请改用文字或图片重发。' },
  media_download_failed: { level: 'P2', title: '图片没能收到', body: (v) => `项目：微信中台\n类型：inbound_media_download_failed\n————————\n收到一张图片但没能完成下载与落盘，已跳过（不重试、不重复下载）。原因：${safeStr(v.reason, 40)}\n如需要我看这张图，请重发一次。` },
  executed_unknown: { level: 'P0', title: '指令执行结果未知', body: (v) => `项目：微信中台\n类型：command_executed_unknown\n————————\n消息 id：${safeStr(v.mid, 64)}\n进程在指令执行中途重启，无法确认这条指令是否已执行。按「不重复执行」原则不自动重跑，请人工核对（inbox.jsonl）。` },
  command_failed: { level: 'P2', title: '指令没能执行', body: (v) => `项目：微信中台\n类型：command_failed\n————————\n指令：${safeStr(v.command, 20)}（原因：${safeStr(v.reason, 40)}）\n已按「不执行」处理；详情看 hub-log.jsonl 与 inbox.jsonl。` },
  no_handle: { level: 'P0', title: '中台没有 Orca 身份，入站指令无法转达', body: () => '项目：微信中台\n类型：inbound_no_handle\n————————\n入站消息已落盘，但中台进程没有可用的 Orca terminal handle，无法转交。\n处置：在 Orca 终端里重启中台，或人工查看 inbox.jsonl。' },
  no_bot: { level: 'P0', title: '入站转发目标 bot 未配置', body: () => '项目：微信中台\n类型：inbound_dispatch_no_bot\n————————\nhub.json 的 inbound.dispatch.botName 为空，入站消息无法转发。\n处置：填入接收方 bot 名后重启中台。' },
  no_chat: { level: 'P0', title: '入站转发目标未配置', body: () => '项目：微信中台\n类型：inbound_dispatch_no_chat\n————————\nhub.json 的 inbound.dispatch.chatId 为空或非法 GUID，入站消息无法转发。\n处置：填入固定 chat id 后重启中台。' },
  body_write_failed: { level: 'P0', title: '入站指令正文写盘失败，无法转达', body: (v) => `项目：微信中台\n类型：inbound_dispatch_failed\n————————\n消息 id：${safeStr(v.mid, 64)}\n原因：正文临时文件写入失败（磁盘满/目录不可写）。\n处置：检查磁盘与正文临时目录（${BODY_DIR}）权限；消息已在 inbox.jsonl 留痕。` },
  dispatch_failed: { level: 'P0', title: '微信指令没能转达', body: (v) => `项目：微信中台\n类型：inbound_dispatch_failed\n————————\n消息 id：${safeStr(v.mid, 64)}\n原因：${safeStr(v.reason, 40)}\n————————\n你发的这条指令没有成功转交给 agent，可人工补投或重发。` },
  dispatch_unknown: { level: 'P0', title: '入站转发结果未知', body: (v) => `项目：微信中台\n类型：inbound_dispatch_unknown\n————————\n消息 id：${safeStr(v.mid, 64)}\nchatId：${safeStr(v.chatId, 60)}\n开始时间：${safeStr(v.startedAt || '-', 40)}\n————————\n进程在转发中途重启，无法确认是否已唤醒 agent。按“不重复执行”原则不自动重试，请人工核对。` },
  // P2（契约 G8）：闸门拒收告警。body 是静态的，不含任何动态 id / 正文。
  ungated: { level: 'P1', title: '微信出站被闸门拦截', body: () => '项目：微信中台\n类型：outbound_ungated\n————————\n有出站消息因 origin 缺失或不在白名单被拒绝发送（reason:"ungated"）。\n允许值：hub / watchdog / gateway。\n处置：让写入方在 outbox 行内带上合法 origin（wechat-send.ps1 传 -Origin gateway）。' },
};

// ---------------------------------------------------------------- 入站状态
let INB_STATE = {
  version: 1,
  getUpdatesBuf: '',
  bufLen: 0,
  bufUpdatedAt: null,
  mode: 'disabled',
  baselineAt: null,
  baselineRounds: 0,
  baselineArchived: 0,
  lastPollAt: null,
  lastPollOkAt: null,
  lastMsgAt: null,
  loopAliveAt: null,
  consecutiveFailures: 0,
  lastError: null,
  blockedReason: null,
};

let inboundAbort = null;
let inboundStopping = false;
let pendingDispatch = 0;
let dispatchChain = Promise.resolve();
const alertCooldown = new Map();
let lastHubPublishAt = 0;
let offlineSinceMs = 0;
let longOfflineAlerted = false;
let backpressureLogged = false;
let baselineFirstMs = 0;
let baselineLastMs = 0;

// ------------------------------------------------------------------ 小工具
function appendJsonl(file, obj) {
  const line = JSON.stringify(redactDeep(obj));
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, line + '\n'); } finally { fs.closeSync(fd); }
}
function appendInbox(obj) { appendJsonl(CFG.inbound.inboxPath, obj); }
function appendInboxArchive(obj) { appendJsonl(CFG.inbound.inboxArchivePath, obj); }
function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
// 配置里的毫秒值容错（N-9）：非数字或小于下限时回退默认值
function clampMs(v, dflt, min) {
  const n = numOrNull(v);
  return (n !== null && n >= min) ? n : dflt;
}
// P2（契约 §4.3/§5）：ack 时间参数。只读 hub.json（复杂度 S1：env 覆盖已删，避免第二套等价入口）。
function ackDelayMs() { return clampMs(CFG.inbound.ackDelayMs, 20000, 0); }
function ackRateLimitMs() { return clampMs(CFG.inbound.ackRateLimitMs, 300000, 0); }

// 倒读文件尾部 maxLines 行（分块从尾部读，不整文件读；半行丢弃）
function readTailLines(file, maxLines, maxBytes) {
  let size;
  try { size = fs.statSync(file).size; } catch { return []; }
  if (!size) return [];
  const limit = Math.min(size, maxBytes || TAIL_MAX_BYTES);
  let text = '';
  let pos = size;
  const fd = fs.openSync(file, 'r');
  try {
    while (pos > 0 && size - pos < limit) {
      const n = Math.min(TAIL_CHUNK_BYTES, pos, limit - (size - pos));
      const b = Buffer.allocUnsafe(n);
      fs.readSync(fd, b, 0, n, pos - n);
      text = b.toString('utf8') + text;
      pos -= n;
      // 行数够了就停（多读 1 行保证首行完整）
      let cnt = 0;
      for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) cnt += 1;
      if (cnt >= maxLines + 1) break;
    }
  } finally { fs.closeSync(fd); }
  const lines = text.split('\n');
  if (pos > 0 && lines.length) lines.shift(); // 首行大概率是半行
  const out = [];
  for (const raw of lines) {
    const t = raw.replace(/\r$/, '');
    if (!t.trim()) continue;
    try { const o = JSON.parse(t); if (o && typeof o === 'object') out.push(o); } catch { /* ignore */ }
  }
  return out.slice(-maxLines);
}

// ------------------------------------------------------------------ 幂等
// 有界 FIFO 集合（幂等 Set 与归档幂等共用一个实现）
function boundedSet(capRef) {
  const arr = [];
  const set = new Set();
  return {
    has: (k) => Boolean(k) && set.has(k),
    add(k) {
      if (!k || set.has(k)) return;
      set.add(k);
      arr.push(k);
      while (arr.length > capRef()) set.delete(arr.shift());
    },
  };
}
// 有界 Map（复杂度 S10：P2 的 refState 用；与 boundedSet 同策略：超上限淘汰最旧 1/8，对齐 alertCooldown）
function boundedMap(capRef) {
  const map = new Map();
  return {
    has: (k) => Boolean(k) && map.has(k),
    get: (k) => map.get(k),
    set(k, v) {
      if (!k) return;
      if (!map.has(k) && map.size >= capRef()) {
        const drop = Math.max(1, Math.floor(capRef() / 8));
        let n = 0;
        for (const kk of map.keys()) { if (n >= drop) break; map.delete(kk); n += 1; }
      }
      map.set(k, v);
    },
  };
}
// 语义（对齐复杂度评审 §4.1）：Set 只收「会消耗 id」的 action。
// dropped/duplicate 不得消耗 id —— 否则「message_state 非终态被丢弃」的消息会吃掉同 id 的 FINISH 重投。
const seen = boundedSet(() => CFG.inbound.dedupeCapacity);
const seenHas = (id) => seen.has(id);
const seenAdd = (id) => seen.add(id);
// 归档幂等（FS-2）：重复轮询/崩溃重启不得重复归档、不得虚高计数
const archivedSeen = boundedSet(() => CFG.inbound.dedupeCapacity);
const archivedSeenHas = (id) => archivedSeen.has(id);
const archivedSeenAdd = (id) => archivedSeen.add(id);
function loadArchivedSeen() {
  let rows = [];
  try { rows = readTailLines(CFG.inbound.inboxArchivePath, CFG.inbound.dedupeCapacity, TAIL_MAX_BYTES); } catch { rows = []; }
  for (const r of rows) {
    if (!r || typeof r.messageId !== 'string' || !r.messageId) continue;
    archivedSeenAdd(r.messageId);
    seenAdd(r.messageId);
  }
  return rows.length;
}

// ------------------------------------------------------------------ 状态读写
function readInboundState() {
  let raw;
  try { raw = fs.readFileSync(CFG.inbound.inboundStatePath, 'utf8'); } catch { return { ok: false, reason: 'state_missing' }; }
  let j;
  try { j = JSON.parse(raw); } catch { return { ok: false, reason: 'state_corrupt' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: 'state_corrupt' };
  if (typeof j.getUpdatesBuf !== 'string') return { ok: false, reason: 'state_corrupt' };
  if (typeof j.bufLen === 'number' && j.bufLen !== j.getUpdatesBuf.length) return { ok: false, reason: 'state_corrupt' };
  return { ok: true, state: { ...INB_STATE, ...j, getUpdatesBuf: j.getUpdatesBuf, bufLen: j.getUpdatesBuf.length } };
}
// N-8：只落白名单字段，避免被塞入的杂键 round-trip 回磁盘（schema 卫生）
const INBOUND_STATE_KEYS = [
  'version', 'getUpdatesBuf', 'bufLen', 'bufUpdatedAt', 'mode', 'baselineAt', 'baselineRounds',
  'baselineArchived', 'lastPollAt', 'lastPollOkAt', 'lastMsgAt', 'loopAliveAt',
  'consecutiveFailures', 'lastError', 'blockedReason',
];
function saveInboundState() {
  INB_STATE.bufLen = INB_STATE.getUpdatesBuf.length;
  const out = {};
  for (const k of INBOUND_STATE_KEYS) out[k] = INB_STATE[k];
  return atomicWriteJson(CFG.inbound.inboundStatePath, out, 'inbound_state_write_failed');
}
// hub-state.json 的 inbound 段（契约 §3.4 + R1：增 loopAliveAt / pendingDispatch）
function publishHubInbound(force) {
  const now = Date.now();
  if (!force && now - lastHubPublishAt < HUB_PUBLISH_MIN_MS) return;
  lastHubPublishAt = now;
  STATE.inbound = {
    mode: INB_STATE.mode,
    loopAliveAt: INB_STATE.loopAliveAt,
    lastPollAt: INB_STATE.lastPollAt,
    lastPollOkAt: INB_STATE.lastPollOkAt,
    consecutiveFailures: INB_STATE.consecutiveFailures,
    pendingDispatch,
    bufLen: INB_STATE.getUpdatesBuf.length,
  };
  writeState();
}
// 单一同步点：两个状态文件一起写（复杂度 P1：收敛 12 对调用）
function syncInbound(force) { saveInboundState(); publishHubInbound(force === true); }

// ------------------------------------------------------------------ 告警
function newAlertId() {
  const d = new Date();
  return `msg_${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}_` +
    `${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')}`;
}
// P2（复杂度 S9）：hub 内部出站首发行集中构造器——origin:'hub' 只在这里出现一次。
function hubOutboundRow({ level, ref, type, dedupeKey, title, body, origin = 'hub', media }) {
  const id = newAlertId();
  const row = {
    id, level, project: '微信中台', ref, type, gateId: '', dedupeKey,
    title, body, createdAt: isoLocal(), state: 'queued', clientId: `hub-${id.slice(4)}`,
    origin,
  };
  // WP1（§1.2）：只有真的带了媒体才写 media 字段（旧行为一字不变）
  const clean = sanitizeMedia(media);
  if (clean.length) row.media = clean;
  return row;
}
function enqueueInboundAlert(level, title, body, kind) {
  try {
    appendOutbox(hubOutboundRow({
      level, ref: 'inbound', type: 'alert',
      dedupeKey: `微信中台:${level}:inbound:${kind}`, title, body,
    }));
  } catch {
    // 安全 SL6 / r4-G8：告警自身写盘失败要留一条痕迹，但**不得记 kind 原值**
    // （逐消息类告警的 kind 内含 messageId 原值，如 no_chat:<mid>）——只记长度/等级/事件名。
    logEvent({ event: 'inbound_alert_write_failed', kindLen: String(kind || '').length, level: safeStr(level, 4) });
  }
}
// 冷却为内存态（重启会重置，README §14 已写明）
// R2-1：dedupeKey 用 kind —— 逐消息类告警（kind 含 messageId）各有各的 key，
//        不会被出站 30 分钟去重吞掉；聚合类告警 kind === defKey，仍按种类合并。
// R2-4：Map 有界（超上限淘汰最旧 1/8），避免长跑后无界增长且旧 key 被永久静音。
function alertOnce(kind, defKey, vars, cooldownMs) {
  const def = ALERTS[defKey];
  const now = Date.now();
  const cd = typeof cooldownMs === 'number' ? cooldownMs : 0;
  const last = alertCooldown.get(kind) || 0;
  if (cd > 0 && now - last < cd) return false;
  if (alertCooldown.size >= ALERT_COOLDOWN_MAX) {
    const it = alertCooldown.keys();
    for (let i = 0; i < ALERT_COOLDOWN_MAX / 8; i += 1) {
      const k = it.next().value;
      if (k === undefined) break;
      alertCooldown.delete(k);
    }
  }
  alertCooldown.set(kind, now);
  enqueueInboundAlert(def.level, def.title, def.body(vars || {}), kind);
  logEvent({ event: 'inbound_alert', id: null, kind: safeStr(defKey, 40), level: def.level });
  return true;
}

// --------------------------------------------------- P2 慢回复自动回执（契约 §4/G4/G5）
// 20 秒后若没有任何 ref=="inbound:<mid>" 的有效出站行（rejected/deduped 不算），补发固定正文。
// 全部内存态、回调内部只做一次 append；timer unref，不阻塞 tick/poll/dispatchChain。
function scheduleAck(messageId) {
  const mid = String(messageId || '');
  // 复杂度 S4：单点守卫（armed 未触发 vs 已了结）。
  if (!mid || ackedMids.has(mid) || ackTimers.has(mid)) return;
  const delay = ackDelayMs();
  const ref = ACK_REF_PREFIX + mid;
  const refLen = Array.from(ref).length;
  const t = setTimeout(() => {
    ackTimers.delete(mid);
    if (hasReplyRef(ref)) {
      ackedMids.add(mid);
      logEvent({ event: 'inbound_ack_skipped', reason: 'existing_ref', refLen });
      return;
    }
    enqueueAck(mid);
  }, delay);
  t.unref();
  ackTimers.set(mid, t);
  logEvent({ event: 'inbound_ack_armed', delayMs: delay, refLen });
}
// 补发统一走 hubOutboundRow（origin:"hub" 过闸；不复用 enqueueInboundAlert，它的 ref 恒为 'inbound'）。
// 唯一调用点是上面的 timer 回调（复杂度 S3：无入参守卫、无返回值）。
function enqueueAck(mid) {
  ackedMids.add(mid); // 「只补一次」：被 5 分钟限流跳过的也计入（契约 G5）
  const ref = ACK_REF_PREFIX + mid;
  const refLen = Array.from(ref).length;
  const now = Date.now();
  if (ackRateLimitMs() > 0 && now - lastAckAtMs < ackRateLimitMs()) {
    logEvent({ event: 'inbound_ack_skipped', reason: 'global_cooldown', refLen });
    return; // 被限流跳过 = 这条不补（契约 G5）
  }
  lastAckAtMs = now;
  try {
    appendOutbox(hubOutboundRow({
      level: 'P1', ref, type: 'inbound-ack',
      dedupeKey: `微信中台:P1:inbound-ack:${hash8(mid)}`,
      title: '自动回执', body: '收到，正在处理，稍后回你。',
    }));
  } catch {
    logEvent({ event: 'inbound_ack_write_failed', refLen });
    return;
  }
  logEvent({ event: 'inbound_ack_enqueued', refLen });
}

// ============================================================================
// WP3 指令路由（A1）与提醒表
//   命中指令 = 不 spawn、不投会话、0 token：
//     received(带 command/commandId) → executing → executed | executed_failed
//   未命中/注入头 → 原分发路径不变（received → dispatching → dispatched）。
//   契约见 docs/protocol.md §3.10、docs/configuration.md §6/§7。
// ============================================================================
let COMMANDS = { ok: false, reason: 'not_loaded', triggers: ['/'], commands: {}, media: null, acl: { denyWhenBusy: true } };
let REMINDERS = emptyReminders();
let commandsApplied = false;

// #2：读 commands.json（读不到/解析失败 → 指令全部按未命中处理，其余功能不受影响），
// 并把 commands.json.media 的同名策略键覆盖到 CFG.media（只覆盖文件里真的出现的键）。
function applyCommandsConfig() {
  if (commandsApplied) return COMMANDS;
  commandsApplied = true;
  const res = loadCommands(CFG.commandsPath, (reason, detail) => {
    logEvent({
      event: 'config_error', id: null, reason: safeStr(reason, 40),
      key: detail === undefined ? null : safeStr(String(detail), 40), source: 'commands.json',
    });
  });
  COMMANDS = res;
  if (res.ok && res.media) {
    for (const k of ['allowDirs', 'maxBytes', 'allowedExt']) {
      if (res.media[k] !== undefined) CFG.media[k] = res.media[k];
    }
  }
  logEvent({
    event: 'commands_loaded', id: null, ok: res.ok, reason: res.reason,
    enabled: Object.keys(res.commands || {}).filter((n) => res.commands[n].enabled),
    triggers: (res.triggers || []).map((t) => safeStr(t, 20)),
    mediaOverride: res.media ? Object.keys(res.media) : [],
    denyWhenBusy: Boolean(res.acl && res.acl.denyWhenBusy),
  });
  // 文件不存在 = 新部署的正常状态（只记 commands_loaded）；解析失败才当 config_error
  if (!res.ok && res.reason !== 'read_failed') {
    logEvent({ event: 'config_error', id: null, reason: 'commands_parse_failed', detail: safeStr(res.reason, 20), source: 'commands.json' });
  }
  return COMMANDS;
}

// 提醒表落盘：复用 hub 自己的 atomicWriteJson（tmp+rename+重试+直写降级都在这里，只有一份实现）
function saveRemindersTable() {
  return saveReminders(CFG.remindersPath, REMINDERS, (file, obj, failReason) => atomicWriteJson(file, obj, failReason));
}

function loadRemindersTable() {
  const res = loadReminders(CFG.remindersPath, { maxTextChars: CFG.maxBodyChars });
  REMINDERS = res.data;
  // 文件不存在 = 新部署的正常状态；只有坏文件才留 config_error
  if (!res.ok && res.reason !== 'read_failed') {
    logEvent({ event: 'config_error', id: null, reason: `reminders_${res.reason || 'load_failed'}`, source: 'reminders.json' });
  }
  logEvent({ event: 'reminders_loaded', id: null, ok: res.ok, reason: res.reason, pending: pendingCount(REMINDERS), total: REMINDERS.reminders.length });
  return REMINDERS;
}

// 「忙」= 进程将停（STOPPING）或**队列将满**：在途分发 + 本批次已接受 >= maxPendingDispatch。
// 为什么不是「pendingDispatch >= maxPendingDispatch」：轮询环路在 pendingDispatch 达到上限时就暂停
// poll（背压），所以 poll 到消息时那个条件永远不成立（死条件）。判据如实写进
// docs/configuration.md §1.4 的 acl.denyWhenBusy 一行。
function dispatchQueueBusy(acceptedThisBatch) {
  if (STOPPING) return true;
  const raw = Number(CFG.inbound.dispatch && CFG.inbound.dispatch.maxPendingDispatch);
  const cap = (Number.isFinite(raw) && raw >= 1) ? Math.floor(raw) : 20;
  return pendingDispatch + (Number(acceptedThisBatch) || 0) >= cap;
}

// 指令回复统一走 outbox（origin:"gateway" + ref:"inbound:<mid>"）：/发 的正文就是回复本身，
// 用法/状态/忙 提示也走同一条通道，所以 20 秒兜底回执永远不需要（指令从不 spawn、不 scheduleAck）。
function enqueueCommandReply(norm, cmd, body, opts) {
  const mid = norm.messageId;
  const o = opts || {};
  appendOutbox(hubOutboundRow({
    level: o.level || (cmd && cmd.level) || 'P2',
    ref: ACK_REF_PREFIX + mid,
    type: 'reply',
    dedupeKey: o.dedupeKey || `wechat-inbound-reply:${mid}`,
    title: o.title || '指令回复',
    body,
    origin: 'gateway',
  }));
}

// /状态 只读快照：只输出计数与状态枚举，不含路径/chat id/原文。
function statusSnapshotBody() {
  let total = 0;
  let queued = 0;
  let sending = 0;
  let givenUp = 0;
  for (const m of msgs.values()) {
    total += 1;
    if (m.state === 'queued' || m.state === 'throttled' || m.state === 'retried') queued += 1;
    else if (m.state === 'sending') sending += 1;
    else if (m.state === 'given_up') givenUp += 1;
  }
  const allowDirs = Array.isArray(CFG.media.allowDirs) ? CFG.media.allowDirs.length : 0;
  return [
    '项目：微信中台',
    '类型：command_status',
    '————————',
    `时间：${isoLocal()}`,
    `入站：enabled=${CFG.inbound.enabled === true} mode=${safeStr(INB_STATE.mode || '-', 16)} pendingDispatch=${pendingDispatch} failures=${INB_STATE.consecutiveFailures || 0}`,
    `出站：outbox=${total} queued=${queued} sending=${sending} given_up=${givenUp}`,
    `提醒：pending=${pendingCount(REMINDERS)}`,
    `媒体：入站保留 ${Number(CFG.media.retainDays) || 0} 天 / 发送白名单目录 ${allowDirs} 个`,
  ].join('\n');
}

// 写类命令的忙闸（只读 /状态 不受限制）
function busyDenied(ctx) {
  const deny = !(COMMANDS.acl && COMMANDS.acl.denyWhenBusy === false);
  if (!deny) return false;
  if (!dispatchQueueBusy(ctx.accepted)) return false;
  enqueueCommandReply(ctx.norm, ctx.cmd, '中台正忙，稍后再试。', { level: 'P2', title: '稍后再试' });
  logEvent({ event: 'inbound_command_busy', id: safeStr(ctx.norm.messageId, 64), command: safeStr(ctx.cmd.command || '', 20) });
  return true;
}

// 固定命令表 → 处理函数（由 COMMAND_TABLE[name].handler 索引；表外的名字不可能进来）
const COMMAND_HANDLERS = {
  send(ctx) {
    if (busyDenied(ctx)) return { ok: false, reason: 'command_busy', replied: true };
    enqueueCommandReply(ctx.norm, ctx.cmd, ctx.cmd.args, { level: ctx.cmd.level, title: '直达' });
    return { ok: true };
  },
  status(ctx) {
    enqueueCommandReply(ctx.norm, ctx.cmd, statusSnapshotBody(), { level: 'P2', title: '状态' });
    return { ok: true };
  },
  sendMedia(ctx) {
    if (busyDenied(ctx)) return { ok: false, reason: 'command_busy', replied: true };
    // 复用车联网级的白名单校验：不通过就**不入 outbox**（也就不会走到发送）
    const v = validateSendPath(ctx.cmd.args, CFG.media.allowDirs, CFG.media.maxBytes, CFG.media.allowedExt);
    if (!v.ok) {
      enqueueCommandReply(ctx.norm, ctx.cmd, `${formatUsage('发图')}\n（未执行原因：${v.reason}）`, { level: 'P2', title: '发图未执行' });
      return { ok: false, reason: v.reason, replied: true };
    }
    appendOutbox(hubOutboundRow({
      level: ctx.cmd.level,
      ref: ACK_REF_PREFIX + ctx.norm.messageId,
      type: 'reply',
      dedupeKey: `wechat-inbound-reply:${ctx.norm.messageId}`,
      title: '直达图片',
      body: '',
      media: [{ path: v.abs, mime: v.mime, kind: 'image' }],
      origin: 'gateway',
    }));
    return { ok: true };
  },
  remind(ctx) {
    if (busyDenied(ctx)) return { ok: false, reason: 'command_busy', replied: true };
    const usage = () => enqueueCommandReply(ctx.norm, ctx.cmd, formatUsage('提醒'), {
      level: 'P2', title: '提醒用法', dedupeKey: '微信中台:P2:reminder-usage',
    });
    const parts = splitRemindArgs(ctx.cmd.args);
    if (!parts) { usage(); return { ok: false, reason: 'command_parse_failed', replied: true }; }
    const t = parseRemindTime(parts.when, Date.now());
    if (t.error) { usage(); return { ok: false, reason: 'command_parse_failed', replied: true }; }
    if (Array.from(parts.text).length > CFG.maxBodyChars) {
      usage();
      return { ok: false, reason: 'command_parse_failed', replied: true };
    }
    const stem = String(ctx.norm.messageId).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 110);
    const reminder = {
      id: `rem:${stem}`,
      text: parts.text,
      dueAtMs: t.dueAtMs,
      status: 'pending',
      level: ctx.cmd.level,
      createdAt: isoLocal(),
      firedAt: null,
      originMid: ctx.norm.messageId,
    };
    const res = upsertReminder(REMINDERS, reminder, Date.now());
    if (!res.ok) {
      logEvent({ event: 'reminder_upsert_failed', id: safeStr(reminder.id, 80), reason: safeStr(res.reason || 'invalid', 40) });
      return { ok: false, reason: 'command_failed', replied: false };
    }
    REMINDERS = res.data;
    if (!saveRemindersTable()) {
      logEvent({ event: 'reminder_write_failed', id: safeStr(reminder.id, 80), reason: 'save_failed' });
      return { ok: false, reason: 'command_failed', replied: false };
    }
    logEvent({
      event: 'reminder_created', id: safeStr(reminder.id, 80), level: reminder.level,
      dueAtMs: reminder.dueAtMs, replaced: res.replaced === true,
    });
    return { ok: true };
  },
};

// 执行一条命中/疑似指令：executing → executed | executed_failed（都消耗 id，见 ID_CONSUMING_ACTIONS）
function executeCommand(norm, cmd, acceptedCount) {
  const mid = norm.messageId;
  const commandId = `cmd:${mid}`;
  const command = cmd.command || null;
  const def = command ? COMMAND_TABLE[command] : null;
  appendInbox({
    at: isoLocal(), action: 'executing', mode: 'live', messageId: mid, command, commandId,
    write: Boolean(def && def.write),
  });
  logEvent({ event: 'inbound_command_executing', id: safeStr(mid, 64), command: safeStr(command || '', 20), write: Boolean(def && def.write) });

  let r = { ok: false, reason: 'command_parse_failed', replied: false };
  try {
    if (cmd.ok === true && def) {
      // 固定命令表内的 handler 一定存在（commands.mjs 的 COMMAND_TABLE 与这里一一对应）
      r = COMMAND_HANDLERS[def.handler]({ norm, cmd, accepted: acceptedCount });
    } else {
      // 未启用 / 参数解析失败：回用法，不执行（§1.3：落 executed_failed 消耗终态）
      const body = cmd.reason === 'command_disabled'
        ? `这条指令当前未启用（commands.json 里 enabled=false）。\n${formatUsage(cmd.command)}`
        : formatUsage(cmd.command);
      enqueueCommandReply(norm, cmd, body, { level: 'P2', title: '用法' });
      r = { ok: false, reason: cmd.reason, replied: true };
    }
  } catch {
    r = { ok: false, reason: 'command_exception', replied: false };
  }

  if (r.ok) {
    appendInbox({ at: isoLocal(), action: 'executed', mode: 'live', messageId: mid, command, commandId });
    logEvent({ event: 'inbound_command_executed', id: safeStr(mid, 64), command: safeStr(command || '', 20) });
    return;
  }
  appendInbox({
    at: isoLocal(), action: 'executed_failed', mode: 'live', messageId: mid, command, commandId,
    reason: safeStr(r.reason || 'command_failed', 40),
  });
  logEvent({
    event: 'inbound_command_failed', id: safeStr(mid, 64),
    command: safeStr(command || '', 20), reason: safeStr(r.reason || 'command_failed', 40),
    replied: r.replied === true,
  });
  // 已经给主人回了用法/忙 提示的，不再叠加告警（避免两条重复消息）
  if (r.replied !== true) {
    alertOnce(`command_failed:${mid}`, 'command_failed', { command: command || '-', reason: r.reason || 'command_failed' }, CFG.inbound.nonTextReplyCooldownMs);
  }
}

// 到期提醒：入 outbox（P 级取提醒自身 level，ref=reminder:<id>），标 fired + firedAt，清理过期 fired。
function scanDueReminders() {
  const now = Date.now();
  const due = dueReminders(REMINDERS, now);
  let dirty = false;
  for (const r of due) {
    try {
      appendOutbox(hubOutboundRow({
        level: r.level,
        ref: `reminder:${r.id}`,
        type: 'reminder',
        dedupeKey: `微信中台:${r.level}:reminder:${r.id}`,
        title: '提醒',
        body: r.text,
        origin: 'hub',
      }));
    } catch {
      logEvent({ event: 'reminder_write_failed', id: safeStr(r.id, 80), reason: 'outbox_append_failed' });
      continue;
    }
    r.status = 'fired';
    r.firedAt = isoLocal();
    dirty = true;
    logEvent({ event: 'reminder_fired', id: safeStr(r.id, 80), level: r.level, lateMs: Math.max(0, now - Number(r.dueAtMs || now)) });
  }
  const cleaned = cleanReminders(REMINDERS, now, CFG.reminderRetainDays);
  if (cleaned.removed) dirty = true;
  if (dirty) {
    REMINDERS = cleaned.data;
    if (!saveRemindersTable()) logEvent({ event: 'reminder_write_failed', id: null, reason: 'save_failed' });
  }
}

// ------------------------------------------------------------------ 消息归一化
// WP2（§1.3）：item_list 的媒体识别（MVP 只支持图片入站）。
//   type 1=文本、2=图片；带 voice_item/file_item/video_item 载体或 type 落在 3/4/5 的
//   按「MVP 不支持的媒体」处理；既无文本又不属于任何已知媒体 → 仍按旧行为 non_text。
const ITEM_TYPE_TEXT = 1;
const ITEM_TYPE_IMAGE = 2;
const UNSUPPORTED_MEDIA_TYPES = new Set([3, 4, 5]);
function itemIsImage(it) {
  if (!it || typeof it !== 'object') return false;
  if (it.image_item && typeof it.image_item === 'object') return true;
  return Number(it.type) === ITEM_TYPE_IMAGE;
}
function itemIsUnsupportedMedia(it) {
  if (!it || typeof it !== 'object') return false;
  if (Number(it.type) === ITEM_TYPE_TEXT) return false;
  if (it.voice_item || it.file_item || it.video_item) return true;
  return UNSUPPORTED_MEDIA_TYPES.has(Number(it.type));
}

// 校验顺序固定（contract §2.5）：1 id → 2 非回显 → 3 完整 → 4 非群 → 5 本人
//   → 6 收件人 → 7 有文本或图片 → 8 长度；第 9 项幂等由调用方在通过后判
function normalizeInboundMsg(raw) {
  const ib = CFG.inbound;
  const rawMsgId = (raw && raw.message_id !== undefined && raw.message_id !== null) ? String(raw.message_id) : '';
  const rawClientId = (raw && typeof raw.client_id === 'string') ? raw.client_id : '';
  const messageId = rawMsgId || rawClientId;
  const fromId = (raw && typeof raw.from_user_id === 'string') ? raw.from_user_id : '';
  const toId = (raw && typeof raw.to_user_id === 'string') ? raw.to_user_id : '';
  const groupId = (raw && typeof raw.group_id === 'string') ? raw.group_id : '';
  // FS-6：数值字段显式归一化（字符串 '2' 不得绕过 bot_echo / state_not_final）
  const rawType = (raw ? raw.message_type : undefined);
  const rawState = (raw ? raw.message_state : undefined);
  const typePresent = (rawType !== undefined && rawType !== null);
  const statePresent = (rawState !== undefined && rawState !== null);
  const messageType = typePresent ? numOrNull(rawType) : null;
  const messageState = statePresent ? numOrNull(rawState) : null;
  const items = (raw && Array.isArray(raw.item_list)) ? raw.item_list : [];
  const itemTypes = items.map((it) => Number(it && it.type)).filter((n) => Number.isFinite(n));
  let text = '';
  for (const it of items) {
    if (!it || Number(it.type) !== 1) continue;
    const t = (it.text_item && typeof it.text_item.text === 'string') ? it.text_item.text : '';
    if (t) { text = t; break; }
  }
  const contextToken = (raw && typeof raw.context_token === 'string') ? raw.context_token : '';
  // WP2（§1.3/§2.2#7）：图片项（取第一条）+ 不支持的媒体项。
  //   meta.mediaItem 是**原始** item_list 元素，只存内存、只传给 downloadMedia，
  //   绝不写 inbox/日志（里面是线上字段，可能带 aeskey/远端 url）。
  const imageItem = items.find(itemIsImage) || null;
  const hasUnsupportedMedia = !imageItem && items.some(itemIsUnsupportedMedia);
  // G9：入站 context_token 一进来就进脱敏池（与 typing_ticket 共池），
  // 保证任何后续写盘路径（inbox/archive/log）都不可能落它的原值。
  if (contextToken) addTicket(contextToken);
  const meta = {
    clientId: (!rawMsgId && rawClientId) ? rawClientId : null,
    createTimeMs: numOrNull(raw && raw.create_time_ms) ?? Date.now(),
    messageType,
    messageState,
    groupPresent: Boolean(groupId),
    itemTypes,
    fromIdLen: Array.from(fromId).length,
    fromIdHash8: hash8(fromId),
    toIdLen: toId ? Array.from(toId).length : null,
    toIdHash8: toId ? hash8(toId) : null,
    toEqSelf: Boolean(toId) && toId === ACCT.userId,
    textLen: Array.from(text).length,
    contextTokenLen: contextToken ? contextToken.length : null,
    // 只记 kind 与数量，不记路径/不记原始 item（§1.3）
    media: imageItem ? { kind: 'image', count: 1 } : null,
    mediaItem: imageItem,
  };
  const fail = (reason) => ({ ok: false, reason, messageId, meta, text: '', contextToken: '' });
  if (!messageId) return fail('no_message_id');
  // 无法识别的 message_type / message_state 按“不可信”丢弃（枚举里最接近的终态原因）
  if (typePresent && messageType === null) return fail('bot_echo');
  if (messageType === 2) return fail('bot_echo');
  if (statePresent && messageState === null) return fail('state_not_final');
  if (messageState !== null && messageState !== 0 && messageState !== 2) return fail('state_not_final');
  if (groupId) return fail('group_message');
  if (fromId !== ACCT.userId) return fail('from_mismatch');
  // G5：默认只观测不丢弃；requireToUserId=true 时非空且不等才丢
  if (ib.requireToUserId === true && toId && toId !== ACCT.userId) return fail('to_mismatch');
  if (!items.length) return fail('no_items');
  if (!text || !text.trim()) {
    // WP2（§1.3）：无文本时——有图片则合法（「仅图片」，text 写空串）；只有语音/文件/视频则
    // media_only_unsupported（dropped，非消耗）；其余（纯空白文本等）保持 non_text。
    if (!imageItem) return fail(hasUnsupportedMedia ? 'media_only_unsupported' : 'non_text');
    text = '';
  }
  // 长度上限只作用于文本（图片本身不计；caption 按文本算）
  if (meta.textLen > ib.maxInboundChars) return fail('text_too_long');
  return { ok: true, reason: null, messageId, meta, text, contextToken };
}

// ------------------------------------------------------------------ 归档 / 入队行
function previewOf(text) {
  return redactStr(Array.from(String(text || '')).slice(0, PREVIEW_CHARS).join(''));
}
function inboxMetaRow(action, mode, messageId, meta, extra) {
  return {
    at: isoLocal(), action, mode, messageId: messageId || '', clientId: meta.clientId,
    createTimeMs: meta.createTimeMs, messageType: meta.messageType, messageState: meta.messageState,
    groupPresent: meta.groupPresent, itemTypes: meta.itemTypes,
    fromIdLen: meta.fromIdLen, fromIdHash8: meta.fromIdHash8,
    toIdLen: meta.toIdLen, toIdHash8: meta.toIdHash8, toEqSelf: meta.toEqSelf,
    textLen: meta.textLen, contextTokenLen: meta.contextTokenLen,
    // WP2（§1.3）：入站媒体只记 {kind, count}（无路径）；非媒体行不写这个字段
    ...(meta.media ? { media: meta.media } : {}),
    // WP3（§1.3/#8）：指令透传（canonical 名 / cmd:<mid>）；非指令行不写
    ...(meta.command ? { command: meta.command } : {}),
    ...(meta.commandId ? { commandId: meta.commandId } : {}),
    ...(extra || {}),
  };
}
// 归档：只写 inbox-archive.jsonl，不写执行队列，不 spawn；同一 messageId 只归档一次
// 归档过的 id 也进幂等 Set：同一消息在 live 阶段被重投时只能判 duplicate，绝不能再执行
function archiveBatch(msgs, mode) {
  let n = 0;
  for (const raw of msgs) {
    const norm = normalizeInboundMsg(raw);
    if (norm.messageId && archivedSeenHas(norm.messageId)) continue;
    if (norm.messageId) { archivedSeenAdd(norm.messageId); seenAdd(norm.messageId); }
    appendInboxArchive(inboxMetaRow('archived', mode, norm.messageId, norm.meta, {
      reason: norm.ok ? null : norm.reason,
      textPreview: previewOf(norm.text),
    }));
    const ms = norm.meta.createTimeMs;
    if (Number.isFinite(ms)) {
      if (!baselineFirstMs || ms < baselineFirstMs) baselineFirstMs = ms;
      if (!baselineLastMs || ms > baselineLastMs) baselineLastMs = ms;
    }
    n += 1;
  }
  return n;
}

// ------------------------------------------------------------------ 分发到 Orca bot
function dispatchSubject(createTimeMs) {
  const d = new Date(createTimeMs || Date.now());
  return `微信指令 / ${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function buildDispatchBody(item) {
  const mid = String(item.messageId || '');
  const ref = safeStr(ACK_REF_PREFIX + mid, 80);
  const lines = [
    `你是${CFG.inbound.dispatch.botName || '微信总机'}。以下是主人从微信发来的原话：`,
    '',
    `时间：${isoLocal(new Date(item.createTimeMs || Date.now()))}`,
    `消息 id：${safeStr(mid, 64)}`,
    `本消息回执 ref：${ref}`,
    '来源：微信中台（自动转发，已通过 from_user_id 身份校验）',
    `正文字数：${Array.from(String(item.text || '')).length}`,
  ];
  // WP2（§1.6）：图片附件段——**逐字固定**（QA 按此断言）。
  // 绝对路径只出现在本临时正文文件里（bot 要靠它 read 图片），发完即删，绝不进 inbox/日志。
  if (item.media && item.media.path) {
    lines.push('附件（图片，已下载到本机，可直接用 read 工具读取）：');
    lines.push(`- ${item.media.path}（${item.media.mime || 'image/*'}, ${item.media.bytes} 字节）`);
  }
  lines.push(
    '————————',
    String(item.text || ''),
    '————————',
    `回复主人：wechat-send.ps1 -Origin gateway -Level P1 -Project 微信 -Title 回复 -Body "<回复内容>" -Ref "${ref}" -Type "reply" -DedupeKey "wechat-inbound-reply:${safeStr(mid, 64)}"`,
    '若判断需要其他会话处理，用 `orca orchestration send` 转交，并在转交后给主人回一句「已经转给谁」。',
    '消息 id 用于幂等与追查，不要修改；回复必须带同一个 -Ref（inbound:<消息 id>）和同一条 -DedupeKey（30 分钟去重窗内缺唯一键会把第二条回复合并丢掉），否则 20 秒后中台会自动补一条「收到，正在处理，稍后回你。」',
  );
  return lines.join('\n') + '\n';
}
// 测试用假 orca（SL-5）：路径固定，不接受任意命令
  function orcaCommand() {
    if (TEST_STUB && process.env.WECHAT_HUB_TEST_FAKE_ORCA === '1') {
      return { cmd: process.execPath, prefixArgs: [TEST_ORCA_SCRIPT] };
    }
    return { cmd: CFG.orcaBin || ORCA_PATH, prefixArgs: [] };
  }
function parseReceiptId(stdout) {
  const s = String(stdout || '').trim();
  if (!s) return null;
  let v = null;
  try {
    const o = JSON.parse(s);
    if (o && typeof o === 'object') v = o.message_id ?? o.messageId ?? o.id ?? null;
  } catch { /* 非整体 JSON，走正则 */ }
  if (!v) {
    const m = /"message_id"\s*:\s*"([^"]{1,120})"/.exec(s);
    if (m) v = m[1];
  }
  return v ? safeStr(String(v), 120) : null;
}
function runChild(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    const capBytes = 64 * 1024;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const child = spawn(cmd, args, { windowsHide: true });
    const t1 = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (b) => { if (stdout.length < capBytes) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { if (stderr.length < capBytes) stderr += b.toString('utf8'); });
    child.on('error', (e) => {
      clearTimeout(t1);
      done({ ok: false, spawnError: String((e && e.code) || 'spawn_error').slice(0, 60), stderrTailLen: stderr.length, code: null, timedOut, receiptId: null });
    });
    child.on('close', (code) => {
      clearTimeout(t1);
      done({ ok: !timedOut && code === 0, code, timedOut, stderrTailLen: stderr.length, receiptId: parseReceiptId(stdout), spawnError: null });
    });
  });
}

// 终态行（dispatched / dispatch_failed）：N-2 —— 不带 bodyFile（文件已删，schema 与 README §14.3.1 对齐）
function dispatchTerminalRow(info, mid, action, reason, extra) {
  const { bodyFile, ...rest } = info;
  const row = { at: isoLocal(), action, mode: 'live', messageId: mid, dispatch: { ...rest, ...(extra || {}) } };
  if (reason) row.reason = reason;
  return row;
}
function failRow(info, mid, reason, extra) {
  return dispatchTerminalRow(info, mid, 'dispatch_failed', reason, { exitCode: null, ms: 0, timedOut: false, stderrTailLen: 0, ...(extra || {}) });
}
// WP2（§1.3）：入站媒体下载失败的**消耗终态**行。只记 kind/count 与 basename/bytes（绝无路径）。
function mediaDownloadFailedRow(mid, dl) {
  const row = {
    at: isoLocal(), action: 'download_failed', mode: 'live', messageId: mid,
    reason: dl.reason, media: { kind: dl.kind || 'image', count: 1 },
  };
  if (dl.name) row.mediaName = dl.name;
  if (typeof dl.bytes === 'number') row.mediaBytes = dl.bytes;
  return row;
}

async function dispatchToBot(item) {
  const ib = CFG.inbound;
  const mid = item.messageId || '';
  const info = {
    to: `bot:${ib.dispatch.botName}`,
    chatId: String(ib.dispatch.chatId || ''),
    startedAt: isoLocal(),
    bodyFile: '',
    // N-9：配置显式写 0/负数/字符串时不能让 spawn 秒杀，统一 clamp
    timeoutMs: clampMs(ib.dispatch.timeoutMs, 30000, 1000),
  };
  // G2：handle 原样传，且必须匹配 term_ + UUID36；为空/格式错 → 拒分发
  if (!HANDLE_RE.test(String(STATE.handle || ''))) {
    appendInbox(failRow(info, mid, 'no_handle'));
    logEvent({ event: 'inbound_no_handle', id: safeStr(mid, 64), handleLen: Array.from(String(STATE.handle || '')).length });
    alertOnce(`no_handle:${mid}`, 'no_handle', { mid });
    return;
  }
    // G6：chatId 必须为 GUID；为空/非法 → 拒分发，绝不回退到“新开 chat”或省略该参数
    if (!String(ib.dispatch.botName || '').trim()) {
      appendInbox(failRow(info, mid, 'no_bot_name'));
      logEvent({ event: 'inbound_dispatch_no_bot', id: safeStr(mid, 64) });
      alertOnce(`no_bot:${mid}`, 'no_bot', { mid });
      return;
    }
    if (!GUID_RE.test(info.chatId)) {
    appendInbox(failRow(info, mid, 'no_chat_id'));
    logEvent({ event: 'inbound_dispatch_no_chat', id: safeStr(mid, 64), chatIdLen: info.chatId.length });
    alertOnce(`no_chat:${mid}`, 'no_chat', { mid });
    return;
  }

  // WP2（§3.1/§2.2#10）：图片项先下载——位置在身份校验之后、写正文之前（received 行已落盘）。
  // 失败写 download_failed 消耗终态 + P2，不重试整条、重启后不补分发、也不重新下载。
  let media = null;
  if (item.mediaItem) {
    let apiMod = null;
    try {
      apiMod = await ensureApi();
    } catch {
      // 适配器模块本身坏了（不只是缺 downloadMedia）：留一条根因日志，然后按 media_unsupported 降级
      logEvent({ event: 'config_error', id: safeStr(mid, 64), reason: 'api_module_load_failed', media: 'inbound' });
      apiMod = null;
    }
    const dl = await downloadInboundMedia({
      api: apiMod, item: item.mediaItem, messageId: mid, cfg: CFG, acct: ACCT,
    });
    if (!dl.ok) {
      appendInbox(mediaDownloadFailedRow(mid, dl));
      logEvent({
        event: 'inbound_media_download_failed', id: safeStr(mid, 64), reason: dl.reason,
        mediaKind: dl.kind || 'image',
        ...(dl.name ? { mediaName: dl.name } : {}),
        ...(typeof dl.bytes === 'number' ? { mediaBytes: dl.bytes } : {}),
      });
      alertOnce(`media_download_failed:${mid}`, 'media_download_failed', { mid, reason: dl.reason }, ib.nonTextReplyCooldownMs);
      return;
    }
    media = dl;
    logEvent({
      event: 'inbound_media_downloaded', id: safeStr(mid, 64), reason: null,
      mediaName: dl.name, mediaBytes: dl.bytes, mediaKind: dl.kind, mime: dl.mime || null,
    });
  }

  const safeMid = String(mid).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'noid';
  const bodyFile = `${BODY_DIR}/body-${safeMid}.txt`;
  info.bodyFile = bodyFile;
  try {
    fs.writeFileSync(bodyFile, buildDispatchBody({ ...item, media }), 'utf8');
  } catch {
    appendInbox(failRow(info, mid, 'spawn_failed'));
    logEvent({ event: 'inbound_dispatch_failed', id: safeStr(mid, 64), reason: 'body_write_failed' });
    // SL-7：写盘失败会静默丢指令，必须 P0 告警
    alertOnce(`body_write_failed:${mid}`, 'body_write_failed', { mid });
    return;
  }

  appendInbox({ at: isoLocal(), action: 'dispatching', mode: 'live', messageId: mid, dispatch: info });
  logEvent({ event: 'inbound_dispatching', id: safeStr(mid, 64), to: info.to, chatId: info.chatId, timeoutMs: info.timeoutMs, bodyFile: safeStr(path.basename(bodyFile), 80) });

  const { cmd, prefixArgs } = orcaCommand();
  const args = [
    ...prefixArgs, 'orchestration', 'send',
    '--to', info.to,
    '--chat', info.chatId,
    '--type', 'question',
    '--subject', dispatchSubject(item.createTimeMs),
    '--body-file', bodyFile,
    '--from', String(STATE.handle),
    '--json',
  ];
  const t0 = Date.now();
  let r;
  try {
    r = await runChild(cmd, args, info.timeoutMs);
  } finally {
    try { fs.unlinkSync(bodyFile); } catch { /* ignore */ }
  }
  const ms = Date.now() - t0;
  if (r.ok) {
    appendInbox(dispatchTerminalRow(info, mid, 'dispatched', null, { exitCode: r.code, ms, orcaMessageId: r.receiptId }));
    logEvent({ event: 'inbound_dispatched', id: safeStr(mid, 64), exitCode: r.code, ms, receiptId: r.receiptId, chatId: info.chatId, to: info.to });
    // P2（契约 §4.4）：只在分发成功分支启动 20 秒回执计时器（失败分支有 dispatch_failed P0，不发 ack）
    scheduleAck(mid);
    return;
  }
  const reason = r.spawnError ? 'spawn_failed' : (r.timedOut ? 'orca_timeout' : 'orca_nonzero');
  appendInbox(failRow(info, mid, reason, { exitCode: r.code ?? null, ms, timedOut: Boolean(r.timedOut), stderrTailLen: r.stderrTailLen }));
  logEvent({ event: 'inbound_dispatch_failed', id: safeStr(mid, 64), reason, code: r.code ?? null, timedOut: Boolean(r.timedOut), stderrTailLen: r.stderrTailLen, spawnError: r.spawnError ?? null, chatId: info.chatId });
  alertOnce(`dispatch_failed:${mid}`, 'dispatch_failed', { mid, reason });
}

// 串行队列（并发 1）：poll 循环绝不 await handler
function enqueueDispatch(item) {
  pendingDispatch += 1;
  dispatchChain = dispatchChain
    .then(() => dispatchToBot(item))
    .catch(() => {
      logEvent({ event: 'inbound_dispatch_failed', id: safeStr(item.messageId || '', 64), reason: 'chain_error' });
    })
    .finally(() => { pendingDispatch = Math.max(0, pendingDispatch - 1); });
  return dispatchChain;
}

// 哪些终态/在途 action 会「消耗」一个 messageId（重投时必须判 duplicate）
// 注意：dropped / duplicate 不消耗 —— message_state 非终态被丢弃的消息，之后可能以同一 id 重投
//       （archived 行只写 inbox-archive.jsonl，其 id 由 loadArchivedSeen 直接放进 Set）
const ID_CONSUMING_ACTIONS = new Set([
  'received', 'dispatching', 'dispatched', 'dispatch_failed',
  // WP3（§1.3）：指令子状态机的在途/终态（executed_unknown = 崩溃恢复专用终态）
  'executing', 'executed', 'executed_failed', 'executed_unknown',
  // WP2（§1.3）：入站媒体下载失败终态
  'download_failed',
]);

// ------------------------------------------------------------------ 启动恢复
// 顺序（G3）：先倒读 inbox 尾重建幂等 Set → 再扫 received 无终态补分发 → 最后才 poll
function recoverInboxTail() {
  let rows = [];
  try { rows = readTailLines(CFG.inbound.inboxPath, CFG.inbound.dedupeCapacity, TAIL_MAX_BYTES); } catch { rows = []; }
  const lastBy = new Map();
  for (const r of rows) {
    if (!r || typeof r.messageId !== 'string') continue;
    // dispatching 也必须消耗 id：否则服务端重投同一条会在重启后被当新消息再执行一次
    if (r.messageId && ID_CONSUMING_ACTIONS.has(r.action)) seenAdd(r.messageId);
    lastBy.set(r.messageId, r);
  }
  const pending = [];
  const unknown = [];
  const mediaPending = [];
  const cmdPending = [];
  const cmdUnknown = [];
  for (const [mid, r] of lastBy) {
    if (r.action === 'received') {
      // WP3（§1.3/#12）：指令的 received 行 → **不补分发也不重跑**（宁可漏一次，不重复执行）
      if (r.command || r.commandId) { cmdPending.push(r); continue; }
      // WP2（§1.3/§5.3）：图片消息的 received 行**不落 mediaItem**（设计如此：不落路径/线上字段），
      // 重启后既不能补分发（丢图 + 发空正文）、也不该重新下载（可能重复）。
      // 按「宁可漏一次」写成消耗终态 download_failed(media_recover_unknown) + P2。
      if (r.media && (r.media.count > 0 || r.media.kind)) mediaPending.push(r);
      else pending.push(r);
    } else if (r.action === 'dispatching') unknown.push(r);
    // WP3（§1.3）：executing 无终态 → 与 dispatching 同规则，不自动重跑
    else if (r.action === 'executing') cmdUnknown.push(r);
  }
  pending.sort((a, b) => Number(a.createTimeMs || 0) - Number(b.createTimeMs || 0));
  for (const r of cmdPending) {
    appendInbox({
      at: isoLocal(), action: 'executed_unknown', mode: 'live', messageId: r.messageId,
      command: r.command || null, commandId: r.commandId || `cmd:${r.messageId}`,
      reason: 'recover_after_received',
    });
    logEvent({ event: 'inbound_command_unknown', id: safeStr(r.messageId, 64), reason: 'recover_after_received', command: safeStr(r.command || '', 20) });
    alertOnce(`executed_unknown:${r.messageId}`, 'executed_unknown', { mid: r.messageId }, CFG.inbound.nonTextReplyCooldownMs);
  }
  for (const r of cmdUnknown) {
    appendInbox({
      at: isoLocal(), action: 'executed_unknown', mode: 'live', messageId: r.messageId,
      command: r.command || null, commandId: r.commandId || `cmd:${r.messageId}`,
      reason: 'recover_after_executing',
    });
    logEvent({ event: 'inbound_command_unknown', id: safeStr(r.messageId, 64), reason: 'recover_after_executing', command: safeStr(r.command || '', 20) });
    alertOnce(`executed_unknown:${r.messageId}`, 'executed_unknown', { mid: r.messageId }, CFG.inbound.nonTextReplyCooldownMs);
  }
  for (const r of mediaPending) {
    appendInbox({
      at: isoLocal(), action: 'download_failed', mode: 'live', messageId: r.messageId,
      reason: 'media_recover_unknown',
      media: { kind: (r.media && r.media.kind) || 'image', count: (r.media && r.media.count) || 1 },
    });
    logEvent({ event: 'inbound_media_recover_skipped', id: safeStr(r.messageId, 64), reason: 'media_recover_unknown' });
    alertOnce(`media_download_failed:${r.messageId}`, 'media_download_failed', { mid: r.messageId, reason: 'media_recover_unknown' }, CFG.inbound.nonTextReplyCooldownMs);
  }
  for (const r of pending) {
    logEvent({ event: 'inbound_recover_dispatch', id: safeStr(r.messageId, 64), createTimeMs: r.createTimeMs ?? null });
    enqueueDispatch({ messageId: r.messageId, text: typeof r.text === 'string' ? r.text : '', createTimeMs: r.createTimeMs, recovered: true });
  }
  for (const r of unknown) {
    // 可能已经唤醒了 bot：不自动重试（重试 = 同一指令执行两次，比漏一次更糟），只告警
    const chatId = (r.dispatch && r.dispatch.chatId) || CFG.inbound.dispatch.chatId;
    const startedAt = (r.dispatch && r.dispatch.startedAt) || null;
    logEvent({ event: 'inbound_dispatch_unknown', id: safeStr(r.messageId, 64), chatId: safeStr(chatId, 60), startedAt: safeStr(startedAt || '', 40) });
    alertOnce(`dispatch_unknown:${r.messageId}`, 'dispatch_unknown', { mid: r.messageId, chatId, startedAt });
  }
  return {
    restored: rows.length, pending: pending.length, unknown: unknown.length,
    mediaSkipped: mediaPending.length, commandSkipped: cmdPending.length, commandUnknown: cmdUnknown.length,
  };
}

// ------------------------------------------------------------------ 轮询
async function pollRound(timeoutMs) {
  const a = await ensureApi(); // 抛 config_error 由调用方停止入站
  const ac = new AbortController();
  inboundAbort = ac;
  const deadlineMs = 2 * timeoutMs + POLL_DEADLINE_EXTRA_MS;
  const watchdogTimer = setTimeout(() => { try { ac.abort(); } catch { /* ignore */ } }, deadlineMs);
  let resp = null;
  let err = null;
  try {
    resp = await a.getUpdates({
      baseUrl: ACCT.baseUrl,
      token: ACCT.token,
      get_updates_buf: INB_STATE.getUpdatesBuf,
      timeoutMs,
      abortSignal: ac.signal,
    });
  } catch (e) {
    err = e;
  } finally {
    clearTimeout(watchdogTimer);
    inboundAbort = null;
  }
  INB_STATE.lastPollAt = isoLocal();
  const deadlineHit = ac.signal.aborted;
  if (err) {
    if (deadlineHit) {
      if (inboundStopping || STOPPING) return { ok: false, reason: 'stopping' }; // 正常关停，不算失败
      logEvent({ event: 'inbound_poll_watchdog', id: null, deadlineMs });
      return { ok: false, reason: 'poll_deadline' };
    }
    // 复用 P0 的错误分类器（复杂度 P2：不再维护第二个分类器）
    return { ok: false, reason: judgeError(err).reason };
  }
  if (deadlineHit) {
    // getUpdates 会把外部 abort 吞成空响应；此处必须显式计失败，否则会“无日志、无游标推进”地僵住
    if (inboundStopping || STOPPING) return { ok: false, reason: 'stopping' };
    logEvent({ event: 'inbound_poll_watchdog', id: null, deadlineMs });
    return { ok: false, reason: 'poll_deadline' };
  }
  const ret = numOrNull(resp && resp.ret);
  const errcode = numOrNull(resp && resp.errcode);
  const errmsgLen = (resp && resp.errmsg) ? String(resp.errmsg).length : null;
  const msgs = (resp && Array.isArray(resp.msgs)) ? resp.msgs : [];
  const buf = (resp && typeof resp.get_updates_buf === 'string') ? resp.get_updates_buf : null;
  // 判定顺序照抄插件：先 ret，再 errcode（-14 = 会话过期）
  if (errcode !== null && errcode === -14) return { ok: false, fatal: 'auth_invalid', reason: 'auth_invalid', errcode: -14, errmsgLen };
  if (ret !== null && ret !== 0) return { ok: false, reason: 'refused', ret, errcode, errmsgLen };
  if (errcode !== null && errcode !== 0) return { ok: false, reason: 'refused', ret, errcode, errmsgLen };
  return { ok: true, msgs, buf };
}

// 可中断 sleep（100ms 切片）
async function sleepStop(ms) {
  const end = Date.now() + ms;
  for (;;) {
    if (inboundStopping || STOPPING) return;
    const left = end - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(LOOP_SLICE_MS, left));
  }
}

// ------------------------------------------------------------------ 启动判定
// 五选 baseline 判据 + F1：mode==='blocked' 是人工闸，跨重启保持（不 poll、不重跑 baseline）
function inboundDecide() {
  const st = readInboundState();
  if (!st.ok) return { kind: 'baseline', reason: st.reason, state: null };
  const s = st.state;
  if (s.mode === 'blocked') return { kind: 'blocked', state: s };
  if (CFG.inbound.forceBaseline === true) return { kind: 'baseline', reason: 'force_baseline', state: s };
  if (s.mode !== 'live') return { kind: 'baseline', reason: `mode_${safeStr(s.mode, 20)}`, state: s };
  const lastOk = toMs(s.lastPollOkAt);
  if (lastOk === null || Date.now() - lastOk > CFG.inbound.maxGapMs) return { kind: 'baseline', reason: 'max_gap_exceeded', state: s };
  return { kind: 'live', state: s };
}

// ------------------------------------------------------------------ 轮次处理
function commitCursor(buf) {
  if (typeof buf === 'string' && buf !== INB_STATE.getUpdatesBuf) {
    INB_STATE.getUpdatesBuf = buf;
    INB_STATE.bufUpdatedAt = isoLocal();
  }
}
function notifyArchivedIfNeeded() {
  const ib = CFG.inbound;
  const archived = INB_STATE.baselineArchived;
  if (archived <= 0) return;
  const firstAt = baselineFirstMs ? isoLocal(new Date(baselineFirstMs)) : null;
  const lastAt = baselineLastMs ? isoLocal(new Date(baselineLastMs)) : null;
  // R2-3：archive-only 是「真接口只读验证」窗口，期间绝不入队任何 outbox 通知（只写日志）
  const enqueued = ib.dispatchMode === 'live' && ib.notifyArchivedOnBaseline === true;
  if (enqueued) {
    enqueueInboundAlert('P1', ALERTS.baseline_archived.title, ALERTS.baseline_archived.body({ archived, firstAt, lastAt }), 'baseline_archived');
  }
  logEvent({
    event: 'inbound_baseline_archived_notified', id: null, archived, firstAt, lastAt,
    dispatchMode: safeStr(ib.dispatchMode, 20), enqueued, level: enqueued ? 'P1' : null,
  });
}

// 失败处理：返回 'stop'（终态停机）或 'continue'
async function handlePollFailure(r) {
  const ib = CFG.inbound;
  if (r.reason === 'stopping') return 'stop'; // 关停时 abort 在途长轮询：不记失败、不告警
  const isBaseline = INB_STATE.mode === 'baseline';
  if (r.fatal === 'auth_invalid') {
    INB_STATE.mode = 'stopped';
    INB_STATE.lastError = { at: isoLocal(), reason: 'auth_invalid', errcode: -14 };
    syncInbound(true);
    logEvent({ event: 'inbound_auth_invalid', id: null, errcode: -14, errmsgLen: r.errmsgLen ?? null });
    alertOnce('auth_invalid', 'auth_invalid', {});
    return 'stop';
  }
  if (r.configError) {
    INB_STATE.mode = 'stopped';
    INB_STATE.lastError = { at: isoLocal(), reason: 'api_module_load_failed' };
    syncInbound(true);
    logEvent({ event: 'inbound_config_error', id: null, reason: 'api_module_load_failed' });
    return 'stop';
  }
  INB_STATE.consecutiveFailures += 1;
  const n = INB_STATE.consecutiveFailures;
  if (!offlineSinceMs) offlineSinceMs = Date.now();
  INB_STATE.lastError = { at: isoLocal(), reason: r.reason, failures: n };
  syncInbound(false);
  logEvent({
    event: isBaseline ? 'inbound_baseline_failed' : 'inbound_poll_failed',
    id: null, reason: r.reason, ret: r.ret ?? null, errcode: r.errcode ?? null,
    errmsgLen: r.errmsgLen ?? null, failures: n, mode: INB_STATE.mode,
  });
  // SL-1 + R2-6：baseline/live 失败都不再静默；每累计 FAIL_ALERT_AT 次提醒一次
  //（单侧告警：watchdog 侧不再为 baseline 滞留单独发微信，只留本地日志）
  if (n % FAIL_ALERT_AT === 0) {
    if (isBaseline) alertOnce('baseline_stalled', 'baseline_stalled', { failures: n, reason: r.reason });
    else alertOnce('poll_fail', 'poll_fail', { failures: n, reason: r.reason });
  }
  // FS-5：累计掉线超过 5 分钟再补一条
  if (!longOfflineAlerted && Date.now() - offlineSinceMs > LONG_OFFLINE_MS) {
    longOfflineAlerted = true;
    alertOnce('poll_fail_long', 'poll_fail_long', { failures: n, reason: r.reason });
  }
  const delay = n <= BACKOFF_GRACE_FAILURES ? ib.retryDelayMs : BACKOFF_FIXED_MS;
  await sleepStop(delay);
  return 'continue';
}

// 返回 'live' | 'blocked' | 'continue'
function handleBaselineRound(r) {
  const ib = CFG.inbound;
  INB_STATE.baselineRounds += 1;
  const archived = archiveBatch(r.msgs, 'baseline');
  INB_STATE.baselineArchived += archived;
  commitCursor(r.buf);
  const capsExceeded = INB_STATE.baselineRounds >= ib.maxBaselineRounds || INB_STATE.baselineArchived >= ib.maxBaselineMessages;
  // 先判「已排空」：恰好在第 maxBaselineRounds 轮拿到空批时应进 live，而不是判定超上限
  if (r.msgs.length === 0) {
    INB_STATE.mode = 'live';
    INB_STATE.blockedReason = null;
    INB_STATE.consecutiveFailures = 0;
    syncInbound(true);
    logEvent({
      event: 'inbound_baseline', id: null, rounds: INB_STATE.baselineRounds,
      archived: INB_STATE.baselineArchived, dispatched: 0, bufLen: INB_STATE.getUpdatesBuf.length,
    });
    notifyArchivedIfNeeded(); // F4
    return 'live';
  }
  if (capsExceeded) {
    // 积压异常多 → 人工闸，拒绝进入 live（服务端积压仍在，自动重试只会反复 block）
    INB_STATE.mode = 'blocked';
    INB_STATE.blockedReason = 'baseline_caps_exceeded';
    syncInbound(true);
    logEvent({
      event: 'inbound_baseline_truncated', id: null, rounds: INB_STATE.baselineRounds,
      archived: INB_STATE.baselineArchived, maxRounds: ib.maxBaselineRounds, maxMessages: ib.maxBaselineMessages,
    });
    alertOnce('baseline_blocked', 'baseline_blocked', {
      rounds: INB_STATE.baselineRounds, archived: INB_STATE.baselineArchived,
      maxRounds: ib.maxBaselineRounds, maxMessages: ib.maxBaselineMessages,
    });
    return 'blocked';
  }
  syncInbound(false);
  return 'continue';
}

// 只读验证模式：永久只归档、不执行、不写执行队列
function handleArchiveOnlyRound(r) {
  archiveBatch(r.msgs, 'live');
  commitCursor(r.buf);
  syncInbound(false);
  if (r.msgs.length) logEvent({ event: 'inbound_archived_only', id: null, count: r.msgs.length, mode: 'live' });
}

function handleDropAlert(norm) {
  const ib = CFG.inbound;
  if (norm.reason === 'from_mismatch') {
    alertOnce('from_mismatch', 'from_mismatch', { fromIdLen: norm.meta.fromIdLen, fromIdHash8: norm.meta.fromIdHash8 }, ib.fromMismatchAlertCooldownMs);
  } else if (norm.reason === 'to_mismatch') {
    alertOnce('to_mismatch', 'to_mismatch', { toIdLen: norm.meta.toIdLen }, ib.fromMismatchAlertCooldownMs);
  } else if (norm.reason === 'group_message') {
    alertOnce('group_message', 'group_message', {}, ib.groupAlertCooldownMs);
  } else if (norm.reason === 'non_text') {
    alertOnce('non_text', 'non_text', {}, ib.nonTextReplyCooldownMs);
  } else if (norm.reason === 'media_only_unsupported') {
    // WP2（§1.3/#13）：语音/文件/视频 MVP 不支持，与 non_text 共用冷却
    alertOnce('media_only_unsupported', 'media_only_unsupported', {}, ib.nonTextReplyCooldownMs);
  } else if (norm.reason === 'text_too_long') {
    alertOnce('text_too_long', 'text_too_long', { textLen: norm.meta.textLen, max: ib.maxInboundChars }, ib.nonTextReplyCooldownMs);
  }
}

// live 批次语义（G3）：先整批 received/dropped/duplicate → 单次写游标 → 串行分发
function handleLiveBatch(r) {
  const accepted = [];
  let maxCreate = 0;
  for (const raw of r.msgs) {
    const norm = normalizeInboundMsg(raw);
    const ms = Number(norm.meta.createTimeMs);
    if (Number.isFinite(ms) && ms > maxCreate) maxCreate = ms;
    if (!norm.ok) {
      appendInbox(inboxMetaRow('dropped', 'live', norm.messageId, norm.meta, { reason: norm.reason }));
      logEvent({
        event: 'inbound_dropped', id: safeStr(norm.messageId, 64), reason: norm.reason,
        fromIdLen: norm.meta.fromIdLen, fromIdHash8: norm.meta.fromIdHash8,
        toIdLen: norm.meta.toIdLen, toIdHash8: norm.meta.toIdHash8, toEqSelf: norm.meta.toEqSelf,
        messageType: norm.meta.messageType, messageState: norm.meta.messageState,
        groupPresent: norm.meta.groupPresent, itemTypes: norm.meta.itemTypes, textLen: norm.meta.textLen,
      });
      handleDropAlert(norm);
      continue;
    }
    if (seenHas(norm.messageId)) {
      appendInbox(inboxMetaRow('duplicate', 'live', norm.messageId, norm.meta, { reason: 'duplicate' }));
      logEvent({ event: 'inbound_duplicate', id: safeStr(norm.messageId, 64) });
      continue;
    }
    seenAdd(norm.messageId);
    // WP3（§1.3/#14）：指令路由插入点——seenAdd/appendInbox(received) 之后、enqueueDispatch 之前。
    // 命中指令（含「看起来是但没执行」的未启用/解析失败）→ 本地处理，不进 accepted。
    // 带图片附件的消息**一律**走原分发路径：caption 可能刚好以 "/" 或触发词开头（比如 caption 写了
    // "/发 你好"），把它当指令执行会把图静默丢掉。图片只能走 mediaItem → download → 分发。
    const cmd = (COMMANDS.ok === true && norm.text && !norm.meta.mediaItem)
      ? parseCommand(norm.text, COMMANDS)
      : { ok: false, reason: 'no_prefix' };
    const isCmd = cmd.ok === true || cmd.reason === 'command_disabled' || cmd.reason === 'command_parse_failed';
    if (isCmd) {
      norm.meta.command = cmd.command || null;
      norm.meta.commandId = `cmd:${norm.messageId}`;
    }
    appendInbox(inboxMetaRow('received', 'live', norm.messageId, norm.meta, { reason: null, text: norm.text }));
    logEvent({
      event: 'inbound_received', id: safeStr(norm.messageId, 64), textLen: norm.meta.textLen,
      fromIdLen: norm.meta.fromIdLen, fromIdHash8: norm.meta.fromIdHash8,
      contextTokenLen: norm.meta.contextTokenLen, itemTypes: norm.meta.itemTypes,
      ...(isCmd ? { command: safeStr(cmd.command || '-', 20), commandId: true } : {}),
    });
    if (norm.contextToken) {
      inboundContext = { token: norm.contextToken, tokenLen: norm.contextToken.length, messageId: norm.messageId, receivedAt: Date.now() };
    }
    if (isCmd) {
      executeCommand(norm, cmd, accepted.length);
      continue;
    }
    accepted.push({ messageId: norm.messageId, text: norm.text, createTimeMs: norm.meta.createTimeMs, mediaItem: norm.meta.mediaItem });
  }
  commitCursor(r.buf);
  if (maxCreate) INB_STATE.lastMsgAt = isoLocal(new Date(maxCreate));
  syncInbound(false);
  if (r.msgs.length) logEvent({ event: 'inbound_poll', id: null, count: r.msgs.length, accepted: accepted.length, mode: 'live', bufLen: INB_STATE.getUpdatesBuf.length });
  for (const item of accepted) enqueueDispatch(item);
}

// ------------------------------------------------------------------ 主循环
async function inboundLoop() {
  const ib = CFG.inbound;
  const decided = inboundDecide();

  // F1：blocked 是人工闸 —— 保持 blocked，不 poll、不分发、不自动重跑 baseline
  if (decided.kind === 'blocked') {
    INB_STATE = decided.state;
    INB_STATE.mode = 'blocked';
    INB_STATE.loopAliveAt = isoLocal();
    INB_STATE.consecutiveFailures = 0;
    syncInbound(true);
    logEvent({
      event: 'inbound_blocked_hold', id: null,
      blockedReason: INB_STATE.blockedReason || null,
      archived: INB_STATE.baselineArchived, rounds: INB_STATE.baselineRounds,
    });
    return; // 循环直接结束：watchdog 对 blocked 不重启也不告警刷屏；状态可查
  }

  if (decided.kind === 'baseline') {
    if (decided.state) INB_STATE = decided.state;
    INB_STATE.mode = 'baseline';
    INB_STATE.baselineAt = isoLocal();
    INB_STATE.baselineRounds = 0;
    INB_STATE.baselineArchived = 0;
    INB_STATE.blockedReason = null;
    INB_STATE.lastError = null;
    INB_STATE.consecutiveFailures = 0;
    INB_STATE.loopAliveAt = isoLocal();
    baselineFirstMs = 0;
    baselineLastMs = 0;
    const restored = loadArchivedSeen();
    syncInbound(true);
    logEvent({
      // FS-1：无/坏 state 用契约冻结的事件名 inbound_baseline_reset
      event: decided.state ? 'inbound_baseline_start' : 'inbound_baseline_reset',
      id: null, reason: decided.reason, forceBaseline: ib.forceBaseline === true,
      bufLen: INB_STATE.getUpdatesBuf.length, maxGapMs: ib.maxGapMs, archiveTail: restored,
    });
  } else {
    INB_STATE = decided.state;
    INB_STATE.mode = 'live';
    INB_STATE.consecutiveFailures = 0;
    INB_STATE.loopAliveAt = isoLocal();
    syncInbound(true);
  }

  // 恢复顺序（G3）：Set → received 补分发 → 再 poll
  // R2-2（安全 N-1）：live 启动同样把「已归档的 id」装进幂等 Set —— 跨进程重投历史消息也只能判 duplicate
  if (INB_STATE.mode === 'live') {
    const archiveTail = loadArchivedSeen();
    const rec = recoverInboxTail();
    logEvent({
      event: 'inbound_recover', id: null, tailLines: rec.restored, pending: rec.pending,
      unknown: rec.unknown, mediaSkipped: rec.mediaSkipped ?? 0, archiveTail,
    });
  }

  for (;;) {
    if (inboundStopping || STOPPING) break;
    // F2：循环活性 —— 每轮（含退避/背压等待）都刷新，供 watchdog 区分“退避中”与“真卡死”
    INB_STATE.loopAliveAt = isoLocal();
    publishHubInbound(false);

    if (INB_STATE.mode === 'blocked' || INB_STATE.mode === 'stopped') break;

    // 背压：队列满则停 poll（消息留在服务端、游标不前移），绝不丢弃
    if (pendingDispatch >= ib.dispatch.maxPendingDispatch) {
      if (!backpressureLogged) {
        backpressureLogged = true;
        logEvent({ event: 'inbound_backpressure', id: null, pending: pendingDispatch, max: ib.dispatch.maxPendingDispatch });
      }
      await sleepStop(ib.retryDelayMs);
      continue;
    }
    if (backpressureLogged) {
      backpressureLogged = false;
      logEvent({ event: 'inbound_backpressure_cleared', id: null, pending: pendingDispatch });
    }

    const isBaseline = INB_STATE.mode === 'baseline';
    const timeoutMs = clampMs(isBaseline ? ib.baselinePollTimeoutMs : ib.pollTimeoutMs, isBaseline ? 5000 : 35000, 1000);
    const pollStartedAt = Date.now();
    let r;
    try {
      r = await pollRound(timeoutMs);
    } catch (e) {
      r = { ok: false, reason: (e && e.hubReason) || 'api_error', configError: Boolean(e && e.hubReason === 'config_error') };
    }
    // 轮询节奏下限：复用既有 retryDelayMs（不再另造魔数）。
    // 真实长轮询每轮阻塞几十秒，此下限永不命中；只在服务端/桩秒回时生效，同时让出事件循环。
    {
      const spent = Date.now() - pollStartedAt;
      if (spent < ib.retryDelayMs) await sleepStop(ib.retryDelayMs - spent);
    }

    if (!r.ok) {
      const dir = await handlePollFailure(r);
      if (dir === 'stop') break;
      continue;
    }

    INB_STATE.consecutiveFailures = 0;
    offlineSinceMs = 0;
    longOfflineAlerted = false;
    INB_STATE.lastPollOkAt = isoLocal();

    if (isBaseline) {
      const next = handleBaselineRound(r);
      if (next === 'blocked') break;
      continue;
    }
    if (ib.dispatchMode === 'archive-only') {
      handleArchiveOnlyRound(r);
      continue;
    }
    handleLiveBatch(r);
  }
  logEvent({
    event: 'inbound_loop_stopped', id: null,
    reason: inboundStopping || STOPPING ? 'stopping' : 'mode_end',
    mode: INB_STATE.mode, failures: INB_STATE.consecutiveFailures,
  });
}

// SL-6：清扫崩溃/SIGKILL 遗留的正文临时文件（含主人原文明文）。
// 单实例守卫保证启动时没有别的 hub 在用这些文件，故直接全删，不留 1 小时尾巴。
function sweepBodyDir() {
  let names = [];
  try { names = fs.readdirSync(BODY_DIR); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    if (!/^body-.+\.txt$/.test(name)) continue; // 只动本程序自己的正文临时文件
    try { fs.unlinkSync(`${BODY_DIR}/${name}`); n += 1; } catch { /* ignore */ }
  }
  if (n) logEvent({ event: 'inbound_body_swept', id: null, removed: n });
  return n;
}

function startInbound() {
  const ib = CFG.inbound;
  // G8：dry-run 下不真 poll、不真 spawn（TEST_STUB 时 poll 打的是桩，无真实网络，允许）
  if (CFG.dryRun && !TEST_STUB) {
    logEvent({ event: 'inbound_disabled', id: null, reason: 'dry_run' });
    return { stop() { /* noop */ } };
  }
  if (ib.dispatchMode !== 'live' && ib.dispatchMode !== 'archive-only') {
    logEvent({ event: 'inbound_disabled', id: null, reason: 'bad_dispatch_mode', dispatchMode: safeStr(ib.dispatchMode, 20) });
    return { stop() { /* noop */ } };
  }
  inboundStopping = false;
  try { fs.mkdirSync(BODY_DIR, { recursive: true }); } catch { /* ignore */ }
  sweepBodyDir();
  const p = inboundLoop();
  p.catch((e) => {
    // 本进程没有 unhandledRejection 兜底：入站异常必须在这里吃掉
    logEvent({ event: 'inbound_loop_stopped', id: null, reason: 'exception', errorName: (e && e.name) || null });
    // 循环整体崩了是最需要人知道的状态：走中台侧 P0（watchdog 只留本地日志，不重复发微信）
    alertOnce('loop_crashed', 'loop_crashed', { mode: INB_STATE.mode });
  });
  return { stop() { stopInbound(); } };
}
function stopInbound() {
  inboundStopping = true;
  // P2（契约 §4.8）：停入站时清掉未触发的 ack 计时器
  clearAckTimers();
  try { if (inboundAbort) inboundAbort.abort(); } catch { /* ignore */ }
}
// P2（契约 §4.8 / 复杂度 S6）：ack 计时器清理。唯一调用点是 stopInbound（shutdown 经它到达）。
function clearAckTimers() {
  for (const t of ackTimers.values()) clearTimeout(t);
  ackTimers.clear();
}
// ------------------------------------------------------------------- runtime
let STOPPING = false;
let heartbeatTimer = null;

// T2 / CX4：单实例守卫
function findLiveInstance() {
  let st;
  try { st = JSON.parse(fs.readFileSync(CFG.statePath, 'utf8')); } catch { return null; }
  const pid = Number(st && st.pid);
  if (!pid || pid === process.pid) return null;
  const hb = toMs(st.heartbeatAt);
  if (hb === null || Date.now() - hb >= 2 * CFG.heartbeatIntervalMs) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    return e && e.code === 'EPERM' ? pid : null;
  }
}

async function runDaemon() {
  if (!loadConfig()) { process.exit(1); }
  try {
    loadAccount();
  } catch {
    logEvent({ event: 'config_error', id: null, reason: 'account_load_failed' });
    warn('config_error reason=account_load_failed');
    process.exit(1);
  }
  // S1：信任面校验失败一律拒绝启动，不进轮询
  const trust = validateTrustSurface();
  if (trust) {
    // MX3：此时 hub-log 目录可能还不存在，logEvent 会降级为 stderr+stdout
    logEvent({ event: 'config_error', id: null, reason: 'trust_check_failed', detail: trust, stubMode: TEST_STUB });
    warn(`config_error reason=trust_check_failed detail=${trust}`);
    process.exit(1);
  }
  // T4：目录创建只在 daemon 路径做，status 是纯只读
  for (const key of ['outboxPath', 'logPath', 'statePath']) {
    try { fs.mkdirSync(path.dirname(CFG[key]), { recursive: true }); } catch { /* ignore */ }
  }
  // N-10：入站三个文件的目录也提前建好，避免首次 append 因目录不存在抛异常
  for (const f of [CFG.inbound.inboxPath, CFG.inbound.inboxArchivePath, CFG.inbound.inboundStatePath]) {
    try { fs.mkdirSync(path.dirname(f), { recursive: true }); } catch { /* ignore */ }
  }
  // WP3（#2）：指令表与提醒表。都只是读（写只在命中指令/提醒到期时发生）。
  // 读不到 commands.json → 指令全部按未命中处理（其余功能不受影响）。
  applyCommandsConfig();
  loadRemindersTable();
  const runningPid = findLiveInstance();
  if (runningPid) {
    logEvent({ event: 'config_error', id: null, reason: 'already_running', pid: runningPid });
    warn(`config_error reason=already_running pid=${runningPid}`);
    process.exit(1);
  }

  STATE = {
    handle: process.env.ORCA_TERMINAL_HANDLE || '',
    pid: process.pid,
    startedAt: isoLocal(),
    heartbeatAt: isoLocal(),
    lastError: null,
  };
  writeState();

  // 重放 outbox 重建内存态（T3/CX12：节流态也在这一次重放里算完）
  readNewLines({ replay: true });
  attempts.sort((a, b) => a.at - b.at);
  pruneAttempts(Date.now());
  const staleIds = recoverStalePass(); // MX2：启动时恢复（老于 staleSendingMs 的 sending）
  const resumed = [...msgs.values()].filter((m) => RESUMABLE.has(m.state)).map((m) => m.id);

  logEvent({
    event: 'start', id: null, handle: STATE.handle, pid: process.pid,
    handleMissing: !STATE.handle, dryRun: CFG.dryRun, stubMode: TEST_STUB,
    inbound: CFG.inbound && CFG.inbound.enabled === true
      ? { enabled: true, dispatchMode: safeStr(CFG.inbound.dispatchMode, 20), requireToUserId: CFG.inbound.requireToUserId === true }
      : { enabled: false },
    resumed, staleSending: staleIds,
    configPath: CONFIG_PATH, outboxCount: msgs.size, attemptHistory: attempts.length,
  });

  heartbeatTimer = setInterval(() => {
    STATE.heartbeatAt = isoLocal();
    writeState();
  }, CFG.heartbeatIntervalMs);
  if (heartbeatTimer.unref) heartbeatTimer.unref();

  // P1 插入点 A（契约 §3.9）：startInbound 非阻塞，返回 {stop}；长轮询不得阻塞出站 tick
  let inboundHandle = null;
  if (CFG.inbound && CFG.inbound.enabled === true) {
    inboundHandle = startInbound();
  } else {
    logEvent({ event: 'inbound_disabled', id: null, reason: 'config' });
  }

  const shutdown = (sig) => {
    if (STOPPING) return;
    STOPPING = true;
    // P1 插入点 B：abort 在途长轮询（watchdog 等 8s 就 SIGKILL，abort 必须立刻返回）
    if (inboundHandle) { try { inboundHandle.stop(); } catch { /* ignore */ } }
    logEvent({ event: 'stop', id: null, signal: sig, inflight: inflight ? inflight.id : null });
    STATE.heartbeatAt = isoLocal();
    writeState();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    // 进行中的发送最多等 5 秒
    const t0 = Date.now();
    const fin = () => {
      if (!inflight || Date.now() - t0 > 5000) process.exit(0);
      else setTimeout(fin, 200);
    };
    fin();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));

  emit(`[hub] start pid=${process.pid} dryRun=${CFG.dryRun} resumed=${resumed.length} outbox=${msgs.size}`);
  // 主循环
  for (;;) {
    if (STOPPING) break;
    try { await tick(); } catch (e) {
      logEvent({ event: 'config_error', id: null, reason: 'tick_error', errorName: (e && e.name) || null, errorCode: (e && e.code) || null });
    }
    if (STOPPING) break;
    await sleep(CFG.pollIntervalMs);
  }
}

// -------------------------------------------------------------------- status
function replayForStatus() {
  msgs.clear();
  attempts.length = 0;
  lastAttemptAt = 0;
  try {
    const raw = fs.readFileSync(CFG.outboxPath, 'utf8');
    for (const ln of raw.split('\n')) {
      if (!ln.trim()) continue;
      let o;
      try { o = JSON.parse(ln); } catch { continue; }
      if (!o || typeof o.id !== 'string' || !ID_RE.test(o.id)) continue;
      applyLine(o, { replay: true });
    }
  } catch { /* ignore */ }
  return [...msgs.values()];
}
function cmdStatus() {
  QUIET = true; // MX1：status 严格只读——logEvent 全程 no-op，不写 hub-log、不污染 stdout
  if (!loadConfig()) process.exit(1);
  const list = replayForStatus();
  let state = null;
  try { state = JSON.parse(fs.readFileSync(CFG.statePath, 'utf8')); } catch { state = null; }
  let hbAge = null;
  if (state && state.heartbeatAt) {
    const t = toMs(state.heartbeatAt);
    if (t !== null) hbAge = Math.round((Date.now() - t) / 1000);
  }
  // P1：入站段（严格只读：不写任何文件，不显示游标值，只 bufLen）
  let inbRaw = null;
  try { inbRaw = JSON.parse(fs.readFileSync(CFG.inbound.inboundStatePath, 'utf8')); } catch { inbRaw = null; }
  const inbEnabled = Boolean(CFG.inbound && CFG.inbound.enabled === true);
  const inbLive = (state && state.inbound) ? state.inbound : null; // 进程侧活性（hub-state.inbound）
  const inb = {
    enabled: inbEnabled,
    dispatchMode: CFG.inbound ? CFG.inbound.dispatchMode : null,
    // SL-8：开关关闭时一律显示 disabled（残留 state 文件的旧值另放 lastRunMode，避免误读）
    mode: inbEnabled ? (inbRaw ? (inbRaw.mode || null) : 'disabled') : 'disabled',
    lastRunMode: inbRaw ? (inbRaw.mode || null) : null,
    // 两个状态文件总是同时写，进程侧只补一个「运行期才有」的 pendingDispatch
    loopAliveAt: inbRaw ? (inbRaw.loopAliveAt || null) : null,
    consecutiveFailures: inbRaw ? (inbRaw.consecutiveFailures ?? null) : null,
    pendingDispatch: (inbLive && typeof inbLive.pendingDispatch === 'number') ? inbLive.pendingDispatch : null,
    bufLen: (inbRaw && typeof inbRaw.getUpdatesBuf === 'string') ? inbRaw.getUpdatesBuf.length : null,
    bufUpdatedAt: inbRaw ? (inbRaw.bufUpdatedAt || null) : null,
    baselineRounds: inbRaw ? (inbRaw.baselineRounds ?? null) : null,
    baselineArchived: inbRaw ? (inbRaw.baselineArchived ?? null) : null,
    lastPollAt: inbRaw ? (inbRaw.lastPollAt || null) : null,
    lastPollOkAt: inbRaw ? (inbRaw.lastPollOkAt || null) : null,
    lastMsgAt: inbRaw ? (inbRaw.lastMsgAt || null) : null,
    blockedReason: inbRaw ? (inbRaw.blockedReason || null) : null,
    lastError: inbRaw ? (inbRaw.lastError || null) : null,
  };
  const rows = list
    .filter((m) => !ARGS.id || m.id === ARGS.id)
    .map((m) => ({
      id: m.id,
      level: m.level,
      state: m.state,
      attempts: Math.max(m.attempt || 0, 0),
      messageId: m.messageId,
      notBefore: m.notBeforeMs ? isoLocal(new Date(m.notBeforeMs)) : null,
      dedupeCount: m.dedupeCount,
      sentSuffix: m.sentSuffix,
      createdAt: m.createdAtRaw,
      updatedAt: m.lastAt ? isoLocal(new Date(m.lastAt)) : null,
      mergedInto: m.mergedInto,
    }))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  if (ARGS.json) {
    process.stdout.write(JSON.stringify({
      outbox: CFG.outboxPath,
      state: state ? { ...state, heartbeatAgeSec: hbAge } : null,
      inbound: inb,
      messages: rows,
    }, null, 2) + '\n');
    return;
  }
  // RS1：人类可读输出里的一切外部可控串都过 safeStr（去控制字符 + 截长）
  process.stdout.write(`outbox: ${safeStr(CFG.outboxPath, 200)}\n`);
  if (state) {
    process.stdout.write(`daemon: handle=${safeStr(state.handle || '""', 80)} pid=${safeStr(state.pid, 20)}` +
      ` startedAt=${safeStr(state.startedAt, 40)} heartbeatAt=${safeStr(state.heartbeatAt, 40)}` +
      `${hbAge === null ? '' : ` (距今 ${hbAge}s)`}\n`);
    if (state.lastError) {
      const le = state.lastError;
      process.stdout.write(`lastError: at=${safeStr(le.at, 40)} id=${safeStr(le.id, 80)} reason=${safeStr(le.reason, 40)}` +
        ` ret=${safeStr(le.ret, 12)} errcode=${safeStr(le.errcode, 12)} httpStatus=${safeStr(le.httpStatus, 12)}\n`);
    }
  } else {
    process.stdout.write('daemon: hub-state.json 不存在（中台未启动过？）\n');
  }
  process.stdout.write(`inbound: enabled=${inb.enabled} mode=${safeStr(inb.mode || '-', 16)} dispatchMode=${safeStr(String(inb.dispatchMode || '-'), 20)}` +
    `${inb.enabled ? '' : ` lastRunMode=${safeStr(inb.lastRunMode || '-', 16)}`}` +
    `${inb.consecutiveFailures === null ? '' : ` consecutiveFailures=${inb.consecutiveFailures}`}` +
    `${inb.pendingDispatch === null ? '' : ` pendingDispatch=${inb.pendingDispatch}`}` +
    `${inb.loopAliveAt ? ` loopAliveAt=${safeStr(inb.loopAliveAt, 40)}` : ''}` +
    `${inb.bufLen === null ? '' : ` bufLen=${inb.bufLen}`}` +
    `${inb.baselineRounds === null ? '' : ` baselineRounds=${inb.baselineRounds}/archived=${inb.baselineArchived}`}` +
    `${inb.lastPollOkAt ? ` lastPollOkAt=${safeStr(inb.lastPollOkAt, 40)}` : ''}` +
    `${inb.lastMsgAt ? ` lastMsgAt=${safeStr(inb.lastMsgAt, 40)}` : ''}` +
    `${inb.blockedReason ? ` blockedReason=${safeStr(inb.blockedReason, 40)}` : ''}\n`);
  if (inb.lastError) {
    process.stdout.write(`inbound.lastError: at=${safeStr(inb.lastError.at, 40)} reason=${safeStr(inb.lastError.reason, 40)} errcode=${safeStr(inb.lastError.errcode, 12)} failures=${safeStr(inb.lastError.failures, 12)}\n`);
  }
  if (inb.mode === 'blocked') {
    process.stdout.write(`inbound.blocked: reason=${safeStr(inb.blockedReason || '-', 40)} 解除步骤见 docs/protocol.md（人工闸，绝不自动解除）\n`);
  }
  process.stdout.write(`messages: ${rows.length}\n`);
  for (const r of rows) {
    process.stdout.write(`  ${safeId(r.id)} ${safeStr(r.level, 4)} ${safeStr(r.state, 16)} attempt=${r.attempts}` +
      ` createdAt=${safeStr(r.createdAt, 40)}` +
      `${r.messageId ? ` messageId=${safeStr(r.messageId, 80)}` : ''}` +
      `${r.notBefore ? ` notBefore=${safeStr(r.notBefore, 40)}` : ''}` +
      `${r.dedupeCount ? ` dedupeCount=${r.dedupeCount}` : ''} sentSuffix=${r.sentSuffix}` +
      `${r.mergedInto ? ` mergedInto=${safeId(r.mergedInto)}` : ''}` +
      `${r.updatedAt ? ` updatedAt=${safeStr(r.updatedAt, 40)}` : ''}\n`);
  }
}

// ---------------------------------------------------------------------- main
if (ARGS.cmd === 'help') {
  process.stdout.write(
    'wechat-hub.mjs — 微信中台（P0 出站 + P1 入站）\n\n' +
    '  node wechat-hub.mjs [--config <hub.json>] [--dry-run]   启动常驻中台\n' +
    '  node wechat-hub.mjs status [--id <id>] [--json] [--config <hub.json>]   查状态（只读）\n\n' +
    '入站由 hub.json.inbound.enabled 控制（默认 false），详见 docs/protocol.md。\n',
  );
  process.exit(0);
} else if (ARGS.cmd === 'status') {
  cmdStatus();
} else {
  runDaemon().catch(() => {
    logEvent({ event: 'config_error', id: null, reason: 'daemon_fatal' });
    warn('config_error reason=daemon_fatal');
    process.exit(1);
  });
}
