#!/usr/bin/env node
// session-patrol smoke tests (Issue #4 WP-C).
//
// 零依赖、自包含：不 import tests/helpers.mjs（#3 正在改它），不联网、不碰生产。
// 全部夹具在 os.tmpdir() 下动态生成，结束时清理。
//
//   node tests/smoke-patrol.mjs
//
// 覆盖：usage 解析（cacheWrite/totalTokens/无 usage）、阈值边界、六条跳过与数据源不可读、
// 当天已处理、暂停文件、幂等去重、超时、usageVerified 算式、熔断、日志脱敏与轮转、
// --dry-run 零写盘、--check-only 退出码、config 校验与未知键、分支② 换新会话（默认关）与回滚。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  CONFIG_DEFAULTS, MEMORY_PROMPT, CHAT_KEYS, LOG_ROTATE_BYTES,
  safeStr, hash8, iso, stampCompact, isGuid,
  normalizeConfig, usageTotal, parseSessionJsonl, overThreshold, effectiveThreshold, isSameLocalDay, isDue, nextDueAt,
  compactionObservedAfter,
  stateMatchesRequest, verifyUsageDrop, compactVerified, makeRunId, buildMarkerText,
  itemsBusy, agentsBusy, workersBusy, hubPending, hubJustRestarted, evalGlobalSkips,
  buildSuccessText, buildFailureText,
  shouldRotate, fillTitle, hubKeysForChat, applyHubKeys, diffNewChatId, diffNewHomeId,
  buildRotateIntro, buildRotateSuccessText, buildRotateFailureText, NOTIFY_WHY,
  normalizeState, serializeState, lockIsBusy, rotateLogIfNeeded, sanitizeFields,
  createSystemIo, normalizeConfig as _nc, runRound, acquireLock, releaseLock,
  parseJsonOutput, unwrap, resolveChats, exitCodeFor, parseArgs,
} from '../session-patrol.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'session-patrol.mjs')

// 固定占位 GUID（绝不是真实 chat id）
const GUID_INBOX = '11111111-1111-1111-1111-111111111111'
const GUID_MAILBOX = '22222222-2222-2222-2222-222222222222'
const GUID_HOME = '33333333-3333-3333-3333-333333333333'
const GUID_NEW = '44444444-4444-4444-4444-444444444444'
const GUID_NEW_HOME = '55555555-5555-5555-5555-555555555555'
const FIXED_NOW = new Date('2026-12-23T12:00:00+08:00')
const TODAY = iso(FIXED_NOW)
const LONG_AGO = '2026-12-01T09:00:00+08:00'

// ---------------------------------------------------------------- 迷你断言
let passed = 0
const failures = []
function check(name, cond, extra) {
  if (cond) { passed++; return true }
  failures.push(`${name}${extra === undefined ? '' : ` :: ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`}`)
  return false
}
function eq(name, actual, expected) {
  return check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}
const asyncTests = []
function test(name, fn) { asyncTests.push({ name, fn }) }

function cleanupDir(dir) {
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(dir, { recursive: true, force: true }); return } catch { /* 再试一次（Windows 文件句柄） */ }
  }
}
const dirs = []
function tmpdir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `patrol-${tag}-`))
  dirs.push(d)
  return d
}

// ---------------------------------------------------------------- 夹具
function envelope(result) { return JSON.stringify({ id: 'env', ok: true, result }) }
function failure(msg) { return JSON.stringify({ id: 'env', ok: false, error: { code: 'x', message: msg } }) }

function makeHarness(opts = {}) {
  const dir = tmpdir('case')
  const hubDir = path.join(dir, 'hub')
  fs.mkdirSync(hubDir, { recursive: true })

  const hub = opts.hub === undefined
    ? {
      inbound: { dispatch: { botName: '测试总机', chatId: GUID_INBOX } },
      gatewayChatId: GUID_MAILBOX,
      orcaWorktree: 'path:REPLACE_WITH_WORKTREE',
      orcaTerminalTitle: '测试中台',
      maxBodyChars: 20000,
    }
    : opts.hub
  const hubJsonPath = path.join(hubDir, 'hub.json')
  if (hub !== null) fs.writeFileSync(hubJsonPath, JSON.stringify(hub, null, 2) + '\n', 'utf8')

  const hubState = opts.hubState === undefined
    ? { pid: 111, handle: 'term_patroltest', startedAt: '2026-12-01T00:00:00+08:00', inbound: { mode: 'live', pendingDispatch: 0, consecutiveFailures: 0 } }
    : opts.hubState
  if (hubState !== null) fs.writeFileSync(path.join(hubDir, 'hub-state.json'), JSON.stringify(hubState, null, 2) + '\n', 'utf8')

  fs.writeFileSync(path.join(hubDir, 'wechat-ask.ps1'), '# fake wechat-ask (tests)\n', 'utf8')
  const memoryFile = path.join(hubDir, 'MEMORY.md')
  if (opts.memory !== null) fs.writeFileSync(memoryFile, opts.memory === undefined ? '- 旧要点一条\n' : opts.memory, 'utf8')

  const raw = {
    hubDir,
    botName: '测试总机',
    memoryFile,
    ...(opts.config || {}),
  }
  const { cfg, warnings } = normalizeConfig(raw, {
    configPath: path.join(hubDir, 'session-patrol.json'),
    env: { APPDATA: path.join(dir, 'appdata'), ORCA_USER_DATA_PATH: path.join(dir, 'appdata', 'orca') },
  })
  // 默认给一个“已安装的扩展”文件；opts.extensionPath === '' 用来测 extension_missing
  const extPath = path.join(hubDir, 'session-compact.ts')
  if (opts.extensionPath === undefined) {
    fs.writeFileSync(extPath, '// fake extension (tests)\n', 'utf8')
    cfg.compact.extensionPath = extPath
  } else {
    cfg.compact.extensionPath = opts.extensionPath
  }

  // ---- fake io
  const realIo = createSystemIo(process.env)
  const calls = []
  const notifies = []
  const sleeps = []
  const started = []
  let clock = opts.clock || FIXED_NOW
  const chats = opts.chats === undefined
    ? [
      { id: GUID_INBOX, title: '收信箱', home: false, closed: false, lastActivityAt: 1 },
      { id: GUID_MAILBOX, title: '发信箱', home: false, closed: false, lastActivityAt: 2 },
      { id: GUID_HOME, title: 'Home', home: true, closed: false, lastActivityAt: 3 },
    ]
    : opts.chats.slice()
  const homeState = { ...(hubState || {}) }

  const io = Object.assign({}, realIo, {
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      if (opts.onSleep) await opts.onSleep({ index: sleeps.length, io, cfg, harness })
    },
    notify: async (c, text, why, urgency) => {
      notifies.push({ text, why, urgency })
      return { ok: true, code: 0, error: '' }
    },
    resolveUsage: (c, sessionId) => {
      if (opts.usage) return opts.usage(sessionId, harness)
      const tokens = (opts.tokens || {})[sessionId]
      if (tokens === undefined) return { ok: false, reason: 'usage_unknown' }
      if (tokens === null) return { ok: false, reason: 'native_id_untrusted' }
      const base = { ok: true, tokens, messages: 10, lines: 100, lastCompaction: null }
      // 标记发出之后，模拟 pi 在本次请求后新增了一条 compaction 条目（行号兜底判定）
      if (harness.afterMarker) return { ...base, lines: 120, lastCompaction: { line: 110, at: '' } }
      return base
    },
    run: async (argv, o) => {
      calls.push(argv)
      if (opts.run) {
        const r = await opts.run({ argv, io, cfg, harness })
        if (r !== undefined) return r
      }
      return defaultRun({ argv, io, cfg, harness })
    },
    killPid: (pid) => { started.push({ killed: pid }); return true },
  })

  const harness = { dir, hubDir, cfg, io, calls, notifies, sleeps, chats, homeState, memoryFile, hubJsonPath, warnings }
  void started

  function defaultRun({ argv }) {
    const sub = argv.slice(1).join(' ')
    if (argv[1] === 'bot' && argv[2] === 'chats') {
      return { ok: true, code: 0, stdout: envelope({ bot: '测试总机', chats }), stderr: '' }
    }
    if (argv[1] === 'bot' && argv[2] === 'item') {
      return { ok: true, code: 0, stdout: envelope({ items: opts.items === undefined ? [] : opts.items }), stderr: '' }
    }
    if (argv[1] === 'bot' && argv[2] === 'new-chat') {
      chats.push({ id: GUID_NEW_HOME, title: 'Home', home: true, closed: false, lastActivityAt: 99 })
      return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
    }
    if (argv[1] === 'agent' && argv[2] === 'list') {
      return { ok: true, code: 0, stdout: envelope({ agents: opts.agents === undefined ? [{ orcaSessionId: GUID_INBOX, state: 'done' }] : opts.agents }), stderr: '' }
    }
    if (argv[1] === 'orchestration' && argv[2] === 'worker-list') {
      return { ok: true, code: 0, stdout: envelope({ workers: opts.workers === undefined ? [] : opts.workers }), stderr: '' }
    }
    if (argv[1] === 'orchestration' && argv[2] === 'send') {
      // 模拟「建了新会话」：下一次 bot chats 会多出一个未关闭、非 home 的 chat
      chats.push({ id: GUID_NEW, title: String(argv[argv.indexOf('--subject') + 1] || 'new'), home: false, closed: false, lastActivityAt: 50 })
      return { ok: true, code: 0, stdout: envelope({ chatId: GUID_NEW }), stderr: '' }
    }
    if (argv[1] === 'agent' && argv[2] === 'send') {
      const text = String(argv[4] || '')
      if (text.startsWith(MEMORY_PROMPT.slice(0, 6))) {
        // 模拟 bot 把要点写进 MEMORY.md
        fs.appendFileSync(harness.memoryFile, '- 巡检触发前记的一条要点\n', 'utf8')
        return { ok: true, code: 0, stdout: envelope({ requestId: 'req-memory-1' }), stderr: '' }
      }
      harness.lastMarker = text
      harness.afterMarker = true
      return { ok: true, code: 0, stdout: envelope({ requestId: 'req-compact-1' }), stderr: '' }
    }
    if (argv[1] === 'agent' && argv[2] === 'wait') {
      return { ok: true, code: 0, stdout: envelope({ state: 'done' }), stderr: '' }
    }
    if (argv[1] === 'terminal' && (argv[2] === 'close' || argv[2] === 'create')) {
      if (argv[2] === 'create') {
        homeState.pid = 222
        homeState.startedAt = iso(clock)
        homeState.inbound = { mode: 'live', pendingDispatch: 0, consecutiveFailures: 0 }
        fs.writeFileSync(path.join(hubDir, 'hub-state.json'), JSON.stringify(homeState, null, 2) + '\n', 'utf8')
      }
      return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
    }
    void sub
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  }

  // 让 compact 状态文件可写（模拟 WP-B 扩展）
  harness.writeCompactState = (obj) => {
    fs.writeFileSync(path.join(hubDir, 'session-compact-state.json'), JSON.stringify(obj, null, 2) + '\n', 'utf8')
  }
  harness.compactStatePath = path.join(hubDir, 'session-compact-state.json')
  harness.statePath = cfg.statePath
  harness.logPath = cfg.logPath
  harness.lockPath = cfg.lockPath
  harness.readState = () => JSON.parse(fs.readFileSync(cfg.statePath, 'utf8'))
  harness.readLog = () => {
    try {
      return fs.readFileSync(cfg.logPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
    } catch { return [] }
  }
  harness.seedState = (obj) => {
    fs.writeFileSync(cfg.statePath, JSON.stringify(obj, null, 2) + '\n', 'utf8')
  }
  harness.tokensFor = (map) => { opts.tokens = map }
  return harness
}

// 解析标记正文，拿到 runId / requestedAt
function parseMarker(text) {
  const m = String(text || '').match(/^(\S+) (\{.*\})$/)
  if (!m) return null
  try { return { marker: m[1], payload: JSON.parse(m[2]) } } catch { return null }
}

// ================================================================ 纯函数：用量口径
test('usageTotal: totalTokens 优先', () => {
  check('usageTotal.totalTokens', usageTotal({ totalTokens: 42773, input: 1, output: 2 }) === 42773)
  check('usageTotal.sum fallback', usageTotal({ input: 100, cacheRead: 200, cacheWrite: 0, output: 50 }) === 350)
  check('usageTotal.cacheWrite included', usageTotal({ input: 100, cacheRead: 0, cacheWrite: 30, output: 20 }) === 150)
  check('usageTotal.missing', usageTotal(null) === null)
  check('usageTotal.zeros', usageTotal({ input: 0, output: 0 }) === null)
  check('usageTotal.empty object', usageTotal({}) === null)
})

test('parseSessionJsonl: 最后一条 assistant usage 胜出（不累加）', () => {
  const lines = [
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 150000 } } }),
    'not json at all',
    JSON.stringify({ type: 'compaction', summary: 'x' }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 20000, input: 1, output: 2 } } }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'again' } }),
  ].join('\n')
  const p = parseSessionJsonl(lines)
  check('parse.tokens=last', p.tokens === 20000, p.tokens)
  check('parse.hasUsage', p.hasUsage === true)
  check('parse.messages', p.messages === 4, p.messages)
  check('parse.compactions', p.compactions === 1, p.compactions)
  check('parse.badLines', p.badLines === 1, p.badLines)
  const none = parseSessionJsonl(JSON.stringify({ type: 'message', message: { role: 'user', content: 'x' } }))
  check('parse.no usage', none.hasUsage === false && none.tokens === null)
  check('parse.empty', parseSessionJsonl('').hasUsage === false)
})

// Issue #4（2026-12-24 生产真实形态）：压缩之后还没有新的 assistant usage 时，最后一条 usage 是
// 压缩前的旧上下文（526314）→ 必须判 stale、不拿它当用量；压缩条目自带的 usage 是摘要调用用量。
test('parseSessionJsonl: compaction 之后无新 assistant usage → stale（不吃 526314）', () => {
  const pre = [
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 526314 } } }),
    JSON.stringify({ type: 'compaction', timestamp: '2026-12-23T12:38:35.000Z', usage: { totalTokens: 239782 } }),
    JSON.stringify({ type: 'message', message: { role: 'user', content: 'next' } }),
  ].join('\n')
  const p = parseSessionJsonl(pre)
  check('stale.hasUsage false', p.hasUsage === false)
  check('stale.tokens null', p.tokens === null, p.tokens)
  check('stale.flag true', p.usageStaleAfterCompaction === true)
  check('stale.rawTokens kept', p.rawTokens === 526314, p.rawTokens)
  check('stale.line numbers', p.lastAssistantUsageLine === 2 && p.lastCompactionLine === 3, [p.lastAssistantUsageLine, p.lastCompactionLine])
  check('stale.compaction usage ignored', p.tokens !== 239782 && p.rawTokens !== 239782)
  // 压缩之后出现新的 assistant usage（行号更大）→ 恢复为该条 totalTokens
  const after = `${pre}\n${JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 35995 } } })}`
  const q = parseSessionJsonl(after)
  check('stale.recovered tokens', q.tokens === 35995, q.tokens)
  check('stale.recovered flags', q.hasUsage === true && q.usageStaleAfterCompaction === false && q.lastAssistantUsageLine === 5)
  // 回归：普通无 compaction 会话的测量不变
  const plain = parseSessionJsonl(JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 1234 } } }))
  check('stale.plain unchanged', plain.tokens === 1234 && plain.hasUsage === true && plain.usageStaleAfterCompaction === false)
})

// ================================================================ 阈值边界
test('overThreshold: 严格大于（= 不动手）', () => {
  check('threshold.over', overThreshold(100001, 100000) === true)
  check('threshold.equal', overThreshold(100000, 100000) === false)
  check('threshold.below', overThreshold(99999, 100000) === false)
  check('threshold.null tokens', overThreshold(null, 100000) === false)
  check('threshold.zero tokens', overThreshold(0, 100000) === false)
})

// ================================================================ 六条跳过
test('S1 itemsBusy: needs_you 必须跳过（真实枚举 pin）', () => {
  // 2026-12-23 生产只读实测：开放 item 的 status 只有 planned / needs_you，wait 全为 null。
  check('items.none', itemsBusy([]) === false)
  check('items.planned-no-wait', itemsBusy([{ status: 'planned', wait: null }]) === false)
  check('items.needs_you', itemsBusy([{ status: 'needs_you', wait: null }]) === true)
  check('items.needs_you-uppercase', itemsBusy([{ status: 'NEEDS_YOU', wait: null }]) === true)
  check('items.waiting', itemsBusy([{ status: 'planned', wait: { reason: 'x' } }]) === true)
  check('items.wait-done', itemsBusy([{ status: 'done', wait: { reason: 'x' } }]) === false)
  check('items.in_progress', itemsBusy([{ status: 'in_progress', wait: null }]) === true)
  check('items.unknown-status-is-busy', itemsBusy([{ status: 'some_future_state', wait: null }]) === true)
  check('items.empty-status-idle', itemsBusy([{ status: '', wait: null }]) === false)
  check('items.closed', itemsBusy([{ status: 'needs_you', wait: { a: 1 }, closed: true }]) === false)
  check('items.cancelled', itemsBusy([{ status: 'cancelled', wait: null }]) === false)
  check('items.not array', itemsBusy(null) === false)
})

test('S2 agentsBusy: 三会话 state=working/waiting', () => {
  const ids = [GUID_INBOX, GUID_MAILBOX, GUID_HOME]
  check('agents.idle', agentsBusy([{ orcaSessionId: GUID_INBOX, state: 'done' }], ids) === false)
  check('agents.working', agentsBusy([{ orcaSessionId: GUID_INBOX, state: 'working' }], ids) === true)
  check('agents.waiting', agentsBusy([{ orcaSessionId: GUID_MAILBOX, state: 'waiting' }], ids) === true)
  check('agents.other chat', agentsBusy([{ orcaSessionId: 'someone-else', state: 'working' }], ids) === false)
  check('agents.case-insensitive', agentsBusy([{ orcaSessionId: GUID_HOME.toUpperCase(), state: 'working' }], ids) === true)
})

test('S3 workersBusy: in_progress 且非自己', () => {
  check('workers.none', workersBusy([], '') === false)
  check('workers.running', workersBusy([{ outcome: 'in_progress', dispatchId: 'a' }], '') === true)
  check('workers.self', workersBusy([{ outcome: 'in_progress', dispatchId: 'me' }], 'me') === false)
  check('workers.exited', workersBusy([{ outcome: 'in_progress', dispatchId: 'a', liveness: 'exited' }], '') === false)
  check('workers.done', workersBusy([{ outcome: 'succeeded', dispatchId: 'a' }], '') === false)
})

test('S4/S5/S6/S7', () => {
  check('hub.pending>0', hubPending({ inbound: { pendingDispatch: 2 } }) === true)
  check('hub.pending=0', hubPending({ inbound: { pendingDispatch: 0 } }) === false)
  check('hub.pending.missing', hubPending({}) === false)
  const now = new Date('2026-12-23T12:00:00+08:00')
  check('hub.fresh 5min', hubJustRestarted({ startedAt: '2026-12-23T11:55:00+08:00' }, now, 600000) === true)
  check('hub.fresh 11min', hubJustRestarted({ startedAt: '2026-12-23T11:49:00+08:00' }, now, 600000) === false)
  check('hub.fresh bad startedAt', hubJustRestarted({ startedAt: 'x' }, now, 600000) === false)
  check('hub.fresh clock skew', hubJustRestarted({ startedAt: '2027-01-01T00:00:00+08:00' }, now, 600000) === true)
  check('sameDay.yes', isSameLocalDay(TODAY, now) === true)
  check('sameDay.yesterday', isSameLocalDay('2026-12-22T23:00:00+08:00', now) === false)
  check('sameDay.empty', isSameLocalDay('', now) === false)
  check('sameDay.garbage', isSameLocalDay('nope', now) === false)
})

test('evalGlobalSkips: 全绿 / 各项命中 / 数据源不可读 / 未验证标记', () => {
  const base = {
    now: new Date('2026-12-23T12:00:00+08:00'),
    pauseExists: false,
    circuitOpen: false,
    chatsResolved: true,
    chatIds: [GUID_INBOX, GUID_MAILBOX, GUID_HOME],
    items: { ok: true, items: [] },
    agents: { ok: true, agents: [] },
    workers: { ok: true, workers: [] },
    hubState: { ok: true, data: { startedAt: '2026-12-01T00:00:00+08:00', inbound: { pendingDispatch: 0 } } },
    minUptimeMs: 600000,
    selfDispatchId: '',
  }
  const clean = evalGlobalSkips(base)
  check('skips.clean', clean.skip === false, clean.reasons)
  check('skips.note', clean.notes.includes('item_status_unverified') === true)

  eq('skips.paused', evalGlobalSkips({ ...base, pauseExists: true }).reasons, ['paused'])
  eq('skips.circuit', evalGlobalSkips({ ...base, circuitOpen: true }).reasons, ['circuit_open'])
  eq('skips.resolve', evalGlobalSkips({ ...base, chatsResolved: false }).reasons, ['resolve_chats'])
  eq('skips.items-unreadable', evalGlobalSkips({ ...base, items: { ok: false } }).reasons, ['items_unreadable'])
  eq('skips.items-busy', evalGlobalSkips({ ...base, items: { ok: true, items: [{ status: 'in_progress', wait: null }] } }).reasons, ['items_busy'])
  eq('skips.needs-you', evalGlobalSkips({ ...base, items: { ok: true, items: [{ status: 'needs_you', wait: null }] } }).reasons, ['items_busy'])
  eq('skips.agents-unreadable', evalGlobalSkips({ ...base, agents: { ok: false } }).reasons, ['agents_unreadable'])
  eq('skips.agents-busy', evalGlobalSkips({ ...base, agents: { ok: true, agents: [{ orcaSessionId: GUID_INBOX, state: 'working' }] } }).reasons, ['agent_busy'])
  eq('skips.workers-unreadable', evalGlobalSkips({ ...base, workers: { ok: false } }).reasons, ['workers_unreadable'])
  eq('skips.workers-busy', evalGlobalSkips({ ...base, workers: { ok: true, workers: [{ outcome: 'in_progress' }] } }).reasons, ['worker_busy'])
  eq('skips.hub-unreadable', evalGlobalSkips({ ...base, hubState: { ok: false } }).reasons, ['hub_state_unreadable'])
  eq('skips.hub-pending', evalGlobalSkips({ ...base, hubState: { ok: true, data: { startedAt: '2026-12-01T00:00:00+08:00', inbound: { pendingDispatch: 3 } } } }).reasons, ['hub_pending'])
  eq('skips.hub-fresh', evalGlobalSkips({ ...base, hubState: { ok: true, data: { startedAt: '2026-12-23T11:58:00+08:00', inbound: { pendingDispatch: 0 } } } }).reasons, ['hub_fresh'])
})

// ================================================================ 到期 / 幂等 / 算式
test('isDue / nextDueAt', () => {
  const now = new Date('2026-12-23T12:00:00+08:00')
  check('due.empty', isDue('', 8, now) === true)
  check('due.7h30', isDue('2026-12-23T04:31:00+08:00', 8, now) === false)
  check('due.8h', isDue('2026-12-23T04:00:00+08:00', 8, now) === true)
  check('due.bad interval', isDue('2026-12-23T04:00:00+08:00', 0, now) === true)
  check('nextDue.iso', /^2026-12-23T/.test(nextDueAt('2026-12-23T04:00:00+08:00', 8)) === true, nextDueAt('2026-12-23T04:00:00+08:00', 8))
})

test('stateMatchesRequest: runId + requestedAt 双匹配（幂等）', () => {
  const wanted = { runId: 'r-1-abc', requestedAt: '2026-12-23T12:00:00+08:00' }
  check('idem.match', stateMatchesRequest({ runId: 'r-1-abc', requestedAt: '2026-12-23T12:00:00+08:00' }, wanted) === true)
  check('idem.other runId', stateMatchesRequest({ runId: 'r-2', requestedAt: '2026-12-23T12:00:00+08:00' }, wanted) === false)
  check('idem.other requestedAt', stateMatchesRequest({ runId: 'r-1-abc', requestedAt: '2026-12-22T12:00:00+08:00' }, wanted) === false)
  check('idem.empty state', stateMatchesRequest(null, wanted) === false)
  check('idem.empty wanted', stateMatchesRequest({ runId: 'r-1-abc' }, {}) === false)
  // 同一请求重复投递只处理一次：第二次读到的还是同一条（巡检不重复写 state）
  const st = { lastRequest: { runId: 'r-1-abc', requestedAt: wanted.requestedAt, outcome: 'success', usageVerified: true } }
  check('idem.dup accepted once', stateMatchesRequest(st.lastRequest, wanted) === true)
})

test('verifyUsageDrop / compactVerified', () => {
  check('verify.0.6 hit', verifyUsageDrop({ tokensBefore: 150000, tokensAfter: 89000, thresholdTokens: 100000 }) === true)
  check('verify.below threshold', verifyUsageDrop({ tokensBefore: 150000, tokensAfter: 95000, thresholdTokens: 100000 }) === true)
  check('verify.no drop', verifyUsageDrop({ tokensBefore: 150000, tokensAfter: 140000, thresholdTokens: 100000 }) === false)
  check('verify.zero before', verifyUsageDrop({ tokensBefore: 0, tokensAfter: 10, thresholdTokens: 100000 }) === false)
  check('verify.custom ratio 0.9', verifyUsageDrop({ tokensBefore: 100000, tokensAfter: 89000, thresholdTokens: 10000, verifyRatio: 0.9 }) === true)
  check('compactVerified.success', compactVerified({ outcome: 'success', usageVerified: true }) === true)
  check('compactVerified.unverified', compactVerified({ outcome: 'success', usageVerified: false }) === false)
  check('compactVerified.failed', compactVerified({ outcome: 'failed', usageVerified: true }) === false)
  check('compactVerified.null', compactVerified(null) === false)
})

test('buildMarkerText: 恰好一行、可解析、keepRecentTokens', () => {
  const cfg = { compact: { marker: 'PATROL_COMPACT', keepRecentTokens: 20000 } }
  const text = buildMarkerText(cfg, { runId: 'r-20261223T120000-abcdef', requestedAt: '2026-12-23T12:00:00+08:00' })
  check('marker.single line', text.includes('\n') === false, text)
  const parsed = parseMarker(text)
  check('marker.parses', parsed !== null)
  check('marker.prefix', parsed.marker === 'PATROL_COMPACT')
  eq('marker.payload keys', Object.keys(parsed.payload), ['runId', 'requestedAt', 'keepRecentTokens'])
  check('marker.keepRecent', parsed.payload.keepRecentTokens === 20000)
  check('marker.runId format', /^r-\d{8}T\d{6}-[0-9a-f]{6}$/.test(makeRunId(new Date('2026-12-23T12:00:00+08:00'), () => 0.5)) === true, makeRunId(new Date('2026-12-23T12:00:00+08:00'), () => 0.5))
})

test('config 校验：非法值退默认 + 未知键只告警', () => {
  const { cfg, warnings } = normalizeConfig({
    thresholdTokens: -1,
    intervalHours: 'abc',
    keepRecentTokens: 0,
    enabled: 'yes',
    unknownTop: 1,
    compact: { timeoutSec: -5, bogusKey: true },
    chats: { inbox: { enabled: 'maybe', hubKey: 'inbound.dispatch.chatId' } },
    rotate: { enabled: 'no', maxCompactFailures: 0, cleanTitleFormat: '{label}' },
  }, { configPath: path.join(tmpdir('cfg'), 'session-patrol.json'), env: { APPDATA: 'C:\\REPLACE_WITH_APPDATA' } })

  check('cfg.threshold default', cfg.thresholdTokens === CONFIG_DEFAULTS.thresholdTokens, cfg.thresholdTokens)
  check('cfg.interval default', cfg.intervalHours === CONFIG_DEFAULTS.intervalHours, cfg.intervalHours)
  check('cfg.keepRecent key removed', cfg.keepRecentTokens === undefined)
  check('cfg.enabled default', cfg.enabled === true)
  check('cfg.timeout default', cfg.compact.timeoutSec === CONFIG_DEFAULTS.compact.timeoutSec)
  check('cfg.chat enabled default', cfg.chats.inbox.enabled === true)
  check('cfg.rotate default off', cfg.rotate.enabled === false)
  check('cfg.rotate maxCompactFailures default', cfg.rotate.maxCompactFailures === 1)

  const reasons = warnings.map((w) => `${w.key}:${w.reason}`)
  check('cfg.warn threshold', reasons.includes('thresholdTokens:invalid_value'), reasons)
  check('cfg.warn unknownTop', reasons.includes('unknownTop:unknown_key'), reasons)
  check('cfg.warn compact.bogusKey', reasons.includes('compact.bogusKey:unknown_key'), reasons)
  check('cfg.warn hubKey', reasons.includes('chats.inbox.hubKey:unknown_key'), reasons)
  check('cfg.warn rotate.enabled type', reasons.includes('rotate.enabled:invalid_type'), reasons)
  check('cfg.warn rotate.maxCompactFailures', reasons.includes('rotate.maxCompactFailures:invalid_value'), reasons)
  check('cfg.warn cleanTitleFormat removed', reasons.includes('rotate.cleanTitleFormat:unknown_key'), reasons)
  check('cfg.warn keepRecent unknown', reasons.includes('keepRecentTokens:unknown_key'), reasons)

  const ok = normalizeConfig({}, { configPath: path.join(tmpdir('cfg2'), 'session-patrol.json'), env: { APPDATA: 'C:\\REPLACE_WITH_APPDATA' } })
  check('cfg.no warnings when empty', ok.warnings.length === 0, ok.warnings)
  check('cfg.circuit derived', ok.cfg.circuitPath.endsWith('session-patrol.circuit') === true, ok.cfg.circuitPath)
  check('cfg.pause derived', ok.cfg.pauseFile.endsWith('session-patrol.pause') === true)
  check('cfg.memory default on', ok.cfg.memory.enabled === true)
  check('cfg.notify default', ok.cfg.notify.enabled === true && ok.cfg.notify.urgency === 'normal' && ok.cfg.notify.alertUrgency === 'high')
  check('cfg.limits default', ok.cfg.limits.maxActionsPerRun === 1 && ok.cfg.limits.maxConsecutiveFails === 3 && ok.cfg.limits.minUptimeMs === 600000)
})

test('config 校验：会话级 thresholdTokens（收 10 万 / 发 30 万 / 主 50 万）', () => {
  const { cfg, warnings } = normalizeConfig({
    thresholdTokens: 100000,
    chats: {
      inbox: { thresholdTokens: 100000 },
      mailbox: { thresholdTokens: 300000 },
      home: { thresholdTokens: 500000 },
    },
  }, { configPath: path.join(tmpdir('cfg-chat'), 'session-patrol.json'), env: {} })
  check('cfg.chat inbox threshold', cfg.chats.inbox.thresholdTokens === 100000)
  check('cfg.chat mailbox threshold', cfg.chats.mailbox.thresholdTokens === 300000)
  check('cfg.chat home threshold', cfg.chats.home.thresholdTokens === 500000)
  check('cfg.chat warnings empty', warnings.length === 0, warnings)
  check('threshold.inbox', effectiveThreshold(cfg, 'inbox') === 100000)
  check('threshold.mailbox', effectiveThreshold(cfg, 'mailbox') === 300000)
  check('threshold.home', effectiveThreshold(cfg, 'home') === 500000)
  check('threshold.override', effectiveThreshold(cfg, 'mailbox', 12345) === 12345)

  const fallback = normalizeConfig({ thresholdTokens: 100000 }, { configPath: path.join(tmpdir('cfg-chat2'), 'session-patrol.json'), env: {} }).cfg
  check('threshold.fallback', effectiveThreshold(fallback, 'mailbox') === 100000)
  const bad = normalizeConfig({
    thresholdTokens: 100000,
    chats: { inbox: { thresholdTokens: -1 }, mailbox: { thresholdTokens: 'abc' }, home: { thresholdTokens: 0 } },
  }, { configPath: path.join(tmpdir('cfg-chat3'), 'session-patrol.json'), env: {} })
  const reasons = bad.warnings.map((w) => `${w.key}:${w.reason}`)
  check('cfg.chat warn inbox', reasons.includes('chats.inbox.thresholdTokens:invalid_value'), reasons)
  check('cfg.chat warn mailbox', reasons.includes('chats.mailbox.thresholdTokens:invalid_value'), reasons)
  check('cfg.chat warn home', reasons.includes('chats.home.thresholdTokens:invalid_value'), reasons)
  check('cfg.chat bad fallback', effectiveThreshold(bad.cfg, 'inbox') === 100000
    && effectiveThreshold(bad.cfg, 'mailbox') === 100000
    && effectiveThreshold(bad.cfg, 'home') === 100000)
})

test('runRound: 分会话阈值判定（收 10 万 / 发 30 万 / 主 50 万）', async () => {
  const config = {
    thresholdTokens: 100000,
    chats: {
      inbox: { thresholdTokens: 100000 },
      mailbox: { thresholdTokens: 300000 },
      home: { thresholdTokens: 500000 },
    },
  }
  const h1 = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 250000, [GUID_HOME]: 450000 },
    config,
  })
  const r1 = await runRound({ cfg: h1.cfg, io: h1.io, mode: 'dry_run' })
  const d1 = Object.fromEntries(r1.chats.map((c) => [c.key, c]))
  check('perchat.r1 outcome', r1.outcome === 'compact_candidate', r1.outcome)
  check('perchat.r1 inbox compact', d1.inbox.decision === 'compact' && d1.inbox.thresholdTokens === 100000, d1.inbox)
  check('perchat.r1 mailbox ok', d1.mailbox.decision === 'ok' && d1.mailbox.thresholdTokens === 300000, d1.mailbox)
  check('perchat.r1 home ok', d1.home.decision === 'ok' && d1.home.thresholdTokens === 500000, d1.home)

  const h2 = makeHarness({
    tokens: { [GUID_INBOX]: 100000, [GUID_MAILBOX]: 300001, [GUID_HOME]: 500001 },
    config,
  })
  const r2 = await runRound({ cfg: h2.cfg, io: h2.io, mode: 'dry_run' })
  const d2 = Object.fromEntries(r2.chats.map((c) => [c.key, c]))
  check('perchat.r2 inbox equal ok', d2.inbox.decision === 'ok', d2.inbox)
  check('perchat.r2 mailbox compact', d2.mailbox.decision === 'compact', d2.mailbox)
  check('perchat.r2 home compact', d2.home.decision === 'compact', d2.home)

  const r3 = await runRound({ cfg: h2.cfg, io: h2.io, mode: 'dry_run', thresholdOverride: 600000 })
  check('perchat.override all ok', r3.chats.every((c) => c.decision === 'ok' && c.thresholdTokens === 600000), r3.chats)
})

test('safeStr / hash8 / sanitizeFields 脱敏', () => {
  check('safeStr.control', safeStr('a\u0000b\u001fc', 80) === 'abc', safeStr('a\u0000b\u001fc', 80))
  check('safeStr.truncate', safeStr('x'.repeat(300), 10).length === 10)
  check('safeStr.null', safeStr(null) === '')
  check('hash8.len', hash8(GUID_INBOX).length === 8)
  check('hash8.stable', hash8(GUID_INBOX) === hash8(GUID_INBOX))
  check('hash8.not guid', hash8(GUID_INBOX) !== GUID_INBOX)
  const f = sanitizeFields({ a: 1, b: 'ok', c: '', d: null, e: ['x', 2], f: 'y\u0007z' })
  eq('sanitize.drops empty', Object.keys(f).sort(), ['a', 'b', 'e', 'f'])
  check('sanitize.control stripped', f.f === 'yz', f.f)
})

test('标题 / 白名单写回 / 差集识别', () => {
  const title = fillTitle('微信中台 / {label}（{stamp}）', '收信箱', new Date('2026-12-23T16:45:00+08:00'))
  check('title.fill', title === '微信中台 / 收信箱（20261223-164500）', title)
  eq('title.no placeholders', title.includes('{'), false)

  eq('hubKeys.inbox', hubKeysForChat('inbox'), ['inbound.dispatch.chatId'])
  eq('hubKeys.mailbox', hubKeysForChat('mailbox'), ['gatewayChatId'])
  eq('hubKeys.home', hubKeysForChat('home'), [])

  const hub = { inbound: { dispatch: { botName: 'b', chatId: GUID_INBOX, timeoutMs: 30000 } }, gatewayChatId: GUID_MAILBOX, logPath: 'x', dryRun: false }
  const applied = applyHubKeys(hub, 'inbox', GUID_NEW)
  check('applyHub.ok', applied.ok === true)
  check('applyHub.inbox changed', applied.hub.inbound.dispatch.chatId === GUID_NEW)
  check('applyHub.mailbox untouched', applied.hub.gatewayChatId === GUID_MAILBOX)
  check('applyHub.other keys kept', applied.hub.inbound.dispatch.timeoutMs === 30000 && applied.hub.logPath === 'x' && applied.hub.dryRun === false)
  check('applyHub.original not mutated', hub.inbound.dispatch.chatId === GUID_INBOX)

  const mb = applyHubKeys(hub, 'mailbox', GUID_NEW)
  check('applyHub.mailbox changed', mb.hub.gatewayChatId === GUID_NEW && mb.hub.inbound.dispatch.chatId === GUID_INBOX)
  check('applyHub.home rejected', applyHubKeys(hub, 'home', GUID_NEW).ok === false)

  eq('diff.new chat', diffNewChatId([GUID_INBOX, GUID_MAILBOX, GUID_HOME], [
    { id: GUID_INBOX }, { id: GUID_MAILBOX }, { id: GUID_HOME }, { id: GUID_NEW, lastActivityAt: 10 },
  ]), GUID_NEW)
  eq('diff.none', diffNewChatId([GUID_INBOX], [{ id: GUID_INBOX }]), '')
  eq('diff.ignores home', diffNewChatId([GUID_INBOX], [{ id: GUID_INBOX }, { id: GUID_NEW, home: true }]), '')
  eq('diff.ignores closed', diffNewChatId([GUID_INBOX], [{ id: GUID_INBOX }, { id: GUID_NEW, closed: true }]), '')
  eq('diff.home', diffNewHomeId(GUID_HOME, [{ id: GUID_HOME, home: true }, { id: GUID_NEW_HOME, home: true }]), GUID_NEW_HOME)
  eq('diff.home none', diffNewHomeId(GUID_HOME, [{ id: GUID_HOME, home: true }]), '')
})

test('shouldRotate 默认关 + 阈值', () => {
  const off = normalizeConfig({}, { configPath: path.join(tmpdir('rot'), 'c.json'), env: {} }).cfg
  check('rotate.off never', shouldRotate(off, 99) === false)
  const on = normalizeConfig({ rotate: { enabled: true, maxCompactFailures: 2 } }, { configPath: path.join(tmpdir('rot2'), 'c.json'), env: {} }).cfg
  check('rotate.needs 2', shouldRotate(on, 1) === false && shouldRotate(on, 2) === true)
})

test('通知文案要素', () => {
  const ok = buildSuccessText({ label: '收信箱', tokensBefore: 150000, tokensAfter: 30000, thresholdTokens: 100000, keepRecentTokens: 20000 })
  for (const needle of ['只压缩', '收信箱', '100000', '150000', '30000', '旧对话记录仍在']) {
    check(`text.success has ${needle}`, ok.includes(needle), ok)
  }
  const bad = buildFailureText({ label: '发信箱', stage: 'verify', reason: 'usage_not_verified', tokensBefore: 150000 })
  for (const needle of ['压缩失败', '发信箱', 'verify', '没有改 hub.json', '没有新建会话']) {
    check(`text.failure has ${needle}`, bad.includes(needle), bad)
  }
  const rot = buildRotateSuccessText({ label: '收信箱', tokensBefore: 150000, thresholdTokens: 100000, newChatHash: 'abcd1234', hubPid: 222 })
  for (const needle of ['换新会话', '收信箱', 'abcd1234', '旧会话未关闭', '请回「测试」']) {
    check(`text.rotate has ${needle}`, rot.includes(needle), rot)
  }
  const rotBad = buildRotateFailureText({ label: '收信箱', stage: 'hub_start', reason: 'hub_not_ready' })
  for (const needle of ['已回滚', 'hub_start', 'hub.json 已恢复']) {
    check(`text.rotateFail has ${needle}`, rotBad.includes(needle), rotBad)
  }
  const intro = buildRotateIntro({ label: '收信箱', sourceSessionId: 'orca_session_id:x', memoryFileName: 'MEMORY.md', oldChatHash: 'abcd1234' })
  check('intro.source', intro.includes('orca_session_id:x'))
  check('intro.no action', intro.includes('无需动作'))
})

// ================================================================ 引擎：分支① 压缩
function compactOkRun(harnessBox) {
  return ({ argv, harness }) => {
    if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
      const m = parseMarker(argv[4])
      harnessBox.marker = m
      harness.afterMarker = true
      harness.writeCompactState({
        lastRequest: {
          chatId: GUID_INBOX, chatLabel: '收信箱', marker: m.marker,
          runId: m.payload.runId, requestedAt: m.payload.requestedAt,
          outcome: 'success', tokensBefore: 150000, tokensAfter: 30000, usageVerified: true, error: '',
        },
      })
      harness.tokensFor({ [GUID_INBOX]: 30000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 2000 })
      return { ok: true, code: 0, stdout: envelope({ requestId: 'req-c1' }), stderr: '' }
    }
    return undefined
  }
}

test('runRound: 压缩成功全链路（记忆→标记→轮询→复量→通知）', async () => {
  const box = {}
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 2000 },
    run: compactOkRun(box),
  })
  const hubBefore = fs.readFileSync(h.hubJsonPath, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })

  check('ok.outcome', res.outcome === 'compact_ok', res.outcome)
  const st = h.readState()
  check('ok.state.lastOutcome', st.chats.inbox.lastOutcome === 'success')
  check('ok.state.tokensBefore', st.chats.inbox.tokensBefore === 150000)
  check('ok.state.tokensAfter', st.chats.inbox.tokensAfter === 30000, st.chats.inbox.tokensAfter)
  check('ok.state.consecutiveFails reset', st.consecutiveFails === 0)
  check('ok.state.lastCheckAt', typeof st.lastCheckAt === 'string' && st.lastCheckAt.length > 0)

  // hub.json 一个字节都不许动（分支①）
  check('ok.hub.json untouched', fs.readFileSync(h.hubJsonPath, 'utf8') === hubBefore)
  // 动前写记忆：MEMORY.md 有变化 + 有备份
  const mem = fs.readFileSync(h.memoryFile, 'utf8')
  check('ok.memory appended', mem.includes('巡检触发前记的一条要点'))
  const backups = fs.readdirSync(h.hubDir).filter((f) => f.startsWith('MEMORY.md.bak-'))
  check('ok.memory backup exists', backups.length === 1, backups)

  const logs = h.readLog()
  const events = logs.map((l) => l.event)
  for (const e of ['memory_flushed', 'compact_request', 'compact_success', 'notify_sent']) {
    check(`ok.log ${e}`, events.includes(e), events)
  }
  check('ok.notify once', h.notifies.length === 1, h.notifies)
  check('ok.notify urgency normal', h.notifies[0].urgency === 'normal')
  check('ok.notify mentions 压缩', h.notifies[0].text.includes('pi compaction'))
  check('ok.lock released', fs.existsSync(h.lockPath) === false)
  check('ok.marker parsed', box.marker.payload.keepRecentTokens === 20000)
  check('ok.actions', res.actions.length === 1 && res.actions[0].ok === true)
})

test('runRound: 压缩超时 → 记 timeout + high 告警 + 停手', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: { compact: { timeoutSec: 4, pollIntervalMs: 2000 } },
    run: () => undefined, // agent send 成功但扩展从不写 state
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('timeout.outcome', res.outcome === 'compact_failed', res.outcome)
  const st = h.readState()
  check('timeout.state', st.chats.inbox.lastOutcome === 'timeout', st.chats.inbox.lastOutcome)
  check('timeout.fails', st.consecutiveFails === 1)
  check('timeout.notify high', h.notifies.length === 1 && h.notifies[0].urgency === 'high')
  check('timeout.notify stage', h.notifies[0].text.includes('timeout'), h.notifies[0].text)
  check('timeout.log', h.readLog().some((l) => l.event === 'compact_timeout'))
  check('timeout.hub untouched', JSON.parse(fs.readFileSync(h.hubJsonPath, 'utf8')).inbound.dispatch.chatId === GUID_INBOX)
})

test('runRound: 幂等 — runId 匹配但 requestedAt 不同不算本轮结果', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: { compact: { timeoutSec: 4, pollIntervalMs: 2000 } },
    run: ({ argv, harness }) => {
      if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
        const m = parseMarker(argv[4])
        // 陈旧请求：runId 撞上了，但 requestedAt 是上一轮的
        harness.writeCompactState({ lastRequest: { runId: m.payload.runId, requestedAt: '2020-01-01T00:00:00+08:00', outcome: 'success', usageVerified: true, tokensBefore: 150000, tokensAfter: 1000 } })
        return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
      }
      return undefined
    },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('idem.outcome timeout', res.outcome === 'compact_failed', res.outcome)
  check('idem.state timeout', h.readState().chats.inbox.lastOutcome === 'timeout')
})

test('runRound: usage 拿不到 → 跳过该会话（不动作、不告警）', async () => {
  const h = makeHarness({
    tokens: { [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 }, // inbox 没用量
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('usage.outcome', res.outcome === 'skipped' || res.outcome === 'noop', res.outcome)
  const inbox = res.chats.find((c) => c.key === 'inbox')
  check('usage.reason', inbox.reason === 'usage_usage_unknown', inbox.reason)
  check('usage.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
  check('usage.no notify', h.notifies.length === 0)
  check('usage.log', h.readLog().some((l) => l.event === 'usage_unavailable' && l.reason === 'usage_usage_unknown'))
})

test('runRound: 当天已处理过 → noop（S6 每会话同日一次）', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  h.seedState({ version: 1, lastCheckAt: '', consecutiveFails: 0, chats: { inbox: { lastActionAt: TODAY, lastMode: 'compact', lastOutcome: 'success', tokensBefore: 150000, tokensAfter: 30000 } } })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('sameday.outcome', res.outcome === 'noop', res.outcome)
  const inbox = res.chats.find((c) => c.key === 'inbox')
  check('sameday.reason', inbox.reason === 'same_day_processed', inbox.reason)
  check('sameday.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
})

// Issue #4 回归：stale 且「上一轮 success 待复核」时不清 pendingVerify（tokens=null 不得当已回落）
test('runRound: pendingVerify + 用量 stale → 不误判回升、不清 pendingVerify', async () => {
  const h = makeHarness({
    usage: (id) => (id === GUID_INBOX
      ? { ok: false, reason: 'stale_after_compaction', stale: true, messages: 3, lines: 60, compactions: 1, lastCompaction: { line: 60, at: '' }, lastAssistantUsageLine: 58, lastCompactionLine: 60 }
      : { ok: true, tokens: 1000, messages: 1, lines: 10, lastCompaction: null }),
  })
  h.seedState({
    version: 1, lastCheckAt: '', consecutiveFails: 0,
    chats: { inbox: { lastActionAt: LONG_AGO, lastMode: 'compact', lastOutcome: 'success', tokensBefore: 150000, tokensAfter: 0, usageVerified: false, pendingVerify: true } },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('pvstale.decision skip', res.chats.find((c) => c.key === 'inbox').decision === 'skip')
  const st = h.readState()
  check('pvstale.pendingVerify kept', st.chats.inbox.pendingVerify === true)
  check('pvstale.usageVerified kept false', st.chats.inbox.usageVerified === false)
  check('pvstale.tokensAfter kept', st.chats.inbox.tokensAfter === 0, st.chats.inbox.tokensAfter)
  check('pvstale.no backfill log', h.readLog().every((l) => l.event !== 'verify_backfilled'))
  check('pvstale.not healed', h.readLog().every((l) => l.event !== 'chat_state_healed'))
})

// Issue #4-r2：本轮无失败动作 → consecutiveFails 归零；decision=ok 的 chat 清掉旧 failed:* 残留
test('runRound: clean 轮 → consecutiveFails 归 0 + 旧 failed:* 残留归位（success/pendingVerify 不碰）', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 50000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 35995 } })
  h.seedState({
    version: 1, lastCheckAt: '2026-12-24T04:47:32+08:00', consecutiveFails: 2,
    chats: {
      home: { lastActionAt: LONG_AGO, lastAttemptAt: '2026-12-24T04:44:11+08:00', lastMode: 'compact', lastOutcome: 'failed:compact', tokensBefore: 526314, tokensAfter: 22450, usageVerified: false, pendingVerify: true },
      inbox: { lastActionAt: '2026-12-23T18:53:27+08:00', lastMode: 'compact', lastOutcome: 'success', tokensBefore: 595299, tokensAfter: 27685, usageVerified: false, pendingVerify: true },
    },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('heal.outcome noop', res.outcome === 'noop', res.outcome)
  const st = h.readState()
  check('heal.fails zero', st.consecutiveFails === 0, st.consecutiveFails)
  check('heal.home outcome ok', st.chats.home.lastOutcome === 'ok', st.chats.home.lastOutcome)
  check('heal.home pendingVerify false', st.chats.home.pendingVerify === false)
  check('heal.home tokensBefore current', st.chats.home.tokensBefore === 35995, st.chats.home.tokensBefore)
  check('heal.home tokensAfter zero', st.chats.home.tokensAfter === 0)
  check('heal.home lastActionAt untouched', st.chats.home.lastActionAt === LONG_AGO, st.chats.home.lastActionAt)
  // 真正的 success + pendingVerify 一律不碰（留给 verifyUsageDrop 回填；这里 50000 ≪ 595299 已回落 → 回填）
  check('heal.inbox success kept', st.chats.inbox.lastOutcome === 'success')
  check('heal.inbox pendingVerify via verify path', st.chats.inbox.usageVerified === true
    && h.readLog().some((l) => l.event === 'verify_backfilled' && l.chat === 'inbox'))
  check('heal.inbox tokensBefore kept', st.chats.inbox.tokensBefore === 595299)
  const healed = h.readLog().filter((l) => l.event === 'chat_state_healed')
  check('heal.log once', healed.length === 1 && healed[0].chat === 'home' && healed[0].tokens === 35995, healed)
  check('heal.no notify', h.notifies.length === 0)
})

// Issue #4-r2 回归：真失败轮不清 streak（1 → 2）
test('runRound: 真失败轮不清连续失败计数', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    run: ({ argv, harness }) => {
      if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
        harness.writeCompactState({ lastRequest: { runId: parseMarker(argv[4]).payload.runId, requestedAt: parseMarker(argv[4]).payload.requestedAt, outcome: 'failed', tokensBefore: 150000, tokensAfter: 0, usageVerified: false, error: 'session_busy' } })
        return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
      }
      return undefined
    },
  })
  h.seedState({ version: 1, lastCheckAt: '', consecutiveFails: 1, chats: {} })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('failround.outcome', res.outcome === 'compact_failed', res.outcome)
  check('failround.fails incremented', h.readState().consecutiveFails === 2, h.readState().consecutiveFails)
})

test('runRound: 昨天处理过 → 今天仍可动', async () => {
  const box = {}
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    run: compactOkRun(box),
  })
  h.seedState({ version: 1, lastCheckAt: '', consecutiveFails: 0, chats: { inbox: { lastActionAt: LONG_AGO, lastMode: 'compact', lastOutcome: 'success', tokensBefore: 1, tokensAfter: 1 } } })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('yesterday.outcome', res.outcome === 'compact_ok', res.outcome)
})

test('runRound: 单轮最多 1 个会话（maxActionsPerRun）', async () => {
  const box = {}
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 160000, [GUID_HOME]: 1000 },
    run: compactOkRun(box),
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('budget.one action', res.actions.length === 1, res.actions)
  check('budget.pending', JSON.stringify(res.pending) === JSON.stringify(['mailbox']), res.pending)
  check('budget.state pending flag', h.readState().chats.mailbox.pending === true)
  check('budget.log', h.readLog().some((l) => l.event === 'chat_pending'))
})

test('runRound: 暂停文件 → 整轮跳过', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  fs.writeFileSync(h.cfg.pauseFile, 'paused\n', 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('pause.outcome', res.outcome === 'skipped', res.outcome)
  eq('pause.reasons', res.reasons, ['paused'])
  check('pause.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
})

test('runRound: 数据源不可读 → 跳过（fail-safe）', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    run: ({ argv }) => {
      if (argv[1] === 'bot' && argv[2] === 'item') return { ok: false, code: 1, stdout: '', stderr: 'boom', error: 'x' }
      return undefined
    },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('unreadable.outcome', res.outcome === 'skipped', res.outcome)
  check('unreadable.reason', res.reasons.includes('items_unreadable'), res.reasons)
  check('unreadable.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
})

test('runRound: --dry-run 零写盘零副作用', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 160000, [GUID_HOME]: 5000 } })
  const memBefore = fs.readFileSync(h.memoryFile, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'dry_run' })
  check('dry.outcome', res.outcome === 'compact_candidate', res.outcome)
  check('dry.no state', fs.existsSync(h.statePath) === false)
  check('dry.no log', fs.existsSync(h.logPath) === false)
  check('dry.no lock', fs.existsSync(h.lockPath) === false)
  check('dry.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
  check('dry.no notify', h.notifies.length === 0)
  check('dry.no memory backup', fs.readdirSync(h.hubDir).every((f) => !f.startsWith('MEMORY.md.bak-')))
  check('dry.memory unchanged', fs.readFileSync(h.memoryFile, 'utf8') === memBefore)
  check('dry.decisions', res.chats.find((c) => c.key === 'inbox').decision === 'compact'
    && res.chats.find((c) => c.key === 'mailbox').decision === 'compact'
    && res.chats.find((c) => c.key === 'home').decision === 'ok')
})

test('runRound: --check-only 判定（over → ok / under → skip / unreadable → skip）', async () => {
  const over = makeHarness({ tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  const r1 = await runRound({ cfg: over.cfg, io: over.io, mode: 'check_only' })
  check('check.over ok', r1.outcome === 'ok', r1.outcome)
  check('check.over no writes', fs.existsSync(over.statePath) === false && fs.existsSync(over.logPath) === false)

  const under = makeHarness({ tokens: { [GUID_INBOX]: 100000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  const r2 = await runRound({ cfg: under.cfg, io: under.io, mode: 'check_only' })
  eq('check.under skip', [r2.outcome, r2.reasons], ['skip', ['under_threshold']])

  const broken = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    run: ({ argv }) => (argv[1] === 'agent' && argv[2] === 'list' ? { ok: false, code: 1, stdout: '', stderr: '', error: 'x' } : undefined),
  })
  const r3 = await runRound({ cfg: broken.cfg, io: broken.io, mode: 'check_only' })
  check('check.unreadable skip', r3.outcome === 'skip' && r3.reasons.includes('agents_unreadable'), r3.reasons)

  check('exitCode.check ok', exitCodeFor('check_only', 'ok') === 0)
  check('exitCode.check skip', exitCodeFor('check_only', 'skip') === 1)
  check('exitCode.compact fail', exitCodeFor('once', 'compact_failed') === 1)
  check('exitCode.noop', exitCodeFor('once', 'noop') === 0)
})

test('runRound: --due 未到期 → not_due', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  h.seedState({ version: 1, lastCheckAt: TODAY, consecutiveFails: 0, chats: {} })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'due' })
  check('due.not_due', res.outcome === 'not_due', res.outcome)
  check('due.next due set', typeof res.nextDueAt === 'string' && res.nextDueAt.length > 0)
  check('due.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
})

test('runRound: 连续失败达上限 → 熔断文件 + 之后只 noop', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: { compact: { timeoutSec: 4, pollIntervalMs: 2000 }, limits: { maxActionsPerRun: 1, maxConsecutiveFails: 3, minUptimeMs: 600000 } },
  })
  h.seedState({ version: 1, lastCheckAt: '', consecutiveFails: 2, chats: {} })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('circuit.outcome fail', res.outcome === 'compact_failed', res.outcome)
  check('circuit.file', fs.existsSync(h.cfg.circuitPath) === true)
  check('circuit.fails=3', h.readState().consecutiveFails === 3)
  check('circuit.log', h.readLog().some((l) => l.event === 'circuit_opened'))

  const sendsAfter = h.calls.filter((a) => a[1] === 'agent' && a[2] === 'send').length
  h.seedState({ version: 1, lastCheckAt: '', consecutiveFails: 3, chats: {} })
  const res2 = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('circuit.second run skipped', res2.outcome === 'skipped', res2.outcome)
  check('circuit.reason', res2.reasons.includes('circuit_open'), res2.reasons)
  check('circuit.no more sends', h.calls.filter((a) => a[1] === 'agent' && a[2] === 'send').length === sendsAfter)
})

test('日志：零真实 GUID / 零本机绝对路径 / 无正文', async () => {
  const box = {}
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    run: compactOkRun(box),
  })
  await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  const raw = fs.readFileSync(h.logPath, 'utf8')
  check('redact.no inbox guid', raw.includes(GUID_INBOX) === false)
  check('redact.no mailbox guid', raw.includes(GUID_MAILBOX) === false)
  check('redact.no home guid', raw.includes(GUID_HOME) === false)
  check('redact.no hubDir path', raw.includes(h.hubDir.replace(/\\/g, '/')) === false && raw.includes(h.hubDir) === false)
  check('redact.no memory prompt', raw.includes('系统维护') === false)
  check('redact.has hash8', raw.includes(hash8(GUID_INBOX)) === true)
  for (const line of raw.split('\n').filter(Boolean)) {
    let rec
    try { rec = JSON.parse(line) } catch { check('redact.jsonl parse', false, line.slice(0, 80)); continue }
    check('redact.event present', typeof rec.event === 'string' && rec.event.length > 0)
  }
})

test('日志轮转：> 512KB 改名 .1', () => {
  const h = makeHarness({})
  fs.writeFileSync(h.logPath, 'x'.repeat(LOG_ROTATE_BYTES + 1024), 'utf8')
  check('rotate.triggered', rotateLogIfNeeded({ cfg: h.cfg, io: h.io }) === true)
  check('rotate.old is .1', fs.existsSync(`${h.logPath}.1`) === true)
  check('rotate.current gone', fs.existsSync(h.logPath) === false)
  check('rotate.no-op when small', rotateLogIfNeeded({ cfg: h.cfg, io: h.io }) === false)
})

test('锁：他人持有 → busy；自己持有 → 可重入', () => {
  const h = makeHarness({})
  fs.writeFileSync(h.lockPath, JSON.stringify({ pid: process.pid, at: TODAY }), 'utf8')
  check('lock.own is busy', lockIsBusy({ pid: process.pid }, () => true) === true)
  check('lock.stale not busy', lockIsBusy({ pid: 999999 }, () => false) === false)
  check('lock.empty', lockIsBusy(null, () => true) === false)
  const got = acquireLock({ cfg: h.cfg, io: h.io })
  check('lock.acquire (own pid overwrite)', got.ok === true)
  check('lock.release own', releaseLock({ cfg: h.cfg, io: h.io }) === true)
  check('lock.released', fs.existsSync(h.lockPath) === false)
})

// ================================================================ 引擎：契约修订后的成功判定
function unverifiedRun(box, { compactionVisible }) {
  // 第一次量：150000 token / 100 行；压缩后：30000 token / 120 行（compaction 在第 110 行）
  return ({ argv, harness }) => {
    if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
      const m = parseMarker(argv[4])
      box.marker = m
      harness.afterMarker = true
      harness.writeCompactState({
        lastRequest: {
          runId: m.payload.runId, requestedAt: m.payload.requestedAt,
          chatId: GUID_INBOX, chatLabel: '收信箱', marker: m.marker,
          outcome: 'success', tokensBefore: 150000, tokensAfter: 30000, usageVerified: false, error: '',
        },
      })
      box.afterSend = true
      harness.tokensFor({ [GUID_INBOX]: 30000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 })
      return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
    }
    return undefined
  }
}

function usageWithLines(box, compactionVisible) {
  return (id) => {
    if (id !== GUID_INBOX) return { ok: true, tokens: 1000, messages: 1, lines: 10, lastCompaction: null }
    if (!box.afterSend) return { ok: true, tokens: 150000, messages: 10, lines: 100, lastCompaction: null }
    return {
      ok: true, tokens: 30000, messages: 2, lines: 120,
      lastCompaction: compactionVisible ? { line: 110, at: '' } : null,
    }
  }
}

test('compactionObservedAfter: 时间戳优先，其次行号', () => {
  check('obs.none', compactionObservedAfter({ lastCompaction: null, requestedAt: '2026-12-23T12:00:00+08:00', linesBefore: 10 }) === false)
  check('obs.by timestamp after', compactionObservedAfter({ lastCompaction: { line: 3, at: '2026-12-23T12:05:00+08:00' }, requestedAt: '2026-12-23T12:00:00+08:00', linesBefore: 99 }) === true)
  check('obs.by timestamp before', compactionObservedAfter({ lastCompaction: { line: 99, at: '2026-12-22T12:00:00+08:00' }, requestedAt: '2026-12-23T12:00:00+08:00', linesBefore: 10 }) === false)
  check('obs.by line', compactionObservedAfter({ lastCompaction: { line: 110, at: '' }, requestedAt: '2026-12-23T12:00:00+08:00', linesBefore: 100 }) === true)
  check('obs.by line old', compactionObservedAfter({ lastCompaction: { line: 50, at: '' }, requestedAt: '2026-12-23T12:00:00+08:00', linesBefore: 100 }) === false)
  check('obs.unknown', compactionObservedAfter({ lastCompaction: { line: 0, at: '' }, requestedAt: '', linesBefore: 0 }) === false)
})

test('runRound: success + usageVerified=false + jsonl 有 compaction 条目 → 记成功待复核（不告警）', async () => {
  const box = {}
  const h = makeHarness({
    usage: usageWithLines(box, true),
    run: unverifiedRun(box, { compactionVisible: true }),
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('unv.outcome ok', res.outcome === 'compact_ok', res.outcome)
  const st = h.readState()
  check('unv.lastOutcome success', st.chats.inbox.lastOutcome === 'success')
  check('unv.usageVerified false', st.chats.inbox.usageVerified === false)
  check('unv.pendingVerify true', st.chats.inbox.pendingVerify === true)
  check('unv.estimated after', st.chats.inbox.tokensAfter === 30000, st.chats.inbox.tokensAfter)
  check('unv.notify is success', h.notifies.length === 1 && h.notifies[0].urgency === 'normal', h.notifies)
  check('unv.notify mentions 复核', h.notifies[0].text.includes('复核'), h.notifies[0].text)
  check('unv.no failure log', h.readLog().every((l) => l.event !== 'compact_failed'))
})

test('runRound: 下一轮回填 usageVerified（jsonl 已回落）', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 30000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  h.seedState({
    version: 1, lastCheckAt: '', consecutiveFails: 0,
    chats: { inbox: { lastActionAt: LONG_AGO, lastMode: 'compact', lastOutcome: 'success', tokensBefore: 150000, tokensAfter: 0, usageVerified: false, pendingVerify: true } },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('backfill.outcome', res.outcome === 'noop', res.outcome)
  const st = h.readState()
  check('backfill.usageVerified true', st.chats.inbox.usageVerified === true)
  check('backfill.pendingVerify cleared', st.chats.inbox.pendingVerify === false)
  check('backfill.tokensAfter', st.chats.inbox.tokensAfter === 30000)
  check('backfill.log', h.readLog().some((l) => l.event === 'verify_backfilled'))
})

// Issue #4：tokensAfter 为 null / undefined 时 verifyUsageDrop 不能因 Number(null)===0 误判「已回落」
test('verifyUsageDrop: null/undefined tokensAfter 一律不判回落', () => {
  check('verify.null after', verifyUsageDrop({ tokensBefore: 526314, tokensAfter: null, thresholdTokens: 500000 }) === false)
  check('verify.undefined after', verifyUsageDrop({ tokensBefore: 526314, tokensAfter: undefined, thresholdTokens: 500000 }) === false)
  check('verify.null before', verifyUsageDrop({ tokensBefore: null, tokensAfter: 1000, thresholdTokens: 500000 }) === false)
})

// Issue #4：压缩后用量 stale 的会话 → 本轮 skip，不压、不 failThen、不计失败、不告警、不动 pendingVerify
test('runRound: 压缩后用量 stale → 该会 skip（不压/不计失败/不告警/pendingVerify 不动）', async () => {
  const h = makeHarness({
    usage: (id) => {
      if (id === GUID_HOME) {
        return {
          ok: false, reason: 'stale_after_compaction', stale: true,
          messages: 20, lines: 1018, compactions: 1,
          lastCompaction: { line: 1018, at: '2026-12-23T12:38:35.000Z' },
          lastAssistantUsageLine: 1017, lastCompactionLine: 1018,
        }
      }
      return { ok: true, tokens: 1000, messages: 1, lines: 10, lastCompaction: null }
    },
  })
  // 生产 state 形态：failed:compact + pendingVerify + consecutiveFails 2
  h.seedState({
    version: 1, lastCheckAt: '', consecutiveFails: 2,
    chats: { home: { lastActionAt: LONG_AGO, lastMode: 'compact', lastOutcome: 'failed:compact', tokensBefore: 526314, tokensAfter: 0, usageVerified: false, pendingVerify: true } },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  const home = res.chats.find((c) => c.key === 'home')
  check('stale.decision skip', home.decision === 'skip', home.decision)
  check('stale.reason', home.reason === 'usage_stale_after_compaction', home.reason)
  check('stale.tokens null', home.tokens === null, home.tokens)
  check('stale.outcome noop/skipped', res.outcome === 'noop' || res.outcome === 'skipped', res.outcome)
  check('stale.no send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
  check('stale.no notify', h.notifies.length === 0, h.notifies)
  const st = h.readState()
  check('stale.fails reset', st.consecutiveFails === 0, st.consecutiveFails) // Issue #4-r2：本轮无失败动作 → 旧 streak 清零
  check('stale.pendingVerify kept', st.chats.home.pendingVerify === true)
  check('stale.lastOutcome kept', st.chats.home.lastOutcome === 'failed:compact')
  check('stale.tokensAfter kept', st.chats.home.tokensAfter === 0)
  check('stale.no verify_backfilled', h.readLog().every((l) => l.event !== 'verify_backfilled'))
  check('stale.stale log', h.readLog().some((l) => l.event === 'usage_stale_after_compaction'
    && l.chat === 'home' && l.chatHash && l.lastCompactionLine === 1018 && l.lastAssistantUsageLine === 1017))
  check('stale.log no body', h.readLog().filter((l) => l.event === 'usage_stale_after_compaction').every((l) => !('text' in l) && !('content' in l)))
  check('stale.no failure log', h.readLog().every((l) => l.event !== 'compact_failed' && l.event !== 'compact_failed_ext'))
  check('stale.no failure notify log', h.readLog().every((l) => !(l.event === 'notify_sent' && l.kind === 'failure')))
  check('stale.no circuit', h.readLog().every((l) => l.event !== 'circuit_opened') && fs.existsSync(h.cfg.circuitPath) === false)
  // 再补一条新的 assistant usage 后，tokens 恢复 → 正常阈值判定（35995 < 500000 → ok 不压）
  const h2 = makeHarness({ tokens: { [GUID_INBOX]: 1000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 35995 } })
  h2.seedState({
    version: 1, lastCheckAt: '', consecutiveFails: 2,
    chats: { home: { lastActionAt: LONG_AGO, lastMode: 'compact', lastOutcome: 'failed:compact', tokensBefore: 526314, tokensAfter: 0, usageVerified: false, pendingVerify: true } },
  })
  const res2 = await runRound({ cfg: h2.cfg, io: h2.io, mode: 'once' })
  const home2 = res2.chats.find((c) => c.key === 'home')
  check('recovered.tokens', home2.tokens === 35995, home2.tokens)
  check('recovered.decision ok', home2.decision === 'ok', home2.decision)
  check('recovered.no send', h2.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
  check('recovered.no notify', h2.notifies.length === 0)
})

test('runRound: success 但看不到 compaction 条目 → 告警 + 停手，且不进分支②', async () => {
  const box = {}
  const h = makeHarness({
    usage: usageWithLines(box, false),
    run: unverifiedRun(box, { compactionVisible: false }),
    config: { rotate: { enabled: true, maxCompactFailures: 1, statusPollMs: 1, chatsPollTimeoutMs: 50, hubStartWaitMs: 50 } },
  })
  const hubBefore = fs.readFileSync(h.hubJsonPath, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('obs.outcome fail', res.outcome === 'compact_failed', res.outcome)
  const st = h.readState()
  check('obs.lastOutcome', st.chats.inbox.lastOutcome === 'success_unconfirmed', st.chats.inbox.lastOutcome)
  check('obs.no fail streak', st.consecutiveFails === 0, st.consecutiveFails)
  check('obs.notify high', h.notifies.length === 1 && h.notifies[0].urgency === 'high')
  check('obs.notify reason', h.notifies[0].text.includes('compaction_not_observed'), h.notifies[0].text)
  check('obs.log', h.readLog().some((l) => l.event === 'compact_unconfirmed'))
  // 不进分支②：没有任何 hub.json 备份、没有 terminal create、hub.json 不变
  check('obs.no backup', fs.readdirSync(h.hubDir).every((f) => !f.startsWith('hub.json.bak-')))
  check('obs.hub unchanged', fs.readFileSync(h.hubJsonPath, 'utf8') === hubBefore)
  check('obs.no terminal', h.calls.every((a) => !(a[1] === 'terminal')))
})

test('runRound: 扩展状态 failed → 允许进分支②（开启时）', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: { rotate: { enabled: true, maxCompactFailures: 1, statusPollMs: 1, chatsPollTimeoutMs: 50, hubStartWaitMs: 50 } },
    run: ({ argv, harness }) => {
      if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
        const m = parseMarker(argv[4])
        harness.afterMarker = true
        harness.writeCompactState({ lastRequest: { runId: m.payload.runId, requestedAt: m.payload.requestedAt, outcome: 'failed', tokensBefore: 150000, tokensAfter: 0, usageVerified: false, error: 'session_busy' } })
        return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
      }
      return undefined
    },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('failed.rotate outcome', res.outcome === 'rotate_ok', res.outcome)
  check('failed.log compact_failed_ext', h.readLog().some((l) => l.event === 'compact_failed_ext'))
})

// ================================================================ 分支② 换新会话
function rotateConfig(over = {}) {
  return {
    compact: { timeoutSec: 4, pollIntervalMs: 2000 },
    rotate: { enabled: true, maxCompactFailures: 1, statusPollMs: 1, chatsPollTimeoutMs: 50, hubStartWaitMs: 50, ...over },
  }
}

test('分支② 成功（收信箱）：只改白名单两键 + 备份 + pause 清理 + 通知', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: rotateConfig(),
  })
  const hubBefore = JSON.parse(fs.readFileSync(h.hubJsonPath, 'utf8'))
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })

  check('rot.outcome', res.outcome === 'rotate_ok', res.outcome)
  const hubAfter = JSON.parse(fs.readFileSync(h.hubJsonPath, 'utf8'))
  check('rot.inbox id changed', hubAfter.inbound.dispatch.chatId === GUID_NEW, hubAfter.inbound.dispatch.chatId)
  check('rot.mailbox untouched', hubAfter.gatewayChatId === hubBefore.gatewayChatId)
  check('rot.other keys kept', hubAfter.orcaWorktree === hubBefore.orcaWorktree && hubAfter.orcaTerminalTitle === hubBefore.orcaTerminalTitle)
  check('rot.backup exists', fs.readdirSync(h.hubDir).filter((f) => f.startsWith('hub.json.bak-')).length === 1)
  check('rot.pause cleared', fs.existsSync(h.cfg.rotate.watchdogPausePath) === false && fs.existsSync(h.cfg.rotate.supervisorPausePath) === false)

  const st = h.readState()
  check('rot.state rotated', st.chats.inbox.lastOutcome === 'rotated')
  check('rot.state fails reset', st.consecutiveFails === 0)

  const joined = h.notifies.map((n) => n.text).join('\n')
  check('rot.notify success', joined.includes('换新会话') && joined.includes('旧会话未关闭'), joined)
  check('rot.notify urgency', h.notifies.every((n) => n.urgency === 'normal'))

  const kinds = h.calls.map((a) => `${a[1]}:${a[2]}`)
  check('rot.terminal close', kinds.includes('terminal:close'), kinds)
  check('rot.terminal create', kinds.includes('terminal:create'), kinds)
  check('rot.orchestration send', h.calls.some((a) => a[1] === 'orchestration' && a[2] === 'send'))
  check('rot.action mode', res.actions[0].mode === 'rotate' && res.actions[0].ok === true, res.actions)
})

test('分支② 失败（terminal create 挂）→ hub.json 回滚 + pause 清理 + high 告警', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: rotateConfig(),
    run: ({ argv }) => {
      if (argv[1] === 'terminal' && argv[2] === 'create') {
        return { ok: false, code: 1, stdout: '', stderr: 'nope', error: 'terminal_create_failed' }
      }
      return undefined
    },
  })
  const hubBefore = fs.readFileSync(h.hubJsonPath, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })

  check('rotfail.outcome', res.outcome === 'compact_failed', res.outcome)
  check('rotfail.hub restored', fs.readFileSync(h.hubJsonPath, 'utf8') === hubBefore)
  check('rotfail.pause cleared', fs.existsSync(h.cfg.rotate.watchdogPausePath) === false && fs.existsSync(h.cfg.rotate.supervisorPausePath) === false)
  check('rotfail.state', h.readState().chats.inbox.lastOutcome === 'rotate_failed:hub_start', h.readState().chats.inbox.lastOutcome)
  const fail = h.notifies.find((n) => n.text.includes('换新会话失败'))
  check('rotfail.notify high', !!fail && fail.urgency === 'high', h.notifies)
  check('rotfail.notify rollback', !!fail && fail.text.includes('已回滚'))
  check('rotfail.log', h.readLog().some((l) => l.event === 'rotate_failed' && l.stage === 'hub_start'))
  check('rotfail.log rolled back', h.readLog().some((l) => l.event === 'rotate_rolled_back_hub_json'))
})

test('分支② 发信箱：同步 mailbox-direct env（不改 .mjs）', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 1000, [GUID_MAILBOX]: 160000, [GUID_HOME]: 1000 },
    config: rotateConfig(),
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once', only: 'mailbox' })
  check('rotmb.outcome', res.outcome === 'rotate_ok', res.outcome)
  const hubAfter = JSON.parse(fs.readFileSync(h.hubJsonPath, 'utf8'))
  check('rotmb.gateway changed', hubAfter.gatewayChatId === GUID_NEW)
  check('rotmb.inbox untouched', hubAfter.inbound.dispatch.chatId === GUID_INBOX)
  const envText = fs.readFileSync(h.cfg.rotate.mailboxEnvFile, 'utf8')
  check('rotmb.env written', envText.includes(`MAILBOX_DIRECT_SESSION_ID=${GUID_NEW}`), envText)
  check('rotmb.log', h.readLog().some((l) => l.event === 'rotate_mailbox_env_written'))
  // 绝不往仓库改 mailbox-direct.mjs（测试只检查日志里没有绝对路径）
  check('rotmb.log no abs path', fs.readFileSync(h.logPath, 'utf8').includes(h.hubDir) === false)
})

test('分支② 主聊天：只建新 Home，不动 hub.json / 不重启中台', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 1000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 500000 },
    config: rotateConfig(),
  })
  const hubBefore = fs.readFileSync(h.hubJsonPath, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once', only: 'home' })
  check('rothome.outcome', res.outcome === 'rotate_ok', res.outcome)
  check('rothome.hub unchanged', fs.readFileSync(h.hubJsonPath, 'utf8') === hubBefore)
  check('rothome.no backup', fs.readdirSync(h.hubDir).every((f) => !f.startsWith('hub.json.bak-')))
  check('rothome.no pause files', fs.existsSync(h.cfg.rotate.supervisorPausePath) === false)
  check('rothome.no terminal', h.calls.every((a) => a[1] !== 'terminal'))
  check('rothome.new-chat called', h.calls.some((a) => a[1] === 'bot' && a[2] === 'new-chat'))
  check('rothome.state', h.readState().chats.home.lastOutcome === 'rotated')
})

test('分支② 关闭（默认）：压缩失败只告警停手', async () => {
  const h = makeHarness({
    tokens: { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 },
    config: { compact: { timeoutSec: 4, pollIntervalMs: 2000 } },
  })
  const hubBefore = fs.readFileSync(h.hubJsonPath, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('rotoff.outcome', res.outcome === 'compact_failed', res.outcome)
  check('rotoff.hub unchanged', fs.readFileSync(h.hubJsonPath, 'utf8') === hubBefore)
  check('rotoff.no backup', fs.readdirSync(h.hubDir).every((f) => !f.startsWith('hub.json.bak-')))
  check('rotoff.no terminal', h.calls.every((a) => a[1] !== 'terminal'))
  check('rotoff.alert high', h.notifies.some((n) => n.urgency === 'high'))
})

// ================================================================ 修复轮 1（评审 F1/F2/F6/F8/F9/F21/F25）
const OVER = { [GUID_INBOX]: 150000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 }
const MEM_PREFIX = MEMORY_PROMPT.slice(0, 6)

test('F2: memory 失败（send_failed）只记 lastAttemptAt，不写 lastActionAt（同日仍可重试）', async () => {
  const box = { fail: true }
  const h = makeHarness({
    tokens: { ...OVER },
    config: { memory: { enabled: true, timeoutSec: 1 } },
    run: ({ argv, harness }) => {
      const text = String(argv[4] || '')
      if (argv[1] === 'agent' && argv[2] === 'send' && text.startsWith(MEM_PREFIX)) {
        if (box.fail) return { ok: false, code: 1, stdout: '', stderr: 'boom', error: 'memory_send_failed' }
        fs.appendFileSync(harness.memoryFile, '- 新要点\n', 'utf8')
        return { ok: true, code: 0, stdout: envelope({ requestId: 'r-mem' }), stderr: '' }
      }
      if (argv[1] === 'agent' && argv[2] === 'send' && text.startsWith('PATROL_COMPACT')) {
        const m = parseMarker(text)
        harness.afterMarker = true
        harness.writeCompactState({ lastRequest: { runId: m.payload.runId, requestedAt: m.payload.requestedAt, outcome: 'success', tokensBefore: 150000, tokensAfter: 30000, usageVerified: false, error: '' } })
        harness.tokensFor({ [GUID_INBOX]: 30000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 })
        return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
      }
      return undefined
    },
  })
  const first = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('f2.first failed', first.outcome === 'compact_failed', first.outcome)
  const st1 = h.readState()
  check('f2.no lastActionAt on failure', !st1.chats.inbox.lastActionAt, st1.chats.inbox.lastActionAt)
  check('f2.lastAttemptAt set', typeof st1.chats.inbox.lastAttemptAt === 'string' && st1.chats.inbox.lastAttemptAt.length > 0)
  check('f2.outcome memory', st1.chats.inbox.lastOutcome === 'failed:memory', st1.chats.inbox.lastOutcome)
  check('f2.consecutiveFails 1', st1.consecutiveFails === 1, st1.consecutiveFails)
  check('f2.log no memory_unchanged', !h.readLog().some((l) => l.event === 'memory_unchanged'))

  // 同日第二次：S6 不能挡住（lastActionAt 为空），memory 这次正常 → 压缩成功
  box.fail = false
  const second = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('f2.retry same day works', second.outcome === 'compact_ok', second.outcome)
  check('f2.lastActionAt set on success', !!h.readState().chats.inbox.lastActionAt)
})

// 回归（2026-12-23 线上事故）：模型判定「无新要点」→ MEMORY.md 不变 → memory_unchanged
// 被当成硬失败（failed:memory / consecutiveFails++ / 熔断 / failure 通知）。无变化必须算正常。
test('memory_unchanged（无新要点）不算失败：继续压缩、不熔断、不发失败通知', async () => {
  const h = makeHarness({
    tokens: { ...OVER },
    config: { memory: { enabled: true, timeoutSec: 1 }, limits: { maxConsecutiveFails: 1 } },
    run: ({ argv, harness }) => {
      const text = String(argv[4] || '')
      if (argv[1] === 'agent' && argv[2] === 'send' && text.startsWith(MEM_PREFIX)) {
        // 模型按 prompt 只回 DONE：MEMORY.md 保持不变
        return { ok: true, code: 0, stdout: envelope({ requestId: 'r-mem' }), stderr: '' }
      }
      if (argv[1] === 'agent' && argv[2] === 'send' && text.startsWith('PATROL_COMPACT')) {
        const m = parseMarker(text)
        harness.afterMarker = true
        harness.writeCompactState({ lastRequest: { runId: m.payload.runId, requestedAt: m.payload.requestedAt, outcome: 'success', tokensBefore: 150000, tokensAfter: 30000, usageVerified: false, error: '' } })
        harness.tokensFor({ [GUID_INBOX]: 30000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 })
        return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
      }
      return undefined
    },
  })
  h.seedState({ version: 1, lastCheckAt: '', consecutiveFails: 0, circuitOpen: false, chats: {} })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  const logs = h.readLog()
  check('mu.outcome compact_ok', res.outcome === 'compact_ok', res.outcome)
  check('mu.log memory_unchanged', logs.some((l) => l.event === 'memory_unchanged'))
  check('mu.log memory_unchanged_continue', logs.some((l) => l.event === 'memory_unchanged_continue'))
  check('mu.no compact_failed', !logs.some((l) => l.event === 'compact_failed'))
  check('mu.no circuit_opened', !logs.some((l) => l.event === 'circuit_opened'))
  check('mu.no circuit file', !fs.existsSync(h.cfg.circuitPath))
  check('mu.no failure notify', !h.notifies.some((n) => n.why === NOTIFY_WHY.failure), h.notifies.map((n) => n.why))
  const st = h.readState()
  check('mu.consecutiveFails 0', st.consecutiveFails === 0, st.consecutiveFails)
  check('mu.lastOutcome success', st.chats.inbox.lastOutcome === 'success', st.chats.inbox.lastOutcome)
  check('mu.memory untouched', fs.readFileSync(h.memoryFile, 'utf8') === '- 旧要点一条\n')
  check('mu.backup written', fs.readdirSync(h.hubDir).some((f) => f.startsWith('MEMORY.md.bak-')))
  check('mu.success notify', h.notifies.some((n) => n.why === NOTIFY_WHY.success))
})

test('F9: extension_missing → 不发标记、不写记忆、high 告警；日志不含绝对路径', async () => {
  const missing = path.join(tmpdir('noext'), 'missing-extension.ts')
  const h = makeHarness({ tokens: { ...OVER }, extensionPath: missing })
  const memBefore = fs.readFileSync(h.memoryFile, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('ext.outcome', res.outcome === 'compact_failed', res.outcome)
  check('ext.no agent send', h.calls.every((a) => !(a[1] === 'agent' && a[2] === 'send')))
  check('ext.memory untouched', fs.readFileSync(h.memoryFile, 'utf8') === memBefore)
  check('ext.alert high', h.notifies.some((n) => n.urgency === 'high'))
  const rec = h.readLog().find((l) => l.event === 'compact_extension_missing')
  check('ext.log present', !!rec)
  check('ext.log no abs path', !JSON.stringify(rec).includes(missing))
  check('ext.log basename only', rec.file === 'missing-extension.ts', rec.file)
  check('ext.state', h.readState().chats.inbox.lastOutcome === 'failed:extension')
})

test('F9: 标记投递失败（send_failed）→ 停手 + high 告警', async () => {
  const h = makeHarness({
    tokens: { ...OVER },
    run: ({ argv }) => {
      if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
        return { ok: false, code: 1, stdout: '', stderr: 'boom', error: 'send_failed' }
      }
      return undefined
    },
  })
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('send.outcome', res.outcome === 'compact_failed', res.outcome)
  check('send.state', h.readState().chats.inbox.lastOutcome === 'failed:send', h.readState().chats.inbox.lastOutcome)
  check('send.alert', h.notifies.some((n) => n.urgency === 'high'))
})

test('F25: usageVerified=true 但 jsonl 未回落 → 降级 success_unconfirmed（不进分支②）', async () => {
  const h = makeHarness({
    tokens: { ...OVER }, // 压缩后“用量”没降（假成功）
    config: { rotate: { enabled: true, maxCompactFailures: 1, statusPollMs: 1, chatsPollTimeoutMs: 50, hubStartWaitMs: 50 } },
    run: ({ argv, harness }) => {
      if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
        const m = parseMarker(argv[4])
        harness.afterMarker = true
        harness.writeCompactState({ lastRequest: { runId: m.payload.runId, requestedAt: m.payload.requestedAt, outcome: 'success', tokensBefore: 150000, tokensAfter: 30000, usageVerified: true, error: '' } })
        return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
      }
      return undefined
    },
  })
  const hubBefore = fs.readFileSync(h.hubJsonPath, 'utf8')
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('f25.outcome', res.outcome === 'compact_failed', res.outcome)
  const st = h.readState()
  check('f25.unconfirmed', st.chats.inbox.lastOutcome === 'success_unconfirmed', st.chats.inbox.lastOutcome)
  check('f25.no rotate', fs.readFileSync(h.hubJsonPath, 'utf8') === hubBefore)
  check('f25.no backup', fs.readdirSync(h.hubDir).every((f) => !f.startsWith('hub.json.bak-')))
  check('f25.alert high', h.notifies.some((n) => n.urgency === 'high'))
  check('f25.log verify_mismatch', h.readLog().some((l) => l.event === 'verify_mismatch'))
  check('f25.log reason', h.readLog().some((l) => l.event === 'compact_unconfirmed' && l.reason === 'usage_verified_but_no_drop'))
  check('f25.marked handled today', !!st.chats.inbox.lastActionAt)
  // 同日再跑：S6 挡住（success_unconfirmed 视为已动作过）
  const again = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('f25.same day skip', again.outcome === 'noop', again.outcome)
  check('f25.same day reason', again.chats.find((c) => c.key === 'inbox').reason === 'same_day_processed')
})

test('F6: 两层 pause 写不进去 → 中止 + 告警，不碰中台', async () => {
  const h = makeHarness({
    tokens: { ...OVER },
    config: rotateConfig(),
  })
  const realWrite = h.io.writeFileAtomic
  h.io.writeFileAtomic = (file, text) => (String(file).endsWith('.pause') ? false : realWrite(file, text))
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('pause.outcome', res.outcome === 'compact_failed', res.outcome)
  check('pause.state', h.readState().chats.inbox.lastOutcome === 'rotate_failed:pause', h.readState().chats.inbox.lastOutcome)
  check('pause.no terminal create', h.calls.every((a) => !(a[1] === 'terminal' && a[2] === 'create')))
  check('pause.alert high', h.notifies.some((n) => n.urgency === 'high'))
  check('pause.log', h.readLog().some((l) => l.event === 'rotate_failed' && l.stage === 'pause'))
})

test('F8: state 写入失败 → state_write_failed + 告警 + 非 0 退出码', async () => {
  const h = makeHarness({ tokens: { [GUID_INBOX]: 1000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 } })
  const realWrite = h.io.writeFileAtomic
  h.io.writeFileAtomic = (file, text) => (file === h.cfg.statePath ? false : realWrite(file, text))
  const res = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('swf.outcome', res.outcome === 'state_write_failed', res.outcome)
  check('swf.reason', res.reasons.includes('state_write_failed'))
  check('swf.log', h.readLog().some((l) => l.event === 'state_write_failed'))
  check('swf.alert high', h.notifies.some((n) => n.urgency === 'high'))
  check('swf.exit code', exitCodeFor('once', 'state_write_failed') === 1)
})

test('F21: state 损坏 → 跳过 + 日限一次告警', async () => {
  const h = makeHarness({ tokens: { ...OVER } })
  fs.writeFileSync(h.statePath, '{ this is not json', 'utf8')
  const first = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('corrupt.outcome', first.outcome === 'skipped', first.outcome)
  check('corrupt.reason', first.reasons.includes('state_corrupt'))
  check('corrupt.first alert', h.notifies.length === 1, h.notifies.length)
  check('corrupt.alert high', h.notifies[0].urgency === 'high')
  const second = await runRound({ cfg: h.cfg, io: h.io, mode: 'once' })
  check('corrupt.second skipped', second.outcome === 'skipped')
  check('corrupt.alert once', h.notifies.length === 1, h.notifies.length)
  check('corrupt.throttle log', h.readLog().some((l) => l.event === 'alert_throttled'))
  check('corrupt.state untouched', fs.readFileSync(h.statePath, 'utf8') === '{ this is not json')
})

test('F7: 通知 -Why 按场景区分', async () => {
  const ok = makeHarness({ tokens: { ...OVER }, run: ({ argv, harness }) => {
    if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith('PATROL_COMPACT')) {
      const m = parseMarker(argv[4])
      harness.afterMarker = true
      harness.writeCompactState({ lastRequest: { runId: m.payload.runId, requestedAt: m.payload.requestedAt, outcome: 'success', tokensBefore: 150000, tokensAfter: 30000, usageVerified: false, error: '' } })
      harness.tokensFor({ [GUID_INBOX]: 30000, [GUID_MAILBOX]: 1000, [GUID_HOME]: 1000 })
      return { ok: true, code: 0, stdout: envelope({}), stderr: '' }
    }
    return undefined
  } })
  await runRound({ cfg: ok.cfg, io: ok.io, mode: 'once' })
  check('why.success', ok.notifies[0].why.includes('已压缩'), ok.notifies[0].why)
  check('why.success no rotate wording', !ok.notifies[0].why.includes('换新会话'))

  const bad = makeHarness({ tokens: { ...OVER }, config: { memory: { enabled: true, timeoutSec: 1 } }, run: ({ argv }) => {
    if (argv[1] === 'agent' && argv[2] === 'send' && String(argv[4] || '').startsWith(MEM_PREFIX)) {
      return { ok: false, code: 1, stdout: '', stderr: 'boom', error: 'memory_send_failed' }
    }
    return undefined
  } })
  await runRound({ cfg: bad.cfg, io: bad.io, mode: 'once' })
  check('why.failure', bad.notifies[0].why.includes('失败'), bad.notifies[0].why)
})

test('F9: 成功文案不再声称「保留最近约 N」（以 pi settings 为准）', () => {
  const text = buildSuccessText({ label: '收信箱', tokensBefore: 150000, tokensAfter: 30000, thresholdTokens: 100000, keepRecentTokens: 20000 })
  check('text.no fake keepRecent claim', !text.includes('保留最近约'), text)
  check('text.pi settings', text.includes('pi settings'), text)
})

// ================================================================ CLI（真实进程，零副作用）
function runCli(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ...(env || {}) },
  })
}

function cliFixture() {
  const dir = tmpdir('cli')
  const hubDir = path.join(dir, 'hub')
  fs.mkdirSync(hubDir, { recursive: true })
  fs.writeFileSync(path.join(hubDir, 'hub.json'), JSON.stringify({
    inbound: { dispatch: { botName: '测试总机', chatId: GUID_INBOX } },
    gatewayChatId: GUID_MAILBOX,
  }), 'utf8')
  fs.writeFileSync(path.join(hubDir, 'hub-state.json'), JSON.stringify({
    pid: 1, handle: 'term_x', startedAt: '2026-12-01T00:00:00+08:00', inbound: { mode: 'live', pendingDispatch: 0 },
  }), 'utf8')
  fs.writeFileSync(path.join(hubDir, 'MEMORY.md'), '- x\n', 'utf8')
  const cfgPath = path.join(hubDir, 'session-patrol.json')
  fs.writeFileSync(cfgPath, JSON.stringify({
    hubDir,
    botName: '测试总机',
    memoryFile: path.join(hubDir, 'MEMORY.md'),
    // 故意指向不存在的 orca：所有 orca 调用都会失败 → 数据源不可读 → 跳过
    orcaBin: path.join(dir, 'REPLACE_WITH_ORCA_BIN'),
    compact: { timeoutSec: 2, pollIntervalMs: 1000 },
  }, null, 2), 'utf8')
  return { dir, hubDir, cfgPath }
}

test('CLI: --help 退出 0', () => {
  const r = runCli(['--help'])
  check('cli.help exit', r.status === 0, r.status)
  check('cli.help text', r.stdout.includes('session-patrol.mjs') && r.stdout.includes('--dry-run'))
})

test('CLI: --dry-run 能解析临时 config、退出 0、零写盘', () => {
  const f = cliFixture()
  const r = runCli(['--dry-run', '--config', f.cfgPath])
  check('cli.dry exit', r.status === 0, { status: r.status, stderr: String(r.stderr).slice(0, 300) })
  check('cli.dry prints', r.stdout.includes('dry-run') && r.stdout.includes('outcome'), r.stdout.slice(0, 300))
  check('cli.dry no state', fs.existsSync(path.join(f.hubDir, 'session-patrol-state.json')) === false)
  check('cli.dry no log', fs.existsSync(path.join(f.hubDir, 'session-patrol-log.jsonl')) === false)
  check('cli.dry no lock', fs.existsSync(path.join(f.hubDir, 'session-patrol.lock')) === false)
  check('cli.dry hub untouched', JSON.parse(fs.readFileSync(path.join(f.hubDir, 'hub.json'), 'utf8')).inbound.dispatch.chatId === GUID_INBOX)
})

test('CLI: --check-only 不满足时退出 1（数据源不可读 → 跳过）', () => {
  const f = cliFixture()
  const r = runCli(['--check-only', '--config', f.cfgPath])
  check('cli.check exit1', r.status === 1, { status: r.status, stdout: r.stdout, stderr: String(r.stderr).slice(0, 200) })
  check('cli.check says skip', r.stdout.includes('skip'), r.stdout)
  check('cli.check no state', fs.existsSync(path.join(f.hubDir, 'session-patrol-state.json')) === false)
})

test('CLI: 未知参数只提示不崩', () => {
  const f = cliFixture()
  const r = runCli(['--dry-run', '--config', f.cfgPath, '--bogus'])
  check('cli.unknown arg exit 0', r.status === 0, r.status)
  check('cli.unknown arg warned', String(r.stderr).includes('--bogus'), r.stderr)
})

// ================================================================ 修复轮 2：CLI 参数校验（真实进程 + fake 数据源）
test('parseArgs: --only / --threshold 非法值都是参数错误（不再静默忽略）', () => {
  const bad = [
    [['--only', 'inbx'], '--only'],
    [['--only', 'inboxx'], '--only'],
    [['--only', 'inbox,home'], '--only'],
    [['--threshold', 'abc'], '--threshold'],
    [['--threshold', '10万'], '--threshold'],
    [['--threshold', '0'], '--threshold'],
    [['--threshold', '-5'], '--threshold'],
    [['--threshold', ''], '--threshold'],
    [['--threshold', 'NaN'], '--threshold'],
    [['--threshold', '1.5'], '--threshold'],
  ]
  for (const [argv, needle] of bad) {
    const a = parseArgs(argv)
    check(`args.bad ${argv.join(' ')}`, a.errors.some((e) => e.includes(needle)), a.errors)
    check(`args.bad ${argv.join(' ')} not applied`, a.only === '' && a.threshold === 0, a)
  }
  const missing = parseArgs(['--only'])
  check('args.missing value', missing.errors.length === 1 && missing.errors[0].includes('--only'), missing.errors)
  check('args.missing threshold', parseArgs(['--threshold']).errors.length === 1)

  const okOnly = parseArgs(['--only', 'Inbox'])
  check('args.only case-insensitive', okOnly.only === 'inbox' && okOnly.errors.length === 0, okOnly)
  check('args.only mailbox', parseArgs(['--only', 'mailbox']).only === 'mailbox')
  check('args.only home', parseArgs(['--only', 'HOME']).only === 'home')
  const okThr = parseArgs(['--threshold', '150000'])
  check('args.threshold ok', okThr.threshold === 150000 && okThr.errors.length === 0)
  // 等号写法：合法值照常、非法值同样报错（不能静默退回“三个会话全做”）
  check('args.eq only ok', parseArgs(['--only=inbox']).only === 'inbox')
  check('args.eq only bad', parseArgs(['--only=inbx']).errors.length === 1)
  check('args.eq threshold ok', parseArgs(['--threshold=1']).threshold === 1)
  check('args.eq threshold bad', parseArgs(['--threshold=abc']).errors.length === 1)
  check('args.eq empty', parseArgs(['--only=']).errors.length === 1)
  check('args.eq config', parseArgs(['--config=/tmp/x.json']).configPath === '/tmp/x.json')
  check('args.ok report no errors', parseArgs(['--once', '--only', 'inbox', '--threshold', '1']).errors.length === 0)
})

// fake orca：一个 .mjs 包装器（io.run 支持 .mjs/.js 包装器），把每次调用记进 calls.jsonl。
const FAKE_ORCA_SRC = `import fs from 'node:fs'
import path from 'node:path'
const DIR = process.env.FAKE_ORCA_DIR
const argv = process.argv.slice(2)
function record(extra) {
  try { fs.appendFileSync(path.join(DIR, 'calls.jsonl'), JSON.stringify(Object.assign({ argv }, extra)) + '\\n') } catch {}
}
function out(result) {
  process.stdout.write(JSON.stringify({ id: 'fake', ok: true, result }) + '\\n')
  process.exit(0)
}
const chats = JSON.parse(process.env.FAKE_ORCA_CHATS || '[]')
const sessions = JSON.parse(process.env.FAKE_ORCA_SESSIONS || '{}')
if (argv[0] === 'bot' && argv[1] === 'chats') { record({ op: 'bot chats' }); out({ bot: 'fake', chats }) }
if (argv[0] === 'bot' && argv[1] === 'item') { record({ op: 'bot item' }); out({ items: [] }) }
if (argv[0] === 'agent' && argv[1] === 'list') { record({ op: 'agent list' }); out({ agents: [] }) }
if (argv[0] === 'orchestration' && argv[1] === 'worker-list') { record({ op: 'worker list' }); out({ workers: [] }) }
if (argv[0] === 'agent' && argv[1] === 'wait') { record({ op: 'agent wait' }); out({ state: 'done' }) }
if (argv[0] === 'agent' && argv[1] === 'send') {
  const id = String(argv[2] || '')
  const text = String(argv[3] || '')
  if (text.indexOf('PATROL_COMPACT') === 0) {
    record({ kind: 'agent_send', chatId: id, marker: 'compact' })
    const payload = JSON.parse(text.slice(text.indexOf('{')))
    const st = { lastRequest: { runId: payload.runId, requestedAt: payload.requestedAt, outcome: 'success', tokensBefore: 50000, tokensAfter: 10000, usageVerified: true, error: '' } }
    fs.writeFileSync(path.join(process.env.FAKE_ORCA_HUB, 'session-compact-state.json'), JSON.stringify(st, null, 2) + '\\n')
    const file = sessions[id]
    if (file) {
      fs.appendFileSync(file, JSON.stringify({ type: 'compaction' }) + '\\n')
      fs.appendFileSync(file, JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: 10000 } } }) + '\\n')
    }
    out({ requestId: 'fake-compact' })
  }
  if (text.indexOf('【系统维护') === 0) {
    record({ kind: 'agent_send', chatId: id, marker: 'memory' })
    try { fs.appendFileSync(process.env.FAKE_ORCA_MEMORY, '- 巡检前记的一条要点\\n') } catch {}
    out({ requestId: 'fake-memory' })
  }
  record({ kind: 'agent_send', chatId: id, marker: 'other' })
  out({})
}
record({ op: 'unhandled' })
process.stdout.write(JSON.stringify({ id: 'fake', ok: true, result: {} }) + '\\n')
`

// 一个完整的假世界：hub.json / hub-state.json / MEMORY.md / fake Orca DB + session jsonl / fake orca
function cliWorld({ thresholdTokens = 200000, chatsConfig, usageByKey } = {}) {
  const dir = tmpdir('cli-world')
  const hub = path.join(dir, 'hub')
  const sessionsDir = path.join(dir, 'sessions')
  fs.mkdirSync(hub, { recursive: true })
  fs.mkdirSync(sessionsDir, { recursive: true })

  const ids = { inbox: GUID_INBOX, mailbox: GUID_MAILBOX, home: GUID_HOME }
  const sessions = {}
  for (const [key, id] of Object.entries(ids)) {
    const file = path.join(sessionsDir, `s-${key}.jsonl`)
    const usage = usageByKey && usageByKey[key] !== undefined ? usageByKey[key] : 50000
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'message', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { totalTokens: usage } } }),
    ].join('\n') + '\n', 'utf8')
    sessions[id] = file
  }

  const dbPath = path.join(dir, 'agent-session-domain.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT)')
  const ins = db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
  for (const [key, id] of Object.entries(ids)) {
    ins.run(id, JSON.stringify({
      sessionId: id,
      conversationName: key,
      providerHandleChain: [{ handle: { agent: 'pi', transport: 'jsonl-rpc', nativeId: sessions[id] } }],
    }))
  }
  db.close()

  fs.writeFileSync(path.join(hub, 'hub.json'), JSON.stringify({
    inbound: { dispatch: { botName: '测试总机', chatId: ids.inbox, timeoutMs: 30000 } },
    gatewayChatId: ids.mailbox,
    orcaWorktree: 'path:REPLACE_WITH_WORKTREE',
    orcaTerminalTitle: '测试中台',
    maxBodyChars: 20000,
  }, null, 2) + '\n', 'utf8')
  fs.writeFileSync(path.join(hub, 'hub-state.json'), JSON.stringify({
    pid: 111, handle: 'term_patroltest', startedAt: '2026-12-01T00:00:00+08:00',
    inbound: { mode: 'live', pendingDispatch: 0, consecutiveFailures: 0 },
  }, null, 2) + '\n', 'utf8')

  const memory = path.join(hub, 'MEMORY.md')
  fs.writeFileSync(memory, '- 旧要点一条\n', 'utf8')
  const extPath = path.join(hub, 'session-compact.ts')
  fs.writeFileSync(extPath, '// fake extension (tests)\n', 'utf8')
  const shim = path.join(dir, 'fake-orca.mjs')
  fs.writeFileSync(shim, FAKE_ORCA_SRC, 'utf8')

  const cfgPath = path.join(hub, 'session-patrol.json')
  fs.writeFileSync(cfgPath, JSON.stringify({
    hubDir: hub,
    botName: '测试总机',
    memoryFile: memory,
    orcaBin: shim,
    orcaDbPath: dbPath,
    thresholdTokens,
    ...(chatsConfig ? { chats: chatsConfig } : {}),
    compact: { timeoutSec: 5, pollIntervalMs: 1000, extensionPath: extPath },
    memory: { enabled: true, timeoutSec: 5 },
  }, null, 2) + '\n', 'utf8')

  const chats = [
    { id: ids.inbox, title: '收信箱', home: false, closed: false, lastActivityAt: 1 },
    { id: ids.mailbox, title: '发信箱', home: false, closed: false, lastActivityAt: 2 },
    { id: ids.home, title: 'Home', home: true, closed: false, lastActivityAt: 3 },
  ]
  const env = {
    FAKE_ORCA_DIR: dir,
    FAKE_ORCA_HUB: hub,
    FAKE_ORCA_MEMORY: memory,
    FAKE_ORCA_SESSIONS: JSON.stringify(sessions),
    FAKE_ORCA_CHATS: JSON.stringify(chats),
  }
  const calls = () => {
    try {
      return fs.readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
    } catch { return [] }
  }
  return {
    dir, hub, cfgPath, memory, env, calls, ids,
    statePath: path.join(hub, 'session-patrol-state.json'),
    logPath: path.join(hub, 'session-patrol-log.jsonl'),
    lockPath: path.join(hub, 'session-patrol.lock'),
  }
}

function readLogs(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
  } catch { return [] }
}

test('CLI: 未超阈值 → 什么都不做（真实进程 + fake 数据源）', () => {
  const w = cliWorld({ thresholdTokens: 200000 }) // fake usage = 50000 < 阈值
  const r = runCli(['--once', '--config', w.cfgPath], w.env)
  check('under.exit 0', r.status === 0, { status: r.status, stderr: String(r.stderr).slice(0, 200) })
  check('under.stdout only noop', String(r.stdout).trim() === 'noop', r.stdout)
  check('under.no agent send', w.calls().every((c) => c.kind !== 'agent_send'), w.calls())
  check('under.orca read-only queries happened', w.calls().some((c) => c.op === 'bot chats'), w.calls())

  const st = JSON.parse(fs.readFileSync(w.statePath, 'utf8'))
  check('under.lastCheckAt advanced', typeof st.lastCheckAt === 'string' && st.lastCheckAt.length > 0)
  check('under.no lastActionAt', Object.values(st.chats || {}).every((c) => !c.lastActionAt), st.chats)
  check('under.no fails', st.consecutiveFails === 0)
  const logs = readLogs(w.logPath)
  for (const ev of ['compact_request', 'compact_success', 'memory_flushed', 'notify_sent', 'rotate_success', 'compact_failed']) {
    check(`under.no action log ${ev}`, !logs.some((l) => l.event === ev), logs.map((l) => l.event))
  }
  check('under.round_noop logged', logs.some((l) => l.event === 'round_noop'))
  check('under.memory untouched', fs.readFileSync(w.memory, 'utf8') === '- 旧要点一条\n')
  check('under.lock released', fs.existsSync(w.lockPath) === false)
})

test('CLI: 分会话阈值（收 10 万 / 发 30 万 / 主 50 万）与 --threshold 覆盖', () => {
  const chats = {
    inbox: { thresholdTokens: 100000 },
    mailbox: { thresholdTokens: 300000 },
    home: { thresholdTokens: 500000 },
  }
  const w = cliWorld({ thresholdTokens: 100000, chatsConfig: chats, usageByKey: { inbox: 150000, mailbox: 250000, home: 450000 } })
  const r = runCli(['--dry-run', '--config', w.cfgPath], w.env)
  check('perchat.cli exit 0', r.status === 0, { status: r.status, stderr: String(r.stderr).slice(0, 200) })
  const out = String(r.stdout)
  check('perchat.cli inbox', /dry-run inbox .*threshold=100000 decision=compact/.test(out), out)
  check('perchat.cli mailbox', /dry-run mailbox .*threshold=300000 decision=ok/.test(out), out)
  check('perchat.cli home', /dry-run home .*threshold=500000 decision=ok/.test(out), out)

  const w2 = cliWorld({ thresholdTokens: 100000, chatsConfig: chats, usageByKey: { inbox: 100000, mailbox: 300001, home: 500001 } })
  const r2 = runCli(['--dry-run', '--config', w2.cfgPath], w2.env)
  const out2 = String(r2.stdout)
  check('perchat.cli2 exit 0', r2.status === 0, { status: r2.status, stderr: String(r2.stderr).slice(0, 200) })
  check('perchat.cli2 inbox', /dry-run inbox .*threshold=100000 decision=ok/.test(out2), out2)
  check('perchat.cli2 mailbox', /dry-run mailbox .*threshold=300000 decision=compact/.test(out2), out2)
  check('perchat.cli2 home', /dry-run home .*threshold=500000 decision=compact/.test(out2), out2)

  const r3 = runCli(['--dry-run', '--config', w2.cfgPath, '--threshold', '600000'], w2.env)
  const out3 = String(r3.stdout)
  check('perchat.cli override', r3.status === 0
    && /dry-run inbox .*threshold=600000 decision=ok/.test(out3)
    && /dry-run mailbox .*threshold=600000 decision=ok/.test(out3)
    && /dry-run home .*threshold=600000 decision=ok/.test(out3), out3)
})

test('CLI: --only inbox 只作用于收信箱（含 --dry-run 合法值退出 0）', () => {
  const w = cliWorld({ thresholdTokens: 1 }) // fake usage 50000 > 1 → 三个都超阈值
  const dry = runCli(['--dry-run', '--only', 'inbox', '--threshold', '1', '--config', w.cfgPath], w.env)
  check('only.inbox dry exit 0', dry.status === 0, dry.status)
  check('only.inbox dry prints inbox', String(dry.stdout).includes('dry-run inbox'), dry.stdout)
  check('only.inbox dry excludes others', !String(dry.stdout).includes('dry-run mailbox') && !String(dry.stdout).includes('dry-run home'), dry.stdout)
  check('only.inbox dry no writes', fs.existsSync(w.statePath) === false && fs.existsSync(w.logPath) === false)

  const r = runCli(['--once', '--only', 'inbox', '--threshold', '1', '--config', w.cfgPath], w.env)
  check('only.inbox exit 0', r.status === 0, { status: r.status, stdout: String(r.stdout).slice(0, 200) })
  const sends = w.calls().filter((c) => c.kind === 'agent_send')
  check('only.inbox sent something', sends.length > 0, sends)
  check('only.inbox all inbox', sends.every((x) => x.chatId === w.ids.inbox), sends)
  check('only.inbox never mailbox/home', !sends.some((x) => x.chatId === w.ids.mailbox || x.chatId === w.ids.home), sends)
  const st = JSON.parse(fs.readFileSync(w.statePath, 'utf8'))
  check('only.inbox only inbox state', Object.keys(st.chats || {}).join(',') === 'inbox', st.chats)
  check('only.inbox lastActionAt set', !!st.chats.inbox.lastActionAt)
})

test('CLI: --only home 只作用于主聊天（大小写不敏感）', () => {
  const w = cliWorld({ thresholdTokens: 1 })
  const r = runCli(['--once', '--only', 'Home', '--threshold', '1', '--config', w.cfgPath], w.env)
  check('only.home exit 0', r.status === 0, { status: r.status, stdout: String(r.stdout).slice(0, 200) })
  const sends = w.calls().filter((c) => c.kind === 'agent_send')
  check('only.home sent something', sends.length > 0, sends)
  check('only.home only home', sends.every((x) => x.chatId === w.ids.home), sends)
  const st = JSON.parse(fs.readFileSync(w.statePath, 'utf8'))
  check('only.home only home state', Object.keys(st.chats || {}).join(',') === 'home', st.chats)
})

test('CLI: 非法 --only / --threshold → 退出 2、零动作、零写盘', () => {
  const cases = [
    ['--dry-run', '--only', 'inbx'],
    ['--dry-run', '--only', 'inbox,home'],
    ['--dry-run', '--threshold', 'abc'],
    ['--dry-run', '--threshold', '10万'],
    ['--dry-run', '--threshold', '0'],
    ['--dry-run', '--threshold', '-5'],
    ['--once', '--only', 'inbx'],
    ['--dry-run', '--only=inbx'],
    ['--dry-run', '--threshold=abc'],
  ]
  for (const argv of cases) {
    const w = cliWorld({ thresholdTokens: 1 })
    const r = runCli([...argv, '--config', w.cfgPath], w.env)
    const tag = argv.join(' ')
    check(`bad(${tag}) exit 2`, r.status === 2, { status: r.status, stderr: String(r.stderr).slice(0, 160) })
    check(`bad(${tag}) stderr mentions arg`, String(r.stderr).includes('--only') || String(r.stderr).includes('--threshold'), r.stderr)
    check(`bad(${tag}) hints --help`, String(r.stderr).includes('--help'), r.stderr)
    check(`bad(${tag}) no state`, fs.existsSync(w.statePath) === false)
    check(`bad(${tag}) no log`, fs.existsSync(w.logPath) === false)
    check(`bad(${tag}) no lock`, fs.existsSync(w.lockPath) === false)
    check(`bad(${tag}) no orca call`, w.calls().length === 0, w.calls())
    check(`bad(${tag}) memory untouched`, fs.readFileSync(w.memory, 'utf8') === '- 旧要点一条\n')
  }
  // 缺值：--config 放前面，--only / --threshold 后面没有值
  const w1 = cliWorld({ thresholdTokens: 1 })
  const r1 = runCli(['--config', w1.cfgPath, '--only'], w1.env)
  check('bad(missing --only value) exit 2', r1.status === 2, r1.status)
  check('bad(missing --only value) no writes', !fs.existsSync(w1.statePath) && !fs.existsSync(w1.logPath))
  const w2 = cliWorld({ thresholdTokens: 1 })
  const r2 = runCli(['--config', w2.cfgPath, '--threshold'], w2.env)
  check('bad(missing --threshold value) exit 2', r2.status === 2, r2.status)
  check('bad(missing --threshold value) no writes', !fs.existsSync(w2.statePath) && !fs.existsSync(w2.logPath))
})

// ================================================================ 跑
;(async () => {
  for (const t of asyncTests) {
    const before = failures.length
    try {
      await t.fn()
    } catch (e) {
      failures.push(`${t.name} :: threw ${e && e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : e}`)
    }
    if (failures.length > before) {
      process.stdout.write(`FAIL ${t.name}\n  - ${failures.slice(before).join('\n  - ')}\n`)
    } else {
      process.stdout.write(`ok   ${t.name}\n`)
    }
  }
  for (const d of dirs) cleanupDir(d)
  process.stdout.write(`\n${asyncTests.length} groups, ${passed} assertions passed, ${failures.length} failed\n`)
  if (failures.length) {
    process.stdout.write(`\nFAILURES:\n- ${failures.join('\n- ')}\n`)
    process.exitCode = 1
  }
})()
