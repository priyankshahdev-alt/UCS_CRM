import db from '../config/db.js';
import { getAllReminders } from '../models/reminderModel.js';
import {
  computeEffectiveDueDate,
  getReminderWhatsAppConfig,
  isPaidByTenant,
  listEnabledRecipients,
  normalizePhoneNumber,
  notifyReminderAlert,
  sendChatText,
} from './reminderWhatsAppService.js';

// ---------------------------------------------------------------------------
// One numbered digest for all pending bills.
//
// The old design texted every reminder separately. That made a wallet full of
// WhatsApp messages and gave "paid" replies no way to say which bill they meant.
// This service sends one message with positions:
//
//   1. 7039006400 Secondary
//      Due: 01 Oct 2026
//   2. ...
//
// The digest + its item rows are stored per recipient, so a reply such as
// "1 paid" or "1,3 paid" resolves those positions to the exact reminders that
// were in that message — even weeks later, and even when WhatsApp delivers the
// reply from a different @lid chat id.
// ---------------------------------------------------------------------------

const DIGEST_LOOKBACK_DAYS = 30;

function istNow(date = new Date()) {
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
  const hour = get('hour') === '24' ? '00' : get('hour');
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    time: `${hour}:${get('minute')}`,
  };
}

function formatDate(value) {
  if (!value) return '';
  const s = String(value).slice(0, 10);
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return s;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d).padStart(2, '0')} ${months[m - 1]} ${y}`;
}

function amountText(value) {
  const n = Number(value);
  return n > 0 ? `₹${n.toLocaleString('en-IN')}` : '';
}

function cleanTitle(value) {
  return String(value || '').trim() || 'Untitled bill';
}

export async function buildPendingItems({ viOnly = false, otherOnly = false } = {}) {
  const reminders = await getAllReminders(false);
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());

  const items = [];
  let incomplete = 0;

  for (const reminder of reminders) {
    if (!reminder || reminder.is_deleted || reminder.completed_at) continue;
    if (isPaidByTenant(reminder)) continue;
    if (reminder.snooze_until) {
      const until = new Date(reminder.snooze_until);
      if (!Number.isNaN(until.getTime()) && until.getTime() > todayStart.getTime()) continue;
    }

    const isVi = String(reminder.category || '').toUpperCase() === 'VI_BILL';
    if (viOnly && !isVi) continue;
    if (otherOnly && isVi) continue;

    const due = computeEffectiveDueDate(reminder);
    const hasAmount = Number(reminder.amount) > 0;
    const hasDue = Boolean(due || String(reminder.due_date_display || '').trim());
    if (!hasAmount && !hasDue) {
      incomplete += 1;
      continue;
    }

    items.push({
      reminder,
      reminderId: reminder.id,
      title: cleanTitle(reminder.title),
      due: due || '',
      dueDisplay: String(reminder.due_date_display || '').trim(),
      amount: Number(reminder.amount) || 0,
      category: reminder.category || '',
    });
  }

  items.sort((a, b) => {
    const aDue = a.due ? `${a.due}` : '9999-99-99';
    const bDue = b.due ? `${b.due}` : '9999-99-99';
    if (aDue !== bDue) return aDue < bDue ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  items.forEach((item, index) => {
    item.position = index + 1;
  });

  return { items, incomplete };
}

export async function buildPendingDigest() {
  return buildPendingItems({ viOnly: true });
}

export async function buildPendingOthers() {
  return buildPendingItems({ otherOnly: true });
}

export function buildDigestText(items, dateText) {
  const render = (titleLimit) => {
    const lines = [`🔔 *VI Bills — ${dateText}*`, ''];
    for (const item of items) {
      let title = item.title;
      if (titleLimit && title.length > titleLimit) title = `${title.slice(0, titleLimit - 1)}…`;
      const due = item.due ? formatDate(item.due) : item.dueDisplay;
      const amount = amountText(item.amount);
      const detail = due || amount || '';
      lines.push(`${item.position}. ${title}${detail ? ` — ${detail}` : ''}`);
    }
    lines.push('', 'Reply “1 paid” or “1,3 paid”.');
    return lines.join('\n').trim();
  };

  // The gateway caps one text message at 4096 characters. Shrink titles first
  // so a long list still stays a single message.
  let text = render(80);
  if (text.length > 4000) text = render(55);
  if (text.length > 4000) text = render(38);
  return text;
}

async function saveDigest({ config, phone, chatId, messageId, trigger, text, items, date }) {
  const { rows } = await db._pool.query(
    `INSERT INTO reminder_whatsapp_digests
       (session_id, recipient_phone, chat_id, wa_message_id, sent_date, trigger, item_count, message_text)
     VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8)
     RETURNING id`,
    [config.session_id, phone, chatId, messageId || null, date, trigger, items.length, text],
  );
  const digestId = rows[0]?.id;
  if (!digestId || !items.length) return digestId || null;

  const positions = items.map((item) => item.position);
  const reminderIds = items.map((item) => item.reminderId);
  await db._pool.query(
    `INSERT INTO reminder_whatsapp_digest_items (digest_id, position, reminder_id)
     SELECT $1, * FROM unnest($2::int[], $3::bigint[])`,
    [digestId, positions, reminderIds],
  );
  return digestId;
}

export async function sendDigest({ trigger = 'manual', onlyPhones = null } = {}) {
  const config = await getReminderWhatsAppConfig({ fresh: true });
  if (config.paused) throw new Error('WhatsApp reminders are paused. Resume them first.');
  if (!config.session_id) throw new Error('Connect a WhatsApp number first.');

  let recipients = await listEnabledRecipients();
  if (Array.isArray(onlyPhones)) {
    const allowed = new Set(onlyPhones.map((phone) => normalizePhoneNumber(phone)).filter(Boolean));
    recipients = recipients.filter((recipient) => allowed.has(normalizePhoneNumber(recipient.phone)));
  }
  if (!recipients.length) throw new Error('Add at least one active WhatsApp number first.');

  const { items, incomplete } = await buildPendingDigest();
  if (!items.length) {
    return {
      ok: true,
      reminders: 0,
      sent: 0,
      failed: 0,
      incomplete,
      skipped: 'no pending reminders',
      trigger,
    };
  }

  const { date } = istNow();
  const dateText = formatDate(date);
  const text = buildDigestText(items, dateText);

  let sent = 0;
  let failed = 0;
  const failures = [];

  for (const recipient of recipients) {
    const phone = normalizePhoneNumber(recipient.phone);
    if (!phone) continue;
    const chatId = `${phone}@c.us`;
    try {
      const result = await sendChatText({
        sessionId: config.session_id,
        chatId,
        text,
      });
      await saveDigest({
        config,
        phone,
        chatId,
        messageId: result?.messageId || null,
        trigger,
        text,
        items,
        date,
      });
      sent += 1;
    } catch (error) {
      failed += 1;
      failures.push({ phone, error: error?.message || String(error) });
    }
  }

  return {
    ok: failed === 0,
    reminders: items.length,
    sent,
    failed,
    incomplete,
    trigger,
    date,
    text,
    failures,
  };
}

// Manual "send now": one numbered VI digest plus one message for every other
// pending bill. Other bills deliberately stay individual.
export async function sendPendingRemindersNow() {
  const config = await getReminderWhatsAppConfig({ fresh: true });
  if (config.paused) throw new Error('WhatsApp reminders are paused. Resume them first.');
  if (!config.session_id) throw new Error('Connect a WhatsApp number first.');

  const recipients = await listEnabledRecipients();
  if (!recipients.length) throw new Error('Add at least one active WhatsApp number first.');

  const { date } = istNow();
  const digestResult = await sendDigest({ trigger: 'manual' });
  const { items: others, incomplete: otherIncomplete } = await buildPendingOthers();

  let otherSent = 0;
  let otherFailed = 0;

  for (const item of others) {
    const result = await notifyReminderAlert(item.reminder, 'DAILY', {
      config,
      recipients,
      sentDate: date,
      manual: true,
    });
    const results = Array.isArray(result.results) ? result.results : [];
    otherSent += results.filter((row) => row.ok).length;
    otherFailed += results.filter((row) => !row.ok && !row.skipped).length;
  }

  const viBills = digestResult.reminders || 0;
  return {
    ok: (digestResult.failed || 0) === 0 && otherFailed === 0,
    vi_bills: viBills,
    other_bills: others.length,
    reminders: viBills + others.length,
    sent: (digestResult.sent || 0) + otherSent,
    failed: (digestResult.failed || 0) + otherFailed,
    incomplete: (digestResult.incomplete || 0) + otherIncomplete,
    skipped: viBills || others.length ? undefined : 'no pending reminders',
    date,
  };
}

export async function maybeSendDailyDigest() {
  const config = await getReminderWhatsAppConfig({ fresh: true });
  if (!config.enabled || config.paused || !config.session_id) {
    return { ok: true, skipped: 'whatsapp disabled or paused' };
  }

  const { date, time } = istNow();
  const at = String(config.digest_time || '09:00');
  if (time < at) return { ok: true, skipped: 'before digest time' };

  const { rows } = await db._pool.query(
    `SELECT DISTINCT recipient_phone FROM reminder_whatsapp_digests WHERE sent_date = $1::date`,
    [date],
  );
  const alreadySent = new Set(rows.map((row) => String(row.recipient_phone)));
  const { rows: recipients } = await db._pool.query(
    `SELECT phone FROM reminder_whatsapp_recipients WHERE enabled = true`,
  );
  const pending = recipients
    .map((row) => normalizePhoneNumber(row.phone))
    .filter((phone) => phone && !alreadySent.has(phone));

  if (!pending.length) return { ok: true, skipped: 'digest already sent today' };

  return sendDigest({ trigger: 'auto', onlyPhones: pending });
}

export async function resolveChatPhone(chatId) {
  const raw = String(chatId || '');
  if (!raw) return '';
  if (raw.endsWith('@lid')) {
    const lid = raw.split('@')[0].split(':')[0];
    try {
      const { rows } = await db._pool.query(
        `SELECT phone FROM openwa.lid_mappings WHERE lid = $1 LIMIT 1`,
        [lid],
      );
      if (rows[0]?.phone) return normalizePhoneNumber(rows[0].phone);
    } catch {
      // fall through to the digits in the id
    }
  }
  return normalizePhoneNumber(raw);
}

async function loadDigestItems(digestId) {
  const { rows } = await db._pool.query(
    `SELECT i.position, i.reminder_id, i.paid_marked_at,
            r.title, r.amount, r.due_date, r.due_date_display, r.renewal_date,
            r.category, r.owner, r.completed_at
       FROM reminder_whatsapp_digest_items i
       JOIN reminders r ON r.id = i.reminder_id
      WHERE i.digest_id = $1
      ORDER BY i.position`,
    [digestId],
  );
  return rows;
}

async function withItems(digest) {
  if (!digest) return null;
  return { digest, items: await loadDigestItems(digest.id) };
}

export async function findDigestByQuote(quotedMessageId) {
  if (!quotedMessageId) return null;
  const { rows } = await db._pool.query(
    `SELECT * FROM reminder_whatsapp_digests
      WHERE wa_message_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [quotedMessageId],
  );
  return withItems(rows[0]);
}

export async function findLatestDigestForChat(chatId) {
  const phone = await resolveChatPhone(chatId);
  if (!phone) return null;
  const { rows } = await db._pool.query(
    `SELECT * FROM reminder_whatsapp_digests
      WHERE recipient_phone = $1
        AND created_at > now() - ($2 || ' days')::interval
      ORDER BY created_at DESC
      LIMIT 1`,
    [phone, String(DIGEST_LOOKBACK_DAYS)],
  );
  return withItems(rows[0]);
}

export function parseDigestPositions(replyText, items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const positions = new Set();
  const numbers = String(replyText || '').match(/\d+/g) || [];

  for (const raw of numbers) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= list.length) {
      positions.add(n);
      continue;
    }
    // A bill's own number in the title ("7039006400 paid") is accepted too.
    const match = list.find((item) => String(item.title || '').replace(/[^0-9]/g, '').includes(raw));
    if (match) positions.add(match.position);
  }

  if (!positions.size && list.length === 1) positions.add(1);
  return [...positions].sort((a, b) => a - b);
}

export async function claimDigestItem(digestId, position) {
  const { rows } = await db._pool.query(
    `UPDATE reminder_whatsapp_digest_items i
        SET paid_marked_at = now()
       FROM reminder_whatsapp_digests g
      WHERE i.digest_id = $1
        AND i.position = $2
        AND i.paid_marked_at IS NULL
        AND g.id = i.digest_id
        AND NOT EXISTS (
          SELECT 1
            FROM reminder_payments p
           WHERE p.reminder_id = i.reminder_id
             AND p.paid_at >= g.created_at
        )
      RETURNING i.reminder_id`,
    [digestId, position],
  );
  return rows[0]?.reminder_id || null;
}

export async function releaseDigestItem(digestId, position) {
  await db._pool.query(
    `UPDATE reminder_whatsapp_digest_items
        SET paid_marked_at = NULL
      WHERE digest_id = $1 AND position = $2`,
    [digestId, position],
  );
}

export async function listDigests({ limit = 20 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const { rows } = await db._pool.query(
    `SELECT id, recipient_phone, chat_id, wa_message_id, sent_date, trigger,
            item_count, created_at
       FROM reminder_whatsapp_digests
      ORDER BY created_at DESC
      LIMIT $1`,
    [size],
  );
  return rows;
}
