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

// 用「空环境 + here=HERE」造一份基准配置，再按用例覆盖（不读本机私有 env）
function cfg(over) {
  const base = lib.loadConfig({}, { here: HERE, platform: process.platform })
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
  const a = lib.loadConfig({ WECHAT_HUB_EXT_BOT_DIRS: 'a;b' }, { here: HERE, platform: 'win32' })
  eq('botDirs 用 ; 分隔', a.botDirs, ['a', 'b'])
  const b = lib.loadConfig({ WECHAT_HUB_EXT_BOT_DIRS: 'C:\\<bot>\\x' }, { here: HERE, platform: 'win32' })
  eq('win32 单个盘符路径不被 : 拆坏', b.botDirs, ['C:\\<bot>\\x'])
  const c = lib.loadConfig({ WECHAT_HUB_EXT_BOT_DIRS: '/a:/b' }, { here: HERE, platform: 'linux' })
  eq('posix 用 : 分隔', c.botDirs, ['/a', '/b'])
  eq('maxText 非数字 → 默认', lib.loadConfig({ WECHAT_HUB_EXT_MAX_TEXT: 'abc' }).maxText, 4000)
  eq('maxText 超上限 → 夹住', lib.loadConfig({ WECHAT_HUB_EXT_MAX_TEXT: '999999' }).maxText, lib.MAX_TEXT_CAP)
  eq('timeoutMs 过小 → 夹住', lib.loadConfig({ WECHAT_HUB_EXT_TIMEOUT_MS: '10' }).timeoutMs, lib.TIMEOUT_MIN)
  eq('trigger 去空白', lib.loadConfig({ WECHAT_HUB_EXT_TRIGGER: '  @x  ' }).trigger, '@x')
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
  const c = lib.loadConfig({ WECHAT_HUB_EXT_SEND_PS1: 'X:/scripts/wechat-send.ps1' }, { here: HERE, platform: 'win32' })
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
  const c = lib.loadConfig({ WECHAT_HUB_EXT_SEND_PS1: 'X:/scripts/wechat-send.ps1' }, { here: HERE, platform: 'win32' })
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

function runE2E() {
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
    env.WECHAT_HUB_EXT_BOT_DIRS = tmp                                  // cwd 白名单 = 临时 bot 目录
    env.WECHAT_HUB_EXT_PAUSE_FILE = path.join(tmp, 'wechat-commands.pause') // 不存在 → 不暂停
    env.WECHAT_HUB_EXT_SEND_PS1 = stub                                 // 发送脚本 → no-op 桩
    env.WECHAT_HUB_EXT_SEND_CMD = process.execPath                     // 用 node 跑桩（跨平台/可自测）
    env.WECHAT_HUB_EXT_TEST_ARGV_FILE = argvFile
    env.WECHAT_HUB_EXT_TRIGGER = ''                                    // 只测 `/发`

    // 命令行全 ASCII（扩展已复制进无空格临时目录），故 shell 形式不会遇到引号问题；
    // 中文只走 stdin 的 UTF-8 JSONL
    const child = spawn(
      'pi --mode rpc --no-session --no-tools -ne -e ./wechat-commands.ts --offline',
      { cwd: tmp, env, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )

    let buf = ''
    let stderrTail = ''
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
      }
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
      const s = String(b)
      if (stderrTail.length < 2000) stderrTail += s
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
    const r = await runE2E()
    const p = (r.passed || {})
    check('E2E: prompt data.disposition === "handled"', p.handled === true, r.hasResponses || r.reason)
    check('E2E: 正文以 -Origin 开头的 prompt 也是 handled', p.handledArgLikeBody === true, r.hasResponses || r.reason)
    check('E2E: 随后 get_state.messageCount === 0', p.messageCountZero === true, r.hasResponses || r.reason)
    check('E2E: ctx.ui.notify 打过「不走模型」短提示', p.notify === true)
    check('E2E: 发送脚本（no-op 桩）被调用两次', p.stubCalls === true)
    check('E2E: 桩收到的 argv 含 -BodyFile', p.stubBodyFileFlag === true)
    check('E2E: 桩收到的 argv 不含 -Body（正文不进 argv）', p.stubNoBodyFlag === true)
    check('E2E: -BodyFile 指向的文件内容 = 正文', p.stubBodyContents === true)
    check('E2E: -BodyFile 文件在 spawn 时真实存在', p.stubBodyFileExisted === true)
    check('E2E: 桩收到的 argv 含 -Origin gateway', p.stubOrigin === true)
    check('E2E: 桩收到的 argv 含 -Ref pi-ext:<sha8>', p.stubRef === true)
    check('E2E: 桩收到的 argv 含 -DedupeKey wechat-pi-ext:<sha8>', p.stubDedupeKey === true)
    check('E2E: 正文临时文件用完即删（桩读到时存在，现在不存在）', p.bodyFileCleaned === true)
    check('E2E: os.tmpdir() 无新增正文临时文件残留', p.noLeftoverBodyTmp === true, r.records)
    if (r.reason) console.log(`[test-ext] E2E 备注：${r.reason}`)
    if (r.stderrTail) console.log(`[test-ext] E2E pi stderr 尾部（仅供排查）：\n${r.stderrTail}`)
    console.log(`[test-ext] pi ${ver} 端到端已执行（RPC，0 token，桩发送脚本，未联网/未调模型）`)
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
