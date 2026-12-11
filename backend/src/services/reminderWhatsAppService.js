import db from '../config/db.js';
import { getAllReminders, getReminderById, getSettings } from '../models/reminderModel.js';

// ---------------------------------------------------------------------------
// Bill Reminder → WhatsApp alerts (OpenWA gateway, Baileys engine).
//
// The accounts team links one WhatsApp number from Accounts → Bill Reminder →
// WhatsApp. Every reminder that fires OVERDUE / DUE TODAY / DUE SOON is then
// texted from that number to the assigned recipient numbers, once per day.
//
// Delivery is claimed per (reminder, alert_type, day, phone) before sending,
// so the 5-minute scheduler can never message the same alert twice while one
// failed number can be retried without touching the others.
// ---------------------------------------------------------------------------

const SETTINGS = {
  enabled: 'bill_reminder_wa_enabled',
  paused: 'bill_reminder_wa_paused',
  aiPaid: 'bill_reminder_wa_ai_paid',
  sessionId: 'bill_reminder_wa_session_id',
  alerts: 'bill_reminder_wa_alerts',
  template: 'bill_reminder_wa_template',
  digestTime: 'bill_reminder_wa_digest_time',
};

const ALLOWED_ALERTS = ['OVERDUE', 'DUE_TODAY', 'DUE_SOON'];
const DEFAULT_ALERTS = 'OVERDUE,DUE_TODAY,DUE_SOON';
const CONFIG_TTL_MS = 30 * 1000;

export const DEFAULT_TEMPLATE = [
  '🔔 *Bill Reminder — {status}*',
  '{title}',
  'Amount: ₹{amount}',
  'Due: {due_date}',
  'Category: {category}',
].join('\n');

const ALERT_LABELS = {
  OVERDUE: 'Overdue',
  DUE_TODAY: 'Due Today',
  DUE_SOON: 'Due Soon',
  UPCOMING: 'Upcoming',
};

const CATEGORY_LABELS = {
  PROPERTY_MAINTENANCE: 'Property Maintenance',
  BMC_TAX: 'BMC Tax',
  RENT_TDS: 'Rent & TDS',
  INSURANCE: 'Mediclaim, Health & Term Insurance',
  MEDICAL_EXPENSES: 'Medical Expenses',
  EDUCATION: 'Education & School Fees',
  VI_BILL: 'VI Bills',
  WEBSITE_DOMAIN: 'Website Domain Renewal',
  VEHICLE_INSURANCE: 'Vehicle Insurance',
  ELECTRICITY: 'Electricity Bills',
  OTHER_BILL: 'Other Bills',
};

let configCache = null;
let configAt = 0;

export function normalizePhoneNumber(raw) {
  let digits = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? digits : '';
}

export function normalizePhones(input) {
  const list = Array.isArray(input)
    ? input
    : String(input == null ? '' : input).split(/[,;\n\r]+/);
  return [...new Set(list.map(normalizePhoneNumber).filter(Boolean))];
}

function parseAlertTypes(value) {
  const raw = String(value == null ? '' : value).trim();
  if (raw.toUpperCase() === 'NONE') return [];
  return [...new Set(
    raw
      .split(',')
      .map((v) => v.trim().toUpperCase())
      .filter((v) => ALLOWED_ALERTS.includes(v)),
  )];
}

function gatewayConfig() {
  return {
    baseUrl: String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, ''),
    apiKey: String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || ''),
  };
}

export function isWhatsAppGatewayConfigured() {
  return Boolean(gatewayConfig().baseUrl);
}

async function gatewayRequest(path, { method = 'GET', body } = {}) {
  const { baseUrl, apiKey } = gatewayConfig();
  if (!baseUrl) throw new Error('OpenWA gateway is not configured. Set OPENWA_GATEWAY_URL on the backend.');

  const headers = { Accept: 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  if (!response.ok) {
    const raw = payload && typeof payload === 'object' ? payload.message ?? payload.error : payload;
    const message = Array.isArray(raw) ? raw.join(', ') : raw || `OpenWA gateway responded ${response.status}`;
    throw new Error(String(message));
  }
  return payload;
}

export async function getReminderWhatsAppConfig({ fresh = false } = {}) {
  if (!fresh && configCache && Date.now() - configAt < CONFIG_TTL_MS) return configCache;

  const keys = Object.values(SETTINGS);
  let stored = new Map();
  try {
    const { rows } = await db._pool.query(
      `select key, value from settings where key = any($1::text[])`,
      [keys],
    );
    stored = new Map(rows.map((r) => [r.key, r.value == null ? '' : String(r.value)]));
  } catch {
    // Settings table missing (fresh DB): treat the feature as unconfigured.
  }

  const rawAlerts = stored.get(SETTINGS.alerts);
  const aiPaidRaw = stored.get(SETTINGS.aiPaid);
  const config = {
    enabled: /^(1|true|yes|on)$/i.test(stored.get(SETTINGS.enabled) || ''),
    paused: /^(1|true|yes|on)$/i.test(stored.get(SETTINGS.paused) || ''),
    ai_paid: aiPaidRaw === undefined || aiPaidRaw === ''
      ? true
      : /^(1|true|yes|on)$/i.test(aiPaidRaw),
    session_id: (stored.get(SETTINGS.sessionId) || '').trim(),
    alerts: parseAlertTypes(rawAlerts === undefined || rawAlerts === '' ? DEFAULT_ALERTS : rawAlerts),
    template: (stored.get(SETTINGS.template) || '').trim() || DEFAULT_TEMPLATE,
    digest_time: (stored.get(SETTINGS.digestTime) || '').trim() || '09:00',
  };
  configCache = config;
  configAt = Date.now();
  return config;
}

export async function saveReminderWhatsAppConfig(patch = {}) {
  const entries = [];
  if (patch.enabled !== undefined) entries.push([SETTINGS.enabled, patch.enabled ? '1' : '0']);
  if (patch.paused !== undefined) entries.push([SETTINGS.paused, patch.paused ? '1' : '0']);
  if (patch.ai_paid !== undefined) entries.push([SETTINGS.aiPaid, patch.ai_paid ? '1' : '0']);
  if (patch.session_id !== undefined) {
    entries.push([SETTINGS.sessionId, String(patch.session_id || '').trim()]);
  }
  if (patch.alerts !== undefined) {
    const normalized = parseAlertTypes(Array.isArray(patch.alerts) ? patch.alerts.join(',') : patch.alerts);
    entries.push([SETTINGS.alerts, normalized.length ? normalized.join(',') : 'NONE']);
  }
  if (patch.template !== undefined) {
    const template = String(patch.template || '').trim();
    entries.push([SETTINGS.template, template === DEFAULT_TEMPLATE ? '' : template]);
  }
  if (patch.digest_time !== undefined) {
    const time = String(patch.digest_time || '').trim() || '09:00';
    entries.push([SETTINGS.digestTime, time]);
  }

  for (const [key, value] of entries) {
    if (!value) {
      const { error } = await db.from('settings').delete().eq('key', key);
      if (error) throw error;
    } else {
      const { error } = await db.from('settings').upsert({ key, value }, { onConflict: 'key' });
      if (error) throw error;
    }
  }

  configCache = null;
  configAt = 0;
  return getReminderWhatsAppConfig({ fresh: true });
}

// ---- assigned recipient numbers -------------------------------------------

export async function listRecipients() {
  const { rows } = await db._pool.query(
    `select id, name, phone, enabled, created_at, updated_at
       from reminder_whatsapp_recipients
      order by enabled desc, created_at asc`,
  );
  return rows;
}

export async function listEnabledRecipients() {
  const { rows } = await db._pool.query(
    `select id, name, phone from reminder_whatsapp_recipients
      where enabled = true
      order by created_at asc`,
  );
  return rows;
}

export async function addRecipient({ name, phone } = {}) {
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) throw new Error('Enter a valid WhatsApp number (10–15 digits, e.g. 9876543210).');
  const label = String(name || '').trim().slice(0, 80) || null;

  const { rows } = await db._pool.query(
    `insert into reminder_whatsapp_recipients (name, phone, enabled)
     values ($1, $2, true)
     on conflict (phone) do update
       set name = coalesce(nullif(excluded.name, ''), reminder_whatsapp_recipients.name),
           enabled = true,
           updated_at = now()
     returning id, name, phone, enabled, created_at, updated_at`,
    [label, normalized],
  );
  return rows[0];
}

export async function updateRecipient(id, patch = {}) {
  const { rows } = await db._pool.query(
    `select id, name, phone, enabled from reminder_whatsapp_recipients where id = $1`,
    [id],
  );
  const existing = rows[0];
  if (!existing) throw new Error('Recipient not found');

  const nextName = patch.name !== undefined ? (String(patch.name || '').trim().slice(0, 80) || null) : existing.name;
  const nextPhone = patch.phone !== undefined ? normalizePhoneNumber(patch.phone) : existing.phone;
  if (!nextPhone) throw new Error('Enter a valid WhatsApp number (10–15 digits).');
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : existing.enabled;

  try {
    const { rows: updated } = await db._pool.query(
      `update reminder_whatsapp_recipients
          set name = $2, phone = $3, enabled = $4, updated_at = now()
        where id = $1
        returning id, name, phone, enabled, created_at, updated_at`,
      [id, nextName, nextPhone, nextEnabled],
    );
    return updated[0];
  } catch (error) {
    if (String(error?.code) === '23505') throw new Error('That number is already in the list.');
    throw error;
  }
}

export async function removeRecipient(id) {
  const { rowCount } = await db._pool.query(
    `delete from reminder_whatsapp_recipients where id = $1`,
    [id],
  );
  if (!rowCount) throw new Error('Recipient not found');
  return { message: 'Number removed' };
}

// ---- message + delivery ---------------------------------------------------

function formatDate(value) {
  if (!value) return '';
  const s = String(value).slice(0, 10);
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return s;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d).padStart(2, '0')} ${months[m - 1]} ${y}`;
}

function daysUntil(value) {
  if (!value) return '';
  const target = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(target.getTime())) return '';
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return String(Math.round((target.getTime() - start.getTime()) / 86400000));
}

function categoryLabel(value) {
  if (!value) return '—';
  return CATEGORY_LABELS[value] || value;
}

function localDateKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseDateOnly(value) {
  if (!value) return null;
  const d = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

const MONTH_MAP = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2,
  apr: 3, april: 3, may: 4, jun: 5, june: 5,
  jul: 6, july: 6, aug: 7, august: 7, sept: 8, sep: 8, september: 8,
  oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

function toISODateLocal(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function todayObj() {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function parseExactDateText(text) {
  const t = String(text || '').toLowerCase().trim();
  const dayMatch = t.match(/(\d{1,2})(?:st|nd|rd|th)/);
  if (!dayMatch) return '';
  const day = parseInt(dayMatch[1], 10);
  let month = -1;
  for (const [name, idx] of Object.entries(MONTH_MAP)) {
    if (t.includes(name)) { month = idx; break; }
  }
  if (month < 0) return '';
  const yearMatch = t.match(/\b(20\d{2})\b/);
  if (!yearMatch) return '';
  return toISODateLocal(new Date(parseInt(yearMatch[1], 10), month, day));
}

function nextMonthlyDate(day, interval, today) {
  const safeDay = Math.min(Math.max(Number(day) || 1, 1), 31);
  const step = Math.max(1, Number(interval) || 1);
  for (let offset = 0; offset <= step * 6 + 12; offset += 1) {
    const candidate = new Date(today.getFullYear(), today.getMonth() + offset, safeDay);
    if (candidate < today) continue;
    if (step === 1) return candidate;
    const months = candidate.getFullYear() * 12 + candidate.getMonth();
    if (months % step === 0) return candidate;
  }
  return null;
}

// Mirrors the panel's computeEffectiveDueDate: a reminder may have no
// due_date column at all and only keep its schedule in the display text /
// frequency fields. Resolving it here means the WhatsApp message and the
// alert label show the same next date the panel shows.
export function computeEffectiveDueDate(reminder) {
  if (!reminder) return '';
  const direct = parseDateOnly(reminder.due_date) || parseDateOnly(reminder.renewal_date);
  if (direct) return toISODateLocal(direct);

  const display = String(reminder.due_date_display || '').trim();
  if (!display || /paid by tenant/i.test(display)) return '';

  const freq = [reminder.frequency_type, reminder.display_frequency]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const interval = Math.max(1, Number(reminder.frequency_interval) || 1);
  const today = todayObj();

  const dayMatch = display.match(/(\d{1,2})(?:st|nd|rd|th)/i);
  const day = Number(reminder.day_of_month) || (dayMatch ? Number(dayMatch[1]) : 0);

  let month = Number(reminder.month_of_year) - 1;
  if (!(month >= 0 && month <= 11)) {
    month = -1;
    const lower = display.toLowerCase();
    for (const [name, idx] of Object.entries(MONTH_MAP)) {
      if (lower.includes(name)) { month = idx; break; }
    }
  }

  if (day >= 1 && day <= 31) {
    if (freq.includes('year') || month >= 0) {
      const m = month >= 0 ? month : today.getMonth();
      let candidate = new Date(today.getFullYear(), m, day);
      if (candidate < today) candidate = new Date(today.getFullYear() + 1, m, day);
      return toISODateLocal(candidate);
    }
    if (freq.includes('month') || !freq) {
      const candidate = nextMonthlyDate(day, interval, today);
      if (candidate) return toISODateLocal(candidate);
    }
  }

  return parseExactDateText(display);
}

// Same window the FCM scheduler uses, with an UPCOMING fallback so a manual
// "send all pending" can include reminders that are still weeks away.
function reminderAlertType(reminder, threshold, today = new Date()) {
  const due = parseDateOnly(computeEffectiveDueDate(reminder));
  if (!due) return 'UPCOMING';
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const days = Math.round((due.getTime() - todayStart.getTime()) / 86400000);
  if (days < 0) return 'OVERDUE';
  if (days === 0) return 'DUE_TODAY';
  if (days <= threshold) return 'DUE_SOON';
  return 'UPCOMING';
}

export function isPaidByTenant(reminder) {
  return /paid by tenant/i.test(reminder?.due_date_display || '')
    || /paid by tenant/i.test(reminder?.renewal_date_display || '')
    || /paid by tenant/i.test(reminder?.notes || '')
    || String(reminder?.status || '').toLowerCase() === 'paid';
}

export function buildReminderMessage(reminder, alertType, template) {
  const status = ALERT_LABELS[alertType] || 'Reminder';
  const due = computeEffectiveDueDate(reminder);
  const amount = Number(reminder?.amount) > 0 ? Number(reminder.amount).toLocaleString('en-IN') : '';
  const values = {
    status,
    title: reminder?.title || '',
    amount,
    due_date: formatDate(due) || String(reminder?.due_date_display || ''),
    category: reminder?.category ? categoryLabel(reminder.category) : '',
    owner: reminder?.owner || '',
    days_left: daysUntil(due),
  };

  const body = String(template || DEFAULT_TEMPLATE).replace(/\{(\w+)\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return match;
    const value = values[key];
    return value == null ? '' : String(value);
  });

  // Drop lines whose only content was a placeholder we had no value for
  // ("Amount: ₹", "Due: ", ...), so an incomplete reminder never sends a
  // half-empty message.
  return body
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      return !/^(amount|due|due date|owner|category|days?\s*left)\s*:\s*(?:₹\s*)?$/i.test(trimmed);
    })
    .join('\n')
    .trim();
}

async function claimDelivery({ reminderId, alertType, phone, sentDate }) {
  const { rows } = await db._pool.query(
    `insert into reminder_whatsapp_deliveries (reminder_id, alert_type, phone, status, sent_date)
     values ($1, $2, $3, 'pending', coalesce($4::date, current_date))
     on conflict (reminder_id, alert_type, sent_date, phone) do nothing
     returning id`,
    [reminderId, alertType, phone, sentDate || null],
  );
  return rows[0]?.id || null;
}

async function recordDelivery(id, outcome) {
  await db._pool.query(
    `update reminder_whatsapp_deliveries
        set status = $2,
            error = $3,
            attempts = attempts + 1,
            last_attempt_at = now(),
            sent_at = case when $2 = 'sent' then now() else sent_at end,
            wa_message_id = coalesce($4, wa_message_id)
      where id = $1`,
    [id, outcome.ok ? 'sent' : 'failed', outcome.ok ? null : String(outcome.error || ''), outcome.waMessageId || null],
  );
}

async function gatewaySendText(sessionId, chatId, text) {
  if (!sessionId) throw new Error('Connect a WhatsApp number first.');
  if (!chatId) throw new Error('Missing WhatsApp chat id');
  return gatewayRequest(`/sessions/${encodeURIComponent(sessionId)}/messages/send-text`, {
    method: 'POST',
    body: { chatId, text },
  });
}

async function sendText({ sessionId, phone, text }) {
  if (!sessionId) throw new Error('Connect a WhatsApp number first.');
  const digits = normalizePhoneNumber(phone);
  if (!digits) throw new Error(`Invalid WhatsApp number: ${phone}`);
  return gatewaySendText(sessionId, `${digits}@c.us`, text);
}

export async function sendChatText({ sessionId, chatId, text }) {
  return gatewaySendText(sessionId, chatId, text);
}

// Single-message batch: the gateway's bulk worker calls the engine directly, so
// it skips the humanising "typing…" pause that delays interactive replies by up
// to 5 s. The route answers 202 immediately.
export async function sendChatTextFast({ sessionId, chatId, text }) {
  if (!sessionId) throw new Error('Connect a WhatsApp number first.');
  if (!chatId) throw new Error('Missing WhatsApp chat id');
  return gatewayRequest(`/sessions/${encodeURIComponent(sessionId)}/messages/send-bulk`, {
    method: 'POST',
    body: {
      messages: [{ chatId, type: 'text', content: { text } }],
      options: { delayBetweenMessages: 1000, randomizeDelay: false, stopOnError: true },
    },
  });
}

export async function notifyReminderAlert(reminder, alertType, context = {}) {
  const config = context.config || await getReminderWhatsAppConfig();
  const manual = Boolean(context.manual);
  if (config.paused) return { skipped: 'paused' };
  if (!manual && !config.enabled) return { skipped: 'disabled' };
  if (!manual && !config.alerts.includes(alertType)) return { skipped: 'alert type disabled' };
  if (!config.session_id) return { skipped: 'no whatsapp session' };

  const recipients = context.recipients || await listEnabledRecipients();
  if (!recipients.length) return { skipped: 'no recipients' };

  const text = buildReminderMessage(reminder, alertType, config.template);
  const sentDate = context.sentDate || null;
  const results = [];

  for (const recipient of recipients) {
    // One WhatsApp message per reminder per number per day, regardless of which
    // alert type (manual DAILY vs automatic OVERDUE) asked for it first.
    const existing = await db._pool.query(
      `SELECT 1 FROM reminder_whatsapp_deliveries
        WHERE reminder_id = $1
          AND phone = $2
          AND sent_date = COALESCE($3::date, CURRENT_DATE)
          AND status IN ('pending', 'sent')
        LIMIT 1`,
      [reminder.id, recipient.phone, sentDate],
    ).catch(() => ({ rows: [] }));
    if (existing.rows.length) {
      results.push({ phone: recipient.phone, skipped: 'already sent today' });
      continue;
    }

    const deliveryId = await claimDelivery({
      reminderId: reminder.id,
      alertType,
      phone: recipient.phone,
      sentDate,
    }).catch(() => null);
    if (!deliveryId) {
      results.push({ phone: recipient.phone, skipped: 'already sent today' });
      continue;
    }

    try {
      const result = await sendText({ sessionId: config.session_id, phone: recipient.phone, text });
      await recordDelivery(deliveryId, { ok: true, waMessageId: result?.messageId || null }).catch(() => {});
      results.push({ phone: recipient.phone, ok: true });
    } catch (error) {
      const message = error?.message || String(error);
      await recordDelivery(deliveryId, { ok: false, error: message }).catch(() => {});
      results.push({ phone: recipient.phone, ok: false, error: message });
    }
  }

  return { ok: results.some((r) => r.ok), results };
}

// Manual "send all pending now". One message per pending reminder per active
// number, deduped against today's delivery log so pressing it twice (or the
// 5-minute scheduler running afterwards) never messages anyone twice.
// `force` clears today's log rows for the actionable reminders first, which is
// how the panel resends a corrected message after a template/data fix.
export async function sendPendingRemindersNow({ force = false } = {}) {
  const config = await getReminderWhatsAppConfig({ fresh: true });
  if (config.paused) throw new Error('WhatsApp reminders are paused. Resume them first.');
  if (!config.session_id) throw new Error('Connect a WhatsApp number first.');

  const recipients = await listEnabledRecipients();
  if (!recipients.length) throw new Error('Add at least one active WhatsApp number first.');

  const settings = await getSettings().catch(() => null);
  const threshold = parseInt(settings?.due_soon_threshold ?? settings?.due_soon_days, 10) || 10;
  const reminders = await getAllReminders(false);
  const sentDate = localDateKey();
  const today = new Date();

  let skipped = 0;
  let failed = 0;
  let incomplete = 0;

  const candidates = [];
  for (const reminder of reminders) {
    if (!reminder || reminder.is_deleted || reminder.completed_at) continue;
    if (isPaidByTenant(reminder)) continue;
    if (reminder.snooze_until) {
      const until = new Date(reminder.snooze_until);
      if (!Number.isNaN(until.getTime()) && until.getTime() > today.getTime()) continue;
    }

    // A reminder with neither an amount nor any due-date information has
    // nothing useful to text; skip it instead of sending a blank message.
    const hasAmount = Number(reminder.amount) > 0;
    const hasDue = Boolean(computeEffectiveDueDate(reminder) || String(reminder.due_date_display || '').trim());
    if (!hasAmount && !hasDue) {
      incomplete += 1;
      continue;
    }
    candidates.push(reminder);
  }

  if (force && candidates.length) {
    await db._pool.query(
      `delete from reminder_whatsapp_deliveries
        where sent_date = $1::date
          and reminder_id = any($2::bigint[])`,
      [sentDate, candidates.map((r) => r.id)],
    );
  }

  let remindersSent = 0;
  let sent = 0;

  for (const reminder of candidates) {
    const alertType = reminderAlertType(reminder, threshold, today);
    const result = await notifyReminderAlert(reminder, alertType, {
      config,
      recipients,
      sentDate,
      manual: true,
    });

    const results = Array.isArray(result.results) ? result.results : [];
    const okCount = results.filter((r) => r.ok).length;
    if (okCount > 0) {
      remindersSent += 1;
      sent += okCount;
    }
    skipped += results.filter((r) => r.skipped).length;
    failed += results.filter((r) => !r.ok && !r.skipped).length;
  }

  return {
    ok: failed === 0,
    reminders: candidates.length,
    reminders_sent: remindersSent,
    sent,
    skipped,
    failed,
    incomplete,
    forced: Boolean(force),
  };
}

export async function sendTestReminderWhatsApp({ phones, text } = {}) {
  const config = await getReminderWhatsAppConfig({ fresh: true });
  if (!config.session_id) throw new Error('Connect a WhatsApp number first.');

  const recipients = await listRecipients();
  const targets = normalizePhones(phones || recipients.filter((r) => r.enabled).map((r) => r.phone));
  if (!targets.length) throw new Error('Add at least one WhatsApp number first.');

  const istTime = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const body = String(text || '').trim() || [
    '✅ Bill Reminder WhatsApp test',
    'This is a test message from the CRM.',
    `Time: ${istTime}`,
    'Due and overdue reminders will arrive on this number.',
  ].join('\n');

  const results = [];
  for (const phone of targets) {
    try {
      await sendText({ sessionId: config.session_id, phone, text: body });
      results.push({ phone, ok: true });
    } catch (error) {
      results.push({ phone, ok: false, error: error?.message || String(error) });
    }
  }
  return { ok: results.every((r) => r.ok), results };
}

export async function listDeliveries({ limit = 50 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { rows } = await db._pool.query(
    `select d.id, d.reminder_id, d.alert_type, d.sent_date, d.phone, d.status,
            d.error, d.attempts, d.sent_at, d.created_at,
            r.title, r.category, r.owner
       from reminder_whatsapp_deliveries d
       left join reminders r on r.id = d.reminder_id
      order by d.created_at desc
      limit $1`,
    [size],
  );
  return rows;
}

// Retry sweep: a transient gateway/session error is retried a few times while
// the reminder is still unpaid. Each phone row is independent.
export async function sweepReminderWhatsApp({ limit = 50 } = {}) {
  const config = await getReminderWhatsAppConfig({ fresh: true });
  if (!config.enabled || config.paused || !config.session_id) return { ok: true, skipped: true };

  const { rows } = await db._pool.query(
    `select id, reminder_id, alert_type, phone, attempts
       from reminder_whatsapp_deliveries
      where sent_at is null
        and status in ('pending', 'failed')
        and attempts < 3
        and created_at > now() - interval '3 days'
        and (last_attempt_at is null or last_attempt_at < now() - interval '2 minutes')
      order by created_at
      limit $1`,
    [Math.min(Math.max(Number(limit) || 50, 1), 200)],
  );
  if (!rows.length) return { ok: true, retried: 0 };

  const ids = [...new Set(rows.map((r) => Number(r.reminder_id)).filter(Boolean))];
  const reminders = new Map();
  for (const id of ids) {
    const reminder = await getReminderById(id).catch(() => null);
    if (reminder) reminders.set(String(id), reminder);
  }

  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    const reminder = reminders.get(String(row.reminder_id));
    if (!reminder || reminder.is_deleted || reminder.completed_at) {
      await recordDelivery(row.id, { ok: false, error: 'reminder is no longer active' }).catch(() => {});
      failed += 1;
      continue;
    }
    if (!config.alerts.includes(row.alert_type)) {
      await recordDelivery(row.id, { ok: false, error: 'alert type disabled' }).catch(() => {});
      failed += 1;
      continue;
    }

    const text = buildReminderMessage(reminder, row.alert_type, config.template);
    try {
      const result = await sendText({ sessionId: config.session_id, phone: row.phone, text });
      await recordDelivery(row.id, { ok: true, waMessageId: result?.messageId || null }).catch(() => {});
      sent += 1;
    } catch (error) {
      await recordDelivery(row.id, { ok: false, error: error?.message || String(error) }).catch(() => {});
      failed += 1;
    }
  }

  return { ok: true, retried: rows.length, sent, failed };
}
