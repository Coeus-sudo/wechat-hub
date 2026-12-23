// reminders.mjs — 提醒表（<repo>/reminders.json）的读写、到期筛选与清理。
//
// 数据形状（契约 §1.5）：
//   { "version": 1, "reminders": [
//       { id:"rem:<messageId>", text:"…", dueAtMs:1766480000000,
//         status:"pending"|"fired", level:"P1", createdAt:"<isoLocal>",
//         firedAt:null|"<isoLocal>", originMid:"<messageId>" } ] }
// 只依赖 node:fs / node:path；不 spawn、不写日志。整文件原子写（tmp + rename）。
import fs from 'node:fs';
import path from 'node:path';

export const REMINDERS_VERSION = 1;
const MAX_REMINDERS = 500;          // 单文件上限（防御：避免无界增长）
const VALID_LEVELS = ['P0', 'P1', 'P2'];
// ISO 本地时间（与 wechat-hub.mjs 的 isoLocal 同口径，不引入依赖）
function pad2(n) { return String(n).padStart(2, '0'); }
export function isoLocal(d) {
  const t = d instanceof Date ? d : new Date(d ?? Date.now());
  const off = -t.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())}T` +
    `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}` +
    `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}
function toMs(v) {
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : null;
}

export function emptyReminders() {
  return { version: REMINDERS_VERSION, reminders: [] };
}

// 单条记录的白名单清洗（不认识的键一律丢弃，避免 round-trip 回磁盘）
function sanitizeReminder(raw, maxTextChars) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!/^rem:[A-Za-z0-9_.:-]{1,120}$/.test(id)) return null;
  const dueAtMs = Number(raw.dueAtMs);
  if (!Number.isFinite(dueAtMs)) return null;
  const status = raw.status === 'fired' ? 'fired' : 'pending';
  const level = VALID_LEVELS.includes(raw.level) ? raw.level : 'P1';
  const text = String(raw.text ?? '').slice(0, maxTextChars || 20000);
  return {
    id,
    text,
    dueAtMs: Math.floor(dueAtMs),
    status,
    level,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : isoLocal(),
    firedAt: typeof raw.firedAt === 'string' ? raw.firedAt : null,
    originMid: typeof raw.originMid === 'string' ? raw.originMid : '',
  };
}

// loadReminders(file, opts?) → { ok, reason, data }
// 读不到/解析失败一律返回空表（调用方据此决定是否覆盖写：本模块不主动写）。
export function loadReminders(file, opts) {
  const maxText = (opts && Number(opts.maxTextChars)) || 20000;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      return { ok: false, reason: 'parse_failed', data: emptyReminders() };
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) {
      return { ok: false, reason: 'parse_failed', data: emptyReminders() };
    }
    const list = Array.isArray(j.reminders) ? j.reminders : [];
    const data = emptyReminders();
    for (const r of list) {
      const clean = sanitizeReminder(r, maxText);
      if (clean) data.reminders.push(clean);
      if (data.reminders.length >= MAX_REMINDERS) break;
    }
    const reason = (j.version !== undefined && Number(j.version) !== REMINDERS_VERSION) ? 'version_unsupported' : null;
    return { ok: true, reason, data };
  } catch {
    return { ok: false, reason: 'read_failed', data: emptyReminders() };
  }
}

// saveReminders(file, data) → boolean。整文件原子写：tmp + rename（3 次 20ms 重试）+ 直写降级。
export function saveReminders(file, data) {
  const body = JSON.stringify({ version: REMINDERS_VERSION, reminders: (data && data.reminders) || [] });
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch { /* 目录建不出来就让下面的写盘失败 */ }
  try {
    fs.writeFileSync(tmp, body, 'utf8');
    for (let i = 0; i < 3; i += 1) {
      try {
        fs.renameSync(tmp, file);
        return true;
      } catch {
        if (i === 2) break;
        const until = Date.now() + 20;
        while (Date.now() < until) { /* 短暂让出 */ }
      }
    }
  } catch { /* fallthrough */ }
  let ok = false;
  try { fs.writeFileSync(file, body, 'utf8'); ok = true; } catch { ok = false; }
  try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  return ok;
}

// 到点且仍 pending 的条目（不修改 data）
export function dueReminders(data, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const list = (data && Array.isArray(data.reminders)) ? data.reminders : [];
  return list.filter((r) => r.status === 'pending' && Number(r.dueAtMs) <= now);
}

// 同 id 覆盖，不新增（幂等键 = rem:<messageId>）。返回 { data, replaced }
export function upsertReminder(data, reminder, nowMs) {
  const base = data && Array.isArray(data.reminders) ? data : emptyReminders();
  const clean = sanitizeReminder(reminder, 20000);
  if (!clean) return { data: base, replaced: false, ok: false };
  const idx = base.reminders.findIndex((r) => r.id === clean.id);
  if (idx >= 0) {
    base.reminders[idx] = { ...clean, status: 'pending', firedAt: null };
    return { data: base, replaced: true, ok: true };
  }
  if (base.reminders.length >= MAX_REMINDERS) {
    return { data: base, replaced: false, ok: false, reason: 'too_many' };
  }
  base.reminders.push({ ...clean, status: 'pending', firedAt: null });
  base.reminders.sort((a, b) => a.dueAtMs - b.dueAtMs || String(a.id).localeCompare(String(b.id)));
  return { data: base, replaced: false, ok: true, now: nowMs };
}

// firedAt 早于 retainDays 的条目移除。返回 { data, removed }
export function cleanReminders(data, nowMs, retainDays) {
  const base = data && Array.isArray(data.reminders) ? data : emptyReminders();
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const days = Number(retainDays);
  const retainMs = (Number.isFinite(days) && days >= 0) ? days * 86400000 : 7 * 86400000;
  if (retainMs <= 0) return { data: base, removed: 0 };
  const keep = [];
  let removed = 0;
  for (const r of base.reminders) {
    if (r.status === 'fired' && r.firedAt) {
      const at = toMs(r.firedAt);
      if (at !== null && now - at > retainMs) { removed += 1; continue; }
    }
    keep.push(r);
  }
  if (removed) base.reminders = keep;
  return { data: base, removed };
}

// 待发条数（给 /状态 用）
export function pendingCount(data) {
  const list = (data && Array.isArray(data.reminders)) ? data.reminders : [];
  return list.filter((r) => r.status === 'pending').length;
}
