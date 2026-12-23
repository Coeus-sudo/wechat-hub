#!/usr/bin/env node
// Tests for tools/context-size.mjs. No network, no real session data.
//
//   node tests/context-size.mjs
//
// Fixtures are generated in the OS temp directory and removed afterwards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools', 'context-size.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-hub-context-size-'));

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

function writeFixture(name, lines) {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8');
  return file;
}

function runTool(args) {
  return spawnSync(process.execPath, [TOOL, ...args], {
    encoding: 'utf8',
    timeout: 20000,
  });
}

function line(obj) {
  return JSON.stringify(obj);
}

function assistant(usage, content = 'SECRET_ASSISTANT_TEXT') {
  return line({ type: 'message', message: { role: 'assistant', content, usage } });
}

function user(content = 'SECRET_USER_TEXT') {
  return line({ type: 'message', message: { role: 'user', content } });
}

let multi;
let partial;
let fallback;
let totalWins;
let noAssistant;
let missing;

try {
  // 1) Multiple assistant messages: use the LAST one, tolerate malformed/blank
  //    lines, and ignore a trailing user message.
  multi = writeFixture('multi.jsonl', [
    user(),
    assistant({ input: 100, cacheRead: 20, output: 30 }, 'SECRET_ASSISTANT_ONE'),
    '',
    '{not valid json',
    assistant({ totalTokens: 275, input: 200, cacheRead: 50, cacheWrite: 0, output: 25 }, 'SECRET_ASSISTANT_TWO'),
    user('SECRET_TRAILING_USER'),
  ]);

  // 2) No totalTokens: fall back to input+cacheRead+cacheWrite+output; missing fields count as 0.
  partial = writeFixture('partial.jsonl', [
    assistant({ input: 10, cacheRead: 5, cacheWrite: 7 }),
  ]);

  // 3) totalTokens is primary.
  fallback = writeFixture('fallback.jsonl', [
    assistant({ totalTokens: 12345 }),
  ]);

  // 4) totalTokens wins even when component fields are also present.
  totalWins = writeFixture('total-wins.jsonl', [
    assistant({ totalTokens: 999, input: 1, cacheRead: 2, cacheWrite: 3, output: 4 }),
  ]);

  // 5) No assistant messages at all.
  noAssistant = writeFixture('no-assistant.jsonl', [
    user('SECRET_ONLY_USER'),
    line({ type: 'session', id: 'fixture-session' }),
  ]);

  missing = path.join(TMP, 'does-not-exist.jsonl');

  // --- Last assistant wins + malformed tolerance ---
  {
    const r = runTool(['--json', multi]);
    check(r.status === 0, 'json: exits 0 for valid file', `status=${r.status} stderr=${r.stderr}`);
    let data;
    try { data = JSON.parse(r.stdout); } catch (err) { data = null; }
    check(data !== null, 'json: stdout is valid JSON');
    const f = data && Array.isArray(data.files) ? data.files[0] : null;
    check(!!f, 'json: has files entry');
    check(f && f.contextTokens === 275, 'last assistant totalTokens used (275)', `got=${f && f.contextTokens}`);
    check(f && f.assistantMessages === 2, 'counts assistant messages', `got=${f && f.assistantMessages}`);
    check(f && f.hasUsage === true && f.fallback === false, 'hasUsage true / fallback false');
    check(f && f.malformedLines === 1, 'malformed line skipped and counted', `got=${f && f.malformedLines}`);
    check(f && f.overThreshold === null && f.threshold === null, 'no threshold => overThreshold null');
    check(f && typeof f.path === 'string' && f.path.endsWith('multi.jsonl'), 'entry includes path');
    check(f && f.breakdown && f.breakdown.totalTokens === 275 && f.breakdown.input === 200
      && f.breakdown.cacheRead === 50 && f.breakdown.output === 25 && f.breakdown.cacheWrite === 0,
    'breakdown fields present');
    check(!r.stdout.includes('SECRET_') && !r.stderr.includes('SECRET_'), 'never prints message content');
  }

  // --- Missing totalTokens: fallback sum includes cacheWrite, missing fields count as 0 ---
  {
    const r = runTool(['--json', partial]);
    check(r.status === 0, 'partial: exits 0', `status=${r.status}`);
    const f = JSON.parse(r.stdout).files[0];
    check(f.contextTokens === 22, 'input+cacheRead+cacheWrite with missing output=0', `got=${f.contextTokens}`);
    check(f.breakdown.input === 10 && f.breakdown.cacheRead === 5 && f.breakdown.output === 0,
      'breakdown keeps zero for missing fields');
    check(f.breakdown.cacheWrite === 7, 'breakdown reports cacheWrite');
    check(f.hasUsage === true && f.fallback === true, 'partial: hasUsage true / fallback true');
  }

  // --- totalTokens primary ---
  {
    const r = runTool(['--json', fallback]);
    check(r.status === 0, 'fallback: exits 0', `status=${r.status}`);
    const f = JSON.parse(r.stdout).files[0];
    check(f.contextTokens === 12345, 'uses totalTokens', `got=${f.contextTokens}`);
    check(f.fallback === false && f.hasUsage === true, 'totalTokens primary is not fallback');
    check(f.breakdown.totalTokens === 12345, 'breakdown reports totalTokens');
  }

  {
    const r = runTool(['--json', totalWins]);
    check(r.status === 0, 'total-wins: exits 0', `status=${r.status}`);
    const f = JSON.parse(r.stdout).files[0];
    check(f.contextTokens === 999, 'totalTokens wins over component sum', `got=${f.contextTokens}`);
    check(f.fallback === false && f.hasUsage === true, 'total-wins: fallback false');
  }

  // --- No assistant messages: zero + hasUsage false, no crash ---
  {
    const r = runTool(['--json', noAssistant]);
    check(r.status === 0, 'no-assistant: exits 0', `status=${r.status}`);
    const f = JSON.parse(r.stdout).files[0];
    check(f.contextTokens === 0, 'no-assistant: contextTokens=0', `got=${f.contextTokens}`);
    check(f.assistantMessages === 0, 'no-assistant: assistantMessages=0');
    check(f.hasUsage === false && f.fallback === false, 'no-assistant: hasUsage false');
  }

  // --- Human-readable output ---
  {
    const r = runTool([multi]);
    check(r.status === 0, 'human: exits 0', `status=${r.status}`);
    check(r.stdout.includes('contextTokens=275'), 'human: shows contextTokens', r.stdout.trim());
    check(r.stdout.includes('hasUsage=true'), 'human: shows hasUsage');
    check(r.stdout.includes('totalTokens=275'), 'human: shows totalTokens');
    check(!r.stdout.includes('SECRET_'), 'human: never prints message content');
  }

  // --- Threshold boundaries (strictly greater than threshold) ---
  {
    const at = runTool(['--json', '--threshold', '275', multi]);
    check(at.status === 0, 'threshold equal: exits 0');
    const atF = JSON.parse(at.stdout).files[0];
    check(atF.overThreshold === false, 'context == threshold is not over');
    check(atF.threshold === 275, 'entry echoes threshold');

    const justBelow = runTool(['--json', '--threshold', '274', multi]);
    const belowF = JSON.parse(justBelow.stdout).files[0];
    check(belowF.overThreshold === true, 'context = threshold + 1 is over');

    const human = runTool(['--threshold', '274', multi]);
    check(human.stdout.includes('overThreshold=true'), 'human: reports overThreshold=true');

    const noThreshold = runTool(['--json', multi]);
    check(JSON.parse(noThreshold.stdout).files[0].overThreshold === null,
      'no threshold => not evaluated (null)');
  }

  // --- Missing / unreadable file: explicit error, non-zero exit ---
  {
    const r = runTool([missing, multi]);
    check(r.status === 1, 'missing file: exits 1', `status=${r.status}`);
    check(/cannot read/.test(r.stderr), 'missing file: error on stderr', r.stderr.trim());
    check(r.stdout.includes('contextTokens=275'), 'missing file: still reports readable file');
  }

  // --- Invalid CLI usage ---
  {
    const r = runTool(['--threshold', 'abc', multi]);
    check(r.status === 2, 'invalid threshold: exits 2', `status=${r.status}`);
    const empty = runTool([]);
    check(empty.status === 2, 'no file: exits 2', `status=${empty.status}`);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

check(!fs.existsSync(TMP), 'temp fixtures cleaned up');

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length > 0) {
  console.error(`Failures:\n- ${failures.join('\n- ')}`);
  process.exitCode = 1;
}
