// wechat-commands.ts — wechat-hub A2：pi 扩展（Orca chat 侧 `/发 <文字>` 0-token 直发）。
//
// 装法：把本文件与 lib.mjs 一起复制到 `~/.pi/agent/extensions/`（细节见同目录 README.md）。
//
// 工作原理：拦截 pi 的 `input` 事件；命中 `/发 <文字>` 时把正文写进 os.tmpdir() 下的独占临时文件，
// spawn `wechat-send.ps1 -BodyFile <临时文件> …` 入队（argv 里不放正文），删掉临时文件，
// 然后 return `{ action: 'handled' }` —— **不启动任何 run、不进模型、0 token**，会话里 messageCount 不增。
//
// 硬口径：
//   * 任何异常/超时/未知情况 → `{ action: 'continue' }`（fail-open，绝不吞正常消息）。
//   * `event.source` 在 Orca chat 下恒为 `"rpc"`，**不能**区分「人打字」与「agent 投递」；
//     本扩展**不是认证边界**（硬认证在微信中台 A1 侧）。详见 README「A2 残余风险」。
//   * 日志只写 stderr，且只含长度/短哈希，绝不落正文原文。

import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { classify, loadConfig, isPaused, buildSendArgv, writeBodyFile, removeBodyFile } from './lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url)) // 扩展所在目录（决定默认 sendPs1 / pauseFile）
const TAG = '[wechat-commands]'

// 只写结构化短字段：不落正文、不落完整路径以外的隐私内容。
function log(fields: any) {
  try {
    process.stderr.write(`${TAG} ${JSON.stringify(fields)}\n`)
  } catch {
    /* ignore */
  }
}

// 删正文临时文件：Windows 上脚本刚被杀掉时文件可能还被占用 → 短暂重试，最多 ~500ms。
async function cleanupBodyFile(file: string) {
  for (let i = 0; i < 10; i++) {
    if (removeBodyFile(file)) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return false
}

// 执行入队脚本。成功/失败/超时都返回对象，永不抛（抛了外层还有一层 try/catch）。
// 正文只走 `-BodyFile <os.tmpdir() 下的独占临时文件>`（argv 里不放正文），结束后一律删掉。
async function runSend(cfg: any, text: string, cwd: string): Promise<any> {
  let bodyFile: string
  try {
    bodyFile = writeBodyFile(text)
  } catch {
    return { ok: false, reason: 'body_file_error' }
  }
  let argv: any
  try {
    argv = buildSendArgv(cfg, text, { cwd, now: Date.now(), bodyFile })
  } catch {
    await cleanupBodyFile(bodyFile)
    return { ok: false, reason: 'argv_error' }
  }
  try {
    return await spawnAndWait(cfg, argv)
  } finally {
    // 成功 / 非 0 退出 / 超时 / spawn 失败 —— 所有分支都清理，磁盘上不留正文
    await cleanupBodyFile(bodyFile)
  }
}

function spawnAndWait(cfg: any, argv: any): Promise<any> {
  return new Promise((resolve) => {
    let settled = false
    let child: any = null
    let timer: any = null
    const done = (r: any) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    timer = setTimeout(() => {
      try {
        if (child) child.kill()
      } catch {
        /* ignore */
      }
      // 给子进程一点退出时间，避免删临时文件时被占用；随后无论如何计超时
      setTimeout(() => done({ ok: false, reason: 'timeout', sha8: argv.sha8 }), 500)
    }, cfg.timeoutMs)
    try {
      child = spawn(argv.cmd, argv.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch {
      return done({ ok: false, reason: 'spawn_error', sha8: argv.sha8 })
    }
    let out = ''
    try {
      child.stdout.on('data', (b: any) => {
        if (out.length < 4096) out += String(b)
      })
      // stderr 可能含参数片段 → 只丢弃，不落日志
      child.stderr.on('data', () => {})
      child.on('error', () => done({ ok: false, reason: 'spawn_error', sha8: argv.sha8 }))
      child.on('close', (code: number | null) => {
        if (code === 0) done({ ok: true, sha8: argv.sha8, enqueued: /enqueued id=/.test(out) })
        else done({ ok: false, reason: `exit_${String(code)}`, sha8: argv.sha8 })
      })
    } catch {
      done({ ok: false, reason: 'io_error', sha8: argv.sha8 })
    }
  })
}

export default function (pi: any) {
  pi.on('input', async (event: any, ctx: any) => {
    try {
      // ① 只在 idle 时介入：steer / followUp（会话正在跑）一律放行，绝不打断。
      if (event && event.streamingBehavior !== undefined) return { action: 'continue' }

      const cfg = loadConfig(process.env, { here: HERE })

      // ② 暂停开关：暂停文件存在 → 整条 continue（排障/停用无需卸载扩展）。
      if (isPaused(cfg.pauseFile)) return { action: 'continue' }

      const raw = String((event && event.text) ?? '')

      // ③④⑤⑥ 纯逻辑判定（前缀门槛 / 注入前缀 / cwd 白名单 / 命令解析）
      const verdict = classify(raw, ctx && ctx.cwd, cfg)
      if (!verdict || verdict.action !== 'send') return { action: 'continue' }

      // ⑦ 发送脚本必须真实存在，否则 fail-open（不让它变成一次模型调用）
      if (!cfg.sendPs1 || !fs.existsSync(cfg.sendPs1)) {
        log({ event: 'skip_missing_send_script' })
        return { action: 'continue' }
      }

      // ⑧ 执行；失败/超时 → continue（fail-open），日志只落短哈希与原因
      const r = await runSend(cfg, verdict.text, String((ctx && ctx.cwd) || ''))
      log({
        event: r.ok ? 'enqueued' : 'send_failed',
        reason: r.reason || '',
        sha8: r.sha8 || '',
        chars: verdict.chars,
        // 灰度排查用：本次配置是从配置文件补的，还是纯 env（不落任何路径/正文）
        cfgSrc: cfg.configFileExists ? 'file' : 'env',
      })
      if (!r.ok) return { action: 'continue' }

      // ⑨ 成功：一行短提示（避免 Orca 聊天里看着像消息丢了），异常不影响 handled；随后 0 token 收工。
      try {
        if (ctx && ctx.ui && typeof ctx.ui.notify === 'function') ctx.ui.notify('已按指令执行，不走模型', 'info')
      } catch {
        /* ignore */
      }
      return { action: 'handled' }
    } catch {
      // 任何未预期错误：日志不带原文，行为退化成「正常进模型」而不是吞消息。
      log({ event: 'error' })
      return { action: 'continue' }
    }
  })
}
