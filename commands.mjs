// commands.mjs — A1 指令解析（纯逻辑 + 配置加载）。
//
// 职责：读 commands.json、把一条入站原文解析成 { command, args }、解析提醒时间、给用法文案。
// 硬约束（契约 §1.4）：**命令名与处理函数只在本文件里固定**，配置只能开关/改别名/调参，
// 不能注入新命令。本模块不 spawn、不写 outbox、不写任何数据文件（副作用全部由调用方注入）。
// 契约见 docs/configuration.md §6 与 docs/protocol.md §3.10。
import fs from 'node:fs';
import path from 'node:path';

export const COMMANDS_VERSION = 1;
export const TRIGGER_SLASH = '/';

// 固定命令表：canonical 名 → 元数据 + 处理函数 id（真正的实现在 wechat-hub.mjs 的
// COMMAND_HANDLERS 里，按 id 一一对应）。`Object.freeze` 是刻意的：运行期不可改。
export const COMMAND_TABLE = Object.freeze({
  发: Object.freeze({ handler: 'send', level: 'P1', maxChars: 20000, needsArgs: true, write: true }),
  状态: Object.freeze({ handler: 'status', level: 'P2', maxChars: 0, needsArgs: false, write: false }),
  发图: Object.freeze({ handler: 'sendMedia', level: 'P1', maxChars: 512, needsArgs: true, write: true }),
  提醒: Object.freeze({ handler: 'remind', level: 'P1', maxChars: 20000, needsArgs: true, write: true }),
});

export const COMMAND_NAMES = Object.freeze(Object.keys(COMMAND_TABLE));

const VALID_LEVELS = new Set(['P0', 'P1', 'P2']);
const DEFAULT_MAX_CHARS = 20000;

// ---------------------------------------------------------------- 用法文案
// 固定文案：不含路径、不含任何部署私有信息。
const USAGE = Object.freeze({
  发: '用法：/发 <要发到微信的文字>\n例：/发 我今晚八点到家',
  状态: '用法：/状态（只读快照，不执行任何动作）',
  发图: '用法：/发图 <图片绝对路径>\n路径必须在 commands.json 的 media.allowDirs 白名单目录内',
  提醒: '用法：/提醒 <时间> <事项>\n时间写法：21:30（今天/明天）、+30m、+2h、2026-12-25 09:00\n例：/提醒 21:30 开会',
});

export function formatUsage(command) {
  const name = typeof command === 'string' && USAGE[command] ? command : '';
  if (name) return USAGE[name];
  return `用法：${COMMAND_NAMES.map((n) => `/${n}`).join(' ') || '/'}`;
}

// ---------------------------------------------------------------- 默认配置
function defaultCommandEntry(name) {
  const def = COMMAND_TABLE[name];
  return {
    enabled: false,               // 默认全关：新命令/危险命令必须显式打开
    aliases: [],
    level: def.level,
    maxChars: def.maxChars || DEFAULT_MAX_CHARS,
  };
}

export function defaultCommandsConfig() {
  const commands = {};
  for (const name of COMMAND_NAMES) commands[name] = defaultCommandEntry(name);
  return {
    version: COMMANDS_VERSION,
    triggers: [TRIGGER_SLASH],
    commands,
    media: null,                  // 只保留配置文件里真的出现的键
    acl: { denyWhenBusy: true },
  };
}

function normTrigger(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!t) return null;
  if (t === TRIGGER_SLASH) return TRIGGER_SLASH;
  if (!t.startsWith('@')) return null;
  const word = t.replace(/\s+/g, '');
  if (word.length < 2) return null;
  return `${word} `;             // 统一成「触发词 + 一个空白」
}

// ---------------------------------------------------------------- 加载
// loadCommands(file, onWarn) → { ok, reason, version, triggers, commands, media, acl }
//   返回值 reason 只有两种（整份配置级别）：read_failed | parse_failed；ok:false 时调用方把
//   「指令全部按未命中处理」（其余功能不受影响）。
//   onWarn(reason, detail) 是**逐条告警**出口（调用方落 config_error 日志），本函数自己不写任何东西；
//   它的 reason 词表与返回值那两种无关，只有三种：unknown_command / unknown_key / invalid_value，
//   detail 只写键名（不回显配置里的值原文）。
export function loadCommands(file, onWarn) {
  const warn = typeof onWarn === 'function' ? onWarn : () => {};
  const out = defaultCommandsConfig();
  const fail = (reason) => ({ ok: false, reason, ...out });
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return fail('read_failed');
  }
  let j;
  try {
    j = JSON.parse(raw);
  } catch {
    return fail('parse_failed');
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return fail('parse_failed');

  const KNOWN_TOP = new Set(['version', 'triggers', 'commands', 'media', 'acl']);
  for (const k of Object.keys(j)) {
    if (!KNOWN_TOP.has(k)) warn('unknown_key', k);
  }

  if (j.version !== undefined && Number(j.version) !== COMMANDS_VERSION) {
    warn('invalid_value', 'version');
  }

  // triggers：最多 2 项；"/" 固定存在且不可关闭；只有 "@词" 形态可加
  if (j.triggers !== undefined) {
    if (!Array.isArray(j.triggers)) {
      warn('invalid_value', 'triggers');
    } else {
      const list = [TRIGGER_SLASH];
      for (const t of j.triggers.slice(0, 4)) {
        const n = normTrigger(t);
        if (!n) { warn('invalid_value', 'triggers'); continue; }
        if (n === TRIGGER_SLASH) continue;      // "/" 本来就在
        if (list.length >= 2) { warn('invalid_value', 'triggers'); continue; }
        if (!list.includes(n)) list.push(n);
      }
      out.triggers = list;
    }
  }

  // commands：代码只认固定命令表；未知命令名一律忽略（不得注入新命令）
  const CANONICAL_LOWER = new Set(COMMAND_NAMES.map((n) => n.toLowerCase()));
  const usedAliases = new Set();   // R2：跨命令去重（alias 全局唯一）
  if (j.commands !== undefined && j.commands && typeof j.commands === 'object' && !Array.isArray(j.commands)) {
    for (const name of Object.keys(j.commands)) {
      if (!COMMAND_TABLE[name]) { warn('unknown_command', name); continue; }
      const src = j.commands[name];
      if (!src || typeof src !== 'object' || Array.isArray(src)) { warn('invalid_value', name); continue; }
      for (const k of Object.keys(src)) {
        if (!['enabled', 'aliases', 'level', 'maxChars'].includes(k)) warn('unknown_key', `${name}.${k}`);
      }
      const dst = out.commands[name];
      if (src.enabled !== undefined) {
        if (typeof src.enabled === 'boolean') dst.enabled = src.enabled;
        else warn('invalid_value', `${name}.enabled`);
      }
      if (src.aliases !== undefined) {
        if (Array.isArray(src.aliases)) {
          // L-d + R2：别名不能撞 canonical 命令名，也不能与**其它命令已占用**的别名重复。
          // 跨命令收集 usedAliases，先到先得；遍历顺序是**配置文件里 commands 对象的键顺序**
          //（Object.keys，即配置书写顺序），不是 COMMAND_NAMES 的顺序。
          // M2：先截断到 8 条再判冲突/占位——否则第 9+ 个被最终丢弃的别名也会占位，挤掉后面的命令。
          const picked = src.aliases
            .filter((a) => typeof a === 'string' && a.trim())
            .map((a) => a.trim())
            .slice(0, 8);
          dst.aliases = picked
            .filter((a) => {
              const low = a.toLowerCase();
              const clash = CANONICAL_LOWER.has(low) || usedAliases.has(low);
              if (!clash) { usedAliases.add(low); return true; }
              warn('invalid_value', `${name}.aliases`);
              return false;
            });
        } else warn('invalid_value', `${name}.aliases`);
      }
      if (src.level !== undefined) {
        if (VALID_LEVELS.has(src.level)) dst.level = src.level;
        else warn('invalid_value', `${name}.level`);
      }
      if (src.maxChars !== undefined) {
        const n = Number(src.maxChars);
        if (Number.isFinite(n) && n > 0) dst.maxChars = Math.min(Math.floor(n), DEFAULT_MAX_CHARS);
        else warn('invalid_value', `${name}.maxChars`);
      }
    }
  }

  // media：只保留文件里真的出现的键（覆盖 hub.json.media 的同名键）
  if (j.media !== undefined && j.media && typeof j.media === 'object' && !Array.isArray(j.media)) {
    const media = {};
    for (const k of Object.keys(j.media)) {
      // L-a：MVP 硬规则「单条只发 1 项媒体」，maxItemsPerMessage 不再是配置键（写了就按未知键告警忽略）
      if (!['allowDirs', 'maxBytes', 'allowedExt'].includes(k)) { warn('unknown_key', `media.${k}`); continue; }
    }
    if (Array.isArray(j.media.allowDirs) && j.media.allowDirs.every((d) => typeof d === 'string')) {
      // 白名单条目逐条校验（告警 detail 只给键名，不回显畸形值原文）：
      //   R1：UNC / 双斜杠 / 设备前缀（^[\\/]{2}，含 //host/share、\\\\?\\、\\\\.\\）→ 拒
      //       （与 media.mjs 对「文件路径」的 M1 校验对称；否则白名单本身就能指到远端）
      //   R3：含 `..` 段的条目 → 拒（词法层，realpath 之前）
      //   L-b：非绝对路径（相对路径会按进程 cwd 解析）→ 拒
      media.allowDirs = j.media.allowDirs
        .map((d) => String(d).trim())
        .filter((d) => {
          if (!d) return false;
          //   M3：必须是「盘符绝对路径」（`C:\...` / `C:/...`）。Windows 上 `path.isAbsolute('/abc')` 为真，
          //       但那是**当前盘根**下的 drive-less 路径，会随 cwd 变化 → 按不安全处理（POSIX 平台仍接受 /abs）。
          const driveAbs = /^[A-Za-z]:[\\/]/.test(d);
          const posixAbs = process.platform !== 'win32' && path.isAbsolute(d);
          const bad = /^[\\/]{2}/.test(d) || d.split(/[\\/]+/).includes('..') || !(driveAbs || posixAbs);
          if (!bad) return true;
          warn('invalid_value', 'media.allowDirs');
          return false;
        })
        .slice(0, 16);
    } else if (j.media.allowDirs !== undefined) warn('invalid_value', 'media.allowDirs');
    if (j.media.maxBytes !== undefined) {
      const n = Number(j.media.maxBytes);
      if (Number.isFinite(n) && n > 0) media.maxBytes = Math.floor(n);
      else warn('invalid_value', 'media.maxBytes');
    }
    if (Array.isArray(j.media.allowedExt) && j.media.allowedExt.every((e) => typeof e === 'string')) {
      media.allowedExt = j.media.allowedExt
        .map((e) => (e.trim().startsWith('.') ? e.trim().toLowerCase() : `.${e.trim().toLowerCase()}`))
        .filter((e) => e.length > 1)
        .slice(0, 16);
    } else if (j.media.allowedExt !== undefined) warn('invalid_value', 'media.allowedExt');
    out.media = Object.keys(media).length ? media : null;
  }

  // acl
  if (j.acl !== undefined && j.acl && typeof j.acl === 'object' && !Array.isArray(j.acl)) {
    for (const k of Object.keys(j.acl)) {
      if (k !== 'denyWhenBusy') warn('unknown_key', `acl.${k}`);
    }
    if (j.acl.denyWhenBusy !== undefined) {
      if (typeof j.acl.denyWhenBusy === 'boolean') out.acl.denyWhenBusy = j.acl.denyWhenBusy;
      else warn('invalid_value', 'acl.denyWhenBusy');
    }
  }

  return { ok: true, reason: null, ...out };
}

// ---------------------------------------------------------------- 解析
// 触发词匹配："/" 永远在；"@词 " 形态按配置（大小写不敏感、必须整词 + 空白）。
// 返回实际吃掉的触发前缀（含 @ 触发词后的一个空白），未命中返回 null。
function matchTrigger(text, triggers) {
  const list = (Array.isArray(triggers) && triggers.length) ? triggers : [TRIGGER_SLASH];
  for (const t of list) {
    if (typeof t !== 'string' || !t) continue;
    if (t === TRIGGER_SLASH) {
      if (text.startsWith(TRIGGER_SLASH)) return TRIGGER_SLASH;
      continue;
    }
    if (!t.startsWith('@')) continue;
    const word = t.replace(/\s+$/, '');
    if (text.length <= word.length) continue;
    if (text.slice(0, word.length).toLowerCase() !== word.toLowerCase()) continue;
    if (!/\s/.test(text[word.length])) continue;
    return text.slice(0, word.length + 1);
  }
  return null;
}

// 命令名/别名 → canonical 名（大小写不敏感）。只认表内的固定命令。
function resolveCommand(name, commands) {
  const needle = String(name || '').toLowerCase();
  if (!needle) return null;
  for (const canonical of COMMAND_NAMES) {
    if (canonical.toLowerCase() === needle) return canonical;
    const cfg = commands && commands[canonical];
    const aliases = (cfg && Array.isArray(cfg.aliases)) ? cfg.aliases : [];
    if (aliases.some((a) => String(a).toLowerCase() === needle)) return canonical;
  }
  return null;
}

// parseCommand(input, cfg) →
//   { ok:true, command, args, level, maxChars, handler, trigger }
//   { ok:false, reason:'no_prefix' }                       → 不是指令：走原分发路径
//   { ok:false, reason:'injected' }                        → 注入头：也走原分发路径
//   { ok:false, reason:'command_disabled'|'command_parse_failed', command? }
export function parseCommand(input, cfg) {
  const conf = cfg || {};
  const text = String(input ?? '');
  const noPrefix = { ok: false, reason: 'no_prefix' };
  if (!text) return noPrefix;
  const trig = matchTrigger(text, conf.triggers);
  if (!trig) return noPrefix;
  let rest = text.slice(trig.length);
  if (rest.startsWith(TRIGGER_SLASH)) rest = rest.slice(1);   // "@词 /发 x" 也认
  rest = rest.replace(/^\s+/, '');
  if (!rest) return { ok: false, reason: 'command_parse_failed', command: null, trigger: trig };
  const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
  const rawName = m ? m[1] : '';
  const args = m && m[2] !== undefined ? m[2].trim() : '';
  const canonical = resolveCommand(rawName, conf.commands);
  if (!canonical) return { ok: false, reason: 'command_parse_failed', command: null, trigger: trig };
  const def = COMMAND_TABLE[canonical];
  const entry = (conf.commands && conf.commands[canonical]) || defaultCommandEntry(canonical);
  if (!entry.enabled) return { ok: false, reason: 'command_disabled', command: canonical, trigger: trig };
  if (def.needsArgs && !args) return { ok: false, reason: 'command_parse_failed', command: canonical, trigger: trig };
  const maxChars = Number(entry.maxChars) > 0 ? Number(entry.maxChars) : def.maxChars;
  if (maxChars && Array.from(args).length > maxChars) {
    return { ok: false, reason: 'command_parse_failed', command: canonical, trigger: trig, tooLong: true };
  }
  return {
    ok: true, reason: null, command: canonical, args,
    level: entry.level || def.level, maxChars, handler: def.handler, trigger: trig,
  };
}

// ---------------------------------------------------------------- 提醒时间
// parseRemindTime(expr, now) → { ok:true, dueAtMs } | { error:'usage' }
// 确定性、无自然语言、只认本机时区（不解析 Z/UTC/城市名）。
export function parseRemindTime(expr, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const s = String(expr ?? '').trim();
  if (!s) return { error: 'usage' };
  let m;
  // +Ns / +数字 [smh]
  m = /^\+(\d{1,10})\s*([smhSMH])?$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const unit = (m[2] || 's').toLowerCase();
    const mult = unit === 'h' ? 3600000 : (unit === 'm' ? 60000 : 1000);
    const due = now + n * mult;
    if (!Number.isFinite(due)) return { error: 'usage' };
    return { ok: true, dueAtMs: due };
  }
  // HH:MM / H:MM —— 今天该时刻；<= now 则顺延到明天同一时刻
  m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) return { error: 'usage' };
    const d = new Date(now);
    d.setHours(h, mi, 0, 0);
    let due = d.getTime();
    if (due <= now) due += 86400000;
    return { ok: true, dueAtMs: due };
  }
  // YYYY-MM-DD HH:MM / YYYY-MM-DDTHH:MM —— 本机时区绝对时刻
  m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const y = Number(m[1]); const mo = Number(m[2]); const da = Number(m[3]);
    const h = Number(m[4]); const mi = Number(m[5]);
    if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return { error: 'usage' };
    const d = new Date(y, mo - 1, da, h, mi, 0, 0);
    if (d.getFullYear() !== y || d.getMonth() !== mo - 1 || d.getDate() !== da) return { error: 'usage' };
    return { ok: true, dueAtMs: d.getTime() };
  }
  return { error: 'usage' };
}

// "/提醒 <时间> <事项>" 的拆分：时间可能自带空格（YYYY-MM-DD HH:MM），所以先试两段式。
// 返回 { when, text } 或 null（参数不全）。
export function splitRemindArgs(args) {
  const s = String(args ?? '').trim();
  if (!s) return null;
  const abs = /^(\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2})\s+(\S[\s\S]*)$/.exec(s);
  if (abs) return { when: abs[1], text: abs[2].trim() };
  const m = /^(\S+)\s+(\S[\s\S]*)$/.exec(s);
  if (!m) return null;
  const text = m[2].trim();
  if (!text) return null;
  return { when: m[1], text };
}
