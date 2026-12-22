#!/usr/bin/env node
// Smoke tests for wechat-hub. No network, no real credentials, no Orca required.
//
//   node tests/smoke.mjs
//
// Windows-only checks (wechat-send.ps1 / wechat-ask.ps1) are skipped on other platforms.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HUB = path.join(ROOT, 'wechat-hub.mjs');
const WATCHDOG = path.join(ROOT, 'watchdog.mjs');
const EXAMPLE = path.join(ROOT, 'examples', 'hub.example.json');
const EXAMPLE_SOUL = path.join(ROOT, 'examples', 'gateway-soul.zh.md');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-hub-test-'));
const IS_WIN = process.platform === 'win32';

let pass = 0;
const failures = [];
function check(cond, label, detail) {
  if (cond) {
    pass += 1;
    console.log(`PASS  ${label}`);
  } else {
    failures.push(label);
    console.log(`FAIL  ${label}${detail === undefined ? '' : `  [${detail}]`}`);
  }
}
function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch { return []; }
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function writeFileEnsured(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}
function readConfig() {
  const cfg = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  const files = {
    vendor: path.join(TMP, 'vendor'),
    accounts: path.join(TMP, 'accounts'),
    data: path.join(TMP, 'data'),
    body: path.join(TMP, 'body'),
  };
  for (const d of Object.values(files)) fs.mkdirSync(d, { recursive: true });
  const api = path.join(files.vendor, 'api.js');
  writeFileEnsured(api, [
    'export async function sendMessage() { return { ret: 0, message_id: "stub" } }',
    'export async function getConfig() { return { ret: 0, typing_ticket: "stub-ticket" } }',
    'export async function getUpdates() { return { ret: 0, msgs: [], get_updates_buf: "" } }',
    '',
  ].join('\n'));
  const account = path.join(files.accounts, 'account.json');
  writeFileEnsured(account, JSON.stringify({
    baseUrl: 'https://ilinkai.weixin.qq.com',
    userId: 'test-user-0001',
    token: 'test-token-0123456789',
  }, null, 2) + '\n');
  const cfgPath = path.join(TMP, 'hub.json');
  cfg.accountFile = account;
  cfg.apiJsPath = api;
  cfg.outboxPath = path.join(files.data, 'outbox.jsonl');
  cfg.logPath = path.join(files.data, 'hub-log.jsonl');
  cfg.statePath = path.join(files.data, 'hub-state.json');
  cfg.windowLogPath = path.join(files.data, 'window-log.jsonl');
  cfg.inbound.inboxPath = path.join(files.data, 'inbox.jsonl');
  cfg.inbound.inboxArchivePath = path.join(files.data, 'inbox-archive.jsonl');
  cfg.inbound.inboundStatePath = path.join(files.data, 'inbound-state.json');
  cfg.inbound.dispatch.chatId = '11111111-2222-3333-4444-555555555555';
  cfg.gatewayChatId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  cfg.inbound.enabled = true;
  cfg.coalesceMs = 50;
  cfg.minSendIntervalMs = 50;
  cfg.pollIntervalMs = 100;
  cfg.heartbeatIntervalMs = 500;
  cfg.dryRun = false;
  writeFileEnsured(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  return { cfg, cfgPath, files, api, account };
}

function envFor(ctx) {
  return {
    ...process.env,
    WECHAT_HUB_API_JS: ctx.api,
    WECHAT_HUB_ACCOUNT_DIR: ctx.files.accounts,
    WECHAT_HUB_BODY_DIR: ctx.files.body,
    ORCA_BIN: 'orca',
  };
}

async function waitFor(pred, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(100);
  }
  return pred();
}

async function runHubDryRun(ctx) {
  const child = spawn(process.execPath, [HUB, '--config', ctx.cfgPath, '--dry-run'], {
    env: envFor(ctx), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (b) => { out += b.toString('utf8'); });
  child.stderr.on('data', (b) => { err += b.toString('utf8'); });
  const exited = new Promise((resolve) => child.on('close', (code, sig) => resolve({ code, sig })));
  return { child, exited, stdout: () => out, stderr: () => err };
}

try {
  console.log(`temp: ${TMP}`);
  const ctx = readConfig();

  // 1) wechat-send.ps1: enqueue one message into the temp outbox (Windows only)
  let msgId = '';
  if (IS_WIN) {
    const r1 = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'wechat-send.ps1'),
      '-Level', 'P1', '-Project', 'Smoke', '-Title', 'Smoke test', '-Body', 'dry-run body',
      '-Origin', 'hub', '-Config', ctx.cfgPath, '-DryRun',
    ], { encoding: 'utf8', timeout: 30000 });
    check(r1.status === 0 && r1.stdout.includes('"state":"queued"'), 'wechat-send.ps1 -DryRun prints a queued row', `exit=${r1.status} err=${(r1.stderr || '').slice(0, 120)}`);
    const r2 = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'wechat-send.ps1'),
      '-Level', 'P1', '-Project', 'Smoke', '-Title', 'Smoke test', '-Body', 'dry-run body',
      '-Origin', 'hub', '-Config', ctx.cfgPath,
    ], { encoding: 'utf8', timeout: 30000 });
    const m = /enqueued id=(\S+)/.exec(r2.stdout || '');
    msgId = m ? m[1] : '';
    check(r2.status === 0 && Boolean(msgId), 'wechat-send.ps1 enqueues to the configured outbox', `exit=${r2.status} ${(r2.stderr || '').slice(0, 120)}`);
  } else {
    msgId = 'msg_smoke_0001';
    fs.appendFileSync(ctx.cfg.outboxPath, JSON.stringify({
      id: msgId, level: 'P1', project: 'Smoke', ref: '', type: '', gateId: '',
      dedupeKey: 'Smoke:P1:smoke', title: 'Smoke test', body: 'dry-run body',
      createdAt: new Date().toISOString(), origin: 'hub', state: 'queued', clientId: 'hub-' + msgId.slice(4),
    }) + '\n');
  }

  // 2) hub --dry-run consumes the queued row without network
  const run = await runHubDryRun(ctx);
  const ok = await waitFor(() => {
    const rows = readJsonl(ctx.cfg.outboxPath).filter((r) => r.id === msgId);
    return rows.some((r) => r.state === 'delivered');
  }, 15000);
  run.child.kill();
  const closed = await Promise.race([run.exited, sleep(5000).then(() => null)]);
  if (!closed) {
    run.child.kill('SIGKILL');
    await Promise.race([run.exited, sleep(3000)]);
  }
  console.log(`      hub exited after ${ok ? 'delivery' : 'timeout'} (${closed ? 'code=' + closed.code : 'forced'})`);
  const rows = readJsonl(ctx.cfg.outboxPath).filter((r) => r.id === msgId);
  const delivered = rows.find((r) => r.state === 'delivered');
  check(Boolean(delivered), 'hub --dry-run marks queued message delivered', JSON.stringify(rows.slice(-2)));
  check(Boolean(delivered && /^dryrun:/.test(String(delivered.messageId || ''))), 'dry-run messageId is prefixed dryrun:', delivered && delivered.messageId);
  const log = readJsonl(ctx.cfg.logPath);
  check(log.some((e) => e.event === 'start'), 'hub logs start event');
  check(log.some((e) => e.event === 'inbound_disabled' && e.reason === 'dry_run'), 'inbound is disabled under dry-run');
  check(!log.some((e) => e.event === 'config_error'), 'no config_error on valid config', JSON.stringify(log.filter((e) => e.event === 'config_error').slice(0, 2)));

  // 3) status --json reads the same state read-only
  const st = spawnSync(process.execPath, [HUB, 'status', '--config', ctx.cfgPath, '--json'], { encoding: 'utf8', timeout: 15000, env: envFor(ctx) });
  let stJson = null;
  try { stJson = JSON.parse(st.stdout || ''); } catch { /* ignore */ }
  check(st.status === 0 && stJson && stJson.state && stJson.state.pid, 'hub status --json returns state', `exit=${st.status} ${(st.stderr || '').slice(0, 120)}`);
  check(stJson && Array.isArray(stJson.messages) && stJson.messages.some((m) => m.id === msgId && m.state === 'delivered'), 'status lists the delivered message');

  // 4) trust-anchor mismatch fails closed
  const badDir = path.join(TMP, 'bad');
  fs.mkdirSync(badDir, { recursive: true });
  const badCfg = JSON.parse(JSON.stringify(ctx.cfg));
  badCfg.outboxPath = path.join(badDir, 'outbox.jsonl');
  badCfg.logPath = path.join(badDir, 'hub-log.jsonl');
  badCfg.statePath = path.join(badDir, 'hub-state.json');
  badCfg.inbound.inboxPath = path.join(badDir, 'inbox.jsonl');
  badCfg.inbound.inboxArchivePath = path.join(badDir, 'inbox-archive.jsonl');
  badCfg.inbound.inboundStatePath = path.join(badDir, 'inbound-state.json');
  badCfg.apiJsPath = path.join(badDir, 'other-api.js');
  writeFileEnsured(badCfg.apiJsPath, 'export {}\n');
  const badCfgPath = path.join(TMP, 'bad-hub.json');
  writeFileEnsured(badCfgPath, JSON.stringify(badCfg, null, 2) + '\n');
  const bad = spawnSync(process.execPath, [HUB, '--config', badCfgPath, '--dry-run'], { encoding: 'utf8', timeout: 15000, env: envFor(ctx) });
  const badLog = readJsonl(badCfg.logPath);
  check(bad.status === 1 && badLog.some((e) => e.event === 'config_error' && e.reason === 'trust_check_failed'), 'trust-anchor mismatch refuses to start', `exit=${bad.status} stderr=${(bad.stderr || '').slice(0, 160)}`);

  // 5) watchdog: healthy state -> ok (dry-run); paused -> paused
  const wdDir = path.join(TMP, 'wd');
  fs.mkdirSync(wdDir, { recursive: true });
  const wdCfg = JSON.parse(JSON.stringify(ctx.cfg));
  wdCfg.outboxPath = path.join(wdDir, 'outbox.jsonl');
  wdCfg.logPath = path.join(wdDir, 'hub-log.jsonl');
  wdCfg.statePath = path.join(wdDir, 'hub-state.json');
  writeFileEnsured(wdCfg.outboxPath, '');
  writeFileEnsured(wdCfg.logPath, '');
  const wdCfgPath = path.join(wdDir, 'hub.json');
  writeFileEnsured(wdCfgPath, JSON.stringify(wdCfg, null, 2) + '\n');
  const now = new Date();
  writeFileEnsured(wdCfg.statePath, JSON.stringify({
    handle: 'term_00000000-0000-0000-0000-000000000000',
    pid: process.pid,
    startedAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    inbound: {
      mode: 'live', loopAliveAt: now.toISOString(), lastPollAt: now.toISOString(),
      lastPollOkAt: now.toISOString(), consecutiveFailures: 0, pendingDispatch: 0, bufLen: 0,
    },
  }, null, 2) + '\n');
  const wd = spawnSync(process.execPath, [WATCHDOG, '--once', '--dry-run', '--config', wdCfgPath, '--log-dir', path.join(wdDir, 'log')], { encoding: 'utf8', timeout: 20000 });
  let wdOut = null;
  try { wdOut = JSON.parse((wd.stdout || '').slice((wd.stdout || '').indexOf('{'))); } catch { /* ignore */ }
  check(wd.status === 0 && wdOut && wdOut.action === 'ok', 'watchdog --once --dry-run reports ok for a healthy state', `exit=${wd.status} out=${(wd.stdout || '').slice(-120)}`);
  fs.writeFileSync(path.join(wdDir, 'watchdog.pause'), '');
  const wdPaused = spawnSync(process.execPath, [WATCHDOG, '--once', '--dry-run', '--config', wdCfgPath, '--log-dir', path.join(wdDir, 'log'), '--pause-file', path.join(wdDir, 'watchdog.pause')], { encoding: 'utf8', timeout: 20000 });
  let pausedOut = null;
  try { pausedOut = JSON.parse((wdPaused.stdout || '').slice((wdPaused.stdout || '').indexOf('{'))); } catch { /* ignore */ }
  check(pausedOut && pausedOut.action === 'paused', 'watchdog honors watchdog.pause', `out=${(wdPaused.stdout || '').slice(-80)}`);

  // 6) wechat-ask.ps1: fail-closed + success path with a fake Orca executable (Windows only)
  if (IS_WIN) {
    const askFakeDir = path.join(TMP, 'ask');
    fs.mkdirSync(askFakeDir, { recursive: true });
    const askCfg = JSON.parse(JSON.stringify(ctx.cfg));
    askCfg.gatewayChatId = '';
    const askCfgPath = path.join(askFakeDir, 'hub-bad.json');
    writeFileEnsured(askCfgPath, JSON.stringify(askCfg, null, 2) + '\n');
    const askBad = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'wechat-ask.ps1'),
      '-Text', 'hello', '-Why', 'smoke', '-Config', askCfgPath,
    ], { encoding: 'utf8', timeout: 20000, env: { ...process.env, ORCA_BIN: 'nonexistent-orca' } });
    check(askBad.status === 2, 'wechat-ask.ps1 fails closed when gatewayChatId is missing', `exit=${askBad.status}`);

    // The expected bot name is read from the example SOUL, an independent source: the script
    // under test reads it from hub.json, so a wrong bot name in that config cannot satisfy the
    // assertions below (the earlier version read the expectation back from the same config).
    const expectedBot = String((fs.readFileSync(EXAMPLE_SOUL, 'utf8').split(/\r?\n/)[0].match(/^#\s*(.+?)\s*$/) || [])[1] || '');

    // Fake Orca: records the argv it was called with, then prints the JSON the script expects.
    const argvFile = path.join(askFakeDir, 'fake-orca-argv.json');
    const fakeOrcaJs = path.join(askFakeDir, 'fake-orca.mjs');
    writeFileEnsured(fakeOrcaJs, [
      "import fs from 'node:fs';",
      'fs.writeFileSync(process.env.FAKE_ORCA_ARGV_FILE, JSON.stringify(process.argv.slice(2)));',
      `process.stdout.write('{"ok":true,"result":{"messageId":"msg_test"}}\\n');`,
      '',
    ].join('\n'));
    const fakeOrca = path.join(askFakeDir, 'fake-orca.cmd');
    writeFileEnsured(fakeOrca, `@echo off\r\n"${process.execPath}" "${fakeOrcaJs}" %*\r\n`);
    function runAsk(cfgPath) {
      try { fs.rmSync(argvFile, { force: true }); } catch { /* ignore */ }
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'wechat-ask.ps1'),
        '-Text', 'hello', '-Why', 'smoke', '-Config', cfgPath,
      ], {
        encoding: 'utf8', timeout: 20000,
        env: { ...process.env, ORCA_BIN: fakeOrca, WECHAT_ASK_TMP: askFakeDir, FAKE_ORCA_ARGV_FILE: argvFile },
      });
      let argv = null;
      try { argv = JSON.parse(fs.readFileSync(argvFile, 'utf8')); } catch { /* ignore */ }
      return { r, argv };
    }
    const argValue = (argv, flag) => {
      const i = Array.isArray(argv) ? argv.indexOf(flag) : -1;
      return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
    };

    const askOk = runAsk(ctx.cfgPath);
    check(
      askOk.r.status === 0 && expectedBot !== '' && (askOk.r.stdout || '').includes(`asked to=bot:${expectedBot}`),
      'wechat-ask.ps1 asks the gateway chat via Orca',
      `expected bot=${expectedBot || '(none)'} exit=${askOk.r.status} out=${(askOk.r.stdout || '').slice(0, 160)} err=${(askOk.r.stderr || '').slice(0, 160)}`,
    );
    check(
      argValue(askOk.argv, '--to') === `bot:${expectedBot}` && argValue(askOk.argv, '--type') === 'question' && argValue(askOk.argv, '--chat') === ctx.cfg.gatewayChatId,
      'wechat-ask.ps1 passes --to / --type / --chat to Orca',
      `argv=${JSON.stringify(askOk.argv)}`,
    );

    // Negative guard: with a different bot name in hub.json the script must address THAT bot, so
    // the assertion above really is sensitive to the configured name instead of echoing it back.
    const otherCfg = JSON.parse(JSON.stringify(ctx.cfg));
    otherCfg.inbound.dispatch.botName = 'QA_OTHER_BOT';
    const otherCfgPath = path.join(askFakeDir, 'hub-other.json');
    writeFileEnsured(otherCfgPath, JSON.stringify(otherCfg, null, 2) + '\n');
    const askOther = runAsk(otherCfgPath);
    check(
      askOther.r.status === 0 && argValue(askOther.argv, '--to') === 'bot:QA_OTHER_BOT'
        && !String(askOther.r.stdout || '').includes(`asked to=bot:${expectedBot}`),
      'wechat-ask.ps1 sends to the configured bot, not a fixed one',
      `argv=${JSON.stringify(askOther.argv)} out=${(askOther.r.stdout || '').slice(0, 160)}`,
    );
  } else {
    console.log('SKIP  Windows-only PowerShell checks');
  }

  // 7) the example config and the example SOUL must name the same gateway bot, otherwise a
  // deployer copying the examples sends to a bot that does not exist.
  const soulBot = String((fs.readFileSync(EXAMPLE_SOUL, 'utf8').split(/\r?\n/)[0].match(/^#\s*(.+?)\s*$/) || [])[1] || '');
  check(soulBot !== '' && ctx.cfg.inbound.dispatch.botName === soulBot, 'example config and example SOUL name the same gateway bot', `config=${ctx.cfg.inbound.dispatch.botName} soul=${soulBot || '(none)'}`);

  // 8) deploy/install-startup.ps1 generates a launcher into a temp startup dir (Windows only)
  if (IS_WIN) {
    const startDir = path.join(TMP, 'startup');
    const inst = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'deploy', 'install-startup.ps1'),
      '-HubDir', ROOT, '-StartupDir', startDir,
    ], { encoding: 'utf8', timeout: 20000 });
    const vbs = path.join(startDir, 'WeChatHubSupervisor.vbs');
    const vbsText = fs.existsSync(vbs) ? fs.readFileSync(vbs, 'utf16le') : '';
    check(inst.status === 0 && fs.existsSync(vbs) && vbsText.includes('hub-supervisor.ps1'), 'install-startup generates a Startup launcher', `exit=${inst.status} ${(inst.stderr || '').slice(0, 120)}`);
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('Failed: ' + failures.join(' | '));
  process.exit(1);
}
