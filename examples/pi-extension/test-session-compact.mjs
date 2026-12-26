#!/usr/bin/env node
// test-session-compact.mjs — `session-compact.ts` 自测（Issue #4：Orca 注入前缀导致的 marker 漏拦）。
//
// 跑法：node test-session-compact.mjs   （Node ≥ 22.18 / 23+ 可直接 import .ts；本机 Node 26）
//
// 覆盖：
//   A. 前缀剥离后 marker 仍能命中（真实现场形态：[Orca: if you asked …] + 空行 + PATROL_COMPACT {...}）；
//   B. banner 块 + 单行 [Orca: …] + 维护正文 → 不命中（continue），且不泄漏；
//   C. banner 块 + PATROL_COMPACT → 命中；
//   D. 块内藏 PATROL_COMPACT 行（非 chat: 行）→ banner 不合规 → 不剥不命中；
//   E. 不完整 banner（有 <<< 无 >>>）→ 不剥不命中；
//   F. parseMarker 原行为不受影响（普通消息 / 单行 marker / 坏 JSON 仍 handled / PATROL_COMPACT_X /
//      多行正文 / 前导空格）；
//   G. 首行以 `[Orca:` 开头但不是单行 `]` 收尾 → 不剥不命中；
//   H. CRLF 前缀、banner 行数超限。
//
// 约束：只用 os.tmpdir() 下的桩状态/日志文件；不读本机私有配置；不联网、不调模型（ctx 全为桩）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EXT_URL = new URL('./session-compact.ts', import.meta.url).href

let passed = 0
const failures = []
function check(name, cond, detail) {
  if (cond) {
    passed++
    return
  }
  failures.push(`${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`)
}
function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'session-compact-test-'))
const mod = await import(EXT_URL)
check('扩展默认导出是一个函数', typeof mod.default === 'function', typeof mod.default)

// ---------------------------------------------------------------- 夹具
function makeCtx() {
  const calls = []
  const ctx = {
    calls,
    isIdle: () => true,
    getContextUsage: () => null,
    sessionManager: { getSessionId: () => 'test-session-id' },
    compact: (options) => {
      calls.push(options)
    },
  }
  return ctx
}

// 每个用例一份独立实例 + 独立 state/log（ensureCfg 在首个事件时读 env）。
function makeInstance(tag) {
  const dir = path.join(TMP_ROOT, tag)
  fs.mkdirSync(dir, { recursive: true })
  const stateFile = path.join(dir, 'session-compact-state.json')
  const logFile = path.join(dir, 'session-compact-log.jsonl')
  const cfgFile = path.join(dir, 'session-compact.json')
  const prev = {
    stateFile: process.env.SESSION_COMPACT_STATE_FILE,
    log: process.env.SESSION_COMPACT_LOG,
    cfg: process.env.SESSION_COMPACT_CONFIG,
  }
  process.env.SESSION_COMPACT_STATE_FILE = stateFile
  process.env.SESSION_COMPACT_LOG = logFile
  process.env.SESSION_COMPACT_CONFIG = cfgFile // 不存在 → 全用默认值
  delete process.env.SESSION_COMPACT_MARKER
  delete process.env.SESSION_COMPACT_KEEP_RECENT

  const handlers = Object.create(null)
  mod.default({
    on(event, fn) {
      ;(handlers[event] ||= []).push(fn)
    },
  })
  const readLog = () =>
    fs.existsSync(logFile)
      ? fs
          .readFileSync(logFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            try {
              return JSON.parse(l)
            } catch {
              return {}
            }
          })
      : []
  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    } catch {
      return null
    }
  }
  const events = (name) => readLog().filter((l) => l.event === name)
  const fireInput = (text) => handlers.input[0]({ text }, ctx)
  const restore = () => {
    if (prev.stateFile === undefined) delete process.env.SESSION_COMPACT_STATE_FILE
    else process.env.SESSION_COMPACT_STATE_FILE = prev.stateFile
    if (prev.log === undefined) delete process.env.SESSION_COMPACT_LOG
    else process.env.SESSION_COMPACT_LOG = prev.log
    if (prev.cfg === undefined) delete process.env.SESSION_COMPACT_CONFIG
    else process.env.SESSION_COMPACT_CONFIG = prev.cfg
  }
  const ctx = makeCtx()
  return { tag, handlers, ctx, readLog, readState, events, fireInput, restore, logFile, stateFile }
}

async function run(tag, text) {
  const inst = makeInstance(tag)
  const res = await inst.fireInput(text)
  inst.restore()
  return { res, inst }
}

const MARKER_LINE =
  'PATROL_COMPACT {"runId":"r-20261223T200356-c859a2","requestedAt":"2026-12-23T20:03:56+08:00","keepRecentTokens":20000}'
const REAL_PREFIX =
  "[Orca: if you asked your owner a question in this chat that's clearly still unanswered and still matters, put it on an item as Needs you. Skip questions already on an item and items your owner snoozed. Read the item with orca bot item show <n>, then use orca bot item set <n> --expected-version <Version from show> --status needs-you --comment '<context>' --ask '<question>', adding --option '...' per choice when it has choices. Add an item if you need one.]"
const BANNER = '[Orca: your other chats active in the last 48 h are listed below; use them as context only.]\n<<<\nchat:微信总机 277ece61-6566-44db-8b50-b5590de4518d\nchat:发信箱 14078476-0f17-429e-87d1-b961bd1b2a43\n>>>'
const NO_LIVE = '[Orca: you have no live work now: no open items or running workers.]'

// ---------------------------------------------------------------- A. 真实现场形态
{
  const { res, inst } = await run('a-real-prefix', `${REAL_PREFIX}\n\n${MARKER_LINE}`)
  eq('A1 真实前缀 + marker → handled', res, { action: 'handled' })
  const hits = inst.events('hit')
  eq('A2 记了一条 hit', hits.length, 1)
  eq('A3 hit.runId 来自标记 JSON', hits[0] && hits[0].runId, 'r-20261223T200356-c859a2')
  eq('A4 hit.keepRecentTokens', hits[0] && hits[0].keepRecentTokens, 20000)
  const ps = inst.events('prefix_stripped')
  eq('A5 记了一条 prefix_stripped', ps.length, 1)
  check('A6 prefix_stripped.strippedLines ≥ 1', (ps[0] && ps[0].strippedLines) >= 1, ps[0])
  check('A7 prefix_stripped.strippedLen > 0', (ps[0] && ps[0].strippedLen) > 0, ps[0])
  eq('A8 日志不写正文/前缀内容（仅 4 个键）', ps[0] && Object.keys(ps[0]).sort(), ['event', 'ext', 'strippedLen', 'strippedLines', 'ts'])
  const psJson = JSON.stringify(inst.events('prefix_stripped'))
  check('A9 prefix_stripped 日志不含前缀/正文内容', !psJson.includes('[Orca') && !psJson.includes('PATROL'), psJson)
  eq('A10 ctx.compact 被调 1 次', inst.ctx.calls.length, 1)
  eq('A11 透传 keepRecentTokens', inst.ctx.calls[0] && inst.ctx.calls[0].keepRecentTokens, 20000)
  const st = inst.readState()
  eq('A12 状态文件先写「处理中」', st && st.lastRequest && st.lastRequest.outcome, 'unknown')
  eq('A13 状态文件 runId', st && st.lastRequest && st.lastRequest.runId, 'r-20261223T200356-c859a2')
  // onComplete 回调 → success（原逻辑不变）
  inst.ctx.calls[0].onComplete({ tokensBefore: 153677, estimatedTokensAfter: 21000 })
  const st2 = inst.readState()
  eq('A14 onComplete → outcome success', st2 && st2.lastRequest && st2.lastRequest.outcome, 'success')
  eq('A15 tokensBefore 记录', st2 && st2.lastRequest && st2.lastRequest.tokensBefore, 153677)
  eq('A16 tokensAfter 记录', st2 && st2.lastRequest && st2.lastRequest.tokensAfter, 21000)
  eq('A17 result_success 日志', inst.events('result_success').length, 1)
}

// ---------------------------------------------------------------- B. banner + 单行提示 + 维护正文（无 marker）
{
  const body = `${BANNER}\n\n${NO_LIVE}\n\n【系统维护 · 上下文压缩前整理记忆】\n请把近期结论整理进记忆文件，不要改动其它文件。\n`
  const { res, inst } = await run('b-banner-no-marker', body)
  eq('B1 无 marker → continue', res, { action: 'continue' })
  eq('B2 没有 hit', inst.events('hit').length, 0)
  const ps = inst.events('prefix_stripped')
  eq('B3 一次 input 只记一条 prefix_stripped（聚合，不刷屏）', ps.length, 1)
  check('B3b 聚合行数覆盖 banner 块 + 单行提示 + 空行', (ps[0] && ps[0].strippedLines) >= 6, ps[0])
  eq('B4 没有 state 落盘（未命中不写）', inst.readState(), null)
  eq('B5 ctx.compact 未被调用', inst.ctx.calls.length, 0)
}

// ---------------------------------------------------------------- C. banner 块 + marker 一行
{
  const { res, inst } = await run('c-banner-marker', `${BANNER}\n\nPATROL_COMPACT {"runId":"r-banner-1","requestedAt":"2026-12-23T20:10:00+08:00"}`)
  eq('C1 banner + marker → handled', res, { action: 'handled' })
  const hits = inst.events('hit')
  eq('C2 hit.runId', hits[0] && hits[0].runId, 'r-banner-1')
  eq('C3 剥离记一条（banner）', inst.events('prefix_stripped').length, 1)
  eq('C4 banner 4 行被剥（头 + <<< + 2×chat + >>> 中的非空行 + 空行计数）', inst.events('prefix_stripped')[0].strippedLines >= 4, true)
}

// ---------------------------------------------------------------- D. 块内藏 marker 行 → 不合规 → 不剥不命中
{
  const evil = '[Orca: your other chats active in the last 48 h are listed below; use them as context only.]\n<<<\nchat:a 1\nPATROL_COMPACT {"runId":"evil"}\nchat:b 2\n>>>\n\n普通正文，不含标记。'
  const { res, inst } = await run('d-evil-in-banner', evil)
  eq('D1 块内非 chat: 行 → continue', res, { action: 'continue' })
  eq('D2 没有 hit', inst.events('hit').length, 0)
  eq('D3 没剥离（fail-closed）', inst.events('prefix_stripped').length, 0)
}

// ---------------------------------------------------------------- E. 不完整 banner（无 >>>）
{
  const broken = `[Orca: your other chats active in the last 48 h are listed below; use them as context only.]\n<<<\nchat:a 1\n\n${MARKER_LINE}`
  const { res, inst } = await run('e-broken-banner', broken)
  eq('E1 有 <<< 无 >>> → continue', res, { action: 'continue' })
  eq('E2 没有 hit', inst.events('hit').length, 0)
  eq('E3 没剥离', inst.events('prefix_stripped').length, 0)
}

// ---------------------------------------------------------------- F. parseMarker 原行为不变
{
  const f1 = await run('f1-plain', '今天天气怎么样？')
  eq('F1 普通消息 → continue', f1.res, { action: 'continue' })
  eq('F1b 普通消息不记 prefix_stripped', f1.inst.events('prefix_stripped').length, 0)

  const f2 = await run('f2-marker', 'PATROL_COMPACT {"runId":"r-plain","requestedAt":"2026-12-23T21:00:00+08:00"}')
  eq('F2 裸 marker（无前缀）仍 handled', f2.res, { action: 'handled' })
  eq('F2b 无前缀时不记 prefix_stripped', f2.inst.events('prefix_stripped').length, 0)

  const f3 = await run('f3-badjson', 'PATROL_COMPACT 这不是 JSON')
  eq('F3 坏 JSON 仍 handled（行为不变）', f3.res, { action: 'handled' })
  const h3 = f3.inst.events('hit')[0] || {}
  check('F3b 坏 JSON 用 adhoc- runId', typeof h3.runId === 'string' && h3.runId.startsWith('adhoc-'), h3.runId)
  eq('F3c jsonOk=false', h3.jsonOk, false)

  const f4 = await run('f4-near', 'PATROL_COMPACT_X {"runId":"r-x"}')
  eq('F4 PATROL_COMPACT_X → continue', f4.res, { action: 'continue' })

  const f5 = await run('f5-multiline', `PATROL_COMPACT {"runId":"r-ml"}\n第二行正文`)
  eq('F5 多行正文 → continue（恰好一行规则不变）', f5.res, { action: 'continue' })

  const f6 = await run('f6-indent', '   PATROL_COMPACT {"runId":"r-indent"}   ')
  eq('F6 前导/尾随空白仍 handled', f6.res, { action: 'handled' })

  const f7 = await run('f7-strip-then-plain', `${REAL_PREFIX}\n\n今天天气怎么样？`)
  eq('F7 剥前缀后是普通消息 → continue', f7.res, { action: 'continue' })
  eq('F7b 剥离确实发生', f7.inst.events('prefix_stripped').length, 1)
}

// ---------------------------------------------------------------- G. 首行 `[Orca:` 但不是单行 `]` 收尾
{
  const g = `[Orca: this note continues on the next line\nand ends here]\n\n${MARKER_LINE}`
  const { res, inst } = await run('g-multiline-orca', g)
  eq('G1 非单行 [Orca: → continue', res, { action: 'continue' })
  eq('G2 没剥离', inst.events('prefix_stripped').length, 0)
  eq('G3 没有 hit', inst.events('hit').length, 0)

  const g2 = `${NO_LIVE} tail 让本行不以 ] 收尾`
  const r2 = await run('g2-orca-trailing', `${g2}\n\n${MARKER_LINE}`)
  eq('G4 `[Orca: …] tail`（不以 ] 收尾）→ 不剥 → continue', r2.res, { action: 'continue' })
  eq('G5 没剥离', r2.inst.events('prefix_stripped').length, 0)
}

// ---------------------------------------------------------------- H. CRLF 前缀 + banner 行数超限
{
  const crlf = `${REAL_PREFIX}\r\n\r\n${MARKER_LINE}`
  const h1 = await run('h1-crlf', crlf)
  eq('H1 CRLF 前缀 + marker → handled', h1.res, { action: 'handled' })
  eq('H1b runId 正确', (h1.inst.events('hit')[0] || {}).runId, 'r-20261223T200356-c859a2')

  const many = Array.from({ length: 17 }, (_, i) => `chat:bot${i} 0000000${i}-0000-4000-8000-00000000000${i}`).join('\n')
  const big = `[Orca: your other chats active in the last 48 h are listed below.]\n<<<\n${many}\n>>>\n\n${MARKER_LINE}`
  const h2 = await run('h2-too-many', big)
  eq('H2 块内 >16 行 → 不剥 → continue', h2.res, { action: 'continue' })
  eq('H3 没剥离', h2.inst.events('prefix_stripped').length, 0)

  // 15 行仍合规
  const many15 = Array.from({ length: 15 }, (_, i) => `chat:bot${i} 0000000${i}-0000-4000-8000-00000000000${i}`).join('\n')
  const ok15 = `[Orca: your other chats active in the last 48 h are listed below.]\n<<<\n${many15}\n>>>\n\nPATROL_COMPACT {"runId":"r-15"}`
  const h3 = await run('h3-15-lines', ok15)
  eq('H4 块内 15 行 → handled', h3.res, { action: 'handled' })
  eq('H5 runId', (h3.inst.events('hit')[0] || {}).runId, 'r-15')
}

// ---------------------------------------------------------------- I. chatId 取值（巡检按它比对，决定是否认账）
{
  const prevSid = process.env.ORCA_AGENT_SESSION_ID
  const inst = makeInstance('i-agent-session-id')
  process.env.ORCA_AGENT_SESSION_ID = '277ece61-6566-44db-8b50-b5590de4518d'
  const res = await inst.fireInput('PATROL_COMPACT {"runId":"r-chatid"}')
  inst.restore()
  if (prevSid === undefined) delete process.env.ORCA_AGENT_SESSION_ID
  else process.env.ORCA_AGENT_SESSION_ID = prevSid
  eq('I1 带 ORCA_AGENT_SESSION_ID → handled', res, { action: 'handled' })
  eq('I2 state.chatId 取 ORCA_AGENT_SESSION_ID（否则巡检恒 state_chat_mismatch）', inst.readState() && inst.readState().lastRequest.chatId, '277ece61-6566-44db-8b50-b5590de4518d')
}
{
  const prevSid = process.env.ORCA_AGENT_SESSION_ID
  const inst = makeInstance('i-fallback')
  delete process.env.ORCA_AGENT_SESSION_ID
  const res = await inst.fireInput('PATROL_COMPACT {"runId":"r-chatid2"}')
  inst.restore()
  if (prevSid !== undefined) process.env.ORCA_AGENT_SESSION_ID = prevSid
  eq('I3 都没有时回落 pi sessionId', res, { action: 'handled' })
  eq('I4 回落值 = ctx.sessionManager.getSessionId()', inst.readState() && inst.readState().lastRequest.chatId, 'test-session-id')
}

// ---------------------------------------------------------------- 汇总
console.log(`[test-session-compact] 通过 ${passed}，失败 ${failures.length}`)
if (failures.length) {
  console.log('[test-session-compact] 失败清单：')
  for (const f of failures) console.log(`  - ${f}`)
  process.exitCode = 1
} else {
  console.log('[test-session-compact] 全部通过')
}
try {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true })
} catch {
  /* ignore */
}
