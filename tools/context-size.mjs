#!/usr/bin/env node
// Read-only context-size inspector for pi session JSONL files.
// Zero npm dependencies; Node.js ESM.
//
//   node tools/context-size.mjs <file> [<file>...] [--threshold <n>] [--json]
//
// Context size is defined as usage.totalTokens from the LAST `type:"message"`
// record whose `message.role === "assistant"`. If totalTokens is missing, it
// falls back to usage.input + usage.cacheRead + usage.cacheWrite + usage.output
// (missing fields count as 0). Session content is never printed.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BREAKDOWN = Object.freeze({
  input: 0,
  cacheRead: 0,
  output: 0,
  cacheWrite: 0,
  totalTokens: 0,
});

const USAGE_FIELDS = ['input', 'cacheRead', 'output', 'cacheWrite', 'totalTokens'];

function num(value) {
  // Accept only finite non-negative numbers; anything else counts as 0.
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function pickUsage(usage) {
  const empty = {
    contextTokens: 0,
    breakdown: { ...DEFAULT_BREAKDOWN },
    hasUsage: false,
    fallback: false,
  };
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return empty;

  const breakdown = {
    input: num(usage.input),
    cacheRead: num(usage.cacheRead),
    output: num(usage.output),
    cacheWrite: num(usage.cacheWrite),
    totalTokens: num(usage.totalTokens),
  };

  const hasPrimary = isNumber(usage.totalTokens);
  const hasFallbackParts = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output].some(isNumber);
  const hasAnyField = USAGE_FIELDS.some((key) => hasOwn(usage, key));

  if (hasPrimary) {
    return {
      contextTokens: breakdown.totalTokens,
      breakdown,
      hasUsage: true,
      fallback: false,
    };
  }
  if (hasFallbackParts) {
    return {
      contextTokens: breakdown.input + breakdown.cacheRead + breakdown.cacheWrite + breakdown.output,
      breakdown,
      hasUsage: true,
      fallback: true,
    };
  }
  return {
    contextTokens: 0,
    breakdown,
    hasUsage: hasAnyField,
    fallback: false,
  };
}

/**
 * Inspect one pi session JSONL file.
 *
 * @param {string} filePath
 * @returns {{
 *   path: string,
 *   contextTokens: number,
 *   breakdown: {input:number,cacheRead:number,output:number,cacheWrite:number,totalTokens:number},
 *   assistantMessages: number,
 *   hasUsage: boolean,
 *   fallback: boolean,
 *   malformedLines: number,
 *   emptyLines: number,
 * }}
 */
export function inspectFile(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const lines = text.split(/\r?\n/);
  let assistantMessages = 0;
  let malformedLines = 0;
  let emptyLines = 0;
  let lastUsage = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      emptyLines += 1;
      continue;
    }
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!record || typeof record !== 'object' || record.type !== 'message') continue;
    const message = record.message;
    if (!message || typeof message !== 'object' || message.role !== 'assistant') continue;
    assistantMessages += 1;
    // Track the latest assistant message, even if it carries no usage object.
    lastUsage = message.usage ?? null;
  }

  const picked = assistantMessages > 0
    ? pickUsage(lastUsage)
    : { contextTokens: 0, breakdown: { ...DEFAULT_BREAKDOWN }, hasUsage: false, fallback: false };

  return {
    path: filePath,
    contextTokens: picked.contextTokens,
    breakdown: picked.breakdown,
    assistantMessages,
    hasUsage: picked.hasUsage,
    fallback: picked.fallback,
    malformedLines,
    emptyLines,
  };
}

function parseThreshold(raw) {
  if (raw === undefined || raw === '') return { error: 'missing --threshold value' };
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { error: 'invalid --threshold value (expected a non-negative number)' };
  }
  return { value: parsed };
}

function parseArgs(argv) {
  const files = [];
  let threshold = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--threshold') {
      const parsed = parseThreshold(argv[i + 1]);
      if (parsed.error) return parsed;
      threshold = parsed.value;
      i += 1;
    } else if (arg.startsWith('--threshold=')) {
      const parsed = parseThreshold(arg.slice('--threshold='.length));
      if (parsed.error) return parsed;
      threshold = parsed.value;
    } else if (arg === '--help' || arg === '-h') {
      return { help: true };
    } else if (arg.startsWith('-') && arg !== '-') {
      return { error: `unknown option: ${arg}` };
    } else {
      files.push(arg);
    }
  }
  if (files.length === 0) return { error: 'missing session file path(s)' };
  return { files, threshold, json };
}

function usageText() {
  return [
    'Usage: node tools/context-size.mjs <file> [<file>...] [--threshold <n>] [--json]',
    '',
    'Reads pi session JSONL files (read-only) and reports the context size of',
    'the last assistant message: usage.totalTokens, falling back to',
    'usage.input + usage.cacheRead + usage.cacheWrite + usage.output if totalTokens is missing.',
    'Session content is never printed.',
    '',
    'Options:',
    '  --threshold <n>  Mark files whose contextTokens exceed n (overThreshold).',
    '  --json           Print structured JSON instead of a short summary.',
    '  -h, --help       Show this help.',
    '',
    'Exit codes: 0 = all files read, 1 = at least one file could not be read, 2 = usage error.',
  ].join('\n');
}

export function run(argv, io = {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
}) {
  const args = parseArgs(argv);
  if (args.help) {
    io.out(usageText());
    return 0;
  }
  if (args.error) {
    io.err(`context-size: ${args.error}`);
    io.err(usageText());
    return 2;
  }

  const results = [];
  let hadError = false;
  for (const file of args.files) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) throw new Error('not a regular file');
      results.push(inspectFile(file));
    } catch (err) {
      hadError = true;
      const message = err && err.code === 'ENOENT'
        ? 'file not found'
        : (err && err.message) || 'unreadable';
      io.err(`context-size: cannot read ${file}: ${message}`);
    }
  }

  const records = results.map((r) => ({
    ...r,
    overThreshold: args.threshold === null ? null : r.contextTokens > args.threshold,
    threshold: args.threshold,
  }));

  if (args.json) {
    io.out(JSON.stringify({ threshold: args.threshold, files: records }, null, 2));
  } else {
    for (const r of records) {
      const b = r.breakdown;
      const parts = [
        `totalTokens=${b.totalTokens}`,
        `input=${b.input}`,
        `cacheRead=${b.cacheRead}`,
        `output=${b.output}`,
        `cacheWrite=${b.cacheWrite}`,
      ];
      if (r.fallback) parts.push('fallback=sum');
      let line = `${r.path}: contextTokens=${r.contextTokens} (${parts.join(' ')}) `
        + `assistantMessages=${r.assistantMessages} hasUsage=${r.hasUsage} fallback=${r.fallback}`;
      if (r.malformedLines) line += ` malformedLines=${r.malformedLines}`;
      if (r.overThreshold !== null) {
        line += ` overThreshold=${r.overThreshold} threshold=${args.threshold}`;
      }
      io.out(line);
    }
  }
  return hadError ? 1 : 0;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const invoked = fs.realpathSync(path.resolve(process.argv[1]));
    return process.platform === 'win32'
      ? self.toLowerCase() === invoked.toLowerCase()
      : self === invoked;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  process.exitCode = run(process.argv.slice(2));
}
