import db from '../config/db.js';
import groq, { GROQ_CHAT_MODEL } from '../config/groq.js';
import {
  claimDigestItem,
  findDigestByQuote,
  findLatestDigestForChat,
  parseDigestPositions,
  releaseDigestItem,
  resolveChatPhone,
} from './reminderWhatsAppDigestService.js';
import { completeReminderRecord } from './reminderCompletionService.js';
import {
  buildReminderMessage,
  getReminderWhatsAppConfig,
  normalizePhoneNumber,
  sendChatText,
} from './reminderWhatsAppService.js';

// ---------------------------------------------------------------------------
// "Reply paid on WhatsApp" → mark the quoted reminder paid.
//
// We poll the gateway's own `openwa.messages` store (the same tables the chat
// archive already reads) for inbound messages that quote one of our outbound
// reminder messages. A delivery row stores the outbound WhatsApp message id, so
// the quote resolves to exactly one reminder. Older sends that predate the id
// column fall back to matching the quoted text against the same phone's recent
// reminder messages.
//
// AI (Groq) decides whether the reply means "paid" in English/Hindi/Hinglish/
// Gujarati. Clear negatives like "not paid" / "nahi" short-circuit. If the AI
// is unavailable, a conservative keyword fallback still works.
// ---------------------------------------------------------------------------

const AI_CONFIDENCE_THRESHOLD = 0.55;
const AI_TIMEOUT_MS = 8000;

const NEGATIVE_RE = /\b(not\s+paid|unpaid|not\s+done|pending|nahi|nahin|baaki|bakaya|baad\s+me|not\s+yet|abhi\s+nahi)\b/i;
const POSITIVE_KEYS = [
  'paid', 'payment done', 'settled', 'cleared', 'done', 'bhugtan', 'bhara',
  'bhar diya', 'kar diya', 'ho gaya', 'chuka', 'chuka diya',
  'ચૂકવ', 'ભરી', 'ભુગતાન', 'भुगतान', 'दे दिया', 'हो गया', 'कर दिया', 'चुका',
];

function normText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .trim();
}

function formatDate(value) {
  if (!value) return '';
  const s = String(value).slice(0, 10);
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return s;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${String(d).padStart(2, '0')} ${months[m - 1]} ${y}`;
}

function keywordPaid(text) {
  const t = String(text || '').toLowerCase();
  if (NEGATIVE_RE.test(t)) return false;
  return POSITIVE_KEYS.some((key) => t.includes(key));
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

export async function classifyPaidReply({ replyText, quotedBody }) {
  const text = String(replyText || '').trim();
  if (!text) return { paid: false, source: 'empty', confidence: 0 };
  if (NEGATIVE_RE.test(text)) {
    return { paid: false, source: 'keyword-negative', confidence: 0.95 };
  }

  try {
    const completion = await withTimeout(
      groq.chat.completions.create({
        model: GROQ_CHAT_MODEL,
        temperature: 0,
        max_tokens: 50,
        messages: [
          {
            role: 'system',
            content: [
              'You classify WhatsApp replies to bill reminders.',
              'Decide only whether the contact is saying that bill has been PAID or settled.',
              'Understand English, Hindi, Hinglish, Gujarati and Marathi.',
              'Paid examples: paid, payment done, ho gaya, kar diya, bhugtan kar diya, chuka diya, settled, cleared, done.',
              'Not paid examples: not paid, pending, nahi kiya, abhi nahi, baad me, kitna hai?, or unrelated chat.',
              'Return JSON only: {"paid": true|false, "confidence": 0.0-1.0}',
            ].join(' '),
          },
          {
            role: 'user',
            content: [
              `Quoted reminder message:\n${String(quotedBody || '(not available)')}`,
              `Reply from the bill contact:\n${text}`,
            ].join('\n\n'),
          },
        ],
      }),
      AI_TIMEOUT_MS,
    );

    const raw = completion?.choices?.[0]?.message?.content;
    const json = parseAiJson(raw);
    if (json && typeof json.paid === 'boolean') {
      const confidence = Math.max(0, Math.min(1, Number(json.confidence) || 0));
      return {
        paid: json.paid === true && confidence >= AI_CONFIDENCE_THRESHOLD,
        source: 'ai',
        confidence,
        reason: json.reason || null,
      };
    }
  } catch (error) {
    console.warn('[reminder whatsapp ai] classify failed:', error?.message || error);
  }

  const paid = keywordPaid(text);
  return { paid, source: 'keyword-fallback', confidence: paid ? 0.8 : 0 };
}

const DELIVERY_COLUMNS = `
  d.id AS delivery_id, d.reminder_id, d.alert_type, d.phone, d.sent_at, d.paid_marked_at,
  r.title, r.amount, r.due_date, r.due_date_display, r.renewal_date,
  r.category, r.owner, r.frequency_type, r.frequency_interval,
  r.day_of_month, r.month_of_year, r.notes, r.completed_at
`;

async function findDelivery({ quotedMessageId, chatId, quotedBody, config }) {
  if (quotedMessageId) {
    const { rows } = await db._pool.query(
      `SELECT ${DELIVERY_COLUMNS}
         FROM reminder_whatsapp_deliveries d
         JOIN reminders r ON r.id = d.reminder_id
        WHERE d.wa_message_id = $1
        ORDER BY d.sent_at DESC NULLS LAST
        LIMIT 1`,
      [quotedMessageId],
    );
    if (rows[0]) return rows[0];
  }

  // Legacy fallback: a message sent before wa_message_id was stored still has
  // its reminder text on the recipient's phone. Match that text against this
  // phone's recent reminder deliveries. A @lid chat resolves through the
  // gateway's lid_mappings row to the real phone first.
  const digits = await resolveChatPhone(chatId);
  const quoted = normText(quotedBody);
  if (!digits || !quoted) return null;

  const { rows } = await db._pool.query(
    `SELECT ${DELIVERY_COLUMNS}
       FROM reminder_whatsapp_deliveries d
       JOIN reminders r ON r.id = d.reminder_id
      WHERE d.phone = $1
        AND d.sent_at > now() - interval '14 days'
      ORDER BY d.sent_at DESC
      LIMIT 100`,
    [digits],
  );

  for (const row of rows) {
    const message = normText(buildReminderMessage(row, row.alert_type, config.template));
    if (message && (message === quoted || quoted.includes(message) || message.includes(quoted))) {
      return row;
    }
    // Older sends had no stored message id (and may predate the current
    // template). The reminder title is still inside the quoted text, so use it
    // as a conservative last match.
    const title = normText(row.title);
    if (title.length > 3 && quoted.includes(title)) return row;
  }
  return null;
}

async function claimInbound(row) {
  const { rows } = await db._pool.query(
    `INSERT INTO reminder_whatsapp_inbound
       (wa_message_id, session_id, chat_id, chat_name, body, quoted_message_id, quoted_body,
        status, attempts, last_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'processing', 1, now())
     ON CONFLICT (wa_message_id) DO UPDATE
       SET status = 'processing',
           attempts = reminder_whatsapp_inbound.attempts + 1,
           last_attempt_at = now(),
           error = NULL
       WHERE reminder_whatsapp_inbound.status = 'failed'
         AND reminder_whatsapp_inbound.attempts < 3
         AND (reminder_whatsapp_inbound.last_attempt_at IS NULL
              OR reminder_whatsapp_inbound.last_attempt_at < now() - interval '5 minutes')
     RETURNING id`,
    [
      row.wa_message_id,
      row.session_id || null,
      row.chat_id || null,
      row.chat_name || null,
      row.body || null,
      row.quoted_message_id || null,
      row.quoted_body || null,
    ],
  );
  return rows[0]?.id || null;
}

async function finishInbound(id, outcome) {
  await db._pool.query(
    `UPDATE reminder_whatsapp_inbound
        SET status = $2,
            intent = $3,
            intent_source = $4,
            confidence = $5,
            delivery_id = $6,
            reminder_id = $7,
            error = $8,
            processed_at = now()
      WHERE id = $1`,
    [
      id,
      outcome.status,
      outcome.intent || null,
      outcome.source || null,
      outcome.confidence == null ? null : Number(outcome.confidence),
      outcome.deliveryId || null,
      outcome.reminderId || null,
      outcome.error || null,
    ],
  );
}

async function claimPaidMark(deliveryId) {
  const { rows } = await db._pool.query(
    `UPDATE reminder_whatsapp_deliveries d
        SET paid_marked_at = now()
      WHERE d.id = $1
        AND d.paid_marked_at IS NULL
        AND NOT EXISTS (
          SELECT 1
            FROM reminder_whatsapp_deliveries x
           WHERE x.reminder_id = d.reminder_id
             AND x.id <> d.id
             AND x.paid_marked_at > now() - interval '1 day'
        )
        AND NOT EXISTS (
          SELECT 1
            FROM reminder_payments p
           WHERE p.reminder_id = d.reminder_id
             AND p.paid_at >= COALESCE(d.sent_at, now() - interval '30 days')
        )
      RETURNING d.id`,
    [deliveryId],
  );
  return rows[0]?.id || null;
}

async function releasePaidMark(deliveryId) {
  await db._pool.query(
    `UPDATE reminder_whatsapp_deliveries SET paid_marked_at = NULL WHERE id = $1`,
    [deliveryId],
  );
}

async function sendConfirmation({ config, row, digits, text }) {
  try {
    // A @lid chat is not always sendable by the gateway; the resolved phone JID
    // is the same chat and always is.
    const targetChatId = String(row.chat_id || '').endsWith('@lid') && digits
      ? `${digits}@c.us`
      : row.chat_id;
    await sendChatText({
      sessionId: config.session_id,
      chatId: targetChatId,
      text,
    });
  } catch (error) {
    console.warn('[reminder whatsapp ai] confirmation send failed:', error?.message || error);
  }
}

function looksLikeDigest(text) {
  const t = String(text || '');
  return /bill reminders/i.test(t) || /reply with the bill number/i.test(t);
}

async function processDigestReply(row, inboundId, config, match) {
  const { digest, items } = match;
  if (!digest || !Array.isArray(items) || !items.length) {
    await finishInbound(inboundId, { status: 'ignored', intent: 'no_match', source: 'system' });
    return { status: 'ignored', reason: 'empty digest' };
  }

  const classification = await classifyPaidReply({
    replyText: row.body,
    quotedBody: digest.message_text,
  });

  if (!classification.paid) {
    await finishInbound(inboundId, {
      status: 'ignored',
      intent: 'not_paid',
      source: classification.source,
      confidence: classification.confidence,
    });
    return { status: 'ignored', reason: 'not a paid reply' };
  }

  const digits = await resolveChatPhone(row.chat_id);
  const payer = String(row.chat_name || '').trim() || (digits ? `+${digits}` : 'WhatsApp contact');
  const positions = parseDigestPositions(row.body, items);

  if (!positions.length) {
    await finishInbound(inboundId, {
      status: 'ignored',
      intent: 'needs_number',
      source: classification.source,
      confidence: classification.confidence,
    });
    await sendConfirmation({
      config,
      row,
      digits,
      text: 'Please reply with the bill number(s), e.g. "1 paid" or "1,3 paid".',
    });
    return { status: 'ignored', reason: 'no bill number in reply' };
  }

  const marked = [];
  const already = [];
  const failedItems = [];

  for (const position of positions) {
    const item = items.find((rowItem) => Number(rowItem.position) === position);
    if (!item) continue;

    if (item.completed_at) {
      already.push(item);
      continue;
    }

    const claimed = await claimDigestItem(digest.id, position);
    if (!claimed) {
      already.push(item);
      continue;
    }

    const options = { paid_by: payer };
    if (Number(item.amount) > 0) options.amount = item.amount;

    try {
      const result = await completeReminderRecord(item.reminder_id, options, {
        changedBy: `WhatsApp · ${payer}`,
      });
      marked.push({ ...item, nextDue: result.nextDue });
    } catch (error) {
      await releaseDigestItem(digest.id, position).catch(() => {});
      failedItems.push({ ...item, error: error?.message || String(error) });
    }
  }

  const status = marked.length ? 'processed' : failedItems.length ? 'failed' : 'ignored';
  const intent = marked.length ? 'paid' : already.length ? 'already_paid' : 'failed';
  const first = marked[0] || already[0] || failedItems[0] || null;

  await finishInbound(inboundId, {
    status,
    intent,
    source: classification.source,
    confidence: classification.confidence,
    reminderId: first?.reminder_id || null,
    error: failedItems.length
      ? failedItems.map((item) => `${item.position}: ${item.error}`).join('; ')
      : null,
  });

  const lines = [];
  if (marked.length) {
    lines.push('✅ Marked as paid:');
    for (const item of marked) lines.push(`${item.position}. ${item.title}`);
  }
  if (already.length) {
    if (lines.length) lines.push('');
    lines.push('ℹ️ Already marked as paid:');
    for (const item of already) lines.push(`${item.position}. ${item.title}`);
  }
  if (failedItems.length) {
    if (lines.length) lines.push('');
    lines.push('⚠️ Could not mark:');
    for (const item of failedItems) lines.push(`${item.position}. ${item.title}`);
  }

  if (lines.length) {
    await sendConfirmation({ config, row, digits, text: lines.join('\n') });
  }

  return {
    status,
    marked: marked.length,
    already: already.length,
    failed: failedItems.length,
  };
}

async function processInbound(row, inboundId, config) {
  const bodyText = String(row.body || '').trim();

  // Never treat our own digest or confirmation as a reply — the digest footer
  // contains the word "paid" and all the serial numbers.
  if (/^✅\s*(Marked as paid|Already marked as paid|Could not mark)/i.test(bodyText)) {
    await finishInbound(inboundId, { status: 'ignored', intent: 'self_message', source: 'system' });
    return { status: 'ignored', reason: 'own confirmation message' };
  }
  if (bodyText.length > 500 && looksLikeDigest(bodyText)) {
    await finishInbound(inboundId, { status: 'ignored', intent: 'self_digest', source: 'system' });
    return { status: 'ignored', reason: 'own digest message' };
  }

  if (!row.quoted_message_id) {
    const digest = await findLatestDigestForChat(row.chat_id);
    if (digest) return processDigestReply(row, inboundId, config, digest);
  } else {
    const digest = await findDigestByQuote(row.quoted_message_id);
    if (digest) return processDigestReply(row, inboundId, config, digest);

    // A digest sent while the gateway did not return an id can still be quoted;
    // recognise its text instead of falling through to a single-reminder match.
    if (looksLikeDigest(row.quoted_body)) {
      const latest = await findLatestDigestForChat(row.chat_id);
      if (latest) return processDigestReply(row, inboundId, config, latest);
    }
  }

  const delivery = await findDelivery({
    quotedMessageId: row.quoted_message_id,
    chatId: row.chat_id,
    quotedBody: row.quoted_body,
    config,
  });

  if (!delivery) {
    await finishInbound(inboundId, {
      status: 'ignored',
      intent: 'no_match',
      source: 'system',
    });
    return { status: 'ignored', reason: 'no matching reminder' };
  }

  const classification = await classifyPaidReply({
    replyText: row.body,
    quotedBody: row.quoted_body,
  });

  if (!classification.paid) {
    await finishInbound(inboundId, {
      status: 'ignored',
      intent: 'not_paid',
      source: classification.source,
      confidence: classification.confidence,
      deliveryId: delivery.delivery_id,
      reminderId: delivery.reminder_id,
    });
    return { status: 'ignored', reason: 'not a paid reply' };
  }

  const digits = await resolveChatPhone(row.chat_id);

  if (delivery.completed_at) {
    await finishInbound(inboundId, {
      status: 'ignored',
      intent: 'already_paid',
      source: classification.source,
      confidence: classification.confidence,
      deliveryId: delivery.delivery_id,
      reminderId: delivery.reminder_id,
    });
    await sendConfirmation({
      config,
      row,
      digits,
      text: `✅ Already marked as paid: ${delivery.title}`,
    });
    return { status: 'ignored', reason: 'reminder already completed' };
  }

  const claimed = await claimPaidMark(delivery.delivery_id);
  if (!claimed) {
    await finishInbound(inboundId, {
      status: 'ignored',
      intent: 'already_paid',
      source: classification.source,
      confidence: classification.confidence,
      deliveryId: delivery.delivery_id,
      reminderId: delivery.reminder_id,
    });
    await sendConfirmation({
      config,
      row,
      digits,
      text: `✅ Already marked as paid: ${delivery.title}`,
    });
    return { status: 'ignored', reason: 'reminder already marked paid' };
  }

  const payer = String(row.chat_name || '').trim() || (digits ? `+${digits}` : 'WhatsApp contact');
  const options = { paid_by: payer };
  if (Number(delivery.amount) > 0) options.amount = delivery.amount;

  let result;
  try {
    result = await completeReminderRecord(delivery.reminder_id, options, {
      changedBy: `WhatsApp · ${payer}`,
    });
  } catch (error) {
    await releasePaidMark(delivery.delivery_id).catch(() => {});
    throw error;
  }

  // The reminder is now completed/advanced. From here a failure must NOT
  // release the paid mark, or a retried inbound could advance it again.
  await finishInbound(inboundId, {
    status: 'processed',
    intent: 'paid',
    source: classification.source,
    confidence: classification.confidence,
    deliveryId: delivery.delivery_id,
    reminderId: delivery.reminder_id,
  });

  const confirmation = result.nextDue
    ? `✅ Marked as paid: ${delivery.title}\nNext due: ${formatDate(result.nextDue)}`
    : `✅ Marked as paid: ${delivery.title}`;
  await sendConfirmation({ config, row, digits, text: confirmation });

  return { status: 'processed', reminderId: delivery.reminder_id, title: delivery.title };
}

export async function listInboundReplies({ limit = 20 } = {}) {
  const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const { rows } = await db._pool.query(
    `SELECT i.id, i.wa_message_id, i.chat_id, i.chat_name, i.body, i.quoted_body,
            i.intent, i.intent_source, i.confidence, i.status, i.error,
            i.processed_at, i.created_at, r.title AS reminder_title
       FROM reminder_whatsapp_inbound i
       LEFT JOIN reminders r ON r.id = i.reminder_id
      ORDER BY i.created_at DESC
      LIMIT $1`,
    [size],
  );
  return rows;
}

let replyRunning = false;

export async function processReminderWhatsAppReplies() {
  if (replyRunning) return { ok: true, skipped: 'busy' };
  replyRunning = true;
  try {
    return await runReplyPoll();
  } finally {
    replyRunning = false;
  }
}

async function runReplyPoll() {
  let config;
  try {
    config = await getReminderWhatsAppConfig({ fresh: true });
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
  if (!config.ai_paid) return { ok: true, skipped: 'ai paid marking disabled' };
  if (!config.session_id) return { ok: true, skipped: 'no whatsapp session' };

  let rows;
  try {
    ({ rows } = await db._pool.query(
      `SELECT * FROM (
         SELECT DISTINCT ON (m."waMessageId")
                m."waMessageId" AS wa_message_id,
                m."sessionId" AS session_id,
                m."chatId" AS chat_id,
                m."chatName" AS chat_name,
                m.body,
                NULLIF(m.metadata, '')::jsonb->'quotedMessage'->>'id' AS quoted_message_id,
                NULLIF(m.metadata, '')::jsonb->'quotedMessage'->>'body' AS quoted_body,
                m."createdAt" AS created_at
           FROM openwa.messages m
          WHERE m."sessionId" = $1
            AND m.direction = 'incoming'
            AND m.body IS NOT NULL
            AND btrim(m.body) <> ''
            AND m."createdAt" > now() - interval '7 days'
            AND (
              NULLIF(m.metadata, '')::jsonb->'quotedMessage'->>'id' IS NOT NULL
              OR m.body ~* '(paid|done|settled|bhugtan|bhara|kar diya|ho gaya|chuka|ચૂકવ|ભરી|भुगतान|हो गया|कर दिया)'
            )
            AND (
              EXISTS (
                SELECT 1 FROM reminder_whatsapp_deliveries d
                 WHERE d.wa_message_id = NULLIF(m.metadata, '')::jsonb->'quotedMessage'->>'id'
              )
              OR EXISTS (
                SELECT 1 FROM reminder_whatsapp_deliveries d
                 WHERE d.phone = CASE
                         WHEN m."chatId" LIKE '%@lid' THEN (
                           SELECT regexp_replace(lm.phone, '[^0-9]', '', 'g')
                             FROM openwa.lid_mappings lm
                            WHERE lm.lid = split_part(m."chatId", '@', 1)
                            LIMIT 1
                         )
                         ELSE regexp_replace(m."chatId", '[^0-9]', '', 'g')
                       END
                   AND d.sent_at > now() - interval '14 days'
              )
              OR EXISTS (
                SELECT 1 FROM reminder_whatsapp_digests g
                 WHERE g.wa_message_id = NULLIF(m.metadata, '')::jsonb->'quotedMessage'->>'id'
              )
              OR EXISTS (
                SELECT 1 FROM reminder_whatsapp_digests g
                 WHERE g.recipient_phone = CASE
                         WHEN m."chatId" LIKE '%@lid' THEN (
                           SELECT regexp_replace(lm.phone, '[^0-9]', '', 'g')
                             FROM openwa.lid_mappings lm
                            WHERE lm.lid = split_part(m."chatId", '@', 1)
                            LIMIT 1
                         )
                         ELSE regexp_replace(m."chatId", '[^0-9]', '', 'g')
                       END
                   AND g.created_at > now() - interval '30 days'
              )
            )
            AND NOT EXISTS (
              SELECT 1
                FROM reminder_whatsapp_inbound i
               WHERE i.wa_message_id = m."waMessageId"
                 AND (i.status IN ('processed', 'ignored') OR i.attempts >= 3)
            )
          ORDER BY m."waMessageId", m."createdAt" DESC
       ) t
       ORDER BY t.created_at ASC
       LIMIT 100`,
      [config.session_id],
    ));
  } catch (error) {
    // Gateway schema not present in this deployment: nothing to poll.
    if (error?.code !== '42P01' && !/does not exist/i.test(error?.message || '')) {
      console.error('[reminder whatsapp ai] poll failed:', error?.message || error);
    }
    return { ok: true, skipped: 'gateway messages table unavailable' };
  }

  if (!rows.length) return { ok: true, considered: 0, processed: 0 };

  let processed = 0;
  let ignored = 0;
  let failed = 0;

  for (const row of rows) {
    if (!row.wa_message_id) continue;
    const inboundId = await claimInbound(row).catch(() => null);
    if (!inboundId) continue;

    try {
      const result = await processInbound(row, inboundId, config);
      if (result.status === 'processed') processed += 1;
      else ignored += 1;
    } catch (error) {
      failed += 1;
      await finishInbound(inboundId, {
        status: 'failed',
        error: error?.message || String(error),
      }).catch(() => {});
    }
  }

  return { ok: true, considered: rows.length, processed, ignored, failed };
}
