#!/usr/bin/env node
// Media smoke tests.
//
// WP1 covers the outbound half: adapter v2 (`sendMedia` optional export), the
// `validateSendPath` whitelist family, media quota/interval, and the "hub never
// retries media" rule. WP2 adds the inbound half to this same file.
//
//   node tests/smoke-media.mjs
import fs from 'node:fs';
import path from 'node:path';
import { validateSendPath, classifyMediaError } from '../media.mjs';
import {
  mkTmpContext, cleanup, patchConfig, startHub, stopHub, waitFor, readJsonl, logEvents,
  makeChecker, appendOutboxRow, rowsFor, lastStateFor, givenUpReason,
} from './helpers.mjs';

const { check, finish } = makeChecker();
const ctxs = [];
function newCtx(opts) { const c = mkTmpContext(opts); ctxs.push(c); return c; }

function sendDirOf(ctx) { return path.join(ctx.files.media, 'send'); }

function mediaCfg(ctx, extra) {
  return {
    allowDirs: [sendDirOf(ctx)],
    maxBytes: 1048576,
    allowedExt: ['.jpg'],
    maxItemsPerMessage: 1,
    quotaPerHour: 0,
    minSendIntervalMs: 0,
    timeoutMs: 7000,
    ...(extra || {}),
  };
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
    patchConfig(ctx, { media: mediaCfg(ctx) });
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
    patchConfig(ctx, { media: mediaCfg(ctx) });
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
    patchConfig(ctx, { media: mediaCfg(ctx, { maxBytes: 1024 }) });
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

  // --------------------------------- 5+6) media_too_many / media_text_too_long
  {
    const ctx = newCtx({ adapter: { sendMedia: true }, maxCharsPerMessage: 50 });
    const a = ctx.mkMediaFile('pic-a.jpg', 64);
    const b = ctx.mkMediaFile('pic-b.jpg', 64);
    patchConfig(ctx, { media: mediaCfg(ctx, { maxItemsPerMessage: 1 }) });
    appendOutboxRow(ctx, { id: 'msg_media_many', body: '', media: [{ path: a }, { path: b }] });
    appendOutboxRow(ctx, { id: 'msg_media_longtext', body: 'z'.repeat(120), media: [{ path: a }] });
    const run = startHub(ctx);
    const done = await waitFor(() => lastStateFor(ctx, 'msg_media_many') === 'given_up'
      && lastStateFor(ctx, 'msg_media_longtext') === 'given_up', 25000);
    await stopHub(run);

    check(done, 'over-item / over-length media rows are rejected', `${lastStateFor(ctx, 'msg_media_many')} / ${lastStateFor(ctx, 'msg_media_longtext')}`);
    check(givenUpReason(ctx, 'msg_media_many') === 'media_too_many',
      'media.length > maxItemsPerMessage -> media_too_many', givenUpReason(ctx, 'msg_media_many'));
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
    patchConfig(ctx, { media: mediaCfg(ctx, { quotaPerHour: 1 }) });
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
    patchConfig(ctx, { media: mediaCfg(ctx, { minSendIntervalMs: 600000 }) });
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
    patchConfig(ctx, { media: mediaCfg(ctx), staleSendingMs: 1000 });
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
    patchConfig(ctx, { media: mediaCfg(ctx), dryRun: true });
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
} finally {
  cleanup(ctxs);
}

finish();
