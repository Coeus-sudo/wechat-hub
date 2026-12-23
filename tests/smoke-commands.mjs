#!/usr/bin/env node
// Command router smoke tests (A1): pure parsing/时间解析 units + the live end-to-end of
// /发 /状态 /发图 /提醒, the crash-recovery rules, and the .gitignore guard.
//
//   node tests/smoke-commands.mjs
//
// A command hit must never spawn Orca, never create a `dispatching` row and never cost a
// token: received(带 command) -> executing -> executed | executed_failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  COMMAND_TABLE, parseCommand, parseRemindTime, splitRemindArgs, formatUsage, loadCommands,
} from '../commands.mjs';
import {
  emptyReminders, upsertReminder, dueReminders, cleanReminders, saveReminders, loadReminders,
} from '../reminders.mjs';
import {
  ROOT, mkTmpContext, cleanup, patchConfig, startHub, stopHub, waitFor, readJsonl, logEvents,
  makeChecker, installFakeOrca, readOrcaCalls, seedLiveInboundState, writeFileEnsured,
  TEST_ACCOUNT_USER, sleep,
} from './helpers.mjs';

const { check, finish } = makeChecker();
const ctxs = [];
function newCtx(opts) { const c = mkTmpContext(opts); ctxs.push(c); return c; }

function textMsg(messageId, text) {
  return {
    message_id: messageId,
    from_user_id: TEST_ACCOUNT_USER,
    to_user_id: TEST_ACCOUNT_USER,
    create_time_ms: Date.now(),
    item_list: [{ type: 1, text_item: { text } }],
  };
}
// 文本 + 图片（caption 形态）：caption 可能恰好以 "/" 或触发词开头
function captionImageMsg(messageId, caption) {
  return {
    ...textMsg(messageId, caption),
    item_list: [
      { type: 1, text_item: { text: caption } },
      { type: 2, image_item: { file_id: 'stub-img-1' } },
    ],
  };
}
function inboxActions(ctx, mid) {
  return readJsonl(ctx.cfg.inbound.inboxPath).filter((r) => r.messageId === mid).map((r) => r.action);
}
function inboxRows(ctx, mid) {
  return readJsonl(ctx.cfg.inbound.inboxPath).filter((r) => r.messageId === mid);
}
function failedReason(ctx, mid) {
  const row = inboxRows(ctx, mid).find((r) => r.action === 'executed_failed');
  return row ? row.reason : null;
}
// Reply rows are linked to the inbound message only by `ref` (their id is generated).
function replyFor(ctx, mid) {
  const rows = readJsonl(ctx.cfg.outboxPath);
  const first = rows.find((r) => r.ref === `inbound:${mid}` && r.ref);
  if (!first) return null;
  const states = rows.filter((r) => r.id === first.id).map((r) => r.state);
  return { first, states, last: states.length ? states[states.length - 1] : null };
}
function mediaRowsFor(ctx, mid) {
  return readJsonl(ctx.cfg.outboxPath).filter((r) => r.ref === `inbound:${mid}` && Array.isArray(r.media));
}
// commands.json fixture: every command enabled unless overridden
function cmdFile(extra) {
  const o = extra || {};
  return {
    version: 1,
    triggers: ['/'],
    commands: {
      发: { enabled: true },
      状态: { enabled: true },
      发图: { enabled: true },
      提醒: { enabled: true },
      ...(o.commands || {}),
    },
    ...(o.media ? { media: o.media } : {}),
    ...(o.acl ? { acl: o.acl } : { acl: { denyWhenBusy: true } }),
  };
}
function fastThrottle(ctx) {
  patchConfig(ctx, { rateLimits: { P0: 0, P1: 0, P2: 0 } });
}
// A link inside sendDir that resolves outside it (file symlink, else a Windows junction).
function mkEscapeLink(ctx, dir) {
  const outsideDir = path.join(ctx.files.media, 'escape-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'escape.jpg');
  fs.writeFileSync(outsideFile, 'outside');
  try {
    const link = path.join(dir, 'escape-link.jpg');
    fs.symlinkSync(outsideFile, link, 'file');
    return link;
  } catch { /* developer mode off: fall through */ }
  try {
    const jump = path.join(dir, 'escape-jump');
    fs.symlinkSync(outsideDir, jump, 'junction');
    return path.join(jump, 'escape.jpg');
  } catch { return null; }
}

try {
  // ==================================================== 0) pure logic (no hub)
  {
    check(JSON.stringify(Object.keys(COMMAND_TABLE)) === JSON.stringify(['发', '状态', '发图', '提醒']),
      'COMMAND_TABLE is exactly the four canonical commands', Object.keys(COMMAND_TABLE).join(','));
    check(Object.isFrozen(COMMAND_TABLE), 'COMMAND_TABLE is frozen (config cannot inject commands)');
    check(formatUsage('提醒').includes('/提醒'), 'formatUsage(提醒) returns the reminder usage');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-hub-cmd-unit-'));
    try {
      const file = path.join(tmp, 'commands.json');
      const missing = loadCommands(path.join(tmp, 'nope.json'), () => {});
      check(missing.ok === false && missing.reason === 'read_failed' && missing.commands['发'].enabled === false,
        'loadCommands: missing file -> ok:false + everything disabled', JSON.stringify(missing.reason));

      writeFileEnsured(file, '{ not json');
      check(loadCommands(file).reason === 'parse_failed', 'loadCommands: bad JSON -> parse_failed');

      const warns = [];
      writeFileEnsured(file, JSON.stringify({
        version: 1,
        triggers: ['/', '@owner'],
        commands: {
          发: { enabled: true, aliases: ['send', 'status'] },
          状态: { enabled: true, level: 'P9', aliases: ['status', '发'] },
          foo: { enabled: true },
          // M2：第 9+ 个别名被截断丢掉后，不应该再占用 usedAliases（否则会挤掉后面的命令）
          发图: { enabled: true, aliases: ['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8', 'x9'] },
          提醒: { enabled: true, aliases: ['x9'] },
        },
        media: {
          allowDirs: [tmp, 'relative-dir', '//host/share', '\\\\host\\share', `${tmp}/../escape`, '/abc', '\\abc', 'C:\\dir', 'D:/dir'],
          maxBytes: 2048,
          allowedExt: ['jpg'],
          maxItemsPerMessage: 2,
        },
        acl: { denyWhenBusy: false },
        extraKey: 1,
      }, null, 2) + '\n');
      const conf = loadCommands(file, (reason, detail) => warns.push(`${reason}:${detail}`));
      check(conf.ok === true && !('foo' in conf.commands) && JSON.stringify(Object.keys(conf.commands)) === JSON.stringify(['发', '状态', '发图', '提醒']),
        'loadCommands: a config-injected command name is ignored', JSON.stringify(Object.keys(conf.commands)));
      check(warns.some((w) => w.startsWith('unknown_command:foo')) && warns.some((w) => w.startsWith('unknown_key:extraKey')),
        'loadCommands: unknown command / unknown key are reported as warnings', JSON.stringify(warns));
      check(conf.triggers[1] === '@owner ', 'loadCommands: "@owner" is normalised to "@owner "', JSON.stringify(conf.triggers));
      check(conf.commands['状态'].level === 'P2', 'loadCommands: invalid level falls back to the table default', conf.commands['状态'].level);
      check(conf.media && conf.media.allowedExt[0] === '.jpg' && conf.media.maxBytes === 2048,
        'loadCommands: media policy keys normalised', JSON.stringify(conf.media));
      // L-b + R1 + R3 + M3：相对路径 / UNC / 双斜杠 / 含 .. / drive-less 根路径（/abc、\abc）全部告警丢弃，
      // 只留「盘符绝对路径」（C:\dir、D:/dir 通过）
      check(JSON.stringify(conf.media.allowDirs) === JSON.stringify([tmp, 'C:\\dir', 'D:/dir'])
        && warns.filter((w) => w === 'invalid_value:media.allowDirs').length === 6,
        'loadCommands: relative / UNC / ../ / drive-less allowDirs entries are warned and dropped',
        JSON.stringify({ allowDirs: conf.media.allowDirs, warns: warns.filter((w) => w.startsWith('invalid_value:media')) }));
      // R4：告警 detail 只有键名，不回显配置里的值原文
      check(warns.every((w) => !w.includes('relative-dir') && !w.includes('host')),
        'loadCommands: warning details never echo the configured value', JSON.stringify(warns));
      // L-a：maxItemsPerMessage 不再是配置键
      check(conf.media.maxItemsPerMessage === undefined
        && warns.some((w) => w.startsWith('unknown_key:media.maxItemsPerMessage')),
        'loadCommands: maxItemsPerMessage is no longer a config key (MVP is always 1)', JSON.stringify(warns));
      // L-d + R2：alias 撞 canonical 命令名、或撞**其它命令已占用**的 alias → 告警丢弃
      //   发 先处理：aliases ['send','status'] → 'status' 是「状态」的？不是 canonical，先占住
      //   状态 后处理：['status','发'] → 'status' 已被「发」占用（R2）、'发' 撞 canonical（L-d）→ 都被丢弃
      check(JSON.stringify(conf.commands['状态'].aliases) === JSON.stringify([])
        && JSON.stringify(conf.commands['发'].aliases) === JSON.stringify(['send', 'status'])
        && warns.filter((w) => w === 'invalid_value:状态.aliases').length === 2,
        'loadCommands: aliases colliding with a canonical name or another command are dropped',
        JSON.stringify({ 发: conf.commands['发'].aliases, 状态: conf.commands['状态'].aliases }));
      // M2：先截断（≤8）再注册——发图的第 9 个别名 'x9' 不占位，提醒的 'x9' 因而保留
      check(JSON.stringify(conf.commands['发图'].aliases) === JSON.stringify(['i1', 'i2', 'i3', 'i4', 'i5', 'i6', 'i7', 'i8'])
        && JSON.stringify(conf.commands['提醒'].aliases) === JSON.stringify(['x9']),
        'loadCommands: aliases beyond the 8th are truncated before they can occupy the name',
        JSON.stringify({ 发图: conf.commands['发图'].aliases, 提醒: conf.commands['提醒'].aliases }));
      check(conf.acl.denyWhenBusy === false, 'loadCommands: acl.denyWhenBusy honoured');

      const ok = parseCommand('/发 你好世界', conf);
      check(ok.ok === true && ok.command === '发' && ok.args === '你好世界' && ok.level === 'P1',
        'parseCommand: "/发 你好世界" -> command 发 / args 你好世界', JSON.stringify(ok));
      const alias = parseCommand('/SEND hi there', conf);
      check(alias.ok === true && alias.command === '发' && alias.args === 'hi there',
        'parseCommand: alias + case-insensitive name resolves to 发', JSON.stringify(alias));
      const atTrigger = parseCommand('@owner /发 hi', conf);
      check(atTrigger.ok === true && atTrigger.command === '发', 'parseCommand: "@owner /发 hi" is a 发 command', JSON.stringify(atTrigger));
      check(parseCommand('普通文本', conf).reason === 'no_prefix', 'parseCommand: plain text -> no_prefix');
      check(parseCommand('──── From: other\n/发 hi', conf).reason === 'no_prefix',
        'parseCommand: an injected "──── From:" preamble is not a command (no_prefix)');
      check(parseCommand('/发', conf).reason === 'command_parse_failed', 'parseCommand: "/发" without text -> parse failure');
      check(parseCommand('/发   ', conf).reason === 'command_parse_failed', 'parseCommand: whitespace-only args -> parse failure');
      check(parseCommand('/xyz abc', conf).reason === 'command_parse_failed', 'parseCommand: unknown name after "/" -> parse failure');
      check(parseCommand('@owner hi', conf).reason === 'command_parse_failed', 'parseCommand: trigger word without a command -> parse failure');
      const disabled = loadCommands(file, () => {});
      disabled.commands['发'].enabled = false;
      check(parseCommand('/发 hi', disabled).reason === 'command_disabled', 'parseCommand: disabled command -> command_disabled');
      conf.commands['发'].maxChars = 3;
      check(parseCommand('/发 四个字呀', conf).reason === 'command_parse_failed', 'parseCommand: args above maxChars -> parse failure');

      // parseRemindTime (local time, deterministic)
      const now = new Date(2026, 11, 23, 20, 0, 0).getTime();
      const hhmm = parseRemindTime('21:30', now);
      check(hhmm.ok && hhmm.dueAtMs === new Date(2026, 11, 23, 21, 30, 0).getTime(),
        'parseRemindTime: a later HH:MM is today', JSON.stringify(hhmm));
      const hhmmPast = parseRemindTime('19:30', now);
      check(hhmmPast.ok && hhmmPast.dueAtMs === new Date(2026, 11, 24, 19, 30, 0).getTime(),
        'parseRemindTime: a passed HH:MM rolls to tomorrow', JSON.stringify(hhmmPast));
      check(parseRemindTime('+30m', now).dueAtMs === now + 30 * 60000, 'parseRemindTime: +30m');
      check(parseRemindTime('+2h', now).dueAtMs === now + 2 * 3600000, 'parseRemindTime: +2h');
      check(parseRemindTime('+45', now).dueAtMs === now + 45000, 'parseRemindTime: bare +N means seconds');
      check(parseRemindTime('2026-12-25 09:00', now).dueAtMs === new Date(2026, 11, 25, 9, 0, 0).getTime(),
        'parseRemindTime: absolute "YYYY-MM-DD HH:MM"');
      check(parseRemindTime('2026-12-25T09:00', now).dueAtMs === new Date(2026, 11, 25, 9, 0, 0).getTime(),
        'parseRemindTime: absolute with a T separator');
      check(parseRemindTime('明天9点', now).error === 'usage', 'parseRemindTime: natural language -> usage');
      check(parseRemindTime('2026-02-30 09:00', now).error === 'usage', 'parseRemindTime: impossible date -> usage');
      check(parseRemindTime('25:00', now).error === 'usage', 'parseRemindTime: 25:00 -> usage');
      check(parseRemindTime('', now).error === 'usage', 'parseRemindTime: empty -> usage');

      const sp1 = splitRemindArgs('21:30 开会');
      const sp2 = splitRemindArgs('2026-12-25 09:00 开会');
      check(sp1 && sp1.when === '21:30' && sp1.text === '开会', 'splitRemindArgs: "HH:MM 事项"', JSON.stringify(sp1));
      check(sp2 && sp2.when === '2026-12-25 09:00' && sp2.text === '开会', 'splitRemindArgs: absolute time keeps its space', JSON.stringify(sp2));
      check(splitRemindArgs('开会') === null, 'splitRemindArgs: missing time -> null');

      // reminders.mjs
      const rfile = path.join(tmp, 'reminders.json');
      let data = emptyReminders();
      const base = { id: 'rem:m1', text: '买牛奶', dueAtMs: now + 1000, level: 'P1', createdAt: 'x', originMid: 'm1' };
      const up1 = upsertReminder(data, base, now);
      const up2 = upsertReminder(up1.data, { ...base, text: '买牛奶（改）' }, now);
      check(up1.ok && up2.replaced === true && up2.data.reminders.length === 1 && up2.data.reminders[0].text === '买牛奶（改）',
        'upsertReminder: the same rem:<mid> id overwrites instead of adding', JSON.stringify(up2.data.reminders));
      check(saveReminders(rfile, up2.data) === true && loadReminders(rfile).data.reminders.length === 1,
        'saveReminders/loadReminders: atomic write round-trips');
      check(dueReminders(up2.data, now).length === 0 && dueReminders(up2.data, now + 2000).length === 1,
        'dueReminders: only entries at/after dueAtMs');
      up2.data.reminders[0].status = 'fired';
      up2.data.reminders[0].firedAt = new Date(now - 10 * 86400000).toISOString();
      check(cleanReminders(up2.data, now, 7).removed === 1, 'cleanReminders: drops entries fired long ago');
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // ============================== 1+2+3) /发: executed, no spawn, reply outbox row, no ack
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 300 });   // short ack delay: it must never arm
    ctx.writeCommands(cmdFile());
    fastThrottle(ctx);
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-cmd-send-1';
    ctx.setUpdates([
      { buf: 'c1', msgs: [textMsg(mid, '/发 你好世界')] },
      { buf: 'c2', msgs: [textMsg(mid, '/发 你好世界')] },   // the same id delivered twice
      { buf: 'c3', msgs: [] },
    ]);
    const run = startHub(ctx);
    const done = await waitFor(() => inboxActions(ctx, mid).includes('duplicate'), 25000);
    await sleep(700);  // longer than ackDelayMs: proves no auto-ack was armed
    await stopHub(run);

    const actions = inboxActions(ctx, mid);
    check(done && actions.join('>') === 'received>executing>executed>duplicate',
      '/发 walks received>executing>executed and the replay is a duplicate', actions.join('>'));
    check(readOrcaCalls(ctx).length === 0, '/发 never spawns Orca (0 token)');
    check(!actions.includes('dispatching'), '/发 never enters the dispatch path', actions.join('>'));

    const received = inboxRows(ctx, mid).find((r) => r.action === 'received');
    check(Boolean(received) && received.command === '发' && received.commandId === `cmd:${mid}`,
      'received row carries command + commandId', JSON.stringify(received));

    const reply = replyFor(ctx, mid);
    check(Boolean(reply) && reply.first.type === 'reply' && reply.first.origin === 'gateway'
      && reply.first.ref === `inbound:${mid}` && reply.first.level === 'P1' && reply.first.body === '你好世界',
      '/发 enqueues origin=gateway / ref=inbound:<mid> / type=reply with the text as body',
      JSON.stringify(reply && reply.first));
    check(Boolean(reply) && reply.last === 'delivered', 'the /发 reply is delivered by the hub', reply && reply.last);

    const outbox = readJsonl(ctx.cfg.outboxPath);
    check(outbox.filter((r) => r.type === 'reply' && r.ref === `inbound:${mid}`).length === 1,
      'the duplicate delivery does not enqueue a second reply');
    check(!outbox.some((r) => r.type === 'inbound-ack') && logEvents(ctx, 'inbound_ack_armed').length === 0,
      'no inbound-ack is armed or sent for an executed command',
      JSON.stringify(logEvents(ctx, 'inbound_ack_armed')));
    check(logEvents(ctx, 'inbound_command_executed').length === 1, 'exactly one inbound_command_executed log event');
  }

  // ================================== 4a) /状态 snapshot (read-only, never spawns)
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000 });
    ctx.writeCommands(cmdFile());
    fastThrottle(ctx);
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-cmd-status-1';
    ctx.setUpdates([{ buf: 'c1', msgs: [textMsg(mid, '/状态')] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const done = await waitFor(() => inboxActions(ctx, mid).includes('executed'), 25000);
    await stopHub(run);

    check(done && inboxActions(ctx, mid).join('>') === 'received>executing>executed',
      '/状态 is executed locally', inboxActions(ctx, mid).join('>'));
    check(readOrcaCalls(ctx).length === 0, '/状态 never spawns Orca');
    const reply = replyFor(ctx, mid);
    check(Boolean(reply) && reply.first.level === 'P2' && String(reply.first.body).includes('类型：command_status')
      && String(reply.first.body).includes('提醒：pending='),
      '/状态 replies with a read-only P2 snapshot', String(reply && reply.first.body).slice(0, 200));
    check(Boolean(reply) && !String(reply.first.body).includes(ctx.tmp),
      'the status snapshot contains no absolute path', String(reply && reply.first.body));
  }

  // ============================ 4b) denyWhenBusy: write commands refused, /状态 still works
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000 });
    ctx.writeCommands(cmdFile());
    fastThrottle(ctx);
    patchConfig(ctx, {
      inbound: { ...ctx.cfg.inbound, dispatch: { ...ctx.cfg.inbound.dispatch, maxPendingDispatch: 1 } },
    });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const midText = 'mid-busy-text';
    const midCmd = 'mid-busy-cmd';
    const midStatus = 'mid-busy-status';
    ctx.setUpdates([
      { buf: 'c1', msgs: [textMsg(midText, '普通文本A'), textMsg(midCmd, '/发 忙吗')] },
      { buf: 'c2', msgs: [textMsg(midStatus, '/状态')] },
      { buf: 'c3', msgs: [] },
    ]);
    const run = startHub(ctx);
    const done = await waitFor(() => inboxActions(ctx, midCmd).includes('executed_failed')
      && inboxActions(ctx, midStatus).includes('executed'), 25000);
    await stopHub(run);

    check(done && failedReason(ctx, midCmd) === 'command_busy',
      'denyWhenBusy: a write command is refused while the dispatch queue is full',
      `${inboxActions(ctx, midCmd).join('>')} / ${failedReason(ctx, midCmd)}`);
    const busyReply = replyFor(ctx, midCmd);
    check(Boolean(busyReply) && String(busyReply.first.body).includes('忙，稍后再试'),
      'a refused command still tells the owner why', String(busyReply && busyReply.first.body));
    check(inboxActions(ctx, midStatus).join('>') === 'received>executing>executed',
      'denyWhenBusy does not block the read-only /状态', inboxActions(ctx, midStatus).join('>'));
    check(inboxActions(ctx, midText).includes('dispatched'), 'plain text still dispatches while busy',
      inboxActions(ctx, midText).join('>'));
  }

  // ======================================= 5) /发图: whitelist via commands.json
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000, adapter: { sendMedia: true } });
    const sendDir = path.join(ctx.files.media, 'send');
    const okFile = ctx.mkMediaFile('cmd-ok.jpg', 64);
    const bigFile = ctx.mkMediaFile('cmd-big.jpg', 4096);
    const txtFile = path.join(sendDir, 'cmd-note.txt');
    fs.writeFileSync(txtFile, 'x');
    const outside = path.join(ctx.files.media, 'cmd-outside.jpg');
    fs.writeFileSync(outside, 'x');
    // C2 单源：hub.json.media 只放运行参数；媒体策略只在 commands.json.media
    patchConfig(ctx, { media: { ...ctx.cfg.media, quotaPerHour: 0, minSendIntervalMs: 0 } });
    fastThrottle(ctx);
    ctx.writeCommands(cmdFile({ media: { allowDirs: [sendDir], maxBytes: 1024, allowedExt: ['.jpg'] } }));
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);

    const escape = mkEscapeLink(ctx, sendDir);
    const cases = [
      { mid: 'mid-pic-ok', arg: okFile, expect: null },
      { mid: 'mid-pic-outside', arg: outside, expect: 'media_not_allowed' },
      { mid: 'mid-pic-dotdot', arg: `${sendDir}${path.sep}..${path.sep}..${path.sep}secret.jpg`, expect: 'media_not_allowed' },
      { mid: 'mid-pic-big', arg: bigFile, expect: 'media_too_large' },
      { mid: 'mid-pic-txt', arg: txtFile, expect: 'media_bad_ext' },
      { mid: 'mid-pic-missing', arg: path.join(sendDir, 'nope.jpg'), expect: 'media_not_found' },
    ];
    if (escape) cases.push({ mid: 'mid-pic-link', arg: escape, expect: 'media_not_allowed' });
    else console.log('SKIP  /发图 symlink escape (cannot create links on this machine)');

    ctx.setUpdates([
      { buf: 'c1', msgs: cases.map((c) => textMsg(c.mid, `/发图 ${c.arg}`)) },
      { buf: 'c2', msgs: [] },
    ]);
    const run = startHub(ctx);
    const done = await waitFor(() => cases.every((c) => inboxActions(ctx, c.mid).includes('executed')
      || inboxActions(ctx, c.mid).includes('executed_failed')), 25000);
    const delivered = await waitFor(() => {
      const r = replyFor(ctx, 'mid-pic-ok');
      return Boolean(r) && r.last === 'delivered';
    }, 25000);
    await stopHub(run);

    check(done && inboxActions(ctx, 'mid-pic-ok').includes('executed'),
      '/发图 with a whitelisted file is executed (policy comes from commands.json.media only)',
      inboxActions(ctx, 'mid-pic-ok').join('>'));
    const mediaRows = mediaRowsFor(ctx, 'mid-pic-ok');
    check(mediaRows.length === 1 && mediaRows[0].media[0].path === okFile && mediaRows[0].origin === 'gateway',
      '/发图 enqueues one gateway media row with the validated path', JSON.stringify(mediaRows[0]));
    check(delivered, 'the queued image is delivered through the WP1 media path', Boolean(replyFor(ctx, 'mid-pic-ok')));
    const sent = readJsonl(path.join(ctx.files.stub, 'sendmedia-log.jsonl'));
    check(sent.length === 1 && sent[0].name === 'cmd-ok.jpg', 'the adapter received the basename only', JSON.stringify(sent));

    for (const c of cases.slice(1)) {
      check(failedReason(ctx, c.mid) === c.expect,
        `/发图 rejects ${c.mid} with ${c.expect}`, `${failedReason(ctx, c.mid)} / ${inboxActions(ctx, c.mid).join('>')}`);
      check(mediaRowsFor(ctx, c.mid).length === 0,
        `a rejected /发图 (${c.expect}) never reaches the outbox as a media row`);
      const r = replyFor(ctx, c.mid);
      check(Boolean(r) && String(r.first.body).includes('/发图'), `a rejected /发图 (${c.expect}) replies with usage`);
    }
    check(readOrcaCalls(ctx).length === 0, '/发图 never spawns Orca');
  }

  // ======= 5b) C2 单源负向：策略键写在 hub.json.media → 只告警 + 忽略（fail-closed）
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000, adapter: { sendMedia: true } });
    const sendDir = path.join(ctx.files.media, 'send');
    const okFile = ctx.mkMediaFile('legacy-policy.jpg', 64);
    // 升级前的旧写法：策略键挂在 hub.json.media 里
    patchConfig(ctx, {
      media: {
        ...ctx.cfg.media, allowDirs: [sendDir], maxBytes: 1048576, maxItemsPerMessage: 3,
        quotaPerHour: 0, minSendIntervalMs: 0,
      },
    });
    fastThrottle(ctx);
    ctx.writeCommands(cmdFile()); // commands.json 没有 media 块 → allowDirs 为空
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-pic-legacy';
    ctx.setUpdates([{ buf: 'c1', msgs: [textMsg(mid, `/发图 ${okFile}`)] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const done = await waitFor(() => inboxActions(ctx, mid).includes('executed_failed'), 25000);
    await stopHub(run);

    check(done && failedReason(ctx, mid) === 'media_not_allowed',
      'C2: hub.json.media.allowDirs is ignored (fail-closed) — /发图 is refused',
      `${inboxActions(ctx, mid).join('>')} / ${failedReason(ctx, mid)}`);
    const moved = logEvents(ctx, 'config_error').filter((e) => e.reason === 'unknown_key_media_policy_moved');
    check(moved.length >= 1 && moved.some((e) => e.key === 'media.allowDirs'),
      'C2: a policy key in hub.json.media raises unknown_key_media_policy_moved',
      JSON.stringify(moved));
    const unknownSub = logEvents(ctx, 'config_error').filter((e) => e.reason === 'unknown_key' && e.key === 'media.maxItemsPerMessage');
    check(unknownSub.length === 1,
      'hub.json.media: a removed/unknown sub key (maxItemsPerMessage) raises unknown_key', JSON.stringify(unknownSub));
    check(mediaRowsFor(ctx, mid).length === 0, 'C2: an ignored hub.json policy never produces a media row');
    check(!fs.existsSync(path.join(ctx.files.stub, 'sendmedia-log.jsonl')),
      'C2: an ignored hub.json policy never calls sendMedia');
  }

  // ===== 1b) 带图片的 caption 恰好撞上指令前缀 → 仍走原分发路径（不丢图、不当指令）
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000, adapter: { downloadMedia: true } });
    ctx.writeCommands(cmdFile());
    fastThrottle(ctx);
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const midCaption = 'mid-cap-cmd';
    const midPlain = 'mid-plain-cmd';
    ctx.setUpdates([
      { buf: 'c1', msgs: [captionImageMsg(midCaption, '/发 你好'), textMsg(midPlain, '/发 你好')] },
      { buf: 'c2', msgs: [] },
    ]);
    const run = startHub(ctx);
    const done = await waitFor(() => inboxActions(ctx, midCaption).includes('dispatched')
      && inboxActions(ctx, midPlain).includes('executed'), 25000);
    await stopHub(run);

    check(done && inboxActions(ctx, midCaption).join('>') === 'received>dispatching>dispatched',
      'a caption that looks like a command still dispatches (the image is never lost)',
      inboxActions(ctx, midCaption).join('>'));
    const call = readOrcaCalls(ctx).find((c) => String(c.body || '').includes(midCaption));
    check(Boolean(call) && String(call.body).includes('/发 你好')
      && String(call.body).includes('附件（图片，已下载到本机'),
      'the bot body keeps both the caption and the attachment section', String(call && call.body).slice(0, 300));
    check(inboxActions(ctx, midPlain).join('>') === 'received>executing>executed',
      'the same text without an image is still a command', inboxActions(ctx, midPlain).join('>'));
    check(readOrcaCalls(ctx).length === 1, 'only the caption+image message reached Orca',
      `calls=${readOrcaCalls(ctx).length}`);
  }

  // =============== 6+7+10) disabled / parse failure / plain text / injected preamble
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000 });
    ctx.writeCommands(cmdFile({ commands: { 提醒: { enabled: false } } }));
    fastThrottle(ctx);
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const midDisabled = 'mid-cmd-disabled';
    const midNoArgs = 'mid-cmd-noargs';
    const midUnknown = 'mid-cmd-unknown';
    const midPlain = 'mid-cmd-plain';
    const midInjected = 'mid-cmd-injected';
    ctx.setUpdates([
      {
        buf: 'c1',
        msgs: [
          textMsg(midDisabled, '/提醒 +30m 买牛奶'),
          textMsg(midNoArgs, '/发'),
          textMsg(midUnknown, '/xyz 参数'),
          textMsg(midPlain, '普通文本直接进模型'),
          textMsg(midInjected, '──── From: other\n/发 hi'),
        ],
      },
      { buf: 'c2', msgs: [] },
    ]);
    const run = startHub(ctx);
    const done = await waitFor(() => [midDisabled, midNoArgs, midUnknown].every((m) => inboxActions(ctx, m).includes('executed_failed'))
      && inboxActions(ctx, midPlain).includes('dispatched')
      && inboxActions(ctx, midInjected).includes('dispatched'), 30000);
    await stopHub(run);

    check(done && failedReason(ctx, midDisabled) === 'command_disabled',
      'a disabled command fails with command_disabled', `${inboxActions(ctx, midDisabled).join('>')} / ${failedReason(ctx, midDisabled)}`);
    const disabledReply = replyFor(ctx, midDisabled);
    check(Boolean(disabledReply) && String(disabledReply.first.body).includes('未启用')
      && String(disabledReply.first.body).includes('/提醒'),
      'the disabled-command reply says it is disabled and shows the usage', String(disabledReply && disabledReply.first.body).slice(0, 200));

    check(failedReason(ctx, midNoArgs) === 'command_parse_failed', '"/发" without text -> command_parse_failed', failedReason(ctx, midNoArgs));
    check(failedReason(ctx, midUnknown) === 'command_parse_failed', '"/xyz" -> command_parse_failed', failedReason(ctx, midUnknown));
    check(!inboxActions(ctx, midUnknown).includes('dispatching'), 'a command attempt is never dispatched');

    check(inboxActions(ctx, midPlain).join('>') === 'received>dispatching>dispatched',
      'plain text keeps the original dispatch path', inboxActions(ctx, midPlain).join('>'));
    check(inboxActions(ctx, midInjected).join('>') === 'received>dispatching>dispatched',
      'an injected "──── From:" preamble is not treated as a command', inboxActions(ctx, midInjected).join('>'));
    check(readOrcaCalls(ctx).length === 2, 'only the two plain messages reached Orca', `calls=${readOrcaCalls(ctx).length}`);
    const injectedCall = readOrcaCalls(ctx).find((c) => String(c.body || '').includes(midInjected));
    check(Boolean(injectedCall) && String(injectedCall.body).includes('/发 hi'),
      'the injected text is forwarded verbatim on the normal path');
  }

  // ============================ 8+9) /提醒: pending -> fired, and natural language -> usage
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000 });
    ctx.writeCommands(cmdFile());
    fastThrottle(ctx);
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-rem-1';
    const midBad = 'mid-rem-bad';
    ctx.setUpdates([
      { buf: 'c1', msgs: [textMsg(mid, '/提醒 +2s 买牛奶'), textMsg(midBad, '/提醒 明天9点 开会')] },
      { buf: 'c2', msgs: [] },
    ]);
    const startedAt = Date.now();
    const run = startHub(ctx);
    const executed = await waitFor(() => inboxActions(ctx, mid).includes('executed'), 25000);
    const table1 = ctx.readReminders();
    const fired = await waitFor(() => {
      const d = ctx.readReminders();
      return Boolean(d && d.reminders.some((r) => r.id === `rem:${mid}` && r.status === 'fired'));
    }, 20000);
    const outbox = readJsonl(ctx.cfg.outboxPath);
    await stopHub(run);

    check(executed, '/提醒 is executed locally', inboxActions(ctx, mid).join('>'));
    check(Boolean(table1) && table1.reminders.some((r) => r.id === `rem:${mid}` && r.status === 'pending'
      && r.text === '买牛奶' && r.level === 'P1' && r.originMid === mid),
      '/提醒 +2s lands a pending reminder in reminders.json', JSON.stringify(table1 && table1.reminders));
    const due = table1 ? table1.reminders.find((r) => r.id === `rem:${mid}`) : null;
    check(Boolean(due) && due.dueAtMs >= startedAt + 1500 && due.dueAtMs <= startedAt + 60000,
      'the due time is roughly now+2s', due && due.dueAtMs);

    check(fired, 'the reminder fires on a later tick and is marked fired', JSON.stringify(ctx.readReminders()));
    const firedRow = (ctx.readReminders() || { reminders: [] }).reminders.find((r) => r.id === `rem:${mid}`);
    check(Boolean(firedRow) && Boolean(firedRow.firedAt), 'the fired reminder keeps firedAt', JSON.stringify(firedRow));
    const reminderRow = outbox.find((r) => r.type === 'reminder' && r.ref === `reminder:rem:${mid}`);
    check(Boolean(reminderRow) && reminderRow.level === 'P1' && reminderRow.body === '买牛奶' && reminderRow.origin === 'hub',
      'the reminder is enqueued as a P1 outbox row with the reminder text', JSON.stringify(reminderRow));
    check(logEvents(ctx, 'reminders_loaded').length === 1 && logEvents(ctx, 'reminder_fired').length === 1,
      'reminder_loaded + reminder_fired are logged once', JSON.stringify(logEvents(ctx, 'reminder_fired')));

    check(failedReason(ctx, midBad) === 'command_parse_failed',
      '/提醒 明天9点 -> command_parse_failed (natural language is not parsed)', failedReason(ctx, midBad));
    const badReply = replyFor(ctx, midBad);
    check(Boolean(badReply) && String(badReply.first.body).includes('用法：/提醒'),
      'a bad /提醒 replies with the usage text', String(badReply && badReply.first.body).slice(0, 200));
    const after = ctx.readReminders();
    check(Boolean(after) && !after.reminders.some((r) => r.originMid === midBad),
      'a bad /提醒 does not create a reminder', JSON.stringify(after && after.reminders.map((r) => r.originMid)));
  }

  // ============================================= crash recovery of a command attempt
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000 });
    ctx.writeCommands(cmdFile());
    fastThrottle(ctx);
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const midReceived = 'mid-cmd-recover-received';
    const midExecuting = 'mid-cmd-recover-executing';
    const now = new Date().toISOString();
    fs.mkdirSync(path.dirname(ctx.cfg.inbound.inboxPath), { recursive: true });
    fs.appendFileSync(ctx.cfg.inbound.inboxPath, JSON.stringify({
      at: now, action: 'received', mode: 'live', messageId: midReceived,
      command: '发', commandId: `cmd:${midReceived}`, text: '/发 hi', textLen: 6,
    }) + '\n');
    fs.appendFileSync(ctx.cfg.inbound.inboxPath, JSON.stringify({
      at: now, action: 'executing', mode: 'live', messageId: midExecuting,
      command: '发', commandId: `cmd:${midExecuting}`,
    }) + '\n');
    ctx.setUpdates([{ buf: 'c1', msgs: [] }]);
    const run = startHub(ctx);
    const done = await waitFor(() => [midReceived, midExecuting].every((m) => inboxActions(ctx, m).includes('executed_unknown')), 20000);
    // 恢复路径同样是「先写终态行、再 alertOnce 追加 outbox 告警」，所以先等告警落地再停进程
    const p0Rows = () => readJsonl(ctx.cfg.outboxPath)
      .filter((r) => r.level === 'P0' && String(r.dedupeKey || '').includes('executed_unknown'));
    const alerted = await waitFor(() => p0Rows().length > 0, 20000);
    await stopHub(run);

    check(done, 'received+command and executing both recover as executed_unknown',
      `${inboxActions(ctx, midReceived).join('>')} / ${inboxActions(ctx, midExecuting).join('>')}`);
    const r1 = inboxRows(ctx, midReceived).find((r) => r.action === 'executed_unknown');
    const r2 = inboxRows(ctx, midExecuting).find((r) => r.action === 'executed_unknown');
    check(Boolean(r1) && r1.reason === 'recover_after_received', 'received+command -> recover_after_received', JSON.stringify(r1));
    check(Boolean(r2) && r2.reason === 'recover_after_executing', 'executing -> recover_after_executing', JSON.stringify(r2));
    check(!inboxActions(ctx, midReceived).includes('dispatching') && readOrcaCalls(ctx).length === 0,
      'a recovered command is never re-run or dispatched');
    const p0 = p0Rows();
    check(alerted && p0.length > 0, 'recovered commands raise a P0 alert', JSON.stringify(p0.map((r) => r.title)));
  }

  // ==================================================== .gitignore negative guard
  {
    const gi = spawnSync('git', ['check-ignore', '-v', 'commands.json', 'reminders.json', 'media/photo.jpg'], {
      cwd: ROOT, encoding: 'utf8',
    });
    if (gi.error) {
      console.log('SKIP  .gitignore guard (git not available)');
    } else {
      check(gi.status === 0
        && /commands\.json/.test(gi.stdout)
        && /reminders\.json/.test(gi.stdout)
        && /media\//.test(gi.stdout),
        '.gitignore ignores commands.json / reminders.json / media/', (gi.stdout || '').trim().slice(0, 200));
    }
  }
} finally {
  cleanup(ctxs);
}

finish();
