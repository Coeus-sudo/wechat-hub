// media.mjs — 出站媒体（WP1）。路径白名单校验、失败分类、`sendMedia` 封装。
//
// 契约见 docs/adapter-api.md §1.4 与 docs/protocol.md §1.5。
// 本模块**不写 outbox、不写日志**（唯一写盘方是 wechat-hub.mjs），只碰 node:fs/path。
// 也不 import 任何第三方实现（vendor/ 不在仓库里）：媒体能力只能经由信任锚模块的可选导出接入。
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;   // 10MB（commands.json.media.maxBytes 默认值）
export const DEFAULT_MEDIA_TIMEOUT_MS = 90000;       // hub.json.media.timeoutMs 默认值
export const DEFAULT_ALLOWED_EXT = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp'];

const MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

// 适配器错误里出现这些字样 = 上传阶段失败（不是「发送被拒」）
const UPLOAD_PHASE_RE = /upload|getuploadurl|cdn/i;

export function mimeForExt(ext) {
  return MIME_BY_EXT[String(ext || '').toLowerCase()] || '';
}

// 与 wechat-hub.mjs 的 normPath 同口径（Windows 不区分大小写/斜杠）
export function normPath(p) {
  return String(p).replace(/\\/g, '/').toLowerCase();
}

function numOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function mediaTimeoutMs(mcfg) {
  const n = numOrNull(mcfg && mcfg.timeoutMs);
  return (n !== null && n >= 1000) ? n : DEFAULT_MEDIA_TIMEOUT_MS;
}

export function mediaMaxItems(mcfg) {
  const n = numOrNull(mcfg && mcfg.maxItemsPerMessage);
  return (n !== null && n >= 1) ? Math.floor(n) : 1;
}

// 校验一个「准备发出」的本地文件是否在发送白名单内。
// 风格对齐 wechat-hub.mjs 的 validateTrustSurface：先词法挡 `..`，再 realpath 前缀匹配。
// 返回 { ok:true, abs, ext, mime, bytes } 或 { ok:false, reason }；
// reason ∈ media_not_found | media_not_allowed | media_bad_ext | media_too_large。
export function validateSendPath(filePath, allowDirs, maxBytes, allowedExt) {
  const fail = (reason) => ({ ok: false, reason });
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw) return fail('media_not_found');
  // 防御纵深 1：词法层先拒 `..` 段（realpath 之前的静态检查）
  if (raw.split(/[\\/]+/).some((seg) => seg === '..')) return fail('media_not_allowed');
  // 防御纵深 2：必须是绝对路径（相对路径会按进程 cwd 解析，等于绕过白名单语义）
  if (!path.isAbsolute(raw)) return fail('media_not_allowed');
  const dirs = Array.isArray(allowDirs) ? allowDirs.filter((d) => typeof d === 'string' && d.trim()) : [];
  if (!dirs.length) return fail('media_not_allowed');

  let real;
  try { real = fs.realpathSync(path.resolve(raw)); } catch { return fail('media_not_found'); }
  let st;
  try { st = fs.statSync(real); } catch { return fail('media_not_found'); }
  if (!st.isFile()) return fail('media_not_found');

  // 防御纵深 3：realpath 必须落在某条 allowDir 的 realpath 之下（符号链接逃逸在这里被挡）
  const realN = normPath(real);
  let inWhitelist = false;
  for (const dir of dirs) {
    let dirReal;
    try { dirReal = fs.realpathSync(path.resolve(dir)); } catch { continue; }
    const prefix = normPath(dirReal).replace(/\/+$/, '') + '/';
    if (realN.startsWith(prefix)) { inWhitelist = true; break; }
  }
  if (!inWhitelist) return fail('media_not_allowed');

  const exts = Array.isArray(allowedExt) && allowedExt.length
    ? allowedExt.map((e) => String(e).toLowerCase())
    : DEFAULT_ALLOWED_EXT;
  const ext = path.extname(real).toLowerCase();
  if (!exts.includes(ext)) return fail('media_bad_ext');

  const limit = numOrNull(maxBytes);
  const max = (limit !== null && limit > 0) ? limit : DEFAULT_MAX_BYTES;
  if (st.size > max) return fail('media_too_large');

  return { ok: true, reason: null, abs: real, ext, mime: mimeForExt(ext), bytes: st.size };
}

// 只决定 given_up 行的 reason，不决定重试（媒体一律不重试）。
// reason ∈ media_unsupported | media_not_found | media_too_large | media_bad_ext |
//          media_upload_failed | media_upload_timeout | media_timeout | auth_invalid |
//          config_error | send_rejected
export function classifyMediaError(respOrErr, hint) {
  const e = respOrErr || {};
  const h = hint || {};
  if (e && e.hubReason === 'config_error') return 'config_error';
  const errcode = numOrNull(e.errcode) ?? numOrNull(h.errcode);
  if (errcode === -14) return 'auth_invalid';
  const text = [e.message, e.errmsg, h.errmsg].filter(Boolean).map(String).join(' ');
  const phase = String(e.phase || h.phase || '');
  const uploadMarked = phase === 'upload' || UPLOAD_PHASE_RE.test(text);
  const timedOut = Boolean(h.timeout)
    || /abort/i.test(String(e.name || ''))
    || /timed?\s*out|timeout|ETIMEDOUT/i.test(text);
  if (uploadMarked) return timedOut ? 'media_upload_timeout' : 'media_upload_failed';
  if (timedOut) return 'media_timeout';
  return 'send_rejected';
}

// 与 wechat-hub.mjs 的 judgeResponse 同口径的成功判定（hub 会把自己的判定函数传进来，
// 这里的实现供单元测试/未来复用；改一处必须同时改另一处）。
export function judgeSendResult(resp) {
  const ret = (resp && resp.ret !== undefined && resp.ret !== null) ? Number(resp.ret) : null;
  const errcode = (resp && resp.errcode !== undefined && resp.errcode !== null) ? Number(resp.errcode) : null;
  const errmsg = (resp && resp.errmsg) ? String(resp.errmsg) : null;
  const mid = resp ? (resp.message_id ?? resp.msg_id ?? resp.svr_id) : null;
  if (ret !== null && ret !== 0) return { ok: false, reason: 'ret_nonzero', ret, errcode, errmsg, messageId: null };
  if (errcode !== null && errcode !== 0) return { ok: false, reason: 'errcode', ret, errcode, errmsg, messageId: null };
  if (mid === null || mid === undefined || mid === '') return { ok: false, reason: 'no_message_id', ret, errcode, errmsg, messageId: null };
  return { ok: true, reason: null, ret, errcode, errmsg, messageId: String(mid) };
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error('media_timeout');
      err.name = 'MediaTimeoutError';
      err.__mediaTimeout = true;
      reject(err);
    }, timeoutMs);
    if (timer.unref) timer.unref();
    Promise.resolve(promise).then(
      (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); },
      (e) => { if (settled) return; settled = true; clearTimeout(timer); reject(e); },
    );
  });
}

// 一次调用 = 一次尝试（hub 侧不重试）。
// 返回统一形状：
//   { ok, reason, messageId?, name, bytes, kind, mime, ext, timeoutMs?, ret?, errcode?, errmsg?, phase }
// 其中 name = path.basename（**绝不返回/记录完整路径**：状态行与日志只许 basename + bytes + kind）。
// onAttempt(info) 在真正调适配器之前同步调用一次，供 hub 写 `sending` 行与消耗媒体配额。
export async function attemptSendMedia({ api, m, acct, cfg, judge, onAttempt }) {
  const mcfg = (cfg && cfg.media) || {};
  const media = (m && Array.isArray(m.media) && m.media.length) ? m.media[0] : null;
  const kind = (media && typeof media.kind === 'string' && media.kind) ? media.kind : 'image';
  const baseName = (() => {
    try { return path.basename(String((media && media.path) || '')); } catch { return null; }
  })();
  if (!media) return { ok: false, reason: 'media_not_found', phase: 'precheck', name: baseName, bytes: null, kind, mime: '', ext: '' };

  const v = validateSendPath(media.path, mcfg.allowDirs, mcfg.maxBytes, mcfg.allowedExt);
  const audit = {
    name: v.ok ? path.basename(v.abs) : baseName,
    bytes: v.ok ? v.bytes : null,
    kind,
    mime: v.ok ? v.mime : (typeof media.mime === 'string' ? media.mime : ''),
    ext: v.ok ? v.ext : '',
  };
  if (!v.ok) return { ok: false, reason: v.reason, phase: 'precheck', ...audit };
  if (!api || typeof api.sendMedia !== 'function') {
    return { ok: false, reason: 'media_unsupported', phase: 'precheck', ...audit };
  }

  const timeoutMs = mediaTimeoutMs(mcfg);
  if (typeof onAttempt === 'function') onAttempt({ ...audit, abs: v.abs, timeoutMs });

  const text = typeof m.body === 'string' ? m.body : '';
  const sendAudit = { ...audit, phase: 'send', timeoutMs };
  let resp = null;
  let err = null;
  try {
    resp = await withTimeout(api.sendMedia({
      baseUrl: acct && acct.baseUrl,
      token: acct && acct.token,
      to: acct && acct.userId,
      filePath: v.abs,
      text,
      contextToken: typeof m.mediaContextToken === 'string' ? m.mediaContextToken : '',
      mime: (typeof media.mime === 'string' && media.mime) ? media.mime : v.mime,
      kind,
      timeoutMs,
    }), timeoutMs);
  } catch (e) {
    err = e;
  }
  if (err) {
    return {
      ok: false,
      reason: classifyMediaError(err, { timeout: err && err.__mediaTimeout === true, phase: err && err.phase }),
      errcode: numOrNull(err && err.errcode),
      ...sendAudit,
    };
  }
  const outcome = typeof judge === 'function' ? judge(resp) : judgeSendResult(resp);
  if (outcome && outcome.ok) {
    return {
      ok: true, reason: null, messageId: outcome.messageId,
      ret: outcome.ret ?? null, errcode: outcome.errcode ?? null,
      errmsg: outcome.errmsg ?? null, httpStatus: outcome.httpStatus ?? null,
      ...sendAudit,
    };
  }
  return {
    ok: false,
    reason: classifyMediaError({ reason: outcome && outcome.reason, errcode: outcome && outcome.errcode, errmsg: outcome && outcome.errmsg }, { phase: 'send' }),
    ret: (outcome && outcome.ret) ?? null,
    errcode: (outcome && outcome.errcode) ?? null,
    errmsg: (outcome && outcome.errmsg) ?? null,
    httpStatus: (outcome && outcome.httpStatus) ?? null,
    ...sendAudit,
  };
}

// ============================================================================
// 入站媒体（WP2）：下载 + 落盘校验 + 目录清理。
// 契约见 docs/protocol.md §3.9、docs/security.md §6。
// 铁律：返回/记录的永远是 basename + bytes + kind，绝不让完整路径进 inbox/日志。
// ============================================================================

// 入站落盘根目录（<media.dir>/inbound）。下载目录只允许这一个（§2.1 的路径校验族）。
export function inboundDirOf(cfg) {
  const base = String((cfg && cfg.media && cfg.media.dir) || '').trim();
  return base ? path.join(base, 'inbound') : '';
}

// 与 dispatchToBot 的 bodyFile 同款文件名词法：只留 [A-Za-z0-9_-]，截 64
export function safeMediaStem(messageId) {
  const s = String(messageId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return s || 'noid';
}

function inboundExts(mcfg) {
  const exts = Array.isArray(mcfg && mcfg.allowedExt) && mcfg.allowedExt.length
    ? mcfg.allowedExt.map((e) => String(e).toLowerCase())
    : DEFAULT_ALLOWED_EXT;
  return exts;
}

// 下载一条入站媒体项（MVP 只有图片）。
// 返回 { ok:true, path, mime, bytes, kind, name, ext } 或 { ok:false, reason, kind, name?, bytes? }；
// reason ∈ media_unsupported | media_download_failed | media_path_escape | media_too_large | media_bad_ext。
// 越界/超限/坏扩展名的落盘文件会被删掉（只删 realpath 在 inbound 目录里的、我们自己写下的文件）。
export async function downloadInboundMedia({ api, item, messageId, cfg, acct }) {
  const mcfg = (cfg && cfg.media) || {};
  const kind = 'image';
  if (!item || typeof item !== 'object') return { ok: false, reason: 'media_download_failed', kind };
  if (!api || typeof api.downloadMedia !== 'function') return { ok: false, reason: 'media_unsupported', kind };
  const dir = inboundDirOf(cfg);
  if (!dir) return { ok: false, reason: 'media_download_failed', kind };
  let dirReal;
  try {
    fs.mkdirSync(dir, { recursive: true });
    dirReal = fs.realpathSync(dir);
  } catch {
    return { ok: false, reason: 'media_download_failed', kind };
  }

  const timeoutMs = mediaTimeoutMs(mcfg);
  const suggested = `${safeMediaStem(messageId)}.jpg`; // 只是建议名，适配器可自行命名
  let res = null;
  try {
    res = await withTimeout(api.downloadMedia({
      baseUrl: acct && acct.baseUrl,
      token: acct && acct.token,
      item,
      destDir: dirReal,
      fileName: suggested,
      timeoutMs,
    }), timeoutMs);
  } catch {
    return { ok: false, reason: 'media_download_failed', kind };
  }
  if (!res || typeof res.path !== 'string' || !res.path) {
    return { ok: false, reason: 'media_download_failed', kind };
  }

  // 路径校验族：返回值的 realpath 必须落在 realpath(<media.dir>/inbound) 之下（防符号链接逃逸）。
  let real;
  try { real = fs.realpathSync(res.path); } catch { return { ok: false, reason: 'media_download_failed', kind }; }
  const prefix = normPath(dirReal).replace(/\/+$/, '') + '/';
  if (!normPath(real).startsWith(prefix)) {
    // 不删：越界路径不是我们写的文件，动它等于越权
    return { ok: false, reason: 'media_path_escape', kind };
  }
  let st;
  try { st = fs.statSync(real); } catch { return { ok: false, reason: 'media_download_failed', kind }; }
  const name = path.basename(real);
  if (!st.isFile()) return { ok: false, reason: 'media_download_failed', kind, name };

  const dropOwnFile = () => { try { fs.unlinkSync(real); } catch { /* ignore */ } };

  const maxBytes = numOrNull(mcfg.inboundMaxBytes);
  const limit = (maxBytes !== null && maxBytes > 0) ? maxBytes : 20971520;
  if (st.size > limit) {
    dropOwnFile();
    return { ok: false, reason: 'media_too_large', kind, name, bytes: st.size };
  }
  const ext = path.extname(real).toLowerCase();
  if (!inboundExts(mcfg).includes(ext)) {
    dropOwnFile();
    return { ok: false, reason: 'media_bad_ext', kind, name, bytes: st.size };
  }
  const mime = (res && typeof res.mime === 'string' && res.mime) ? res.mime : (mimeForExt(ext) || 'image/*');
  const outKind = (res && (res.kind === 'image' || res.kind === 'file' || res.kind === 'video')) ? res.kind : kind;
  return { ok: true, reason: null, path: real, mime, bytes: st.size, kind: outKind, name, ext };
}

// 入站媒体目录清理：先按 mtime 删过期（retainDays，0/非数字=不按时间删），
// 再按总量上限（retainMaxBytes）从最旧开始删到不超限。只动普通文件（不跟符号链接、不递归）。
// 返回值只含计数与字节数（调用方据此写日志；本函数不写任何日志/配置）。
export function sweepMediaDir(dir, retainDays, retainMaxBytes, nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const result = { removedExpired: 0, removedForSize: 0, kept: 0, bytes: 0, failed: 0 };
  if (!dir) return result;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return result; }
  const days = numOrNull(retainDays);
  const expireMs = (days !== null && days > 0) ? days * 86400000 : 0;
  const maxTotal = numOrNull(retainMaxBytes);
  const keep = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let st;
    try { st = fs.lstatSync(full); } catch { result.failed += 1; continue; }
    if (!st.isFile()) continue;
    if (expireMs > 0 && now - st.mtimeMs > expireMs) {
      try { fs.unlinkSync(full); result.removedExpired += 1; } catch { result.failed += 1; }
      continue;
    }
    keep.push({ full, size: st.size, mtimeMs: st.mtimeMs });
  }
  let total = keep.reduce((sum, f) => sum + f.size, 0);
  let keptCount = keep.length;
  if (maxTotal !== null && maxTotal > 0 && total > maxTotal) {
    keep.sort((a, b) => a.mtimeMs - b.mtimeMs || String(a.full).localeCompare(String(b.full)));
    for (const f of keep) {
      if (total <= maxTotal) break;
      try {
        fs.unlinkSync(f.full);
        total -= f.size;
        keptCount -= 1;
        result.removedForSize += 1;
      } catch { result.failed += 1; }
    }
  }
  result.kept = keptCount;
  result.bytes = total;
  return result;
}
