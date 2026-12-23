#!/usr/bin/env node
// Inbound dispatch smoke tests: live end-to-end run, the fake-Orca argv contract,
// the slow-reply ack (and its suppression), and the drop-only validation reasons.
//
//   node tests/smoke-inbound.mjs
//
// No network, no Orca, no real account: everything runs against the generated stub
// adapter under os.tmpdir() (see tests/helpers.mjs).
import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT, mkTmpContext, cleanup, installFakeOrca, readOrcaCalls, argValue, seedLiveInboundState,
  startHub, stopHub, waitFor, readJsonl, logEvents, makeChecker, appendOutboxRow,
  TEST_ACCOUNT_USER, TEST_CHAT_ID, TEST_BOT_NAME, sleep,
} from './helpers.mjs';

const { check, finish } = makeChecker();
const ctxs = [];
function newCtx(opts) { const c = mkTmpContext(opts); ctxs.push(c); return c; }

function textMsg(messageId, text, extra) {
  return {
    message_id: messageId,
    from_user_id: TEST_ACCOUNT_USER,
    to_user_id: TEST_ACCOUNT_USER,
    create_time_ms: Date.now(),
    item_list: [{ type: 1, text_item: { text } }],
    ...(extra || {}),
  };
}

function inboxActions(ctx, messageId) {
  return readJsonl(ctx.cfg.inbound.inboxPath).filter((r) => r.messageId === messageId).map((r) => r.action);
}

try {
  // --------------------------------------------- 0) id-consuming action contract
  // QA 变异测试发现：把 download_failed 从 ID_CONSUMING_ACTIONS 删掉，整跑仍然绿（received 也会消耗同一个 id）。
  // 这里对**集合本身**做直接断言：文档/冻结列出的每个消耗型 action 都必须在里，且 dropped/duplicate 必须不在。
  // 集合没有导出（wechat-hub.mjs 一 import 就会跑 daemon），所以直接从源码文本里取这个 Set 字面量。
  {
    const src = fs.readFileSync(path.join(ROOT, 'wechat-hub.mjs'), 'utf8');
    const m = /const ID_CONSUMING_ACTIONS = new Set\(\[([\s\S]*?)\]\)/.exec(src);
    const members = new Set(
      (m ? m[1] : '')
        .replace(/\/\/[^\n]*/g, '')                       // 去掉行注释
        .split(',')
        .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean),
    );
    const required = [
      'received', 'dispatching', 'dispatched', 'dispatch_failed',
      'executing', 'executed', 'executed_failed', 'executed_unknown',
      'download_failed',
    ];
    const missing = required.filter((a) => !members.has(a));
    check(m !== null && missing.length === 0,
      'ID_CONSUMING_ACTIONS contains every documented consuming action',
      missing.length ? `missing=${missing.join(',')}` : `members=${[...members].join(',')}`);
    const forbidden = ['dropped', 'duplicate'].filter((a) => members.has(a));
    check(m !== null && forbidden.length === 0,
      'ID_CONSUMING_ACTIONS never contains non-consuming actions (dropped/duplicate)',
      forbidden.length ? `unexpected=${forbidden.join(',')}` : '');
  }

  // ---------------------------------------------------------------- 1) e2e
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-e2e-0001';
    ctx.setUpdates([
      { buf: 'cursor-1', msgs: [textMsg(mid, 'inbound smoke text')] },
      { buf: 'cursor-2', msgs: [] },
    ]);
    const run = startHub(ctx);
    const reached = await waitFor(() => inboxActions(ctx, mid).includes('dispatched'), 25000);
    await stopHub(run);

    check(
      reached && inboxActions(ctx, mid).join('>') === 'received>dispatching>dispatched',
      'live inbound run: received>dispatching>dispatched',
      `${inboxActions(ctx, mid).join('>')} stderr=${run.stderr().slice(0, 200)}`,
    );

    const calls = readOrcaCalls(ctx);
    check(calls.length === 1, 'fake orca spawned exactly once', `calls=${calls.length}`);
    const call = calls[0] || { argv: [] };
    check(
      argValue(call.argv, '--to') === `bot:${TEST_BOT_NAME}`
        && argValue(call.argv, '--chat') === TEST_CHAT_ID
        && argValue(call.argv, '--type') === 'question'
        && Array.isArray(call.argv) && call.argv[0] === 'orchestration' && call.argv[1] === 'send',
      'fake orca argv: orchestration send --to bot:<name> --chat <guid> --type question',
      JSON.stringify(call.argv),
    );
    const body = String(call.body || '');
    check(
      body.includes('inbound smoke text') && body.includes(mid) && body.includes(`inbound:${mid}`),
      'dispatch body carries the original text, the message id and the ack ref',
      body.slice(0, 200),
    );
    check(
      logEvents(ctx, 'config_error').length === 0,
      'no config_error on a valid inbound config',
      JSON.stringify(logEvents(ctx, 'config_error').slice(0, 2)),
    );
  }

  // ------------------------------------------------- 2) slow-reply ack fires
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 300 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-ack-0001';
    ctx.setUpdates([{ buf: 'c1', msgs: [textMsg(mid, 'ack me please')] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const acked = await waitFor(() => readJsonl(ctx.cfg.outboxPath)
      .some((r) => r.type === 'inbound-ack' && r.ref === `inbound:${mid}`), 25000);
    await stopHub(run);

    check(acked, 'ack timer enqueues an inbound-ack row after ackDelayMs',
      JSON.stringify(readJsonl(ctx.cfg.outboxPath).slice(-2)));
    check(logEvents(ctx, 'inbound_ack_armed').length === 1, 'ack timer armed once', JSON.stringify(logEvents(ctx, 'inbound_ack_armed')));
    const ackRow = readJsonl(ctx.cfg.outboxPath).find((r) => r.type === 'inbound-ack');
    check(
      Boolean(ackRow) && ackRow.level === 'P1' && ackRow.origin === 'hub' && ackRow.state === 'queued',
      'ack row: P1 / origin=hub / state=queued (first line)',
      JSON.stringify(ackRow),
    );
  }

  // ------------------------------------- 3) ack suppressed by an existing reply
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 300 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    const mid = 'mid-ack-0002';
    // A reply for this message already exists (any state except rejected/deduped counts).
    appendOutboxRow(ctx, {
      id: 'msg_reply_0001', ref: `inbound:${mid}`, type: 'reply',
      dedupeKey: 'smoke:P1:reply-0001', body: 'already answered once',
    });
    ctx.setUpdates([{ buf: 'c1', msgs: [textMsg(mid, 'do not ack me')] }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const skipped = await waitFor(() => logEvents(ctx, 'inbound_ack_skipped').length > 0, 25000);
    await sleep(400);
    await stopHub(run);

    check(
      skipped && logEvents(ctx, 'inbound_ack_skipped').some((e) => e.reason === 'existing_ref'),
      'ack skipped when ref="inbound:<mid>" already has a valid outbound row',
      JSON.stringify(logEvents(ctx, 'inbound_ack_skipped')),
    );
    check(
      !readJsonl(ctx.cfg.outboxPath).some((r) => r.type === 'inbound-ack'),
      'no inbound-ack row is written when the reply ref exists',
      JSON.stringify(readJsonl(ctx.cfg.outboxPath).filter((r) => r.type === 'inbound-ack')),
    );
  }

  // -------------------------------------------- 4) negatives: drop, never spawn
  {
    const ctx = newCtx({ inbound: true, ackDelayMs: 600000, maxInboundChars: 10 });
    installFakeOrca(ctx);
    seedLiveInboundState(ctx);
    ctx.setUpdates([{
      buf: 'c1',
      msgs: [
        textMsg('mid-bad-from', 'hello', { from_user_id: 'someone-else-0002' }),
        textMsg('mid-bad-echo', 'hello', { message_type: 2 }),
        textMsg('mid-bad-group', 'hello', { group_id: 'some-group-id' }),
        textMsg('mid-bad-long', 'x'.repeat(40)),
      ],
    }, { buf: 'c2', msgs: [] }]);
    const run = startHub(ctx);
    const dropped = await waitFor(() => readJsonl(ctx.cfg.inbound.inboxPath)
      .filter((r) => r.action === 'dropped').length >= 4, 25000);
    await sleep(300);
    await stopHub(run);

    const rows = readJsonl(ctx.cfg.inbound.inboxPath).filter((r) => r.action === 'dropped');
    const reasons = Object.fromEntries(rows.map((r) => [r.messageId, r.reason]));
    check(dropped, 'all four invalid inbound messages are recorded as dropped', JSON.stringify(reasons));
    check(reasons['mid-bad-from'] === 'from_mismatch', 'from_mismatch is dropped', reasons['mid-bad-from']);
    check(reasons['mid-bad-echo'] === 'bot_echo', 'bot_echo is dropped', reasons['mid-bad-echo']);
    check(reasons['mid-bad-group'] === 'group_message', 'group_message is dropped', reasons['mid-bad-group']);
    check(reasons['mid-bad-long'] === 'text_too_long', 'text_too_long is dropped', reasons['mid-bad-long']);
    check(
      !readJsonl(ctx.cfg.inbound.inboxPath).some((r) => r.action === 'received'),
      'no dropped message reaches the received state',
      JSON.stringify(readJsonl(ctx.cfg.inbound.inboxPath).map((r) => r.action)),
    );
    check(readOrcaCalls(ctx).length === 0, 'dropped messages never spawn Orca', `calls=${readOrcaCalls(ctx).length}`);
  }
} finally {
  cleanup(ctxs);
}

finish();
