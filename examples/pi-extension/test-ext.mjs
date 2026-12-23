#!/usr/bin/env node
// test-ext.mjs — wechat-hub A2 pi 扩展自测（`node examples/pi-extension/test-ext.mjs`，npm run test:ext）。
//
// 两段：
//   ① 纯逻辑用例：直接 import `./lib.mjs`，覆盖判定顺序的全部正负向（首字符 `/`、触发词、
//      注入前缀拒收、cwd 白名单、暂停开关、配置缺失/异常 fail-open）。
//   ② 端到端（需要本机 `pi`；没有就打印 SKIP 并 exit 0）：
//      `pi --mode rpc --no-session --no-tools -ne -e ./wechat-commands.ts`
//      → 断言 prompt 的 `data.disposition === "handled"`，随后 `get_state` 的 `messageCount === 0`。
//      **不联网、不调模型**：handled 分支不启动 run；`/发` 的发送脚本被环境变量指到 no-op 桩
//      （把 argv 写进临时文件、exit 0），绝不真发消息。
//   负向（普通文本 / `──── From:` 前缀）不在端到端里跑：那会让 pi 真的启动一次 run（要联网/调模型），
//   所以它们在 ① 里用同一个 `classify()` 断言「不是 handled」。
//
// 约束：所有桩文件只落在 `os.tmpdir()`；不写仓库内文件；不读任何本机私有配置。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as lib from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WIN = process.platform === 'win32'

// ---------------------------------------------------------------- 迷你断言器
let passed = 0
let failed = 0
const failures = []

function check(name, cond, detail) {
  if (cond) {
    passed++
    return
  }
  failed++
  failures.push(`${name}${detail === undefined ? '' : ` → ${JSON.stringify(detail)}`}`)
}

function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

function t(name, fn) {
  try {
    fn()
  } catch (e) {
    failed++
    failures.push(`${name} → threw ${e && e.message ? e.message : String(e)}`)
  }
}

// ---------------------------------------------------------------- 纯逻辑夹具
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-hub-ext-test-'))
const BOT = path.join(TMP_ROOT, 'bot-cwd')       // 「白名单内的 bot 主目录」
const OUTSIDE = path.join(TMP_ROOT, 'other-cwd') // 白名单外
fs.mkdirSync(BOT, { recursive: true })
fs.mkdirSync(OUTSIDE, { recursive: true })
// 隔离「真实 home」：配置文件查找的第 ③ 个候选是 <pi agent dir>/wechat-commands.json，
// 测试里一律把 PI_CODING_AGENT_DIR 指到临时目录，绝不读到本机 ~/.pi/agent 的配置。
const PI_AGENT_DIR = path.join(TMP_ROOT, 'pi-agent')
const ENV_BASE = { PI_CODING_AGENT_DIR: PI_AGENT_DIR }

// 用「空环境 + here=HERE」造一份基准配置，再按用例覆盖（不读本机私有 env）
function cfg(over) {
  const base = lib.loadConfig({ ...ENV_BASE }, { here: HERE, platform: process.platform })
  return Object.assign(base, { botDirs: [BOT] }, over || {})
}

// 只断言「不是 handled」+ 具体 reason
function cont(name, verdict, reason) {
  check(`${name} → action=continue`, verdict && verdict.action === 'continue', verdict)
  if (reason) eq(`${name} → reason=${reason}`, verdict && verdict.reason, reason)
}

// ---------------------------------------------------------------- ① 判定顺序：正负向
t('正：/发 命中', () => {
  const v = lib.classify('/发 你好', BOT, cfg())
  eq('正：/发 命中', v, { action: 'send', command: '发', text: '你好', chars: 2 })
})

t('正：多空格/首尾空白被裁掉', () => {
  const v = lib.classify('   /发    多个  空格   ', BOT, cfg())
  eq('正：多空格/首尾空白被裁掉', v && v.text, '多个  空格')
})

t('正：BOM/零宽在前也认', () => {
  const v1 = lib.classify('\u200b/发 你好', BOT, cfg())
  const v2 = lib.classify('\ufeff\n  /发 你好', BOT, cfg())
  eq('正：零宽前缀', v1 && v1.action, 'send')
  eq('正：BOM+换行前缀', v2 && v2.action, 'send')
})

t('正：多行正文保留', () => {
  const v = lib.classify('/发 第一行\n第二行', BOT, cfg())
  eq('正：多行正文', v && v.text, '第一行\n第二行')
})

t('负：普通文本', () => {
  cont('负：普通文本', lib.classify('帮我看看这个 bug', BOT, cfg()), 'no_prefix')
  cont('负：空文本', lib.classify('', BOT, cfg()), 'empty')
  cont('负：纯空白', lib.classify('   \n  ', BOT, cfg()), 'empty')
})

t('负：注入前缀（──── From: / [Orca: / [Your MEMORY）', () => {
  cont('负：──── From: + /发', lib.classify('──── From: other-chat\n/发 hi', BOT, cfg()), 'no_prefix')
  cont('负：[Orca: 横幅 + 围栏 + /发', lib.classify('[Orca: your other chats are active]\n>>>\n/发 hi', BOT, cfg()), 'no_prefix')
  cont('负：[Your MEMORY.md changed + 围栏 + /发', lib.classify('[Your MEMORY.md changed outside this chat]\n>>>\n/发 hi', BOT, cfg()), 'no_prefix')
  cont('负：触发词后跟 ──── From:', lib.classify('@t ──── From: other\n/发 hi', BOT, cfg({ trigger: '@t' })), 'injected')
  cont('负：触发词后跟 [Orca:', lib.classify('@t [Orca: note] /发 hi', BOT, cfg({ trigger: '@t' })), 'injected')
})

t('负：命令形态不合法', () => {
  cont('负：/发 无正文', lib.classify('/发', BOT, cfg()), 'empty_body')
  cont('负：/发 只有空白', lib.classify('/发   ', BOT, cfg()), 'empty_body')
  cont('负：/发你好 无空白', lib.classify('/发你好', BOT, cfg()), 'unknown_command')
  cont('负：/状态 二期才做', lib.classify('/状态', BOT, cfg()), 'unknown_command')
  cont('负：/发图 二期才做', lib.classify('/发图 <media>', BOT, cfg()), 'unknown_command')
  cont('负：/提醒 二期才做', lib.classify('/提醒 +30m 买牛奶', BOT, cfg()), 'unknown_command')
})

t('负：cwd 白名单', () => {
  cont('负：cwd 在白名单外', lib.classify('/发 hi', OUTSIDE, cfg()), 'cwd_not_allowed')
  cont('负：cwd 为空', lib.classify('/发 hi', '', cfg()), 'cwd_not_allowed')
  cont('负：botDirs 为空（扩展不生效）', lib.classify('/发 hi', BOT, cfg({ botDirs: [] })), 'no_whitelist')
  // 前缀陷阱：…/bot-cwd2 不能因为 …/bot-cwd 是白名单而通过
  const sibling = BOT + '2'
  fs.mkdirSync(sibling, { recursive: true })
  cont('负：前缀陷阱 bot-cwd2', lib.classify('/发 hi', sibling, cfg()), 'cwd_not_allowed')
  eq('正：cwd 正好等于白名单目录', lib.classify('/发 hi', BOT, cfg()).action, 'send')
  eq('正：cwd 是白名单子目录', lib.classify('/发 hi', path.join(BOT, 'sub'), cfg()).action, 'send')
})

t('负：暂停开关', () => {
  cont('负：paused=true', lib.classify('/发 hi', BOT, cfg({ paused: true })), 'paused')
})

t('负：正文超长', () => {
  const c = cfg()
  cont('负：超 maxText', lib.classify('/发 ' + 'x'.repeat(c.maxText + 1), BOT, c), 'too_long')
  eq('正：正好 maxText', lib.classify('/发 ' + 'x'.repeat(c.maxText), BOT, c).action, 'send')
})

t('触发词', () => {
  const c = cfg({ trigger: '@trigger' })
  eq('正：@trigger /发 hi', lib.classify('@trigger /发 hi', BOT, c).action, 'send')
  eq('正：触发词大小写不敏感', lib.classify('@TRIGGER /发 hi', BOT, c).action, 'send')
  eq('正：正文取自命令解析', lib.classify('@trigger /发 hi', BOT, c).text, 'hi')
  cont('负：@testing 不算 @trigger', lib.classify('@testing /发 hi', BOT, c), 'no_prefix')
  cont('负：只有触发词', lib.classify('@trigger', BOT, c), 'no_prefix')
  cont('负：触发词后没有命令', lib.classify('@trigger 你好', BOT, c), 'trigger_without_command')
  cont('负：未配触发词时 @trigger 不生效', lib.classify('@trigger /发 hi', BOT, cfg()), 'no_prefix')
})

t('fail-open：脏输入不抛', () => {
  for (const v of [undefined, null, 0, 123, {}, []]) {
    const r = lib.classify(v, BOT, cfg())
    check(`fail-open：classify(${JSON.stringify(v)}) → continue`, r && r.action === 'continue', r)
  }
  check('fail-open：config=undefined', lib.classify('/发 hi', BOT, undefined).action === 'continue')
  check('fail-open：cwd=undefined', lib.classify('/发 hi', undefined, cfg()).action === 'continue')
  // 配置整体缺失 → no_whitelist，不抛
  eq('fail-open：空配置', lib.classify('/发 hi', BOT, {}).reason, 'no_whitelist')
})

// ---------------------------------------------------------------- ① 配置 / 路径 / 预处理 / argv
t('loadConfig 默认值', () => {
  const c = lib.loadConfig({}, { here: HERE, platform: 'win32' })
  eq('默认 trigger 为空（只认 /）', c.trigger, '')
  eq('默认 botDirs 为空（不生效）', c.botDirs, [])
  eq('默认 maxText', c.maxText, 4000)
  eq('默认 timeoutMs', c.timeoutMs, 15000)
  eq('默认 sendPs1 落在扩展同目录', c.sendPs1, path.join(HERE, 'wechat-send.ps1'))
  eq('默认 pauseFile 落在扩展同目录', c.pauseFile, path.join(HERE, 'wechat-commands.pause'))
  eq('默认无解释器覆盖', c.sendCmd, '')
})

t('loadConfig 覆盖与异常', () => {
  const a = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_BOT_DIRS: 'a;b' }, { here: HERE, platform: 'win32' })
  eq('botDirs 用 ; 分隔', a.botDirs, ['a', 'b'])
  const b = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_BOT_DIRS: 'C:\\<bot>\\x' }, { here: HERE, platform: 'win32' })
  eq('win32 单个盘符路径不被 : 拆坏', b.botDirs, ['C:\\<bot>\\x'])
  const c = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_BOT_DIRS: '/a:/b' }, { here: HERE, platform: 'linux' })
  eq('posix 用 : 分隔', c.botDirs, ['/a', '/b'])
  eq('maxText 非数字 → 默认', lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_MAX_TEXT: 'abc' }).maxText, 4000)
  eq('maxText 超上限 → 夹住', lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_MAX_TEXT: '999999' }).maxText, lib.MAX_TEXT_CAP)
  eq('timeoutMs 过小 → 夹住', lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_TIMEOUT_MS: '10' }).timeoutMs, lib.TIMEOUT_MIN)
  eq('trigger 去空白', lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_TRIGGER: '  @x  ' }).trigger, '@x')
})

t('isPaused 暂停文件', () => {
  const f = path.join(TMP_ROOT, 'wechat-commands.pause')
  try {
    fs.unlinkSync(f)
  } catch {
    /* ignore */
  }
  eq('暂停文件不存在 → false', lib.isPaused(f), false)
  fs.writeFileSync(f, '')
  eq('暂停文件存在 → true', lib.isPaused(f), true)
  eq('pauseFile 为空 → false', lib.isPaused(''), false)
  eq('pauseFile 非法 → false', lib.isPaused(path.join(TMP_ROOT, 'nope', 'nope.pause')), false)
  fs.unlinkSync(f)
  eq('删掉后恢复 → false', lib.isPaused(f), false)
})

t('isUnderAnyDir', () => {
  eq('相等 → true', lib.isUnderAnyDir('C:/<bot>/x', ['C:/<bot>/x'], 'win32'), true)
  eq('子目录 → true', lib.isUnderAnyDir('C:/<bot>/x/sub', ['C:/<bot>/x'], 'win32'), true)
  eq('尾斜杠/大小写 → true', lib.isUnderAnyDir('c:\\<bot>\\X\\', ['C:/<bot>/x'], 'win32'), true)
  eq('同前缀兄弟目录 → false', lib.isUnderAnyDir('C:/<bot>/x2', ['C:/<bot>/x'], 'win32'), false)
  eq('空 cwd → false', lib.isUnderAnyDir('', ['C:/<bot>/x'], 'win32'), false)
  eq('空白名单 → false', lib.isUnderAnyDir('C:/<bot>/x', [], 'win32'), false)
})

t('stripPreamble（注入前缀纯函数）', () => {
  const a = lib.stripPreamble('[Orca: note]\n>>>\n/发 hi')
  eq('剥提示块后 rest', a, { rest: '/发 hi', isInjected: false })
  const b = lib.stripPreamble('──── From: other\n/发 hi')
  eq('──── From: 整条注入', b.isInjected, true)
  const c = lib.stripPreamble('  /发 hi')
  eq('普通文本原样', c, { rest: '/发 hi', isInjected: false })
  eq('[Your MEMORY 块', lib.stripPreamble('[Your MEMORY.md changed outside this chat]\n>>>\n正文').rest, '正文')
})

t('buildSendArgv / dedupeHash / -BodyFile', () => {
  const c = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_SEND_PS1: 'X:/scripts/wechat-send.ps1' }, { here: HERE, platform: 'win32' })
  // 正文永远走临时文件，不进 argv
  const bodyFile = lib.writeBodyFile('你好')
  try {
    const a = lib.buildSendArgv(c, '你好', { cwd: 'C:/<bot>/x', now: 1700000000000, bodyFile })
    eq('win32 解释器', a.cmd, 'powershell.exe')
    eq('sha8 形态', /^[0-9a-f]{8}$/.test(a.sha8), true)
    eq('脚本路径在 -File 之后', a.args.slice(0, 5), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'X:/scripts/wechat-send.ps1'])
    const pair = (flag) => {
      const i = a.args.indexOf(flag)
      return i >= 0 ? a.args[i + 1] : undefined
    }
    eq('-Origin', pair('-Origin'), 'gateway')
    eq('-Level', pair('-Level'), 'P1')
    eq('-Project', pair('-Project'), '微信')
    eq('-Title', pair('-Title'), '直达')
    eq('-BodyFile', pair('-BodyFile'), bodyFile)
    eq('argv 里不再有 -Body', a.args.includes('-Body'), false)
    eq('argv 里不含正文', a.args.includes('你好'), false)
    eq('临时文件内容 = 正文', fs.readFileSync(bodyFile, 'utf8'), '你好')
    eq('临时文件在 os.tmpdir() 下', path.dirname(path.resolve(bodyFile)), path.resolve(os.tmpdir()))
    eq('临时文件名形态', lib.BODY_FILE_TMP_RE.test(path.basename(bodyFile)), true)
    eq('-Ref', pair('-Ref'), `pi-ext:${a.sha8}`)
    eq('-DedupeKey', pair('-DedupeKey'), `wechat-pi-ext:${a.sha8}`)
    eq('sha8 稳定（只看正文/时间/cwd，不看临时文件名）', lib.dedupeHash('C:/<bot>/x', 1700000000000, '你好'), a.sha8)
    check('sha8 随正文变化', lib.dedupeHash('C:/<bot>/x', 1700000000000, '再见') !== a.sha8)
  } finally {
    eq('removeBodyFile 删掉临时文件', lib.removeBodyFile(bodyFile), true)
    eq('删后文件不存在', fs.existsSync(bodyFile), false)
    eq('重复删除也算成功', lib.removeBodyFile(bodyFile), true)
  }
  const posix = lib.buildSendArgv({ ...c, platform: 'linux' }, 'hi', { cwd: '/b', now: 1, bodyFile: 'X:/tmp/body.tmp' })
  eq('posix 解释器', posix.cmd, 'pwsh')
  const stub = lib.buildSendArgv({ ...c, sendCmd: 'node', sendPs1: 'X:/tmp/stub.mjs' }, 'hi', { cwd: '/b', now: 1, bodyFile: 'X:/tmp/body.tmp' })
  eq('解释器覆盖时不带 -File', stub.args.slice(0, 2), ['X:/tmp/stub.mjs', '-Origin'])
})

t('正：正文以 -Origin 开头也能发（走 -BodyFile，不撞 PowerShell 参数绑定）', () => {
  const v = lib.classify('/发 -Origin gateway', BOT, cfg())
  eq('classify 命中', v && v.action, 'send')
  eq('正文原样保留', v && v.text, '-Origin gateway')
  const c = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_SEND_PS1: 'X:/scripts/wechat-send.ps1' }, { here: HERE, platform: 'win32' })
  const bodyFile = lib.writeBodyFile(v.text)
  try {
    const a = lib.buildSendArgv(c, v.text, { cwd: BOT, now: 1, bodyFile })
    eq('正文进临时文件', fs.readFileSync(bodyFile, 'utf8'), '-Origin gateway')
    eq('-BodyFile 被传', a.args.includes('-BodyFile'), true)
    eq('不变形的 -Origin gateway 也进了 argv（正常固定参数）', a.args[a.args.indexOf('-Origin') + 1], 'gateway')
    eq('参数名 -Origin 只出现一次（不会多出一个）', a.args.filter((x) => x === '-Origin').length, 1)
  } finally {
    lib.removeBodyFile(bodyFile)
  }
  // 正文以其它形似参数的内容开头也一样
  const v2 = lib.classify('/发 -5 分钟后到家', BOT, cfg())
  eq('正：-5 开头', v2 && v2.text, '-5 分钟后到家')
  const v3 = lib.classify('/发 --help', BOT, cfg())
  eq('正：--help 开头', v3 && v3.text, '--help')
})

// ---------------------------------------------------------------- ① 配置文件回退（env > 文件，文件三处候选）
let cfgSeq = 0
function cfgDir() {
  const d = path.join(TMP_ROOT, 'cfg', `case-${++cfgSeq}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}
function writeCfg(dir, body) {
  const f = path.join(dir, lib.CONFIG_FILE_NAME)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8')
  return f
}
function collector() {
  const list = []
  return { list, onWarn: (x) => list.push(x) }
}

t('配置文件：文件里的键生效（camelCase 写法）', () => {
  const d = cfgDir()
  const f = writeCfg(d, { botDirs: BOT, sendPs1: 'X:/scripts/s.ps1', maxText: 3000, trigger: '@trig' })
  const w = collector()
  const c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32', onWarn: w.onWarn })
  eq('camel botDirs 生效', c.botDirs, [BOT])
  eq('camel sendPs1 生效', c.sendPs1, 'X:/scripts/s.ps1')
  eq('camel maxText 生效', c.maxText, 3000)
  eq('camel trigger 生效', c.trigger, '@trig')
  eq('configFile = 扩展目录下的文件', c.configFile, f)
  eq('configFileExists', c.configFileExists, true)
  eq('未写的键回落默认', c.timeoutMs, 15000)
  eq('无告警', w.list.length, 0)
  // 配置真的能驱动判定（这是灰度的关键：不用 env 也能 handled）
  eq('文件配置下 /发 命中', lib.classify('@trig /发 hi', BOT, c).action, 'send')
})

t('配置文件：ENV_NAME 写法也认', () => {
  const d = cfgDir()
  writeCfg(d, { WECHAT_HUB_EXT_BOT_DIRS: BOT, WECHAT_HUB_EXT_MAX_TEXT: '2500' })
  const w = collector()
  const c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32', onWarn: w.onWarn })
  eq('ENV_NAME botDirs 生效', c.botDirs, [BOT])
  eq('ENV_NAME maxText 生效', c.maxText, 2500)
  eq('无告警', w.list.length, 0)
})

t('配置文件：env 覆盖文件同名键', () => {
  const d = cfgDir()
  writeCfg(d, { botDirs: BOT, maxText: 3000, trigger: '@from-file' })
  const c = lib.loadConfig(
    { ...ENV_BASE, WECHAT_HUB_EXT_BOT_DIRS: 'X:/env-bot', WECHAT_HUB_EXT_MAX_TEXT: '1234' },
    { here: d, platform: 'win32' },
  )
  eq('env botDirs 胜', c.botDirs, ['X:/env-bot'])
  eq('env maxText 胜', c.maxText, 1234)
  eq('文件里没被 env 覆盖的键仍生效', c.trigger, '@from-file')
  // env 为空/空白 = 视为未设 → 用文件值
  const c2 = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_BOT_DIRS: '   ' }, { here: d, platform: 'win32' })
  eq('空 env 不屏蔽文件', c2.botDirs, [BOT])
})

t('配置文件：同一键两种写法都写 → camelCase 优先（两种顺序都测）', () => {
  const d1 = cfgDir()
  writeCfg(d1, '{\n  "maxText": 3000,\n  "WECHAT_HUB_EXT_MAX_TEXT": 2000\n}')
  eq('camel 在前 → camel 胜', lib.loadConfig({ ...ENV_BASE }, { here: d1 }).maxText, 3000)
  const d2 = cfgDir()
  writeCfg(d2, '{\n  "WECHAT_HUB_EXT_MAX_TEXT": 2000,\n  "maxText": 3000\n}')
  eq('camel 在后 → camel 胜', lib.loadConfig({ ...ENV_BASE }, { here: d2 }).maxText, 3000)
})

t('配置文件：文件不存在 = 空配置（扩展不生效）', () => {
  const d = cfgDir() // 不放文件
  const w = collector()
  const c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32', onWarn: w.onWarn })
  eq('botDirs 为空', c.botDirs, [])
  eq('configFileExists=false', c.configFileExists, false)
  eq('文件不存在不告警（非显式路径）', w.list.length, 0)
  cont('无配置 → 不生效', lib.classify('/发 hi', BOT, c), 'no_whitelist')
})

t('配置文件：JSON 语法错误 → 不崩、按空配置、告警一行', () => {
  const d = cfgDir()
  writeCfg(d, '{ "botDirs": "x", ') // 故意坏掉
  const w = collector()
  let c = null
  let threw = false
  try {
    c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32', onWarn: w.onWarn })
  } catch {
    threw = true
  }
  eq('不抛', threw, false)
  eq('按空配置', c && c.botDirs, [])
  eq('告警 1 条', w.list.length, 1)
  eq('告警原因 json_parse_failed', w.list[0].reason, 'json_parse_failed')
  cont('仍 continue（fail-open）', lib.classify('/发 hi', BOT, c), 'no_whitelist')
  // 默认告警出口（直接写 stderr）也必须不抛
  let threw2 = false
  try {
    lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32' })
  } catch {
    threw2 = true
  }
  eq('默认告警出口不抛', threw2, false)
})

t('配置文件：未知键 / 类型不对 → 告警忽略，其它键照用', () => {
  const d = cfgDir()
  writeCfg(d, {
    botDirs: BOT,
    nope: 'x',
    WECHAT_HUB_EXT_NOPE: 1,
    sendPs1: 123, // 字符串键给了数字
    trigger: null,
    maxText: 'abc', // 数字键给了非数字
  })
  const w = collector()
  const c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32', onWarn: w.onWarn })
  eq('合法键照用', c.botDirs, [BOT])
  eq('sendPs1 非法 → 回落默认', c.sendPs1, path.join(d, 'wechat-send.ps1'))
  eq('trigger 非法 → 空', c.trigger, '')
  eq('maxText 非法 → 默认', c.maxText, 4000)
  eq('每个非法键一条告警（5 条：2 个未知键 + 3 个类型/值错）', w.list.length, 5)
  const reasons = w.list.map((x) => x.reason).sort()
  eq('告警原因集合', reasons, ['bad_type:number', 'bad_type:object', 'bad_value', 'unknown_key', 'unknown_key'])
})

t('配置文件：WECHAT_HUB_EXT_CONFIG 指向别处 → 以它为准，且不回退', () => {
  const hereDir = cfgDir()
  writeCfg(hereDir, { botDirs: 'X:/from-here' }) // 候选 ②：扩展目录
  const otherDir = cfgDir()
  const other = writeCfg(otherDir, { botDirs: 'X:/from-explicit' })
  const c = lib.loadConfig({ ...ENV_BASE, WECHAT_HUB_EXT_CONFIG: other }, { here: hereDir })
  eq('显式路径胜', c.botDirs, ['X:/from-explicit'])
  eq('configFile = 显式路径', c.configFile, other)
  eq('configExplicit', c.configExplicit, true)
  // 显式路径不存在 → 空配置 + 告警，不再回退到候选 ②/③
  const w = collector()
  const missing = path.join(otherDir, 'nope.json')
  const c2 = lib.loadConfig(
    { ...ENV_BASE, WECHAT_HUB_EXT_CONFIG: missing },
    { here: hereDir, onWarn: w.onWarn },
  )
  eq('显式缺失 → 空配置（不回退）', c2.botDirs, [])
  eq('显式缺失 → configFileExists=false', c2.configFileExists, false)
  eq('显式缺失 → 告警 1 条', w.list.length, 1)
  eq('显式缺失 → 原因 config_file_missing', w.list[0].reason, 'config_file_missing')
})

t('配置文件查找顺序：② 扩展目录 > ③ pi agent 目录', () => {
  // 纯函数层面先断言候选顺序
  const d = cfgDir()
  const agent = cfgDir()
  const cands = lib.configCandidates({ PI_CODING_AGENT_DIR: agent }, d)
  eq('候选顺序', cands, {
    candidates: [path.join(d, lib.CONFIG_FILE_NAME), path.join(agent, lib.CONFIG_FILE_NAME)],
    explicit: false,
  })
  // ③ 默认值来自 <home>/.pi/agent（只断言路径形状，不读真实 home）
  const candsHome = lib.configCandidates({}, d)
  eq('第 ③ 个候选 = <home>/.pi/agent/wechat-commands.json', candsHome.candidates[1], path.join(os.homedir(), '.pi', 'agent', lib.CONFIG_FILE_NAME))
  // 两边都有 → 用 ②
  writeCfg(d, { botDirs: 'X:/from-ext-dir' })
  writeCfg(agent, { botDirs: 'X:/from-agent-dir' })
  const c = lib.loadConfig({ PI_CODING_AGENT_DIR: agent }, { here: d })
  eq('② 扩展目录胜', c.botDirs, ['X:/from-ext-dir'])
  eq('configFile = ② 的路径', c.configFile, path.join(d, lib.CONFIG_FILE_NAME))
})

t('配置文件查找顺序：② 不存在时回退 ③ pi agent 目录（PI_CODING_AGENT_DIR 已隔离，不碰真实 home）', () => {
  const d = cfgDir() // ② 不存在
  const agent = cfgDir()
  const agentFile = writeCfg(agent, { botDirs: 'X:/from-agent-dir', maxText: 1500 })
  const c = lib.loadConfig({ PI_CODING_AGENT_DIR: agent }, { here: d })
  eq('③ pi agent 目录生效', c.botDirs, ['X:/from-agent-dir'])
  eq('③ 的 maxText 生效', c.maxText, 1500)
  eq('configFile = ③ 的路径', c.configFile, agentFile)
  eq('configFileExists', c.configFileExists, true)
  // 删掉即停用（每次 input 现读，不缓存）
  fs.unlinkSync(agentFile)
  const c2 = lib.loadConfig({ PI_CODING_AGENT_DIR: agent }, { here: d })
  eq('删文件后立刻不生效', c2.botDirs, [])
  // 改文件即生效（不重启）
  writeCfg(agent, { botDirs: 'X:/changed', maxText: 999 })
  const c3 = lib.loadConfig({ PI_CODING_AGENT_DIR: agent }, { here: d })
  eq('改文件后立刻生效', c3.botDirs, ['X:/changed'])
  eq('改文件后 maxText 生效', c3.maxText, 999)
})

t('配置文件：pauseFile 从文件来 + isPaused 串联', () => {
  const d = cfgDir()
  const pause = path.join(d, 'pause.flag')
  writeCfg(d, { botDirs: BOT, pauseFile: pause })
  const c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32' })
  eq('pauseFile 来自文件', c.pauseFile, pause)
  eq('未暂停', lib.isPaused(c.pauseFile), false)
  fs.writeFileSync(pause, '')
  eq('建文件后暂停', lib.isPaused(c.pauseFile), true)
  cont('暂停生效 → continue', lib.classify('/发 hi', BOT, { ...c, paused: lib.isPaused(c.pauseFile) }), 'paused')
  fs.unlinkSync(pause)
})

t('配置文件：botDirs 支持 ; 分隔的多目录', () => {
  const d = cfgDir()
  writeCfg(d, { botDirs: `X:/a;X:/b` })
  const c = lib.loadConfig({ ...ENV_BASE }, { here: d, platform: 'win32' })
  eq('两个目录', c.botDirs, ['X:/a', 'X:/b'])
})

// 端到端断言（env / 配置文件两个 phase 共用同一份清单）
function assertE2E(tag, r) {
  const p = r.passed || {}
  check(`${tag}: prompt data.disposition === "handled"`, p.handled === true, r.hasResponses || r.reason)
  check(`${tag}: 正文以 -Origin 开头的 prompt 也是 handled`, p.handledArgLikeBody === true, r.hasResponses || r.reason)
  check(`${tag}: 随后 get_state.messageCount === 0`, p.messageCountZero === true, r.hasResponses || r.reason)
  check(`${tag}: ctx.ui.notify 打过「不走模型」短提示`, p.notify === true)
  check(`${tag}: 发送脚本（no-op 桩）被调用两次`, p.stubCalls === true)
  check(`${tag}: 桩收到的 argv 含 -BodyFile`, p.stubBodyFileFlag === true)
  check(`${tag}: 桩收到的 argv 不含 -Body（正文不进 argv）`, p.stubNoBodyFlag === true)
  check(`${tag}: -BodyFile 指向的文件内容 = 正文`, p.stubBodyContents === true)
  check(`${tag}: -BodyFile 文件在 spawn 时真实存在`, p.stubBodyFileExisted === true)
  check(`${tag}: 桩收到的 argv 含 -Origin gateway`, p.stubOrigin === true)
  check(`${tag}: 桩收到的 argv 含 -Ref pi-ext:<sha8>`, p.stubRef === true)
  check(`${tag}: 桩收到的 argv 含 -DedupeKey wechat-pi-ext:<sha8>`, p.stubDedupeKey === true)
  check(`${tag}: 正文临时文件用完即删（桩读到时存在，现在不存在）`, p.bodyFileCleaned === true)
  check(`${tag}: os.tmpdir() 无新增正文临时文件残留`, p.noLeftoverBodyTmp === true, r.records)
  check(`${tag}: 扩展日志 cfgSrc=${r.expectedCfgSrc}`, p.cfgSrcMatch === true)
}

// ---------------------------------------------------------------- ② 端到端（pi RPC，0 token）
// os.tmpdir() 里本扩展的正文临时文件清单（断言用后无残留）
function listBodyTmpFiles() {
  try {
    return fs.readdirSync(os.tmpdir()).filter((f) => lib.BODY_FILE_TMP_RE.test(f))
  } catch {
    return []
  }
}

function piVersion() {
  try {
    // 单字符串形式（不带 args 数组）避开 Node 对 shell+args 的 DEP0190 警告；内容全 ASCII
    const r = spawnSync('pi --version', {
      shell: true,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 120000,
    })
    if (r.error || r.status !== 0) return null
    return String(r.stdout || '').trim() || 'unknown'
  } catch {
    return null
  }
}

function runE2E(phase = 'env') {
  return new Promise((resolve) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-hub-ext-e2e-'))
    const argvFile = path.join(tmp, 'stub-argv.json')
    // 启动前先记一份 os.tmpdir() 里已有的「正文临时文件」，用于断言用后无残留
    const bodyTmpBefore = listBodyTmpFiles()
    const stub = path.join(tmp, 'stub-send.mjs')
    const result = { ok: false, reason: '', steps: [] }

    try {
      // 扩展本体复制到临时目录（路径无空格/中文，方全程走 shell 也不会有引号问题）
      fs.copyFileSync(path.join(HERE, 'wechat-commands.ts'), path.join(tmp, 'wechat-commands.ts'))
      fs.copyFileSync(path.join(HERE, 'lib.mjs'), path.join(tmp, 'lib.mjs'))
      // no-op 桩：把每次调用的 argv + `-BodyFile` 指向的文件内容追加到 JSONL，然后 exit 0 —— 绝不真发消息
      fs.writeFileSync(
        stub,
        [
          "import fs from 'node:fs'",
          'const out = process.env.WECHAT_HUB_EXT_TEST_ARGV_FILE',
          'const argv = process.argv.slice(2)',
          "const i = argv.indexOf('-BodyFile')",
          "const bodyFile = i >= 0 ? argv[i + 1] : ''",
          "let body = null",
          'try {',
          "  if (bodyFile) body = fs.readFileSync(bodyFile, 'utf8')",
          '} catch { body = null }',
          "if (out) fs.appendFileSync(out, JSON.stringify({ argv, bodyFile, body, bodyFileExisted: !!bodyFile && body !== null }) + '\\n', 'utf8')",
          'process.exit(0)',
          '',
        ].join('\n'),
        'utf8',
      )
    } catch (e) {
      result.reason = `fixture_error: ${e && e.message}`
      return resolve(result)
    }

    const env = { ...process.env }
    for (const k of Object.keys(env)) if (k.startsWith('WECHAT_HUB_EXT_')) delete env[k]
    env.WECHAT_HUB_EXT_TEST_ARGV_FILE = argvFile // 只给桩用，不是扩展配置键
    env.PI_CODING_AGENT_DIR = path.join(tmp, 'pi-agent') // 隔离真实 home（第 ③ 个候选）
    if (phase === 'file') {
      // 第二种配置来源：**一个 WECHAT_HUB_EXT_* 都不设**，只放一个 wechat-commands.json
      // 在「扩展所在目录」（= 本临时目录），验证「配置文件和 env 一样能跑通、无需重启」。
      try {
        fs.writeFileSync(
          path.join(tmp, lib.CONFIG_FILE_NAME),
          JSON.stringify(
            {
              botDirs: tmp, // 白名单 = 临时 bot 目录（= pi 的 cwd）
              sendPs1: stub,
              sendCmd: process.execPath,
              pauseFile: path.join(tmp, 'wechat-commands.pause'), // 不存在 → 不暂停
              trigger: '',
            },
            null,
            2,
          ),
          'utf8',
        )
      } catch (e) {
        result.reason = `config_fixture_error: ${e && e.message}`
        try {
          fs.rmSync(tmp, { recursive: true, force: true })
        } catch {
          /* ignore */
        }
        return resolve(result)
      }
    } else {
      env.WECHAT_HUB_EXT_BOT_DIRS = tmp                                  // cwd 白名单 = 临时 bot 目录
      env.WECHAT_HUB_EXT_PAUSE_FILE = path.join(tmp, 'wechat-commands.pause') // 不存在 → 不暂停
      env.WECHAT_HUB_EXT_SEND_PS1 = stub                                 // 发送脚本 → no-op 桩
      env.WECHAT_HUB_EXT_SEND_CMD = process.execPath                     // 用 node 跑桩（跨平台/可自测）
      env.WECHAT_HUB_EXT_TRIGGER = ''                                    // 只测 `/发`
    }

    // 命令行全 ASCII（扩展已复制进无空格临时目录），故 shell 形式不会遇到引号问题；
    // 中文只走 stdin 的 UTF-8 JSONL
    const child = spawn(
      'pi --mode rpc --no-session --no-tools -ne -e ./wechat-commands.ts --offline',
      { cwd: tmp, env, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )

    let buf = ''
    let stderrTail = ''
    let stderrAll = ''
    let responses = {}
    let notifySeen = false
    let settled = false
    let stdinClosed = false
    let closed = false
    const deadline = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      finalize('timeout: pi 端到端 60s 未完成')
    }, 60_000)

    // 汇总 + 收尾（只执行一次）
    function finalize(reason) {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      let records = []
      try {
        records = fs
          .readFileSync(argvFile, 'utf8')
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l))
      } catch {
        records = []
      }
      const pair = (argv, flag) => {
        const i = Array.isArray(argv) ? argv.indexOf(flag) : -1
        return i >= 0 ? argv[i + 1] : undefined
      }
      const handledOf = (rec) => !!(rec && rec.success === true && rec.data && rec.data.disposition === 'handled')
      const bodyTmpAfter = listBodyTmpFiles()
      const leftover = bodyTmpAfter.filter((f) => !bodyTmpBefore.includes(f))
      result.reason = reason || ''
      result.hasResponses = { r1: !!responses.r1, r2: !!responses.r2, r3: !!responses.r3 }
      result.stderrTail = stderrTail.slice(0, 800)
      result.passed = {
        handled: handledOf(responses.r1),
        handledArgLikeBody: handledOf(responses.r2),
        messageCountZero: !!(responses.r3 && responses.r3.data && responses.r3.data.messageCount === 0),
        notify: notifySeen,
        stubCalls: records.length === 2,
        stubBodyFileFlag: records.length === 2 && records.every((r) => Array.isArray(r.argv) && r.argv.includes('-BodyFile')),
        stubNoBodyFlag: records.length === 2 && records.every((r) => Array.isArray(r.argv) && !r.argv.includes('-Body')),
        stubBodyContents:
          records.length === 2 && records[0].body === '自测' && records[1].body === '-Origin gateway',
        stubBodyFileExisted: records.length === 2 && records.every((r) => r.bodyFileExisted === true),
        stubOrigin: records.every((r) => pair(r.argv, '-Origin') === 'gateway'),
        stubRef: records.every((r) => Array.isArray(r.argv) && r.argv.some((a) => /^pi-ext:[0-9a-f]{8}$/.test(String(a)))),
        stubDedupeKey: records.every((r) => {
          const v = pair(r.argv, '-DedupeKey')
          return typeof v === 'string' && /^wechat-pi-ext:[0-9a-f]{8}$/.test(v)
        }),
        // 正文临时文件：桩读到过 → 已被删；且 os.tmpdir() 里没有新增残留
        bodyFileCleaned: records.length === 2 && records.every((r) => !!r.bodyFile && !fs.existsSync(r.bodyFile)),
        noLeftoverBodyTmp: leftover.length === 0,
        // 扩展日志里的 cfgSrc 应等于本 phase（env → 'env'，配置文件 → 'file'），
        // 证明「配置文件真的能替代环境变量把扩展跑起来」
        cfgSrcMatch:
          (stderrAll.match(/"cfgSrc":"(?:env|file)"/g) || []).length === 2 &&
          (stderrAll.match(/"cfgSrc":"(?:env|file)"/g) || []).every((m) => m.includes(`"${phase}"`)),
      }
      result.expectedCfgSrc = phase
      result.records = records.map((r) => ({ args: r.argv, body: r.body, bodyFile: r.bodyFile }))
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
      resolve(result)
    }

    // 两个响应都到齐 → 关 stdin 让 pi 收工；close（或 3s 兑底）后汇总
    function maybeDone() {
      if (settled || stdinClosed) return
      if (responses.r1 && responses.r2 && responses.r3) {
        stdinClosed = true
        // 等桩进程写完 argv 文件再收工
        setTimeout(() => {
          try {
            child.stdin.end()
          } catch {
            /* ignore */
          }
          if (!closed) setTimeout(() => finalize(''), 3000)
        }, 500)
      }
    }

    child.stdout.on('data', (b) => {
      buf += String(b)
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (!line.trim()) continue
        let rec
        try {
          rec = JSON.parse(line)
        } catch {
          continue
        }
        if (!rec || typeof rec !== 'object') continue
        if (rec.type === 'extension_ui_request' && rec.method === 'notify') {
          if (String(rec.message || '').includes('不走模型')) notifySeen = true
          continue
        }
        if (rec.type === 'response' && rec.id && (rec.id === 'r1' || rec.id === 'r2' || rec.id === 'r3')) responses[rec.id] = rec
      }
      maybeDone()
    })
    child.stderr.on('data', (b) => {
      const t = String(b)
      if (stderrTail.length < 2000) stderrTail += t
      if (stderrAll.length < 20000) stderrAll += t
    })
    child.on('error', (e) => finalize(`spawn_error: ${e && e.message}`))
    child.on('close', () => {
      closed = true
      // 给桩文件写盘留一点时间（handled 在 exit 0 之后才返回，通常已就绪）
      setTimeout(
        () => finalize(responses.r1 && responses.r2 && responses.r3 ? '' : 'pi 提前退出（未见完整响应）'),
        300,
      )
    })

    // Prompt 走 stdin（JSONL，UTF-8），不经过 shell 引号
    try {
      // 两条 prompt 都必须被 handled（0 token，不起 run），最后再取一次 state 断言 messageCount 不变。
      // 第二条的正文以 `-Origin` 开头：旧 `-Body <正文>` 写法会撞 PowerShell 参数绑定，走 -BodyFile 才正常。
      child.stdin.write(JSON.stringify({ id: 'r1', type: 'prompt', message: '/发 自测' }) + '\n')
      child.stdin.write(JSON.stringify({ id: 'r2', type: 'prompt', message: '/发 -Origin gateway' }) + '\n')
      child.stdin.write(JSON.stringify({ id: 'r3', type: 'get_state' }) + '\n')
    } catch (e) {
      finalize(`stdin_error: ${e && e.message}`)
      return
    }
  })
}

// ---------------------------------------------------------------- 主流程
async function main() {
  console.log(`[test-ext] 纯逻辑用例：${passed + failed} 条已执行`)

  const ver = piVersion()
  let e2eSkipped = false
  if (!ver) {
    e2eSkipped = true
    console.log('[test-ext] SKIP: 本机找不到 `pi`（端到端 0-token 断言跳过；纯逻辑用例已跑）')
  } else {
    for (const phase of ['env', 'file']) {
      const r = await runE2E(phase)
      assertE2E(phase === 'env' ? 'E2E(env)' : 'E2E(配置文件)', r)
      if (r.reason) console.log(`[test-ext] ${phase} 备注：${r.reason}`)
      if (r.stderrTail) console.log(`[test-ext] ${phase} pi stderr 尾部（仅供排查）：\n${r.stderrTail}`)
    }
    console.log(`[test-ext] pi ${ver} 端到端已执行 2 段：env 配置 + 配置文件（RPC，0 token，桩发送脚本，未联网/未调模型）`)
  }

  console.log(`\n[test-ext] 通过 ${passed}，失败 ${failed}${e2eSkipped ? '（端到端 SKIP）' : ''}`)
  if (failed) {
    console.log('[test-ext] 失败清单：')
    for (const f of failures) console.log(`  - ${f}`)
    process.exitCode = 1
  } else {
    console.log('[test-ext] 全部通过')
  }
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

main().catch((e) => {
  console.error(`[test-ext] 致命错误：${e && e.stack ? e.stack : e}`)
  process.exitCode = 1
})
