#!/usr/bin/env node
// Media smoke tests.
//
// WP1 covers the outbound half: adapter v2 (`sendMedia` optional export), the
// `validateSendPath` whitelist family, media quota/interval, and the "hub never
// retries media" rule. WP2 covers the inbound half: image download, the fixed
// attachment section in the dispatch body, download_failed terminal states,
// media_only_unsupported drops and the inbound directory sweep.
//
//   node tests/smoke-media.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateSendPath, classifyMediaError, sweepMediaDir, inboundDirOf } from '../media.mjs';
import {
  mkTmpContext, cleanup, patchConfig, startHub, stopHub, waitFor, readJsonl, logEvents,
  makeChecker, appendOutboxRow, rowsFor, lastStateFor, givenUpReason,
  installFakeOrca, readOrcaCalls, seedLiveInboundState, TEST_ACCOUNT_USER, sleep,
} from './helpers.mjs';

const { check, finish } = makeChecker();
const ctxs = [];
function newCtx(opts) { const c = mkTmpContext(opts); ctxs.push(c); return c; }

function sendDirOf(ctx) { return path.join(ctx.files.media, 'send'); }

// 复审 C2（单源）：媒体策略 4 键只在 commands.json.media；hub.json.media 只放运行参数。
function policyCfg(ctx, extra) {
  return {
    allowDirs: [sendDirOf(ctx)],
    maxBytes: 1048576,
    allowedExt: ['.jpg'],
    ...(extra || {}),
  };
}
function setupMedia(ctx, opts) {
  const o = opts || {};
  ctx.writeCommands({ version: 1, triggers: ['/'], commands: {}, media: policyCfg(ctx, o.policy) });
  patchConfig(ctx, {
    media: {
      ...ctx.cfg.media,
      quotaPerHour: 0,
      minSendIntervalMs: 0,
      timeoutMs: 7000,
      ...(o.runtime || {}),
    },
  });
}

// 告警行是在终态行之后才追加到 outbox 的（appendInbox → logEvent → alertOnce），跨进程有微窗口：
// 断言 outbox 里的 alert 之前必须**先等它落地**，不能只等 inbox 终态就 stopHub。
function alertRowFor(ctx, needle) {
  return readJsonl(ctx.cfg.outboxPath)
    .find((r) => r.type === 'alert' && String(r.dedupeKey || '').includes(needle)) || null;
}
function waitForAlert(ctx, needle, timeoutMs) {
  return waitFor(() => Boolean(alertRowFor(ctx, needle)), timeoutMs || 20000);
}

// Union of every string value in a status row: used to prove no absolute path leaks.
function rowText(row) { return Object.values(row || {}).filter((v) => typeof v === 'string').join('\n'); }

// A symlink (or, unprivileged on Windows, a directory junction) that escapes the whitelist.
function mkSymlinkEscape(ctx, dir) {
  const outsideDir = path.join(ctx.files.media, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'hidden.jpg');
  fs.writeFileSync(outsideFile, 'not-in-whitelist');
  try {
    const link = path.join(dir, 'link.jpg');
    fs.symlinkSync(outsideFile, link, 'file');
    return link;
  } catch { /* needs developer mode on Windows: fall through */ }
  try {
    const jump = path.join(ctx.files.media, 'jump');
    fs.symlinkSync(outsideDir, jump, 'junction');
    return path.join(jump, 'hidden.jpg');
  } catch { return null; }
}

try {
  // ---------------------------------------------- 0) validateSendPath (unit)
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const dir = sendDirOf(ctx);
    const ok = ctx.mkMediaFile('unit-ok.jpg', 16);
    const allow = [dir];

    const good = validateSendPath(ok, allow, 1024, ['.jpg']);
    check(good.ok && good.ext === '.jpg' && good.mime === 'image/jpeg' && good.bytes === 16,
      'validateSendPath accepts a whitelisted image', JSON.stringify(good));

    const outside = path.join(ctx.files.media, 'outside.jpg');
    fs.writeFileSync(outside, 'x');
    check(validateSendPath(outside, allow, 1024, ['.jpg']).reason === 'media_not_allowed',
      'validateSendPath rejects an absolute path outside allowDirs');

    check(validateSendPath(`${dir}${path.sep}..${path.sep}..${path.sep}secret.jpg`, allow, 1024, ['.jpg']).reason === 'media_not_allowed',
      'validateSendPath rejects a .. escape before touching the filesystem');

    check(validateSendPath(path.join(dir, 'missing.jpg'), allow, 1024, ['.jpg']).reason === 'media_not_found',
      'validateSendPath reports media_not_found for a missing file');

    // 安全 M1：UNC / 设备路径必须在词法层就拒。返回 media_not_allowed（而不是 media_not_found）
    // 同时证明没有对 \\host\\share 触发 realpath/stat（那才会走 SMB）。
    check(validateSendPath('\\\\host\\share\\x.png', allow, 1024, ['.jpg']).reason === 'media_not_allowed',
      'M1: a UNC path (backslash form) is rejected lexically');
    check(validateSendPath('//host/share/x.png', allow, 1024, ['.jpg']).reason === 'media_not_allowed',
      'M1: a UNC path (slash form) is rejected lexically');

    const big = ctx.mkMediaFile('unit-big.jpg', 4096);
    check(validateSendPath(big, allow, 1024, ['.jpg']).reason === 'media_too_large',
      'validateSendPath rejects a file above maxBytes');

    const txt = path.join(dir, 'unit-note.txt');
    fs.writeFileSync(txt, 'x');
    check(validateSendPath(txt, allow, 1024, ['.jpg']).reason === 'media_bad_ext',
      'validateSendPath rejects an extension outside allowedExt');

    check(validateSendPath(ok, [], 1024, ['.jpg']).reason === 'media_not_allowed',
      'empty allowDirs refuses everything (default = media disabled)');

    const escape = mkSymlinkEscape(ctx, dir);
    if (escape) {
      check(validateSendPath(escape, allow, 1024, ['.jpg']).reason === 'media_not_allowed',
        'validateSendPath rejects a symlink that resolves outside allowDirs');
    } else {
      console.log('SKIP  symlink escape (cannot create links on this machine)');
    }

    check(classifyMediaError({ errcode: -14 }) === 'auth_invalid', 'classifyMediaError: errcode -14 -> auth_invalid');
    check(classifyMediaError({ phase: 'upload', message: 'upload failed' }) === 'media_upload_failed',
      'classifyMediaError: upload phase -> media_upload_failed');
    check(classifyMediaError({ message: 'getuploadurl 500' }, { timeout: true }) === 'media_upload_timeout',
      'classifyMediaError: upload + timeout -> media_upload_timeout');
    check(classifyMediaError({ ret: 3, errcode: 0 }) === 'send_rejected', 'classifyMediaError: other failures -> send_rejected');
  }

  // ------------------------------ 1+2) happy path: delivered row + audit fields
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const file = ctx.mkMediaFile('pic-one.jpg', 2048);
    setupMedia(ctx);
    appendOutboxRow(ctx, { id: 'msg_media_ok_1', body: '', media: [{ path: file, mime: 'image/jpeg', kind: 'image' }] });
    appendOutboxRow(ctx, { id: 'msg_media_ok_2', body: 'short caption', media: [{ path: file }] });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_ok_1') === 'delivered'
      && lastStateFor(ctx, 'msg_media_ok_2') === 'delivered', 25000);
    await stopHub(run);

    check(done, 'media row with an empty body is delivered (not body_empty)',
      `${lastStateFor(ctx, 'msg_media_ok_1')} / ${lastStateFor(ctx, 'msg_media_ok_2')}`);
    check(!rowsFor(ctx, 'msg_media_ok_1').some((r) => r.reason === 'body_empty'),
      'media row never reaches given_up(body_empty)', JSON.stringify(rowsFor(ctx, 'msg_media_ok_1')));
    check(
      rowsFor(ctx, 'msg_media_ok_1').map((r) => r.state).join('>') === 'queued>sending>delivered',
      'media row walks queued>sending>delivered',
      rowsFor(ctx, 'msg_media_ok_1').map((r) => r.state).join('>'),
    );

    const delivered = rowsFor(ctx, 'msg_media_ok_1').find((r) => r.state === 'delivered');
    check(
      Boolean(delivered) && delivered.mediaName === 'pic-one.jpg' && delivered.mediaBytes === 2048 && delivered.mediaKind === 'image',
      'delivered row carries mediaName/mediaBytes/mediaKind',
      JSON.stringify(delivered),
    );
    const sending = rowsFor(ctx, 'msg_media_ok_1').find((r) => r.state === 'sending');
    check(Boolean(sending) && sending.mediaName === 'pic-one.jpg' && sending.mediaBytes === 2048,
      'sending row carries the same audit fields', JSON.stringify(sending));

    const dir = sendDirOf(ctx).toLowerCase();
    const allStatusText = rowsFor(ctx, 'msg_media_ok_1').concat(rowsFor(ctx, 'msg_media_ok_2')).map(rowText).join('\n').toLowerCase();
    check(!allStatusText.includes(dir) && !delivered.path,
      'no absolute path appears in any status row (basename only)',
      allStatusText.slice(0, 300));
    const logText = fs.readFileSync(ctx.cfg.logPath, 'utf8').toLowerCase();
    check(!logText.includes(dir), 'no absolute path appears in hub-log.jsonl');

    const sends = readJsonl(path.join(ctx.files.stub, 'sendmedia-log.jsonl'));
    check(sends.length === 2 && sends.every((s) => s.name === 'pic-one.jpg'),
      'stub sendMedia called once per media row, with the basename only', JSON.stringify(sends));
    check(sends.every((s) => s.timeoutMs === 7000),
      'sendMedia gets media.timeoutMs, not sendTimeoutMs', JSON.stringify(sends.map((s) => s.timeoutMs)));
  }

  // -------------------------- 3+8) adapter without sendMedia: degrade, don't die
  {
    const ctx = newCtx({ adapter: {} }); // only sendMessage/getConfig/getUpdates
    const file = ctx.mkMediaFile('pic-unsup.jpg', 128);
    setupMedia(ctx);
    appendOutboxRow(ctx, { id: 'msg_media_unsup', body: '', media: [{ path: file }] });
    appendOutboxRow(ctx, { id: 'msg_text_after_media', body: 'plain text still works' });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_unsup') === 'given_up'
      && lastStateFor(ctx, 'msg_text_after_media') === 'delivered', 25000);
    await stopHub(run);

    check(done, 'adapter without sendMedia: media row given_up, text row still delivered',
      `${lastStateFor(ctx, 'msg_media_unsup')} / ${lastStateFor(ctx, 'msg_text_after_media')}`);
    check(givenUpReason(ctx, 'msg_media_unsup') === 'media_unsupported',
      'missing sendMedia degrades to given_up(media_unsupported)', givenUpReason(ctx, 'msg_media_unsup'));
    check(!rowsFor(ctx, 'msg_media_unsup').some((r) => r.state === 'sending'),
      'media_unsupported is decided before any sending row', JSON.stringify(rowsFor(ctx, 'msg_media_unsup')));
    check(
      logEvents(ctx, 'start').length === 1
        && !logEvents(ctx, 'config_error').some((e) => e.reason === 'api_module_load_failed'),
      'legacy 3-export adapter starts without api_module_load_failed',
      JSON.stringify(logEvents(ctx, 'config_error')),
    );
  }

  // ------------------------------------------ 4) whitelist / size / ext negatives
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const dir = sendDirOf(ctx);
    const bigFile = ctx.mkMediaFile('pic-big.jpg', 4096);
    const txtFile = path.join(dir, 'pic-note.txt');
    fs.writeFileSync(txtFile, 'x');
    const outsideFile = path.join(ctx.files.media, 'pic-outside.jpg');
    fs.writeFileSync(outsideFile, 'x');
    setupMedia(ctx, { policy: { maxBytes: 1024 } });
    appendOutboxRow(ctx, { id: 'msg_media_outside', body: '', media: [{ path: outsideFile }] });
    appendOutboxRow(ctx, { id: 'msg_media_dotdot', body: '', media: [{ path: `${dir}${path.sep}..${path.sep}..${path.sep}secret.jpg` }] });
    appendOutboxRow(ctx, { id: 'msg_media_big', body: '', media: [{ path: bigFile }] });
    appendOutboxRow(ctx, { id: 'msg_media_ext', body: '', media: [{ path: txtFile }] });
    const escape = mkSymlinkEscape(ctx, dir);
    if (escape) appendOutboxRow(ctx, { id: 'msg_media_link', body: '', media: [{ path: escape }] });
    const ids = ['msg_media_outside', 'msg_media_dotdot', 'msg_media_big', 'msg_media_ext']
      .concat(escape ? ['msg_media_link'] : []);

    const run = startHub(ctx);
    const done = await waitFor(() => ids.every((id) => lastStateFor(ctx, id) === 'given_up'), 25000);
    await stopHub(run);

    check(done, 'all rejected media paths end in given_up', JSON.stringify(ids.map((id) => [id, lastStateFor(ctx, id)])));
    check(givenUpReason(ctx, 'msg_media_outside') === 'media_not_allowed',
      'absolute path outside allowDirs -> media_not_allowed', givenUpReason(ctx, 'msg_media_outside'));
    check(givenUpReason(ctx, 'msg_media_dotdot') === 'media_not_allowed',
      '../../secret -> media_not_allowed', givenUpReason(ctx, 'msg_media_dotdot'));
    check(givenUpReason(ctx, 'msg_media_big') === 'media_too_large',
      'file above media.maxBytes -> media_too_large', givenUpReason(ctx, 'msg_media_big'));
    check(givenUpReason(ctx, 'msg_media_ext') === 'media_bad_ext',
      'extension outside allowedExt -> media_bad_ext', givenUpReason(ctx, 'msg_media_ext'));
    if (escape) {
      check(givenUpReason(ctx, 'msg_media_link') === 'media_not_allowed',
        'symlink escaping allowDirs -> media_not_allowed', givenUpReason(ctx, 'msg_media_link'));
    } else {
      console.log('SKIP  symlink escape end-to-end (cannot create links on this machine)');
    }

    const sent = ids.filter((id) => rowsFor(ctx, id).some((r) => r.state === 'sending'));
    check(sent.length === 0, 'rejected media rows never reach the sending state', JSON.stringify(sent));
    check(!fs.existsSync(path.join(ctx.files.stub, 'sendmedia-log.jsonl')),
      'api.sendMedia is never called for a rejected media row');
  }

  // ------------------------- 5b) L-a: a 2-item row is always media_too_many (hard rule)
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const a = ctx.mkMediaFile('dup-a.jpg', 32);
    const b = ctx.mkMediaFile('dup-b.jpg', 32);
    setupMedia(ctx);
    // 即使配置想放宽（maxItemsPerMessage 已不是配置键，这里写成未知键也只告警）
    ctx.writeCommands({ version: 1, triggers: ['/'], commands: {}, media: { allowDirs: [sendDirOf(ctx)], maxItemsPerMessage: 5 } });
    appendOutboxRow(ctx, { id: 'msg_media_two_items', body: '', media: [{ path: a }, { path: b }] });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_two_items') === 'given_up', 25000);
    await stopHub(run);

    check(done && givenUpReason(ctx, 'msg_media_two_items') === 'media_too_many',
      'L-a: a 2-item media row is refused with media_too_many (single item is a hard rule)',
      `${lastStateFor(ctx, 'msg_media_two_items')} / ${givenUpReason(ctx, 'msg_media_two_items')}`);
    check(!rowsFor(ctx, 'msg_media_two_items').some((r) => r.state === 'sending'),
      'L-a: nothing is sent for a multi-item media row');
    check(!fs.existsSync(path.join(ctx.files.stub, 'sendmedia-log.jsonl')),
      'L-a: a multi-item media row never calls sendMedia');
  }

  // --------------------------------- 5+6) media_too_many / media_text_too_long
  {
    const ctx = newCtx({ adapter: { sendMedia: true }, maxCharsPerMessage: 50 });
    const a = ctx.mkMediaFile('pic-a.jpg', 64);
    const b = ctx.mkMediaFile('pic-b.jpg', 64);
    setupMedia(ctx);
    appendOutboxRow(ctx, { id: 'msg_media_many', body: '', media: [{ path: a }, { path: b }] });
    appendOutboxRow(ctx, { id: 'msg_media_longtext', body: 'z'.repeat(120), media: [{ path: a }] });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_many') === 'given_up'
      && lastStateFor(ctx, 'msg_media_longtext') === 'given_up', 25000);
    await stopHub(run);

    check(done, 'over-item / over-length media rows are rejected', `${lastStateFor(ctx, 'msg_media_many')} / ${lastStateFor(ctx, 'msg_media_longtext')}`);
    check(givenUpReason(ctx, 'msg_media_many') === 'media_too_many',
      'media.length > 1 (hard rule) -> media_too_many', givenUpReason(ctx, 'msg_media_many'));
    check(givenUpReason(ctx, 'msg_media_longtext') === 'media_text_too_long',
      'media body above maxCharsPerMessage -> media_text_too_long (no split)', givenUpReason(ctx, 'msg_media_longtext'));
    check(!rowsFor(ctx, 'msg_media_longtext').some((r) => r.part),
      'media rows are never split into parts', JSON.stringify(rowsFor(ctx, 'msg_media_longtext')));
    check(!rowsFor(ctx, 'msg_media_many').some((r) => r.state === 'sending')
      && !rowsFor(ctx, 'msg_media_longtext').some((r) => r.state === 'sending'),
      'no sending row for media_too_many / media_text_too_long');
  }

  // ------------------------------------------- 7) quota and min send interval
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const file = ctx.mkMediaFile('pic-quota.jpg', 64);
    setupMedia(ctx, { runtime: { quotaPerHour: 1 } });
    appendOutboxRow(ctx, { id: 'msg_media_q1', body: '', media: [{ path: file }] });
    appendOutboxRow(ctx, { id: 'msg_media_q2', body: '', media: [{ path: file }] });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_q1') === 'delivered'
      && lastStateFor(ctx, 'msg_media_q2') === 'throttled', 25000);
    await stopHub(run);

    check(done, 'first media row delivered, second throttled by the hourly quota',
      `${lastStateFor(ctx, 'msg_media_q1')} / ${lastStateFor(ctx, 'msg_media_q2')}`);
    const throttled = rowsFor(ctx, 'msg_media_q2').find((r) => r.state === 'throttled');
    check(Boolean(throttled) && throttled.reason === 'media_quota',
      'quota rejection is throttled(reason=media_quota), not failed/given_up', JSON.stringify(throttled));
    check(readJsonl(path.join(ctx.files.stub, 'sendmedia-log.jsonl')).length === 1,
      'quota-rejected row never calls sendMedia');
  }

  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const file = ctx.mkMediaFile('pic-gap.jpg', 64);
    setupMedia(ctx, { runtime: { minSendIntervalMs: 600000 } });
    appendOutboxRow(ctx, { id: 'msg_media_g1', body: '', media: [{ path: file }] });
    appendOutboxRow(ctx, { id: 'msg_media_g2', body: '', media: [{ path: file }] });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_g1') === 'delivered'
      && lastStateFor(ctx, 'msg_media_g2') === 'throttled', 25000);
    await stopHub(run);

    check(done, 'media.minSendIntervalMs throttles the second media row',
      `${lastStateFor(ctx, 'msg_media_g1')} / ${lastStateFor(ctx, 'msg_media_g2')}`);
    const throttled = rowsFor(ctx, 'msg_media_g2').find((r) => r.state === 'throttled');
    check(Boolean(throttled) && throttled.reason === 'media_min_interval',
      'interval rejection is throttled(reason=media_min_interval)', JSON.stringify(throttled));
  }
  // --------------- crash recovery: a stale `sending` media row is never re-sent
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const file = ctx.mkMediaFile('pic-stale.jpg', 64);
    setupMedia(ctx);
    patchConfig(ctx, { staleSendingMs: 1000 });
    appendOutboxRow(ctx, { id: 'msg_media_stale', body: '', media: [{ path: file }] });
    // Simulate a process that died mid-send: the last line is `sending` from long ago.
    fs.appendFileSync(ctx.cfg.outboxPath, JSON.stringify({
      id: 'msg_media_stale', state: 'sending', at: new Date(Date.now() - 600000).toISOString(),
      attempt: 1, mediaName: 'pic-stale.jpg', mediaBytes: 64, mediaKind: 'image',
    }) + '\n');
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_stale') === 'given_up', 25000);
    await stopHub(run);

    check(done && givenUpReason(ctx, 'msg_media_stale') === 'media_stale',
      'stale sending media row ends in given_up(media_stale) instead of being re-sent',
      `${lastStateFor(ctx, 'msg_media_stale')} / ${givenUpReason(ctx, 'msg_media_stale')}`);
    check(!fs.existsSync(path.join(ctx.files.stub, 'sendmedia-log.jsonl')),
      'crash recovery never re-uploads a media row');
  }
  // ----------------------------------- dry-run: same precheck, no adapter call
  {
    const ctx = newCtx({ adapter: { sendMedia: true } });
    const file = ctx.mkMediaFile('pic-dry.jpg', 32);
    setupMedia(ctx);
    patchConfig(ctx, { dryRun: true });
    appendOutboxRow(ctx, { id: 'msg_media_dry', body: '', media: [{ path: file }] });
    const run = startHub(ctx, ['--dry-run']);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_dry') === 'delivered', 25000);
    await stopHub(run);

    const delivered = rowsFor(ctx, 'msg_media_dry').find((r) => r.state === 'delivered');
    check(done && Boolean(delivered) && /^dryrun:/.test(String(delivered.messageId || '')),
      'dry-run media row is delivered with a dryrun: messageId', JSON.stringify(delivered));
    check(delivered && delivered.mediaName === 'pic-dry.jpg' && delivered.dryRun === true,
      'dry-run media row keeps the audit fields and the dryRun flag', JSON.stringify(delivered));
    check(!fs.existsSync(path.join(ctx.files.stub, 'sendmedia-log.jsonl')),
      'dry-run never calls api.sendMedia');
  }

  // ==========================================================================
  // WP2 — inbound media: image download + dispatch attachment section
  // ==========================================================================
  const inDirOf = (c) => path.join(c.files.media, 'inbound');
  const inboxActions = (c, mid) => readJsonl(c.cfg.inbound.inboxPath).filter((r) => r.messageId === mid).map((r) => r.action);
  const inboxRows = (c, mid) => readJsonl(c.cfg.inbound.inboxPath).filter((r) => r.messageId === mid);
  const normSlashes = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  function imageMsg(messageId, extra) {
    return {
      message_id: messageId,
      from_user_id: TEST_ACCOUNT_USER,
      to_user_id: TEST_ACCOUNT_USER,
      create_time_ms: Date.now(),
      item_list: [{ type: 2, image_item: { file_id: 'stub-file-1', aeskey: 'stub-aeskey' } }],
      ...(extra || {}),
    };
  }
  function captionMsg(messageId, text) {
    return {
      ...imageMsg(messageId),
      item_list: [{ type: 1, text_item: { text } }, { type: 2, image_item: { file_id: 'stub-file-2' } }],
    };
  }
  function voiceMsg(messageId) { return { ...imageMsg(messageId), item_list: [{ type: 3, voice_item: { duration: 3 } }] }; }
  function fileMsg(messageId) { return { ...imageMsg(messageId), item_list: [{ type: 4, file_item: { file_name: 'a.pdf' } }] }; }

  // 1+2) image only / image with caption -> dispatched, attachment section, no path in inbox/log
  //      (also: the startup sweep removes an expired orphan file)
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const inDir = inDirOf(ctx);
    fs.mkdirSync(inDir, { recursive: true });
    const orphan = path.join(inDir, 'old-orphan.jpg');
    fs.writeFileSync(orphan, 'old');
    const monthAgo = (Date.now() - 30 * 86400000) / 1000;
    fs.utimesSync(orphan, monthAgo, monthAgo);

    const midPlain = 'mid-img-0001';
    const midCaption = 'mid-img-0002';
    ctx.setUpdates([
      { buf: 'c1', msgs: [imageMsg(midPlain), captionMsg(midCaption, '这是说明')] },
      { buf: 'c2', msgs: [] },
    ]);
    const run = startHub(ctx);
    const done = await waitFor(() => [midPlain, midCaption].every((m) => inboxActions(ctx, m).includes('dispatched')), 25000);
    await stopHub(run);

    check(done, 'inbound image messages reach dispatched',
      `${inboxActions(ctx, midPlain).join('>')} / ${inboxActions(ctx, midCaption).join('>')} stderr=${run.stderr().slice(0, 160)}`);
    check(inboxActions(ctx, midPlain).join('>') === 'received>dispatching>dispatched',
      'image-only message walks received>dispatching>dispatched', inboxActions(ctx, midPlain).join('>'));

    const calls = readOrcaCalls(ctx);
    const callFor = (mid) => calls.find((c) => String(c.body || '').includes(mid)) || null;
    const c1 = callFor(midPlain);
    const c2 = callFor(midCaption);
    const expectedPath = path.join(inDir, 'stub-media.jpg');
    const expectedLine = `- ${expectedPath}（image/jpeg, 10 字节）`;
    check(Boolean(c1) && String(c1.body).includes('附件（图片，已下载到本机，可直接用 read 工具读取）：'),
      'dispatch body carries the fixed attachment header', String(c1 && c1.body).slice(0, 300));
    check(Boolean(c1) && String(c1.body).includes(expectedLine),
      'attachment line is "- <abs-path>（<mime>, <bytes> 字节）"', String(c1 && c1.body).split('\n').find((l) => l.startsWith('- ')) || '');
    check(Boolean(c1) && String(c1.body).includes('- ' + expectedPath), 'the bot gets the absolute path it must read');
    check(Boolean(c2) && String(c2.body).includes('这是说明') && String(c2.body).includes('附件（图片，已下载到本机'),
      'caption message keeps the caption AND the attachment section', String(c2 && c2.body).slice(0, 300));

    const recv1 = inboxRows(ctx, midPlain).find((r) => r.action === 'received');
    check(Boolean(recv1) && recv1.text === '' && recv1.media && recv1.media.kind === 'image' && recv1.media.count === 1,
      'received row of an image-only message: text:"" + media:{kind,count}', JSON.stringify(recv1));
    const recv2 = inboxRows(ctx, midCaption).find((r) => r.action === 'received');
    check(Boolean(recv2) && recv2.text === '这是说明' && recv2.media && recv2.media.kind === 'image',
      'received row of a caption message keeps the caption text', JSON.stringify(recv2));

    const inboxText = fs.readFileSync(ctx.cfg.inbound.inboxPath, 'utf8').toLowerCase();
    check(!inboxText.includes(normSlashes(inDir)), 'inbox.jsonl never contains an absolute media path');
    check(!inboxText.includes('stub-media.jpg') && !inboxText.includes('aeskey'),
      'inbox.jsonl records no basename and no raw media fields (kind/count only)');
    const logText = fs.readFileSync(ctx.cfg.logPath, 'utf8').toLowerCase();
    check(!logText.includes(normSlashes(inDir)), 'hub-log.jsonl never contains an absolute media path');
    check(logText.includes('stub-media.jpg'), 'hub-log.jsonl records the media basename for audit');

    const dlLog = readJsonl(path.join(ctx.files.stub, 'downloadmedia-log.jsonl'));
    check(dlLog.length === 2 && dlLog.every((e) => normSlashes(e.destDir).endsWith('/inbound')),
      'downloadMedia is called once per image with destDir=<media.dir>/inbound',
      JSON.stringify(dlLog.map((e) => e.destDir)));

    check(!fs.existsSync(orphan), 'expired inbound media file is swept at hub start');
    const swept = logEvents(ctx, 'inbound_media_swept');
    check(swept.length === 1 && swept[0].removedExpired === 1,
      'the sweep writes one inbound_media_swept event with the removed count', JSON.stringify(swept));
    check(fs.existsSync(expectedPath), 'the freshly downloaded image is kept by the sweep');
  }

  // 3) adapter without downloadMedia -> download_failed(media_unsupported) + P2, no retry, no re-download on restart
  {
    const ctx = newCtx({ inbound: true, adapter: {}, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-img-unsup';
    ctx.setUpdates([{ buf: 'c1', msgs: [imageMsg(mid)] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const failed = await waitFor(() => inboxActions(ctx, mid).includes('download_failed'), 25000);
    const alerted = await waitForAlert(ctx, 'media_download_failed');   // 先等告警落地，避免 stopHub 抢跑
    await stopHub(run);

    const row = inboxRows(ctx, mid).find((r) => r.action === 'download_failed');
    check(failed && Boolean(row) && row.reason === 'media_unsupported',
      'missing downloadMedia -> download_failed(media_unsupported)', JSON.stringify(row));
    check(inboxActions(ctx, mid).join('>') === 'received>download_failed',
      'a failed download never writes a dispatching row', inboxActions(ctx, mid).join('>'));
    check(readOrcaCalls(ctx).length === 0, 'a failed download never spawns Orca');

    const alert = alertRowFor(ctx, 'media_download_failed');
    check(alerted && Boolean(alert) && alert.level === 'P2',
      'the owner gets a P2 alert for the skipped image', JSON.stringify(alert));
    check(Boolean(alert) && !normSlashes(alert.body).includes(normSlashes(ctx.files.media)),
      'the P2 alert body carries no path');

    // restart: download_failed consumes the id, so nothing is re-dispatched or re-downloaded
    const run2 = startHub(ctx);
    await sleep(2500);
    await stopHub(run2);
    const after = inboxActions(ctx, mid);
    check(!after.includes('dispatching') && !after.includes('dispatched'),
      'restart does not re-dispatch a download_failed message', after.join('>'));
    check(after.filter((a) => a === 'download_failed').length === 1,
      'restart does not download the image again', after.join('>'));
    check(readOrcaCalls(ctx).length === 0, 'restart spawns nothing for a download_failed message');
    check(after.includes('duplicate'), 'the re-delivered id is recognised as duplicate', after.join('>'));
  }


  // 3b) crash recovery: received+media (no terminal) -> download_failed(media_recover_unknown),
  //     never re-dispatched and never re-downloaded (the image may already have been sent).
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-img-recover';
    fs.mkdirSync(path.dirname(ctx.cfg.inbound.inboxPath), { recursive: true });
    fs.appendFileSync(ctx.cfg.inbound.inboxPath, JSON.stringify({
      at: new Date().toISOString(), action: 'received', mode: 'live', messageId: mid,
      text: '', textLen: 0, itemTypes: [2], media: { kind: 'image', count: 1 },
    }) + '\n');
    ctx.setUpdates([{ buf: 'c1', msgs: [] }]);
    const run = startHub(ctx);
    const done = await waitFor(() => inboxActions(ctx, mid).includes('download_failed'), 20000);
    await stopHub(run);

    const row = inboxRows(ctx, mid).find((r) => r.action === 'download_failed');
    check(done && Boolean(row) && row.reason === 'media_recover_unknown',
      'received+media without a terminal state recovers as download_failed(media_recover_unknown)', JSON.stringify(row));
    check(!inboxActions(ctx, mid).includes('dispatching'), 'media recovery never re-dispatches');
    check(readOrcaCalls(ctx).length === 0, 'media recovery never spawns Orca');
    check(!fs.existsSync(path.join(ctx.files.stub, 'downloadmedia-log.jsonl')), 'media recovery never re-downloads');
    check(logEvents(ctx, 'inbound_media_recover_skipped').length === 1,
      'media recovery leaves an audit log event', JSON.stringify(logEvents(ctx, 'inbound_media_recover_skipped')));
  }

  // 4) downloadMedia returns a path outside the inbound dir -> media_path_escape
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const outside = path.join(ctx.files.media, 'outside-secret.jpg');
    fs.writeFileSync(outside, 'outside');
    ctx.stubFile('downloadmedia-result.json', { path: outside, mime: 'image/jpeg', kind: 'image' });
    const mid = 'mid-img-escape';
    ctx.setUpdates([{ buf: 'c1', msgs: [imageMsg(mid)] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const failed = await waitFor(() => inboxActions(ctx, mid).includes('download_failed'), 25000);
    await stopHub(run);

    const row = inboxRows(ctx, mid).find((r) => r.action === 'download_failed');
    check(failed && Boolean(row) && row.reason === 'media_path_escape',
      'a download path outside <media.dir>/inbound -> media_path_escape', JSON.stringify(row));
    check(fs.existsSync(outside), 'the hub never deletes a file outside the inbound dir');
    check(readOrcaCalls(ctx).length === 0, 'a path-escape rejection never spawns Orca');
  }

  // 4b) the same via a link inside the inbound dir (file symlink, else a directory junction)
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const inDir = inDirOf(ctx);
    fs.mkdirSync(inDir, { recursive: true });
    const outsideDir = path.join(ctx.files.media, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'outside-target.jpg');
    fs.writeFileSync(outsideFile, 'outside');

    let escapePath = null;
    try {
      const link = path.join(inDir, 'link-evil.jpg');
      fs.symlinkSync(outsideFile, link, 'file');
      escapePath = link;
    } catch {
      // no developer mode: a directory junction works unprivileged on Windows
      try {
        const jump = path.join(inDir, 'jump-dir');
        fs.symlinkSync(outsideDir, jump, 'junction');
        escapePath = path.join(jump, 'outside-target.jpg');
      } catch { escapePath = null; }
    }

    if (!escapePath) {
      console.log('SKIP  inbound symlink escape (cannot create links on this machine)');
    } else {
      ctx.stubFile('downloadmedia-result.json', { path: escapePath, mime: 'image/jpeg', kind: 'image' });
      const mid = 'mid-img-link';
      ctx.setUpdates([{ buf: 'c1', msgs: [imageMsg(mid)] }, { buf: 'c2', msgs: [] }]);
      const run = startHub(ctx);
      const failed = await waitFor(() => inboxActions(ctx, mid).includes('download_failed'), 25000);
      await stopHub(run);
      const row = inboxRows(ctx, mid).find((r) => r.action === 'download_failed');
      check(failed && Boolean(row) && row.reason === 'media_path_escape',
        'a link escaping the inbound dir -> media_path_escape', JSON.stringify(row));
      check(readOrcaCalls(ctx).length === 0, 'link escape never spawns Orca');
      check(fs.existsSync(outsideFile), 'link escape never deletes the outside target');
    }
  }

  // 5a) downloaded file above media.inboundMaxBytes -> media_too_large (and the file is deleted)
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    patchConfig(ctx, { media: { ...ctx.cfg.media, inboundMaxBytes: 50 } });
    ctx.stubFile('downloadmedia-result.json', { content: 'x'.repeat(200) });
    const mid = 'mid-img-big';
    ctx.setUpdates([{ buf: 'c1', msgs: [imageMsg(mid)] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const failed = await waitFor(() => inboxActions(ctx, mid).includes('download_failed'), 25000);
    await stopHub(run);

    const row = inboxRows(ctx, mid).find((r) => r.action === 'download_failed');
    check(failed && Boolean(row) && row.reason === 'media_too_large',
      'a download above media.inboundMaxBytes -> media_too_large', JSON.stringify(row));
    check(Boolean(row) && row.mediaBytes === 200, 'the failure row keeps the byte count for audit', JSON.stringify(row));
    check(!fs.existsSync(path.join(inDirOf(ctx), 'stub-media.jpg')), 'the oversized file is deleted from the inbound dir');
    check(readOrcaCalls(ctx).length === 0, 'an oversized download never spawns Orca');
  }

  // 5b) downloaded file with an extension outside media.allowedExt -> media_bad_ext
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    ctx.stubFile('downloadmedia-result.json', { name: 'stub-media.txt', ext: '.txt', content: 'x' });
    const mid = 'mid-img-txt';
    ctx.setUpdates([{ buf: 'c1', msgs: [imageMsg(mid)] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const failed = await waitFor(() => inboxActions(ctx, mid).includes('download_failed'), 25000);
    await stopHub(run);

    const row = inboxRows(ctx, mid).find((r) => r.action === 'download_failed');
    check(failed && Boolean(row) && row.reason === 'media_bad_ext',
      'a non-image extension -> media_bad_ext', JSON.stringify(row));
    check(!fs.existsSync(path.join(inDirOf(ctx), 'stub-media.txt')), 'the rejected file is deleted from the inbound dir');
  }

  // 6) voice/file/video without text -> dropped(media_only_unsupported) + P2, no download, no dispatch
  {
    const ctx = newCtx({ inbound: true, adapter: { downloadMedia: true }, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const midVoice = 'mid-voice-0001';
    const midFile = 'mid-file-0001';
    ctx.setUpdates([{ buf: 'c1', msgs: [voiceMsg(midVoice), fileMsg(midFile)] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const dropped = await waitFor(() => [midVoice, midFile].every((m) => inboxActions(ctx, m).includes('dropped')), 25000);
    const alerted = await waitForAlert(ctx, 'media_only_unsupported');   // 先等告警落地，避免 stopHub 抢跑
    await stopHub(run);

    const rows = [midVoice, midFile].map((m) => inboxRows(ctx, m).find((r) => r.action === 'dropped'));
    check(dropped && rows.every((r) => r && r.reason === 'media_only_unsupported'),
      'voice/file without text -> dropped(media_only_unsupported)', JSON.stringify(rows));
    check(rows.every((r) => r && !('media' in r)), 'dropped rows carry no media object', JSON.stringify(rows));
    check(readOrcaCalls(ctx).length === 0, 'unsupported media is never dispatched');
    check(!fs.existsSync(path.join(ctx.files.stub, 'downloadmedia-log.jsonl')), 'unsupported media is never downloaded');
    const alert = alertRowFor(ctx, 'media_only_unsupported');
    check(alerted && Boolean(alert) && alert.level === 'P2',
      'the owner gets one P2 alert for unsupported media', JSON.stringify(alert));
    check(Boolean(alert) && !String(alert.body).includes('a.pdf') && !String(alert.body).includes(midVoice),
      'the unsupported-media alert carries no original text, file name or message id', String(alert && alert.body));
  }

  // 7) sweepMediaDir (unit): expiry by mtime, then size cap from the oldest
  {
    const ctx = newCtx({});
    const dir = path.join(ctx.files.media, 'sweep-expire');
    fs.mkdirSync(dir, { recursive: true });
    const old = path.join(dir, 'old.jpg');
    fs.writeFileSync(old, 'x'.repeat(10));
    const tenDaysAgo = (Date.now() - 10 * 86400000) / 1000;
    fs.utimesSync(old, tenDaysAgo, tenDaysAgo);
    const fresh = path.join(dir, 'fresh.jpg');
    fs.writeFileSync(fresh, 'y'.repeat(10));
    const r1 = sweepMediaDir(dir, 7, 0);
    check(r1.removedExpired === 1 && r1.kept === 1 && !fs.existsSync(old) && fs.existsSync(fresh),
      'sweepMediaDir removes files older than retainDays and keeps the rest', JSON.stringify(r1));

    const dir2 = path.join(ctx.files.media, 'sweep-size');
    fs.mkdirSync(dir2, { recursive: true });
    const mk = (name, size, ageDays) => {
      const f = path.join(dir2, name);
      fs.writeFileSync(f, 'z'.repeat(size));
      const t = (Date.now() - ageDays * 86400000) / 1000;
      fs.utimesSync(f, t, t);
      return f;
    };
    const a = mk('a.jpg', 100, 3);
    const b = mk('b.jpg', 100, 2);
    const c = mk('c.jpg', 100, 1);
    const r2 = sweepMediaDir(dir2, 0, 150);
    check(r2.removedForSize === 2 && !fs.existsSync(a) && !fs.existsSync(b) && fs.existsSync(c) && r2.bytes === 100,
      'sweepMediaDir drops the oldest files until the total fits retainMaxBytes', JSON.stringify(r2));

    const r3 = sweepMediaDir(path.join(ctx.files.media, 'does-not-exist'), 7, 100);
    check(r3.removedExpired === 0 && r3.removedForSize === 0 && r3.kept === 0,
      'sweepMediaDir tolerates a missing directory', JSON.stringify(r3));
  }
} finally {
  cleanup(ctxs);
}

finish();
