import cron from 'node-cron';
import db from '../config/db.js';
import groq, { GROQ_CHAT_MODEL } from '../config/groq.js';
import { getFroWorkersByNgo, getUserNgoIds, bustStationCache } from '../controllers/ngoAdminController.js';
import { upsertStationAssignment } from '../models/froStationAssignmentModel.js';
import { getActiveGrants } from './temporaryAccessService.js';
import { createGrant, extendGrant, revokeGrant } from './temporaryAccessInternal.js';
import { normalizePhoneNumber, sendChatTextFast } from './reminderWhatsAppService.js';

// ---------------------------------------------------------------------------
// NGO Admin → WhatsApp command automation.
//
// An admin scans one dedicated OpenWA session, is added to the allow-list, and
// then sends commands such as:
//   A Ramesh BOD-12 7:30pm high 50 task: old donors call karo
//   E Ramesh BOD-12 9pm
//   R Ramesh BOD-12
//   S BOD-12
//
// The command's own WhatsApp timestamp is the grant's starts_at (not the time
// the poller happens to process it). The bot replies with a summary and waits
// for YES, unless the admin used the A! fast form.
// ---------------------------------------------------------------------------

const SETTINGS = {
  sessionId: 'whatsapp_admin_wa_session_id',
  enabled: 'whatsapp_admin_wa_enabled',
  defaultExpiry: 'whatsapp_admin_wa_default_expiry',
  confirmTtl: 'whatsapp_admin_wa_confirm_ttl_minutes',
  replyUnauthorized: 'whatsapp_admin_wa_reply_unauthorized',
  watermark: 'whatsapp_admin_wa_watermark',
};

const DEFAULT_EXPIRY = '19:30';
const DEFAULT_CONFIRM_TTL_MINUTES = 10;
const REASON_CODE = 'SPECIAL_ASSIGNMENT';

function normalizeText(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour') === '24' ? '0' : get('hour')),
    minute: Number(get('minute')),
  };
}

function istDate({ year, month, day, hour, minute }) {
  return new Date(Date.UTC(year, month - 1, day, hour, minute, 0, 0) - 5.5 * 60 * 60 * 1000);
}

function formatIst(value) {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function formatIstTime(value) {
  if (!value) return '—';
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function messageDate(row) {
  const ts = Number(row?.timestamp);
  if (Number.isFinite(ts) && ts > 0) return new Date(ts * 1000);
  const raw = row?.created_at || row?.message_at;
  if (!raw) return new Date();
  const text = String(raw);
  const d = new Date(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function parseDbTimestamp(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return raw;
  const text = String(raw);
  const d = new Date(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function addDaysIst(base, days) {
  const parts = istParts(base);
  return istDate({ ...parts, day: parts.day + days });
}

function parseClock(text) {
  const t = normalizeText(text);
  const dayOffset = /\b(tomorrow|kal)\b/.test(t) ? 1 : 0;

  const durationHours = t.match(/\b(\d{1,2})\s*(h|hr|hrs|hour|hours)\b/);
  if (durationHours) return { type: 'duration', minutes: Number(durationHours[1]) * 60 };
  const durationMinutes = t.match(/\b(\d{1,3})\s*(m|min|mins|minute|minutes)\b/);
  if (durationMinutes) return { type: 'duration', minutes: Number(durationMinutes[1]) };

  // "7:30pm", "7.30pm", "7 30pm", "7-30pm"
  let m = t.match(/\b(\d{1,2})\s*[:.\- ]\s*(\d{2})\s*(am|pm)?\b/);
  if (m) {
    let hour = Number(m[1]);
    const minute = Number(m[2]);
    if (hour > 23 || minute > 59) return null;
    if (m[3] === 'pm' && hour < 12) hour += 12;
    else if (m[3] === 'am' && hour === 12) hour = 0;
    else if (!m[3] && hour >= 1 && hour <= 11) hour += 12; // evening shift by default
    return { type: 'clock', hour, minute, dayOffset };
  }

  // "7pm", "7 pm"
  m = t.match(/\b(\d{1,2})\s*(am|pm)\b/);
  if (m) {
    let hour = Number(m[1]);
    if (hour > 12) return null;
    const meridiem = m[2];
    if (meridiem === 'pm' && hour < 12) hour += 12;
    if (meridiem === 'am' && hour === 12) hour = 0;
    return { type: 'clock', hour, minute: 0, dayOffset };
  }

  // Compact "730" / "1930".
  m = t.match(/\b(\d{3,4})\b/);
  if (m) {
    const digits = m[1];
    let hour = Number(digits.slice(0, -2));
    const minute = Number(digits.slice(-2));
    if (hour <= 23 && minute <= 59) {
      if (hour >= 1 && hour <= 11) hour += 12;
      return { type: 'clock', hour, minute, dayOffset };
    }
  }

  // Bare "7" / "till 7" — evening shift.
  m = t.match(/\b(?:till|until|to)\s+(\d{1,2})\b/) || t.match(/^\s*(\d{1,2})\s*$/);
  if (m) {
    let hour = Number(m[1]);
    if (hour >= 1 && hour <= 11) hour += 12;
    if (hour > 23) return null;
    return { type: 'clock', hour, minute: 0, dayOffset };
  }

  return null;
}

export function parseExpiry(phrase, baseDate, defaultExpiry = DEFAULT_EXPIRY) {
  const raw = String(phrase || '').trim();
  const base = baseDate instanceof Date ? baseDate : new Date(baseDate);
  if (raw) {
    const parsed = parseClock(raw);
    if (!parsed) return null;
    if (parsed.type === 'duration') return new Date(base.getTime() + parsed.minutes * 60000);

    const parts = istParts(base);
    let candidate = istDate({
      year: parts.year,
      month: parts.month,
      day: parts.day + (parsed.dayOffset || 0),
      hour: parsed.hour,
      minute: parsed.minute,
    });
    if (!parsed.dayOffset && candidate.getTime() <= base.getTime()) {
      candidate = new Date(candidate.getTime() + 24 * 60 * 60 * 1000);
    }
    return candidate;
  }

  const def = parseClock(defaultExpiry) || { type: 'clock', hour: 19, minute: 30, dayOffset: 0 };
  const parts = istParts(base);
  let candidate = istDate({ ...parts, hour: def.hour, minute: def.minute });
  if (candidate.getTime() <= base.getTime()) candidate = new Date(candidate.getTime() + 24 * 60 * 60 * 1000);
  return candidate;
}

// Pull the time tokens out of a shortcut command, leaving FRO/station tokens.
function extractTimePhrase(text) {
  const tokens = String(text || '').trim().split(/\s+/).filter(Boolean);
  const timeToken = /^\d{1,2}(?::\d{2})?(?:am|pm)?$/i;
  const durationToken = /^\d+(?:h|hr|hrs|hours?|m|min|mins|minutes?)$/i;
  const dayToken = /^(today|aaj|tomorrow|kal)$/i;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const next = tokens[i + 1] || '';
    const explicitClock = /^\d{1,2}:\d{2}(?:am|pm)?$/i.test(token)
      || /^\d{1,2}(?:am|pm)$/i.test(token)
      || (/^\d{3,4}$/.test(token) && Number(token.slice(0, -2)) <= 23 && Number(token.slice(-2)) <= 59);
    const explicitDuration = durationToken.test(token);
    const afterTill = /^(till|until|to)$/i.test(tokens[i - 1] || '') && /^\d{1,2}$/.test(token);
    const dayWithTime = dayToken.test(token) && (timeToken.test(next) || durationToken.test(next));
    const spaceClock = /^\d{1,2}$/.test(token)
      && /^\d{1,2}(?:am|pm)?$/i.test(next);

    if (explicitClock || explicitDuration || afterTill || dayWithTime || spaceClock) {
      const twoToken = dayWithTime || spaceClock;
      const phraseTokens = twoToken ? [token, next] : [token];
      const rest = tokens.filter((_, idx) => idx !== i && !(twoToken && idx === i + 1));
      return { phrase: phraseTokens.join(' '), rest };
    }
  }
  return { phrase: '', rest: tokens };
}

function quoteMatches(text) {
  const out = [];
  const re = /["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1].trim());
  return out.filter(Boolean);
}

function parseAssignBody(body) {
  let command = String(body || '').trim();
  let task = '';
  const taskMatch = command.match(/\btask\s*:\s*([\s\S]+)$/i);
  if (taskMatch) {
    task = taskMatch[1].trim();
    command = command.slice(0, taskMatch.index).trim();
  } else {
    const pipe = command.indexOf('|');
    if (pipe >= 0) {
      task = command.slice(pipe + 1).trim();
      command = command.slice(0, pipe).trim();
    }
  }

  let scope = 'STATION_ALL';
  let count = null;
  const highMatch = command.match(/\b(high\s*tier|high|hightier)\b/i);
  if (highMatch) {
    scope = 'STATION_HIGH_TIER';
    command = command.replace(highMatch[0], ' ').trim();
    const tokens = command.split(/\s+/);
    const countIndex = tokens.findIndex((t) => /^\d{1,4}$/.test(t));
    if (countIndex >= 0) {
      count = Number(tokens[countIndex]);
      tokens.splice(countIndex, 1);
      command = tokens.join(' ');
    }
  } else {
    const normalMatch = command.match(/\b(normal|normal\s*tier)\b/i);
    if (normalMatch) {
      scope = 'STATION_NORMAL';
      command = command.replace(normalMatch[0], ' ').trim();
    } else {
      command = command.replace(/\bfull(\s*station)?\b/i, ' ').trim();
    }
  }

  const { phrase: expiresPhrase, rest } = extractTimePhrase(command);
  const quoted = quoteMatches(rest.join(' '));
  let fro = '';
  let stations = [];

  if (quoted.length >= 2) {
    fro = quoted[0];
    stations = [quoted[1]];
  } else {
    const tokens = rest.filter(Boolean);
    if (tokens.length >= 2) {
      const stationPart = tokens[tokens.length - 1];
      fro = tokens.slice(0, -1).join(' ');
      stations = stationPart.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }

  return { fro, stations, expiresPhrase, scope, count, task };
}

export function parseShortcut(text) {
  const raw = String(text || '').trim();

  if (/^(h|help|menu)\b/i.test(raw)) return { action: 'help' };

  let m = raw.match(/^(a|assign|asg)(!?)\s+([\s\S]+)$/i);
  if (m) {
    return {
      action: 'assign',
      skipConfirm: m[2] === '!',
      ...parseAssignBody(m[3]),
    };
  }

  m = raw.match(/^(e|extend|ext)\s+([\s\S]+)$/i);
  if (m) {
    const { phrase: expiresPhrase, rest } = extractTimePhrase(m[2]);
    const quoted = quoteMatches(rest.join(' '));
    let fro = '';
    let stations = [];
    if (quoted.length >= 2) {
      fro = quoted[0];
      stations = [quoted[1]];
    } else if (rest.length >= 2) {
      fro = rest.slice(0, -1).join(' ');
      stations = [rest[rest.length - 1]];
    }
    return { action: 'extend', fro, stations, expiresPhrase };
  }

  m = raw.match(/^(r|revoke|rev)\s+([\s\S]+)$/i);
  if (m) {
    const rest = m[2].trim().split(/\s+/).filter(Boolean);
    return {
      action: 'revoke',
      fro: rest.length >= 2 ? rest.slice(0, -1).join(' ') : '',
      stations: rest.length >= 2 ? [rest[rest.length - 1]] : [],
    };
  }

  m = raw.match(/^(s|status|st)\s+([\s\S]+)$/i);
  if (m) {
    return { action: 'status', stations: m[2].split(',').map((s) => s.trim()).filter(Boolean) };
  }

  return null;
}

function parseAiJson(raw) {
  const text = String(raw || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('AI request timed out')), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function parseAi(text, baseDate, defaultExpiry) {
  const parts = istParts(baseDate);
  const nowLabel = `${String(parts.day).padStart(2, '0')} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][parts.month - 1]} ${parts.year}, ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')} IST`;

  const completion = await withTimeout(
    groq.chat.completions.create({
      model: GROQ_CHAT_MODEL,
      temperature: 0,
      max_tokens: 300,
      messages: [
        {
          role: 'system',
          content: [
            'You convert an NGO admin WhatsApp message into a temporary station assignment command.',
            `Current IST time: ${nowLabel}. Default expiry time: ${defaultExpiry}.`,
            'Return JSON only with keys:',
            '{"action":"assign|extend|revoke|status|help","fro":"","stations":[""],"expires":"","scope":"full|high|normal","count":null,"task":""}',
            'The "expires" value must be the admin phrase (for example "today 7:30pm", "tomorrow 9am", "2h", or "").',
            'Do not invent FRO or station names. Use exactly what the admin wrote.',
            'Examples:',
            '"Ramesh ko BOD-12 kal shaam 7:30 baje tak assign karo, high tier 50, old donors call karo" -> {"action":"assign","fro":"Ramesh","stations":["BOD-12"],"expires":"tomorrow 7:30pm","scope":"high","count":50,"task":"old donors call karo"}',
            '"BOD-12 par kaun kaam kar raha hai" -> {"action":"status","fro":"","stations":["BOD-12"],"expires":"","scope":"full","count":null,"task":""}',
          ].join(' '),
        },
        { role: 'user', content: String(text || '') },
      ],
    }),
    10000,
  );

  const json = parseAiJson(completion?.choices?.[0]?.message?.content);
  if (!json) return null;
  const action = String(json.action || '').toLowerCase();
  const allowed = new Set(['assign', 'extend', 'revoke', 'status', 'help']);
  if (!allowed.has(action)) return null;
  return {
    action,
    fro: String(json.fro || '').trim(),
    stations: Array.isArray(json.stations) ? json.stations.map((s) => String(s).trim()).filter(Boolean) : [],
    expiresPhrase: String(json.expires || '').trim(),
    scope: String(json.scope || 'full').toLowerCase(),
    count: json.count != null ? Number(json.count) : null,
    task: String(json.task || '').trim(),
  };
}

export async function parseCommand(text, baseDate, defaultExpiry) {
  const shortcut = parseShortcut(text);
  if (shortcut) return shortcut;
  return parseAi(text, baseDate, defaultExpiry);
}

function scopeTypeOf(scope) {
  const s = String(scope || '').toLowerCase();
  if (s.includes('high')) return 'STATION_HIGH_TIER';
  if (s.includes('normal')) return 'STATION_NORMAL';
  return 'STATION_ALL';
}

async function readConfig() {
  const keys = Object.values(SETTINGS);
  let stored = new Map();
  try {
    const { rows } = await db._pool.query(`select key, value from settings where key = any($1::text[])`, [keys]);
    stored = new Map(rows.map((r) => [r.key, r.value == null ? '' : String(r.value)]));
  } catch { /* settings table unavailable */ }
  const ttl = parseInt(stored.get(SETTINGS.confirmTtl), 10);
  const watermarkRaw = String(stored.get(SETTINGS.watermark) || '').trim();
  const watermarkDate = watermarkRaw ? new Date(watermarkRaw) : null;
  return {
    enabled: /^(1|true|yes|on)$/i.test(stored.get(SETTINGS.enabled) || ''),
    session_id: (stored.get(SETTINGS.sessionId) || '').trim(),
    default_expiry: (stored.get(SETTINGS.defaultExpiry) || '').trim() || DEFAULT_EXPIRY,
    confirm_ttl_minutes: Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_CONFIRM_TTL_MINUTES,
    reply_unauthorized: /^(1|true|yes|on)$/i.test(stored.get(SETTINGS.replyUnauthorized) || ''),
    watermark: watermarkDate && !Number.isNaN(watermarkDate.getTime()) ? watermarkDate : null,
  };
}

async function writeSetting(key, value) {
  if (value === null || value === undefined || value === '') {
    const { error } = await db.from('settings').delete().eq('key', key);
    if (error) throw error;
    return;
  }
  const { error } = await db.from('settings').upsert({ key, value: String(value) }, { onConflict: 'key' });
  if (error) throw error;
}

export async function readAdminConfig() {
  return readConfig();
}

export async function saveAdminConfig(patch = {}) {
  const previous = await readConfig();
  if (patch.enabled !== undefined) {
    await writeSetting(SETTINGS.enabled, patch.enabled ? '1' : '0');
    if (patch.enabled && (!previous.enabled || !previous.watermark)) {
      // Start reading from now so old chat history is never replayed as commands.
      await writeSetting(SETTINGS.watermark, new Date().toISOString());
    }
  }
  if (patch.session_id !== undefined) await writeSetting(SETTINGS.sessionId, String(patch.session_id || '').trim());
  if (patch.default_expiry !== undefined) await writeSetting(SETTINGS.defaultExpiry, String(patch.default_expiry || '').trim() || DEFAULT_EXPIRY);
  if (patch.confirm_ttl_minutes !== undefined) {
    const n = Math.max(1, Math.min(60, parseInt(patch.confirm_ttl_minutes, 10) || DEFAULT_CONFIRM_TTL_MINUTES));
    await writeSetting(SETTINGS.confirmTtl, String(n));
  }
  if (patch.reply_unauthorized !== undefined) {
    await writeSetting(SETTINGS.replyUnauthorized, patch.reply_unauthorized ? '1' : '0');
  }
  return readConfig();
}

export async function listAdminNumbers() {
  const { rows } = await db._pool.query(
    `SELECT n.id, n.phone, n.admin_user_id, n.label, n.enabled, n.created_at,
            u.name AS admin_name, u.email AS admin_email, u.role AS admin_role
       FROM whatsapp_admin_numbers n
       LEFT JOIN users u ON u.id = n.admin_user_id
      ORDER BY n.created_at ASC`,
  );
  return rows;
}

export async function listAdminUsers() {
  const { rows } = await db._pool.query(
    `SELECT id, name, email, role FROM users
      WHERE role IN ('admin', 'super_admin')
        AND COALESCE(is_active, true) = true
      ORDER BY name ASC`,
  );
  return rows;
}

export async function addAdminNumber({ phone, admin_user_id, label } = {}) {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) throw new Error('Enter a valid WhatsApp number');
  const adminId = String(admin_user_id || '').trim();
  if (!adminId) throw new Error('Select the admin user this number belongs to');
  const { rows } = await db._pool.query(
    `INSERT INTO whatsapp_admin_numbers (phone, admin_user_id, label, enabled)
     VALUES ($1, $2, $3, true)
     ON CONFLICT (phone) DO UPDATE
       SET admin_user_id = EXCLUDED.admin_user_id,
           label = EXCLUDED.label,
           enabled = true,
           updated_at = now()
     RETURNING id, phone, admin_user_id, label, enabled, created_at`,
    [normalized, adminId, String(label || '').trim() || null],
  );
  return rows[0];
}

export async function updateAdminNumber(id, patch = {}) {
  const sets = [];
  const params = [id];
  if (patch.label !== undefined) {
    params.push(String(patch.label || '').trim() || null);
    sets.push(`label = $${params.length}`);
  }
  if (patch.admin_user_id !== undefined) {
    params.push(String(patch.admin_user_id || '').trim() || null);
    sets.push(`admin_user_id = $${params.length}`);
  }
  if (patch.enabled !== undefined) {
    params.push(Boolean(patch.enabled));
    sets.push(`enabled = $${params.length}`);
  }
  if (patch.phone !== undefined) {
    const normalized = normalizePhoneNumber(patch.phone);
    if (!normalized) throw new Error('Enter a valid WhatsApp number');
    params.push(normalized);
    sets.push(`phone = $${params.length}`);
  }
  if (!sets.length) return null;
  const { rows } = await db._pool.query(
    `UPDATE whatsapp_admin_numbers SET ${sets.join(', ')}, updated_at = now()
      WHERE id = $1
      RETURNING id, phone, admin_user_id, label, enabled, created_at`,
    params,
  );
  return rows[0] || null;
}

export async function removeAdminNumber(id) {
  const { rowCount } = await db._pool.query(`DELETE FROM whatsapp_admin_numbers WHERE id = $1`, [id]);
  if (!rowCount) throw new Error('Number not found');
  return { message: 'Number removed' };
}

export async function listCommands({ limit = 50 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { rows } = await db._pool.query(
    `SELECT id, wa_message_id, phone, chat_name, body, message_at, action, status, response, error,
            created_at, processed_at
       FROM whatsapp_admin_commands
      ORDER BY created_at DESC
      LIMIT $1`,
    [size],
  );
  return rows;
}

export async function listPending() {
  const { rows } = await db._pool.query(
    `SELECT id, phone, action, payload, starts_at, expires_at, status, confirm_until, created_at
       FROM whatsapp_admin_pending
      ORDER BY created_at DESC
      LIMIT 50`,
  );
  return rows;
}

async function resolveAdmin(phone) {
  const digits = normalizePhoneNumber(phone);
  if (!digits) return null;
  const { rows } = await db._pool.query(
    `SELECT n.id, n.phone, n.admin_user_id, n.label,
            u.id AS user_id, u.name, u.email, u.role, u.ngo_id
       FROM whatsapp_admin_numbers n
       JOIN users u ON u.id = n.admin_user_id
      WHERE n.phone = $1 AND n.enabled = true
      LIMIT 1`,
    [digits],
  );
  const row = rows[0];
  if (!row?.user_id) return null;
  return {
    id: row.user_id,
    name: row.name || row.label || 'Admin',
    email: row.email,
    role: row.role,
    ngo_id: row.ngo_id,
  };
}

async function resolveFro(query, adminUser, ngoIds, excludeIds = new Set()) {
  const candidates = new Map();
  if (ngoIds.length) {
    for (const ngoId of ngoIds) {
      const rows = await getFroWorkersByNgo(ngoId).catch(() => []);
      for (const w of rows) candidates.set(w.id, w);
    }
  } else if (String(adminUser.role || '').toLowerCase().includes('super')) {
    const { rows } = await db._pool.query(
      `SELECT id, name, login_id, department, is_active, employment_status, is_test
         FROM workers
        WHERE lower(coalesce(department,'')) IN ('fro', 'telecaller')`,
    );
    for (const w of rows) candidates.set(w.id, w);
  }

  const needle = normalizeText(query);
  const scored = [];
  for (const w of candidates.values()) {
    if (excludeIds.has(w.id)) continue;
    const dept = String(w.department || '').toLowerCase();
    if (dept !== 'fro' && dept !== 'telecaller') continue;
    if (w.is_active === false || w.employment_status === 'terminated') continue;
    const name = normalizeText(w.name);
    const login = normalizeText(w.login_id);
    let score = 0;
    if (name === needle || login === needle) score = 100;
    else if (name.startsWith(needle) || login.startsWith(needle)) score = 80;
    else if (name.includes(needle) || login.includes(needle)) score = 60;
    else {
      const tokens = needle.split(' ').filter(Boolean);
      const hits = tokens.filter((t) => name.includes(t)).length;
      if (tokens.length && hits === tokens.length) score = 50;
    }
    if (score > 0) scored.push({ worker: w, score });
  }
  scored.sort((a, b) => b.score - a.score || String(a.worker.name).localeCompare(String(b.worker.name)));
  if (!scored.length) return { match: null, options: [] };
  const top = scored[0].score;
  const best = scored.filter((s) => s.score === top).map((s) => s.worker);
  return { match: best.length === 1 ? best[0] : null, options: best.slice(0, 8) };
}

async function resolveStations(query, adminUser, ngoIds) {
  const needle = String(query || '').trim();
  if (!needle) return [];
  const params = [needle];
  let where = `station ILIKE $1`;
  if (ngoIds.length) {
    params.push(ngoIds);
    where += ` AND ngo_id = ANY($2::uuid[])`;
  } else if (!String(adminUser.role || '').toLowerCase().includes('super')) {
    return [];
  }
  const { rows } = await db._pool.query(
    `SELECT DISTINCT station, ngo_id, fro_worker_id
       FROM fro_station_assignments
      WHERE ${where}
      ORDER BY station ASC
      LIMIT 20`,
    params,
  );
  let exact = rows.filter((r) => normalizeText(r.station) === normalizeText(needle));
  if (!exact.length) exact = rows;
  return exact;
}

function grantSummary(grant) {
  const scope = grant.scope_type === 'STATION_HIGH_TIER'
    ? `High tier${grant.allowed_count ? ` (${grant.allowed_count})` : ''}`
    : grant.scope_type === 'STATION_NORMAL'
      ? 'Normal only'
      : 'Full station';
  const lines = [
    `FRO: ${grant.fro_name}`,
    `Station: ${grant.station}${grant.ngo_name ? ` (${grant.ngo_name})` : ''}`,
    `From: ${formatIst(grant.starts_at)} (message time)`,
    `Until: ${formatIst(grant.expires_at)} IST`,
    `Scope: ${scope}`,
  ];
  if (grant.instructions) lines.push(`Task: ${grant.instructions}`);
  return lines.join('\n');
}

async function findActiveGrant({ froWorkerId, station, ngoId }) {
  const params = [froWorkerId, station];
  let where = `working_fro_worker_id = $1 AND station = $2 AND status IN ('SCHEDULED','ACTIVE') AND expires_at > now()`;
  if (ngoId) {
    params.push(ngoId);
    where += ` AND ngo_id = $3`;
  }
  const { rows } = await db._pool.query(
    `SELECT id, ngo_id, station, working_fro_worker_id, scope_type, starts_at, expires_at, status,
            allowed_count, instructions
       FROM temporary_data_assignments
      WHERE ${where}
      ORDER BY expires_at DESC
      LIMIT 1`,
    params,
  );
  return rows[0] || null;
}

export async function resolvePlan(parsed, adminUser, baseDate, config) {
  const ngoIds = await getUserNgoIds(adminUser).catch(() => []);
  const actions = [];

  const froQuery = String(parsed.fro || '').trim();
  const stationQueries = Array.isArray(parsed.stations) ? parsed.stations.filter(Boolean) : [];

  if (!stationQueries.length) {
    return { error: 'Please include a station, for example: A Ramesh BOD-12 7:30pm' };
  }

  let froResult = { match: null, options: [] };
  if (froQuery) {
    froResult = await resolveFro(froQuery, adminUser, ngoIds);
    if (!froResult.match && froResult.options.length > 1) {
      return {
        error: `Multiple FROs match “${froQuery}”:\n${froResult.options.map((w, i) => `${i + 1}. ${w.name}${w.login_id ? ` (${w.login_id})` : ''}`).join('\n')}\nPlease send the command with the exact name.`,
      };
    }
    if (!froResult.match) return { error: `FRO “${froQuery}” not found in your NGOs.` };
  }

  for (const stationQuery of stationQueries) {
    let stations = await resolveStations(stationQuery, adminUser, ngoIds);
    if (!stations.length) return { error: `Station “${stationQuery}” not found in your NGOs.` };
    if (froResult.match?.ngo_id && stations.length > 1) {
      const sameNgo = stations.filter((s) => String(s.ngo_id) === String(froResult.match.ngo_id));
      if (sameNgo.length) stations = sameNgo;
    }
    if (stations.length > 1) {
      return {
        error: `Multiple stations match “${stationQuery}”:\n${stations.map((s, i) => `${i + 1}. ${s.station}`).join('\n')}\nPlease send the exact station code.`,
      };
    }
    const station = stations[0];

    let fro = froResult.match;
    if (!fro) {
      return { error: 'Please include the FRO name, for example: A Ramesh BOD-12 7:30pm' };
    }
    if (station.fro_worker_id && String(station.fro_worker_id) === String(fro.id)) {
      return { error: `${fro.name} is the permanent FRO of ${station.station}. Temporary access must go to a different FRO.` };
    }

    const expiresAt = parseExpiry(parsed.expiresPhrase, baseDate, config.default_expiry);
    if (!expiresAt) {
      return { error: `Could not understand the expiry time “${parsed.expiresPhrase}”. Use 7:30pm, 2h, tomorrow 9am, etc.` };
    }
    if (expiresAt.getTime() <= baseDate.getTime()) {
      return { error: 'Expiry must be after the time you sent the message.' };
    }

    const existing = await findActiveGrant({
      froWorkerId: fro.id,
      station: station.station,
      ngoId: station.ngo_id,
    }).catch(() => null);
    if (existing) {
      return {
        error: `${fro.name} already has temporary access to ${station.station} until ${formatIst(existing.expires_at)} IST. Use E ${fro.name} ${station.station} <new time> to extend it.`,
      };
    }

    actions.push({
      action: parsed.action || 'assign',
      fro_worker_id: fro.id,
      fro_name: fro.name,
      station: station.station,
      ngo_id: station.ngo_id,
      ngo_name: null,
      starts_at: baseDate.toISOString(),
      expires_at: expiresAt.toISOString(),
      scope_type: scopeTypeOf(parsed.scope),
      allowed_count: Number(parsed.count) > 0 ? Number(parsed.count) : null,
      instructions: String(parsed.task || '').trim().slice(0, 2000) || null,
      reason_code: REASON_CODE,
    });
  }

  return { actions };
}

async function sendReply(chatId, text, config) {
  if (!config.session_id) throw new Error('NGO Admin WhatsApp session is not connected');
  await sendChatTextFast({ sessionId: config.session_id, chatId, text });
}

async function resolveChatId(chatId) {
  const raw = String(chatId || '');
  if (!raw.endsWith('@lid')) return raw;
  const lid = raw.split('@')[0].split(':')[0];
  try {
    const { rows } = await db._pool.query(`SELECT phone FROM openwa.lid_mappings WHERE lid = $1 LIMIT 1`, [lid]);
    const phone = normalizePhoneNumber(rows[0]?.phone || '');
    return phone ? `${phone}@c.us` : raw;
  } catch {
    return raw;
  }
}

async function resolvePhoneFromChat(chatId) {
  const raw = String(chatId || '');
  if (!raw.endsWith('@lid')) return normalizePhoneNumber(raw);
  const lid = raw.split('@')[0].split(':')[0];
  try {
    const { rows } = await db._pool.query(`SELECT phone FROM openwa.lid_mappings WHERE lid = $1 LIMIT 1`, [lid]);
    return normalizePhoneNumber(rows[0]?.phone || '') || normalizePhoneNumber(raw);
  } catch {
    return normalizePhoneNumber(raw);
  }
}

async function claimCommand(row) {
  const msgAt = messageDate(row);
  const { rows } = await db._pool.query(
    `INSERT INTO whatsapp_admin_commands
       (wa_message_id, session_id, phone, chat_id, chat_name, body, message_at, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing')
     ON CONFLICT (wa_message_id) DO UPDATE
       SET status = 'processing', processed_at = NULL, error = NULL
       WHERE whatsapp_admin_commands.status = 'processing'
         AND whatsapp_admin_commands.processed_at IS NULL
         AND whatsapp_admin_commands.created_at < now() - interval '5 minutes'
     RETURNING id`,
    [
      row.wa_message_id,
      row.session_id || null,
      (row._phone || normalizePhoneNumber(row.chat_id)),
      row.chat_id || null,
      row.chat_name || null,
      row.body || null,
      msgAt.toISOString(),
    ],
  );
  return rows[0]?.id || null;
}

async function finishCommand(id, outcome) {
  await db._pool.query(
    `UPDATE whatsapp_admin_commands
        SET action = $2, parsed = $3, status = $4, response = $5, error = $6, processed_at = now()
      WHERE id = $1`,
    [
      id,
      outcome.action || null,
      outcome.parsed ? JSON.stringify(outcome.parsed) : null,
      outcome.status || 'processed',
      outcome.response || null,
      outcome.error || null,
    ],
  );
}

async function createPendingFor(phone, commandId, actions, config) {
  const first = actions[0];
  const payload = { grants: actions };
  const { rows } = await db._pool.query(
    `INSERT INTO whatsapp_admin_pending
       (phone, command_id, action, payload, starts_at, expires_at, status, confirm_until)
     VALUES ($1, $2, 'assign', $3::jsonb, $4, $5, 'pending', now() + ($6::text || ' minutes')::interval)
     RETURNING id`,
    [
      phone,
      commandId,
      JSON.stringify(payload),
      first.starts_at,
      first.expires_at,
      String(config.confirm_ttl_minutes),
    ],
  );
  return rows[0]?.id || null;
}

async function handleConfirmation(row, commandId, config) {
  const phone = (row._phone || normalizePhoneNumber(row.chat_id));
  const { rows } = await db._pool.query(
    `SELECT * FROM whatsapp_admin_pending
      WHERE phone = $1 AND status = 'pending' AND confirm_until > now()
      ORDER BY created_at DESC LIMIT 1`,
    [phone],
  );
  const pending = rows[0];
  if (!pending) {
    const reply = 'No pending assignment to confirm. Send the command again.';
    await sendReply(await resolveChatId(row.chat_id), reply, config);
    return { action: 'confirm', status: 'ignored', response: reply };
  }

  const text = normalizeText(row.body);
  if (/^(no|cancel|stop)$/i.test(text)) {
    await db._pool.query(`UPDATE whatsapp_admin_pending SET status='cancelled', updated_at=now() WHERE id=$1`, [pending.id]);
    const reply = 'Cancelled.';
    await sendReply(await resolveChatId(row.chat_id), reply, config);
    return { action: 'confirm', status: 'processed', response: reply };
  }

  const payload = pending.payload || {};
  const actions = Array.isArray(payload.grants) ? payload.grants : [];
  const expired = actions.find((a) => new Date(a.expires_at).getTime() <= Date.now());
  if (expired) {
    await db._pool.query(`UPDATE whatsapp_admin_pending SET status='expired', updated_at=now() WHERE id=$1`, [pending.id]);
    const reply = `Expiry ${formatIstTime(expired.expires_at)} has already passed. Send the command again with a future time.`;
    await sendReply(await resolveChatId(row.chat_id), reply, config);
    return { action: 'confirm', status: 'failed', response: reply };
  }

  const admin = await resolveAdmin(phone);
  const ok = [];
  const failed = [];
  for (const grant of actions) {
    try {
      const result = await createGrant({
        ngo_id: grant.ngo_id,
        station: grant.station,
        working_fro_worker_id: grant.fro_worker_id,
        starts_at: grant.starts_at,
        expires_at: grant.expires_at,
        scope_type: grant.scope_type,
        reason_code: grant.reason_code || REASON_CODE,
        reason_note: grant.instructions || null,
        instructions: grant.instructions || null,
        source: 'whatsapp',
        allowed_count: grant.allowed_count,
      }, admin);
      ok.push({ ...grant, assignment: result.assignment });
    } catch (error) {
      failed.push({ ...grant, error: error?.message || String(error) });
    }
  }

  await db._pool.query(
    `UPDATE whatsapp_admin_pending SET status=$2, updated_at=now() WHERE id=$1`,
    [pending.id, ok.length ? 'confirmed' : 'failed'],
  );

  const lines = [];
  if (ok.length) {
    lines.push('✅ Temporary access granted:');
    for (const g of ok) {
      lines.push(`${g.fro_name} → ${g.station} until ${formatIst(g.expires_at)} IST`);
      if (g.instructions) lines.push(`   Task: ${g.instructions}`);
    }
  }
  if (failed.length) {
    if (lines.length) lines.push('');
    lines.push('⚠️ Could not grant:');
    for (const f of failed) lines.push(`${f.fro_name} → ${f.station}: ${f.error}`);
  }
  const reply = lines.join('\n');
  await sendReply(await resolveChatId(row.chat_id), reply, config);
  return {
    action: 'confirm',
    status: ok.length ? 'processed' : 'failed',
    response: reply,
    error: failed.length ? failed.map((f) => `${f.station}: ${f.error}`).join('; ') : null,
  };
}

async function handleAssign(parsed, row, commandId, config) {
  const phone = (row._phone || normalizePhoneNumber(row.chat_id));
  const admin = await resolveAdmin(phone);
  if (!admin) return { action: 'assign', status: 'ignored', error: 'not authorized' };

  const baseDate = messageDate(row);
  const { actions, error } = await resolvePlan(parsed, admin, baseDate, config);
  if (error) {
    await sendReply(await resolveChatId(row.chat_id), error, config);
    return { action: 'assign', status: 'failed', response: error };
  }

  if (parsed.skipConfirm) {
    const ok = [];
    const failed = [];
    for (const grant of actions) {
      try {
        const result = await createGrant({
          ngo_id: grant.ngo_id,
          station: grant.station,
          working_fro_worker_id: grant.fro_worker_id,
          starts_at: grant.starts_at,
          expires_at: grant.expires_at,
          scope_type: grant.scope_type,
          reason_code: grant.reason_code,
          reason_note: grant.instructions || null,
          instructions: grant.instructions || null,
          source: 'whatsapp',
          allowed_count: grant.allowed_count,
        }, admin);
        ok.push({ ...grant, assignment: result.assignment });
      } catch (e) {
        failed.push({ ...grant, error: e?.message || String(e) });
      }
    }
    const lines = [];
    if (ok.length) {
      lines.push('✅ Temporary access granted:');
      for (const g of ok) {
        lines.push(`${g.fro_name} → ${g.station} until ${formatIst(g.expires_at)} IST`);
        if (g.instructions) lines.push(`   Task: ${g.instructions}`);
      }
    }
    if (failed.length) {
      if (lines.length) lines.push('');
      lines.push('⚠️ Could not grant:');
      for (const f of failed) lines.push(`${f.fro_name} → ${f.station}: ${f.error}`);
    }
    const reply = lines.join('\n');
    await sendReply(await resolveChatId(row.chat_id), reply, config);
    return {
      action: 'assign',
      status: ok.length ? 'processed' : 'failed',
      response: reply,
      error: failed.length ? failed.map((f) => `${f.station}: ${f.error}`).join('; ') : null,
    };
  }

  await createPendingFor(phone, commandId, actions, config);
  const lines = ['Confirm temporary assignment', ''];
  actions.forEach((grant, index) => {
    if (actions.length > 1) lines.push(`#${index + 1}`);
    lines.push(grantSummary(grant));
    if (index < actions.length - 1) lines.push('');
  });
  lines.push('');
  lines.push(`Reply YES within ${config.confirm_ttl_minutes} min or CANCEL.`);
  const reply = lines.join('\n');
  await sendReply(await resolveChatId(row.chat_id), reply, config);
  return { action: 'assign', status: 'awaiting_confirm', response: reply };
}

async function handleExtend(parsed, row, config) {
  const phone = (row._phone || normalizePhoneNumber(row.chat_id));
  const admin = await resolveAdmin(phone);
  if (!admin) return { action: 'extend', status: 'ignored', error: 'not authorized' };
  const ngoIds = await getUserNgoIds(admin).catch(() => []);
  const fro = await resolveFro(parsed.fro, admin, ngoIds);
  if (!fro.match) return replyError(row, config, 'extend', `FRO “${parsed.fro || ''}” not found.`);
  const stations = await resolveStations(parsed.stations?.[0], admin, ngoIds);
  if (!stations.length) return replyError(row, config, 'extend', `Station “${parsed.stations?.[0] || ''}” not found.`);
  const station = stations[0];
  const grant = await findActiveGrant({ froWorkerId: fro.match.id, station: station.station, ngoId: station.ngo_id });
  if (!grant) return replyError(row, config, 'extend', `No active temporary access for ${fro.match.name} on ${station.station}.`);

  const baseDate = messageDate(row);
  const expiresAt = parseExpiry(parsed.expiresPhrase, baseDate, config.default_expiry);
  if (!expiresAt || expiresAt.getTime() <= Date.now()) {
    return replyError(row, config, 'extend', 'The new expiry must be in the future. Example: E Ramesh BOD-12 9pm');
  }
  try {
    await extendGrant(grant.id, { expires_at: expiresAt.toISOString(), reason: 'Extended via WhatsApp admin' }, admin);
    const reply = `✅ Extended ${fro.match.name} on ${station.station} until ${formatIst(expiresAt)} IST.`;
    await sendReply(await resolveChatId(row.chat_id), reply, config);
    return { action: 'extend', status: 'processed', response: reply };
  } catch (error) {
    return replyError(row, config, 'extend', error?.message || 'Failed to extend');
  }
}

async function handleRevoke(parsed, row, config) {
  const phone = (row._phone || normalizePhoneNumber(row.chat_id));
  const admin = await resolveAdmin(phone);
  if (!admin) return { action: 'revoke', status: 'ignored', error: 'not authorized' };
  const ngoIds = await getUserNgoIds(admin).catch(() => []);
  const fro = await resolveFro(parsed.fro, admin, ngoIds);
  if (!fro.match) return replyError(row, config, 'revoke', `FRO “${parsed.fro || ''}” not found.`);
  const stations = await resolveStations(parsed.stations?.[0], admin, ngoIds);
  if (!stations.length) return replyError(row, config, 'revoke', `Station “${parsed.stations?.[0] || ''}” not found.`);
  const station = stations[0];
  const grant = await findActiveGrant({ froWorkerId: fro.match.id, station: station.station, ngoId: station.ngo_id });
  if (!grant) return replyError(row, config, 'revoke', `No active temporary access for ${fro.match.name} on ${station.station}.`);
  try {
    await revokeGrant(grant.id, { reason: 'Revoked via WhatsApp admin' }, admin);
    const reply = `✅ Revoked ${fro.match.name}'s temporary access to ${station.station}.`;
    await sendReply(await resolveChatId(row.chat_id), reply, config);
    return { action: 'revoke', status: 'processed', response: reply };
  } catch (error) {
    return replyError(row, config, 'revoke', error?.message || 'Failed to revoke');
  }
}

async function handleStatus(parsed, row, config) {
  const phone = (row._phone || normalizePhoneNumber(row.chat_id));
  const admin = await resolveAdmin(phone);
  if (!admin) return { action: 'status', status: 'ignored', error: 'not authorized' };
  const ngoIds = await getUserNgoIds(admin).catch(() => []);
  const stations = await resolveStations(parsed.stations?.[0], admin, ngoIds);
  if (!stations.length) return replyError(row, config, 'status', `Station “${parsed.stations?.[0] || ''}” not found.`);
  const station = stations[0];
  const { rows } = await db._pool.query(
    `SELECT t.id, t.working_fro_worker_id, t.scope_type, t.starts_at, t.expires_at, t.instructions,
            w.name AS fro_name
       FROM temporary_data_assignments t
       LEFT JOIN workers w ON w.id = t.working_fro_worker_id
      WHERE t.station = $1 AND t.ngo_id = $2
        AND t.status IN ('SCHEDULED','ACTIVE') AND t.expires_at > now()
      ORDER BY t.expires_at ASC`,
    [station.station, station.ngo_id],
  );
  const reply = rows.length
    ? [
        `Temporary access on ${station.station}:`,
        ...rows.map((g, i) => `${i + 1}. ${g.fro_name || 'FRO'} — ${g.scope_type.replace('STATION_', '').toLowerCase()} — until ${formatIst(g.expires_at)} IST${g.instructions ? `\n   Task: ${g.instructions}` : ''}`),
      ].join('\n')
    : `No active temporary access on ${station.station}.`;
  await sendReply(await resolveChatId(row.chat_id), reply, config);
  return { action: 'status', status: 'processed', response: reply };
}

// ---------------------------------------------------------------------------
async function replyError(row, config, action, message) {
  await sendReply(await resolveChatId(row.chat_id), message, config);
  return { action, status: 'failed', response: message, error: message };
}

// ---------------------------------------------------------------------------
// One-message quick assignment: "Archana to Pooja Pal 8:30pm" / "Archana ka
// data Pooja Pal mein dalna hai". The right side can be a station code or
// another FRO's name (that FRO's station is used). Always temporary, no
// confirmation, starts_at = the WhatsApp message time.
// ---------------------------------------------------------------------------

const QUICK_TIME_RE = /\b(\d{1,2})\s*[:.\- ]\s*(\d{2})\s*(am|pm)?\b|\b(\d{1,2})\s*(am|pm)\b|\b(\d{1,2})\s*(h|hr|hrs|hour|hours)\b/i;
const GREETING_RE = /^(hi+|hii+|hello+|hey+|helo|namaste|namaskar|start|menu)$/i;

export function parseQuickAssignBody(body) {
  let text = String(body || '').trim();
  if (!text) return null;

  let task = '';
  const taskMatch = text.match(/\btask\s*:\s*([\s\S]+)$/i);
  if (taskMatch) {
    task = taskMatch[1].trim().slice(0, 2000);
    text = text.slice(0, taskMatch.index).trim();
  }

  let timePhrase = '';
  const timeMatch = text.match(QUICK_TIME_RE);
  if (timeMatch) {
    const dayMatch = text.match(/\b(today|aaj|tomorrow|kal)\b/i);
    timePhrase = [dayMatch ? dayMatch[0] : '', timeMatch[0].trim()].filter(Boolean).join(' ');
    text = `${text.slice(0, timeMatch.index)} ${text.slice(timeMatch.index + timeMatch[0].length)}`.trim();
  }

  // Day words belong to the time phrase, not to the FRO/station names.
  text = text.replace(/\b(today|aaj|tomorrow|kal)\b/gi, ' ').replace(/\s+/g, ' ').trim();

  text = text
    .replace(/^(mujhe|muje|please|plz|kindly)\s+/i, '')
    .replace(/\s+(?:assign|dalna|daalna|daal)\s+(?:karna\s+)?hai$/i, '')
    .trim();

  let froQuery = '';
  let target = '';
  let m = text.match(/^(.+?)\s+(?:to|->|→)\s+(.+)$/i);
  if (m) {
    froQuery = m[1].trim();
    target = m[2].trim();
  } else {
    m = text.match(/^(.+?)\s+ka\s+data\s+(.+)$/i);
    if (m) {
      froQuery = m[1].trim();
      target = m[2].trim();
    } else if (/\b(assign|dal|daal|daalna|dalna|karo|karna)\b/i.test(text)) {
      m = text.match(/^(.+?)\s+ko\s+(.+)$/i);
      if (m) {
        froQuery = m[1].trim();
        target = m[2].trim();
      }
    }
  }
  if (!froQuery || !target) return null;

  target = target
    .replace(/\s+(?:mein|me|pe|par)\b.*$/i, '')
    .replace(/\s+(?:assign|dal|daal|daalna|dalna|karo|kar|do|dena)\b.*$/i, '')
    .trim();
  if (!froQuery || !target) return null;

  return { froQuery, targetQuery: target, timePhrase, task };
}

async function resolveFroInput(input, admin, ngoIds) {
  const raw = String(input || '').trim();
  if (!raw) return { match: null, options: [] };
  const cleaned = raw
    .replace(/\b(ko|karo|kar|do|plz|please|assign|assignment|ka|data)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const candidates = cleaned && cleaned !== raw ? [raw, cleaned] : [raw];
  for (const q of candidates) {
    if (!q) continue;
    const res = await resolveFro(q, admin, ngoIds);
    if (res.match) return res;
    if (res.options.length) return res;
  }
  return { match: null, options: [] };
}

async function stationsForFro(fro, ngoIds) {
  const params = [fro.id];
  let where = 'x.fro_worker_id = $1';
  if (ngoIds?.length) {
    params.push(ngoIds);
    where += ' AND x.ngo_id = ANY($2::uuid[])';
  }
  const { rows } = await db._pool.query(
    `SELECT DISTINCT x.station, x.ngo_id, x.fro_worker_id
       FROM fro_station_assignments x
      WHERE ${where}
      ORDER BY x.station ASC
      LIMIT 30`,
    params,
  );
  return rows;
}

async function replyWith(ctx, reply, action = 'assign') {
  await sendReply(ctx.chatId, reply, ctx.config);
  return { action, status: 'processed', response: reply };
}

function pickBestFro(options) {
  if (!options?.length) return null;
  if (options.length === 1) return options[0];
  return [...options].sort((a, b) => {
    const al = String(a.name || '').length;
    const bl = String(b.name || '').length;
    return al - bl || String(a.name || '').localeCompare(String(b.name || ''));
  })[0];
}

function pickStationFor(stations, fro) {
  if (stations.length <= 1) return stations[0] || null;
  if (fro?.ngo_id) {
    const sameNgo = stations.filter((s) => String(s.ngo_id) === String(fro.ngo_id));
    if (sameNgo.length === 1) return sameNgo[0];
    if (sameNgo.length > 1) return { options: sameNgo };
  }
  return { options: stations };
}

const pendingChoices = new Map();
const CHOICE_TTL_MS = 10 * 60 * 1000;

function setPendingChoice(phone, payload) {
  if (!phone) return;
  pendingChoices.set(phone, { ...payload, at: Date.now() });
}

function getPendingChoice(phone) {
  const choice = phone ? pendingChoices.get(phone) : null;
  if (!choice) return null;
  if (Date.now() - choice.at > CHOICE_TTL_MS) {
    pendingChoices.delete(phone);
    return null;
  }
  return choice;
}

function clearPendingChoice(phone) {
  if (phone) pendingChoices.delete(phone);
}

function stationChoiceReply(stations, ownerName) {
  return [
    ownerName ? `${ownerName} ke stations:` : 'Ek se zyada station mile:',
    stations.map((s, i) => `${i + 1}. ${s.station}`).join('\n'),
    '',
    'Number bhejo (1/2/...) ya station code likho.',
  ].join('\n');
}

function pickChoiceItem(body, items) {
  const raw = String(body || '').trim();
  const n = parseInt(raw, 10);
  if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1];
  return items.find((s) => normalizeText(s.station) === normalizeText(raw)) || null;
}

function cleanPersonQuery(raw) {
  return String(raw || '')
    .replace(/\b(ka|ko|ke|access|please|plz)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseRevokeBody(body) {
  const text = String(body || '').trim();
  if (!text) return null;
  if (/\b(?:jagah|jagha|badle)\b/i.test(text)) return null; // replacement, not a plain revoke

  let m = text.match(/^(.+?)\s+(?:ko|ka)\s+(?:access\s+)?(?:revoke|remove|hatao|hata\s*do|band\s*karo)(?:\s+(?:karo|kar|do|dena))?$/i);
  if (m) return cleanPersonQuery(m[1]);

  m = text.match(/^(?:revoke|remove)\s+(.+?)(?:\s+(?:karo|kar|do|dena))?$/i);
  if (m) return cleanPersonQuery(m[1]);

  m = text.match(/^(?:hatao|hata\s*do|band\s*karo)\s+(.+?)(?:\s+(?:karo|kar|do|dena))?$/i);
  if (m) return cleanPersonQuery(m[1]);
  return null;
}

export function parseReplaceBody(body) {
  const raw = String(body || '').trim();
  if (!raw) return null;

  // Drop a leading "revoke X and" so the replacement clause is parsed alone.
  const text = raw.replace(/^(?:revoke|remove|hatao)\s+[a-z]+(?:\s+[a-z]+)?\s+(?:and|aur)\s+/i, '');

  // "maya ke jagah pooja ko dalo"
  let m = text.match(/\b([a-z]+(?:\s+[a-z]+)?)\s+(?:ke|ki)\s+(?:jagah|jagha|badle)\s+([a-z]+(?:\s+[a-z]+)?)\s+ko\s+(?:dalo|do|daal\s*do|daaldo|assign\s*karo|lagao)/i);
  if (m) return { from: cleanPersonQuery(m[1]), to: cleanPersonQuery(m[2]) };

  // "maya ko hata ke pooja ko dalo"
  m = text.match(/\b([a-z]+(?:\s+[a-z]+)?)\s+ko\s+(?:hata\s*ke|hata\s*kar|revoke\s*kar(?:ke|kar)?|remove\s*kar(?:ke|kar)?)\s+([a-z]+(?:\s+[a-z]+)?)\s+ko\s+(?:dalo|do|daal\s*do|assign\s*karo|lagao)/i);
  if (m) return { from: cleanPersonQuery(m[1]), to: cleanPersonQuery(m[2]) };

  // "revoke maya and assign pooja"
  m = raw.match(/^(?:revoke|remove|hatao)\s+([a-z]+(?:\s+[a-z]+)?)\s+(?:and|aur)\s+(.+)$/i);
  if (m) {
    const to = m[2].replace(/^(?:assign|dal(?:o|do)?|daal(?:o|do)?)\s+/i, '').replace(/\s+ko\s*$/i, '');
    return { from: cleanPersonQuery(m[1]), to: cleanPersonQuery(to) };
  }

  return null;
}

async function activeGrantsForFro(fro, ngoIds) {
  const params = [fro.id];
  let where = `t.working_fro_worker_id = $1 AND t.status IN ('SCHEDULED','ACTIVE') AND t.expires_at > now()`;
  if (ngoIds?.length) {
    params.push(ngoIds);
    where += ' AND t.ngo_id = ANY($2::uuid[])';
  }
  const { rows } = await db._pool.query(
    `SELECT t.id, t.station, t.ngo_id, t.scope_type, t.allowed_count, t.allowed_offset,
            t.instructions, t.starts_at, t.expires_at, w.name AS fro_name
       FROM temporary_data_assignments t
       LEFT JOIN workers w ON w.id = t.working_fro_worker_id
      WHERE ${where}
      ORDER BY t.expires_at ASC`,
    params,
  );
  return rows;
}

async function activeGrantsForStation(station) {
  const { rows } = await db._pool.query(
    `SELECT t.id, t.station, t.ngo_id, t.working_fro_worker_id, t.scope_type,
            t.allowed_count, t.allowed_offset, t.instructions, t.expires_at,
            w.name AS fro_name
       FROM temporary_data_assignments t
       LEFT JOIN workers w ON w.id = t.working_fro_worker_id
      WHERE t.station = $1 AND t.ngo_id = $2
        AND t.status IN ('SCHEDULED','ACTIVE') AND t.expires_at > now()
      ORDER BY t.expires_at ASC`,
    [station.station, station.ngo_id],
  );
  return rows;
}

function froOptionsReply(options) {
  return [
    'Ek se zyada FRO mile:',
    options.map((w, i) => `${i + 1}. ${w.name}${w.login_id ? ` (${w.login_id})` : ''}`).join('\n'),
    '',
    'Poora naam likho.',
  ].join('\n');
}

async function clearStationGrants(ctx, station, newFro) {
  const grants = await activeGrantsForStation(station).catch(() => []);
  const replaced = grants.filter((g) => String(g.working_fro_worker_id || '') !== String(newFro.id));
  const names = [...new Set(replaced.map((g) => g.fro_name || 'FRO'))];
  for (const grant of replaced) {
    await revokeGrant(grant.id, { reason: `Replaced by ${newFro.name} via WhatsApp` }, ctx.admin);
  }
  return names;
}

async function executeRevoke(ctx, grant, fro) {
  try {
    await revokeGrant(grant.id, { reason: 'Revoked via WhatsApp admin' }, ctx.admin);
  } catch (error) {
    return replyWith(ctx, `⚠️ Revoke nahi hua: ${error?.message || error}`);
  }
  const name = fro?.name || grant.fro_name || 'FRO';
  return replyWith(ctx, `✅ Revoked ${name} from ${grant.station}.`);
}

async function handleRevokeCommand(ctx, query) {
  const ngoIds = await getUserNgoIds(ctx.admin).catch(() => []);
  const res = await resolveFroInput(query, ctx.admin, ngoIds);
  const fro = res.match || (res.options.length === 1 ? res.options[0] : null);
  if (!fro) {
    if (res.options.length > 1) return replyWith(ctx, froOptionsReply(res.options));
    return replyWith(ctx, `FRO “${query}” nahi mila.`);
  }

  const grants = await activeGrantsForFro(fro, ngoIds);
  if (!grants.length) return replyWith(ctx, `${fro.name} ke koi active temporary assignment nahi hain.`);
  if (grants.length === 1) return executeRevoke(ctx, grants[0], fro);

  setPendingChoice(ctx.phone, { kind: 'revoke', fro, items: grants });
  return replyWith(
    ctx,
    [
      `${fro.name} ke active assignments:`,
      grants.map((g, i) => `${i + 1}. ${g.station} (till ${formatIstTime(g.expires_at)})`).join('\n'),
      '',
      'Number bhejo (1/2/...) ya station code.',
    ].join('\n'),
  );
}

async function executeReplace(ctx, from, to, grant) {
  try {
    await revokeGrant(grant.id, { reason: `Replaced by ${to.name} via WhatsApp` }, ctx.admin);
  } catch (error) {
    return replyWith(ctx, `⚠️ ${from.name} revoke nahi hua: ${error?.message || error}`);
  }

  try {
    await clearStationGrants(ctx, { station: grant.station, ngo_id: grant.ngo_id }, to);
  } catch (error) {
    return replyWith(ctx, `⚠️ ${from.name} revoke ho gaya, lekin station clear nahi hua: ${error?.message || error}`);
  }

  const baseDate = messageDate(ctx.row);
  const expiresAt = new Date(grant.expires_at).getTime() > Date.now()
    ? new Date(grant.expires_at)
    : parseExpiry('', baseDate, ctx.config.default_expiry);

  try {
    await createGrant({
      ngo_id: grant.ngo_id,
      station: grant.station,
      working_fro_worker_id: to.id,
      starts_at: baseDate.toISOString(),
      expires_at: expiresAt.toISOString(),
      scope_type: grant.scope_type || 'STATION_ALL',
      reason_code: REASON_CODE,
      reason_note: grant.instructions || null,
      instructions: grant.instructions || null,
      source: 'whatsapp',
      allowed_count: grant.allowed_count ?? null,
      allowed_offset: grant.allowed_offset ?? 0,
    }, ctx.admin);
  } catch (error) {
    return replyWith(
      ctx,
      `⚠️ ${from.name} revoke ho gaya, lekin ${to.name} assign nahi hua: ${error?.message || error}`,
    );
  }

  return replyWith(
    ctx,
    [
      '✅ Replaced!',
      '',
      `${to.name} → ${grant.station}`,
      `${from.name} revoke kiya, ${to.name} assign kiya.`,
      `Until: ${formatIst(expiresAt)} IST`,
    ].join('\n'),
  );
}

async function handleReplaceCommand(ctx, fromQuery, toQuery) {
  const ngoIds = await getUserNgoIds(ctx.admin).catch(() => []);
  const fromRes = await resolveFroInput(fromQuery, ctx.admin, ngoIds);
  const from = fromRes.match || (fromRes.options.length === 1 ? fromRes.options[0] : null);
  if (!from) {
    if (fromRes.options.length > 1) return replyWith(ctx, froOptionsReply(fromRes.options));
    return replyWith(ctx, `FRO “${fromQuery}” nahi mila.`);
  }

  const toRes = await resolveFroInput(toQuery, ctx.admin, ngoIds);
  const to = toRes.match || (toRes.options.length === 1 ? toRes.options[0] : null);
  if (!to) {
    if (toRes.options.length > 1) return replyWith(ctx, froOptionsReply(toRes.options));
    return replyWith(ctx, `FRO “${toQuery}” nahi mila.`);
  }
  if (String(from.id) === String(to.id)) return replyWith(ctx, 'Dono ek hi FRO hain — dusra naam likho.');

  const grants = await activeGrantsForFro(from, ngoIds);
  if (!grants.length) return replyWith(ctx, `${from.name} ke koi active temporary assignment nahi hain.`);
  if (grants.length === 1) return executeReplace(ctx, from, to, grants[0]);

  setPendingChoice(ctx.phone, { kind: 'replace', from, to, items: grants });
  return replyWith(
    ctx,
    [
      `${from.name} ke active assignments:`,
      grants.map((g, i) => `${i + 1}. ${g.station} (till ${formatIstTime(g.expires_at)})`).join('\n'),
      '',
      'Kis station par replace karna hai? Number bhejo (1/2/...) ya station code.',
    ].join('\n'),
  );
}

function isTodayAssignmentsQuery(body) {
  const t = normalizeText(body);
  if (!/\b(?:aaj|ajj|aajj|aj|today)\b/.test(t)) return false;
  if (/\bto\b/.test(t)) return false; // "maya to pooja aaj 8pm" is an assignment
  if (/\b(?:revoke|hatao|jagah|jagha|dal(?:o|do)|daal(?:o|do)|assign\s*karo)\b/.test(t)) return false;
  return /\b(?:assign|assignment|assignments|grant|grants|kaam)\b/.test(t);
}

async function handleTodayAssignments(ctx) {
  const ngoIds = await getUserNgoIds(ctx.admin).catch(() => []);
  const params = [];
  let where = `(t.created_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date
    AND t.status <> 'REVOKED'`;
  if (ngoIds.length) {
    params.push(ngoIds);
    where += ` AND t.ngo_id = ANY($1::uuid[])`;
  }
  const { rows } = await db._pool.query(
    `SELECT t.station, t.scope_type, t.allowed_count, t.starts_at, t.expires_at, t.status,
            t.source, t.instructions, w.name AS fro_name
       FROM temporary_data_assignments t
       LEFT JOIN workers w ON w.id = t.working_fro_worker_id
      WHERE ${where}
      ORDER BY t.created_at DESC
      LIMIT 30`,
    params,
  );

  if (!rows.length) return replyWith(ctx, 'Aaj koi assignment nahi hua.', 'status');

  const lines = [`📋 Aaj ke assignments (${rows.length}):`];
  rows.forEach((g, i) => {
    const scope = g.scope_type === 'STATION_HIGH_TIER'
      ? `high${g.allowed_count ? ` ${g.allowed_count}` : ''}`
      : g.scope_type === 'STATION_NORMAL'
        ? 'normal'
        : 'full';
    const status = g.status === 'EXPIRED'
      ? `expired (${formatIstTime(g.expires_at)})`
      : `till ${formatIstTime(g.expires_at)}`;
    lines.push(`${i + 1}. ${g.fro_name || 'FRO'} → ${g.station} — ${scope} — ${status}`);
    if (g.instructions) lines.push(`   Task: ${g.instructions}`);
  });
  return replyWith(ctx, lines.join('\n'), 'status');
}

export function parseFreshStationBody(body) {
  const text = String(body || '').trim();
  const m = text.match(/^(.+?)\s+ko\s+(.*?)\s*(?:fresh|naya|nayi|new|khali|khaali|vacant)\s+station\s+(?:do|de\s*do|dena|dijiye|assign\s*(?:karo|kar|do)?)$/i);
  if (!m) return null;
  const froQuery = cleanPersonQuery(m[1]);
  if (!froQuery) return null;
  const tokens = String(m[2] || '')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t) => !/^(?:ka|ke|ki|mein|me|se)$/i.test(t));
  return { froQuery, tokens };
}

async function handleFreshStation(ctx, parsed) {
  const ngoIds = await getUserNgoIds(ctx.admin).catch(() => []);
  const froRes = await resolveFroInput(parsed.froQuery, ctx.admin, ngoIds);
  const fro = froRes.match || (froRes.options.length === 1 ? froRes.options[0] : null);
  if (!fro) {
    if (froRes.options.length > 1) return replyWith(ctx, froOptionsReply(froRes.options));
    return replyWith(ctx, `FRO “${parsed.froQuery}” nahi mila.`);
  }

  const { rows: ngos } = await db._pool.query(`SELECT id, name FROM ngos`);
  let ngo = null;
  let series = '';
  for (const tok of parsed.tokens) {
    const ngoMatch = ngos.find((n) => normalizeText(n.name) === normalizeText(tok));
    if (ngoMatch) {
      ngo = ngoMatch;
      continue;
    }
    if (/^[a-z]{2,10}$/i.test(tok)) series = tok;
  }

  if (!ngo && series) {
    const scope = ngoIds.length ? ngoIds : ngos.map((n) => n.id);
    const { rows } = await db._pool.query(
      `SELECT x.ngo_id, n.name
         FROM fro_station_assignments x
         JOIN ngos n ON n.id = x.ngo_id
        WHERE x.station ~* ('^' || $1 || '-[0-9]+$')
          AND x.ngo_id = ANY($2::uuid[])
        GROUP BY x.ngo_id, n.name`,
      [series, scope],
    );
    if (rows.length === 1) ngo = { id: rows[0].ngo_id, name: rows[0].name };
  }

  if (!ngo && fro.ngo_id) {
    const named = ngos.find((n) => String(n.id) === String(fro.ngo_id));
    ngo = named || { id: fro.ngo_id, name: null };
  }
  if (!ngo?.id) {
    return replyWith(ctx, 'NGO clear nahi hai. Example: Maya ko BSCT ka BFD fresh station do.');
  }
  if (ngoIds.length && !ngoIds.some((id) => String(id) === String(ngo.id))) {
    return replyWith(ctx, `Tumhare paas ${ngo.name || 'is NGO'} ka access nahi hai.`);
  }

  if (!series) {
    const { rows } = await db._pool.query(
      `SELECT split_part(x.station, '-', 1) AS prefix, count(*)::int AS n
         FROM fro_station_assignments x
        WHERE x.ngo_id = $1
          AND x.fro_worker_id IS NULL
          AND x.station ~ '^[A-Za-z]+-[0-9]+$'
          AND NOT EXISTS (
            SELECT 1 FROM temporary_data_assignments t
             WHERE t.station = x.station AND t.ngo_id = x.ngo_id
               AND t.status IN ('SCHEDULED','ACTIVE') AND t.expires_at > now()
          )
        GROUP BY 1
        ORDER BY n DESC, prefix ASC
        LIMIT 1`,
      [ngo.id],
    );
    series = rows[0]?.prefix || '';
  }
  if (!series) return replyWith(ctx, `${ngo.name || 'Is NGO'} mein koi khali station nahi hai.`);

  const { rows: stationRows } = await db._pool.query(
    `SELECT x.station, x.ngo_id
       FROM fro_station_assignments x
      WHERE x.ngo_id = $1
        AND x.fro_worker_id IS NULL
        AND x.station ~* ('^' || $2 || '-[0-9]+$')
        AND NOT EXISTS (
          SELECT 1 FROM temporary_data_assignments t
           WHERE t.station = x.station AND t.ngo_id = x.ngo_id
             AND t.status IN ('SCHEDULED','ACTIVE') AND t.expires_at > now()
        )
      ORDER BY NULLIF(regexp_replace(x.station, '^.*?-', ''), '')::int DESC
      LIMIT 1`,
    [ngo.id, series],
  );
  const station = stationRows[0];
  if (!station) {
    return replyWith(
      ctx,
      `${ngo.name || 'Is NGO'} mein ${String(series).toUpperCase()} ka koi khali station nahi hai.`,
    );
  }

  try {
    await upsertStationAssignment(fro.id, station.ngo_id, station.station, ctx.admin.id);
    bustStationCache();
  } catch (error) {
    return replyWith(ctx, `⚠️ Assign nahi hua: ${error?.message || error}`);
  }

  return replyWith(
    ctx,
    [
      '✅ Fresh station assigned!',
      '',
      `${fro.name} → ${station.station}${ngo.name ? ` (${ngo.name})` : ''}`,
      'Type: Permanent',
    ].join('\n'),
    'assign',
  );
}

async function handleQuickAssign(ctx, parsed) {
  const ngoIds = await getUserNgoIds(ctx.admin).catch(() => []);
  const baseDate = messageDate(ctx.row);

  const leftStations = await resolveStations(parsed.froQuery, ctx.admin, ngoIds);
  const rightStations = await resolveStations(parsed.targetQuery, ctx.admin, ngoIds);

  let fro = null;
  let station = null;

  if (rightStations.length && !leftStations.length) {
    // "Archana to BOD-4" — Archana gets BOD-4.
    const left = await resolveFroInput(parsed.froQuery, ctx.admin, ngoIds);
    fro = left.match || pickBestFro(left.options);
    if (!fro) return replyWith(ctx, `FRO “${parsed.froQuery}” nahi mila.`);
    const picked = pickStationFor(rightStations, fro);
    if (picked?.options) {
      setPendingChoice(ctx.phone, { kind: 'assign', fro, items: picked.options, parsed, baseDate: baseDate.toISOString() });
      return replyWith(ctx, stationChoiceReply(picked.options));
    }
    station = picked;
  } else if (leftStations.length && !rightStations.length) {
    // "BOD-4 to Pooja" — Pooja gets BOD-4.
    const right = await resolveFroInput(parsed.targetQuery, ctx.admin, ngoIds);
    fro = right.match || pickBestFro(right.options);
    if (!fro) return replyWith(ctx, `FRO “${parsed.targetQuery}” nahi mila.`);
    const picked = pickStationFor(leftStations, fro);
    if (picked?.options) {
      setPendingChoice(ctx.phone, { kind: 'assign', fro, items: picked.options, parsed, baseDate: baseDate.toISOString() });
      return replyWith(ctx, stationChoiceReply(picked.options));
    }
    station = picked;
  } else if (!leftStations.length && !rightStations.length) {
    // "Archana to Pooja" — Pooja gets Archana's station (data owner → receiver).
    const left = await resolveFroInput(parsed.froQuery, ctx.admin, ngoIds);
    const right = await resolveFroInput(parsed.targetQuery, ctx.admin, ngoIds);
    const owner = left.match || pickBestFro(left.options);
    fro = right.match || pickBestFro(right.options);
    if (!owner) return replyWith(ctx, `FRO “${parsed.froQuery}” nahi mila.`);
    if (!fro) return replyWith(ctx, `FRO “${parsed.targetQuery}” nahi mila.`);
    if (String(owner.id) === String(fro.id)) {
      return replyWith(ctx, 'Dono ek hi FRO hain — dusra naam likho.');
    }
    const owned = await stationsForFro(owner, ngoIds);
    if (!owned.length) return replyWith(ctx, `${owner.name} ke naam par koi station nahi mila.`);
    if (owned.length > 1) {
      setPendingChoice(ctx.phone, { kind: 'assign', fro, items: owned, parsed, baseDate: baseDate.toISOString() });
      return replyWith(ctx, stationChoiceReply(owned, owner.name));
    }
    station = owned[0];
  } else {
    return replyWith(ctx, 'Message clear nahi hai. Example: Archana to Pooja 8:30pm');
  }

  return createQuickGrant(ctx, fro, station, parsed, baseDate);
}

async function createQuickGrant(ctx, fro, station, parsed, baseDate) {
  if (station.fro_worker_id && String(station.fro_worker_id) === String(fro.id)) {
    return replyWith(ctx, `ℹ️ ${fro.name} already ${station.station} ka permanent FRO hai.`);
  }

  const expiresAt = parseExpiry(parsed.timePhrase, baseDate, ctx.config.default_expiry);
  if (!expiresAt) {
    return replyWith(ctx, `Time samajh nahi aaya. Example: ${fro.name} to ${station.station} 8:30pm`);
  }
  if (expiresAt.getTime() <= baseDate.getTime()) {
    return replyWith(ctx, `“${parsed.timePhrase}” nikal gaya. Naya time likho.`);
  }

  const existing = await findActiveGrant({
    froWorkerId: fro.id,
    station: station.station,
    ngoId: station.ngo_id,
  }).catch(() => null);
  if (existing) {
    return replyWith(
      ctx,
      `${fro.name} already has temporary access to ${station.station} until ${formatIst(existing.expires_at)} IST.`,
    );
  }

  // The station allows one live grant at a time: whoever holds it now is
  // replaced by this assignment, and the reply says so.
  let replacedNames = [];
  try {
    replacedNames = await clearStationGrants(ctx, station, fro);
  } catch (error) {
    return replyWith(ctx, `⚠️ Existing FRO ko revoke nahi kar paaye: ${error?.message || error}`);
  }

  try {
    await createGrant({
      ngo_id: station.ngo_id,
      station: station.station,
      working_fro_worker_id: fro.id,
      starts_at: baseDate.toISOString(),
      expires_at: expiresAt.toISOString(),
      scope_type: 'STATION_ALL',
      reason_code: REASON_CODE,
      reason_note: parsed.task || null,
      instructions: parsed.task || null,
      source: 'whatsapp',
      allowed_count: null,
    }, ctx.admin);
  } catch (error) {
    return replyWith(ctx, `⚠️ Assign nahi hua: ${error?.message || error}`);
  }

  const lines = [
    '✅ Assigned!',
    '',
    `${fro.name} → ${station.station}`,
    'Type: Temporary',
    `From: ${formatIst(baseDate)} (message time)`,
    `Until: ${formatIst(expiresAt)} IST`,
  ];
  if (parsed.task) lines.push(`Task: ${parsed.task}`);
  if (replacedNames.length) {
    lines.push('');
    lines.push(`ℹ️ Is station par pehle se ${replacedNames.join(', ')} assigned tha — revoke karke ${fro.name} ko dala.`);
  }
  return replyWith(ctx, lines.join('\n'));
}

async function processInbound(row, commandId, config) {
  const phone = (row._phone || normalizePhoneNumber(row.chat_id));
  const admin = await resolveAdmin(phone);
  const body = String(row.body || '').trim();
  const text = normalizeText(body);

  if (!admin) {
    if (config.reply_unauthorized) {
      await sendReply(await resolveChatId(row.chat_id), 'This number is not authorized for NGO Admin commands.', config);
    }
    return { status: 'ignored', error: 'not authorized' };
  }

  const ctx = {
    row,
    admin,
    config,
    phone,
    body,
    text,
    chatId: await resolveChatId(row.chat_id),
  };

  if (GREETING_RE.test(text)) {
    clearPendingChoice(phone);
    const reply = 'Hello! 👋';
    await sendReply(ctx.chatId, reply, config);
    return { action: 'greeting', status: 'processed', response: reply };
  }

  const choice = getPendingChoice(phone);
  if (choice) {
    const items = choice.items || [];
    const picked = pickChoiceItem(body, items);
    if (picked) {
      clearPendingChoice(phone);
      if (choice.kind === 'revoke') return executeRevoke(ctx, picked, choice.fro);
      if (choice.kind === 'replace') return executeReplace(ctx, choice.from, choice.to, picked);
      return createQuickGrant(ctx, choice.fro, picked, choice.parsed, new Date(choice.baseDate));
    }
    if (/^\d+$/.test(text)) {
      const reply = `Number 1-${items.length} mein se bhejo.`;
      await sendReply(ctx.chatId, reply, config);
      return { action: 'assign', status: 'failed', response: reply };
    }
    clearPendingChoice(phone);
  }

  if (isTodayAssignmentsQuery(body)) return handleTodayAssignments(ctx);

  const fresh = parseFreshStationBody(body);
  if (fresh) return handleFreshStation(ctx, fresh);

  const replace = parseReplaceBody(body);
  if (replace) return handleReplaceCommand(ctx, replace.from, replace.to);

  const revoke = parseRevokeBody(body);
  if (revoke) return handleRevokeCommand(ctx, revoke);

  const quick = parseQuickAssignBody(body);
  if (quick) return handleQuickAssign(ctx, quick);

  const hint = 'Samajh nahi aaya. Example: Archana to Pooja 8:30pm';
  await sendReply(ctx.chatId, hint, config);
  return { action: null, status: 'ignored', response: hint };
}

let running = false;

export async function processAdminCommands() {
  if (running) return { ok: true, skipped: 'busy' };
  running = true;
  try {
    const config = await readConfig();
    if (!config.enabled) return { ok: true, skipped: 'disabled' };
    if (!config.session_id) return { ok: true, skipped: 'no session' };
    if (!config.watermark) {
      // First run: never replay chat history, only messages arriving from now on.
      config.watermark = new Date();
      await writeSetting(SETTINGS.watermark, config.watermark.toISOString()).catch(() => {});
    }

    let rows;
    try {
      const watermark = config.watermark || new Date();
      const since = new Date(watermark.getTime() - 2 * 60 * 1000);
      ({ rows } = await db._pool.query(
        `SELECT m."waMessageId" AS wa_message_id,
                m."sessionId" AS session_id,
                m."chatId" AS chat_id,
                m."chatName" AS chat_name,
                m.body,
                m.timestamp,
                m."createdAt" AS created_at
           FROM openwa.messages m
          WHERE m."sessionId" = $1
            AND m.direction = 'incoming'
            AND m.body IS NOT NULL
            AND btrim(m.body) <> ''
            AND m."chatId" NOT LIKE '%@g.us'
            AND m."chatId" NOT LIKE '%@newsletter'
            AND m."chatId" NOT LIKE '%@broadcast'
            AND m."createdAt" > ($2::timestamptz AT TIME ZONE 'UTC')
            AND NOT EXISTS (
              SELECT 1 FROM whatsapp_admin_commands c
               WHERE c.wa_message_id = m."waMessageId"
                 AND c.status IN ('processed', 'ignored', 'failed', 'awaiting_confirm')
            )
          ORDER BY m."createdAt" ASC
          LIMIT 50`,
        [config.session_id, since.toISOString()],
      ));
    } catch (error) {
      if (error?.code !== '42P01' && !/does not exist/i.test(error?.message || '')) {
        console.error('[whatsapp admin] poll failed:', error?.message || error);
      }
      return { ok: true, skipped: 'gateway messages unavailable' };
    }

    let processed = 0;
    for (const row of rows) {
      if (!row.wa_message_id) continue;
      row._phone = await resolvePhoneFromChat(row.chat_id);
      const commandId = await claimCommand(row).catch(() => null);
      if (!commandId) continue;
      try {
        const outcome = await processInbound(row, commandId, config);
        await finishCommand(commandId, outcome);
        processed += 1;
      } catch (error) {
        await finishCommand(commandId, {
          status: 'failed',
          error: error?.message || String(error),
        }).catch(() => {});
      }
    }

    if (rows.length) {
      let newest = config.watermark || new Date(0);
      for (const row of rows) {
        const at = parseDbTimestamp(row.created_at);
        if (at && at > newest) newest = at;
      }
      if (newest.getTime() > 0) {
        await writeSetting(SETTINGS.watermark, newest.toISOString()).catch(() => {});
      }
    }

    return { ok: true, considered: rows.length, processed };
  } finally {
    running = false;
  }
}

let started = false;

export function startWhatsAppAdminAutomation() {
  if (started) return;
  started = true;
  // Every 2 seconds: replies feel instant without hammering the gateway.
  cron.schedule('*/2 * * * * *', () => {
    processAdminCommands().catch((error) => {
      console.error('WhatsApp admin poll error:', error?.message || error);
    });
  });
  processAdminCommands().catch(() => {});
}
