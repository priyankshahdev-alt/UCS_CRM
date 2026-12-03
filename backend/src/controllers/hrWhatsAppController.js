import db from '../config/db.js';
import {
  getHrAccountStatus,
  HrWhatsAppError,
  isWithinServiceWindow,
  normalizeHrPhone,
  resolveHrAccount,
  sendHrLetterPdf,
  sendHrText,
  wrapMetaError,
} from '../services/hrWhatsAppService.js';
import { createSendLog, listSends } from '../models/hrWhatsAppSendModel.js';

// The recipient is looked up by the worker the HR user picked, not taken from
// the request body. The page keys volunteers by name, so the client sends the
// name it already has; taking a phone number from the request instead would let
// any HR user aim a warning letter at an arbitrary number.

const resolveRecipient = async (workerId, workerName) => {
  const query = db.from('workers').select('id, name, phone').limit(1);
  if (workerId) query.eq('id', workerId);
  else if (workerName) query.eq('name', workerName);
  else return null;
  const { data, error } = await query;
  if (error) throw error;
  return (data || [])[0] || null;
};

function requireRecipient(recipient) {
  if (!recipient) {
    throw new HrWhatsAppError('That volunteer was not found.', { code: 'hr_worker_missing', status: 404 });
  }
  if (!normalizeHrPhone(recipient.phone)) {
    throw new HrWhatsAppError(
      `${recipient.name} has no usable phone number on record. Add one under Workers before sending.`,
      { code: 'hr_phone_missing', status: 400 }
    );
  }
  return recipient;
}

const preview = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 180);

// Every send is logged, including the failures. A send that Meta rejected is the
// row HR most needs to find, so the log is written on both paths and a log
// failure is only ever logged, never turned into a send failure — the volunteer
// already has the message.
async function logSend(row) {
  try {
    return await createSendLog(row);
  } catch (error) {
    console.error('[hr-whatsapp] could not write the send log:', error.message);
    return null;
  }
}

// An HR user can be given a WhatsApp number in the Sessions access dialog. When
// one is granted directly to that worker, HR letters and texts go out through
// that live OpenWA session instead of the Cloud API account.
async function openwaSessionForWorker(workerId) {
  if (!workerId) return null;
  try {
    const { rows } = await db._pool.query(
      `SELECT n.session_id
         FROM whatsapp_number_members m
         JOIN whatsapp_numbers n ON n.id = m.number_id
        WHERE m.worker_id = $1
          AND n.session_id IS NOT NULL
          AND n.retired_at IS NULL
        ORDER BY (m.ngo_id IS NULL) DESC, m.created_at ASC`,
      [workerId],
    );
    if (rows.length === 0) return null;

    // Prefer a session the gateway still has ACTIVE. A worker can hold several
    // grants over time (an old number plus the replacement); the oldest is not
    // always the live one, and sending to a deleted session fails.
    let active = new Set();
    try {
      const baseUrl = String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, '');
      const apiKey = String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || '');
      if (baseUrl) {
        const response = await fetch(`${baseUrl}/api/sessions`, {
          headers: { Accept: 'application/json', ...(apiKey ? { 'X-API-Key': apiKey } : {}) },
          signal: AbortSignal.timeout(4000),
        });
        const payload = await response.json().catch(() => null);
        const list = Array.isArray(payload) ? payload : payload?.data || [];
        active = new Set(
          (Array.isArray(list) ? list : [])
            .filter((session) => session?.id && !['failed', 'disconnected'].includes(String(session.status)))
            .map((session) => session.id),
        );
      }
    } catch {
      // Gateway read failed: keep the stored order and let the send report it.
    }

    return (rows.find((row) => active.has(row.session_id)) || rows[0])?.session_id || null;
  } catch {
    return null;
  }
}

async function sendOpenwaMessage(sessionId, kind, payload) {
  const baseUrl = String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, '');
  const apiKey = String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || '');
  if (!baseUrl) throw new Error('The OpenWA gateway is not configured.');
  const response = await fetch(
    `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages/${kind}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'X-API-Key': apiKey } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000),
    },
  );
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(body?.message || `OpenWA send failed (${response.status})`);
  }
  return {
    waMessageId:
      body?.id || body?.messageId || body?.message?.id || body?.key?.id || null,
    mode: 'openwa',
    sessionId,
  };
}

/**
 * Try the worker's directly granted OpenWA number. Returns null when no number is
 * assigned (the caller falls back to the Cloud API), or a response/error object.
 */
async function tryOpenwaForHr(req, recipient, channel, payload) {
  const sessionId = await openwaSessionForWorker(req.user?.id);
  if (!sessionId) return null;

  const chatId = `${normalizeHrPhone(recipient.phone)}@c.us`;
  const bodyPreview = preview(
    channel === 'document' ? payload.caption || payload.letter_type : payload.text,
  );
  const baseLog = {
    worker_id: recipient.id,
    worker_name: recipient.name,
    channel,
    ...(channel === 'text'
      ? { message_key: payload.message_key || null }
      : { letter_type: payload.letter_type || null }),
    body_preview: bodyPreview,
    to_phone: normalizeHrPhone(recipient.phone),
    whatsapp_account_id: null,
    sent_by: req.user?.id ? String(req.user.id) : null,
  };

  try {
    const result =
      channel === 'document'
        ? await sendOpenwaMessage(sessionId, 'send-document', {
            chatId,
            base64: String(payload.pdf_base64 || '').replace(/^data:[^;]+;base64,/, ''),
            mimetype: 'application/pdf',
            filename: `${payload.letter_type || 'letter'}.pdf`,
            ...(payload.caption ? { caption: payload.caption } : {}),
          })
        : await sendOpenwaMessage(sessionId, 'send-text', {
            chatId,
            text: String(payload.text || ''),
          });

    const log = await logSend({
      ...baseLog,
      wa_message_id: result.waMessageId,
      send_mode: 'openwa',
      status: 'sent',
    });
    return {
      success: true,
      send_mode: 'openwa',
      wa_message_id: result.waMessageId,
      session_id: sessionId,
      log,
    };
  } catch (error) {
    await logSend({
      ...baseLog,
      send_mode: 'openwa',
      status: 'failed',
      error_message: error?.message || 'OpenWA send failed',
    });
    return {
      __error: true,
      status: 502,
      message: error?.message || 'Could not send from the assigned WhatsApp number',
      code: 'openwa_send_failed',
    };
  }
}

export async function accountStatus(req, res) {
  const sessionId = await openwaSessionForWorker(req.user?.id);
  if (sessionId) {
    return res.json({
      ready: true,
      provider: 'openwa',
      account: 'OpenWA',
      session_id: sessionId,
      letter_template: null,
      warning_template: null,
    });
  }
  const status = await getHrAccountStatus();
  return res.json(status);
}

export async function sendText(req, res) {
  const { worker_id, worker_name, message_key, text } = req.body || {};
  if (!text || !String(text).trim()) {
    return res.status(400).json({ message: 'Message text is required' });
  }

  let recipient;
  try {
    recipient = requireRecipient(await resolveRecipient(worker_id, worker_name));
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message, code: error.code });
  }

  const openwa = await tryOpenwaForHr(req, recipient, 'text', {
    text: String(text),
    message_key,
  });
  if (openwa?.success) return res.json(openwa);
  if (openwa?.__error) {
    return res.status(openwa.status || 502).json({ message: openwa.message, code: openwa.code });
  }

  let account;
  try {
    account = await resolveHrAccount();
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message, code: error.code });
  }

  try {
    const result = await sendHrText(recipient.phone, String(text), account);
    const log = await logSend({
      worker_id: recipient.id,
      worker_name: recipient.name,
      channel: 'text',
      message_key: message_key || null,
      body_preview: preview(text),
      to_phone: normalizeHrPhone(recipient.phone),
      whatsapp_account_id: account.id,
      wa_message_id: result.waMessageId,
      send_mode: result.mode,
      status: 'sent',
      sent_by: req.user?.id ? String(req.user.id) : null,
    });
    return res.json({ success: true, send_mode: result.mode, wa_message_id: result.waMessageId, log });
  } catch (error) {
    const wrapped = wrapMetaError(error);
    await logSend({
      worker_id: recipient.id,
      worker_name: recipient.name,
      channel: 'text',
      message_key: message_key || null,
      body_preview: preview(text),
      to_phone: normalizeHrPhone(recipient.phone),
      whatsapp_account_id: account.id,
      send_mode: null,
      status: 'failed',
      error_message: wrapped.message,
      sent_by: req.user?.id ? String(req.user.id) : null,
    });
    return res.status(wrapped.status || 500).json({ message: wrapped.message, code: wrapped.code });
  }
}

export async function sendLetter(req, res) {
  const { worker_id, worker_name, letter_type, pdf_base64, caption } = req.body || {};
  if (!pdf_base64) {
    return res.status(400).json({ message: 'The letter PDF is required' });
  }

  let recipient;
  try {
    recipient = requireRecipient(await resolveRecipient(worker_id, worker_name));
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message, code: error.code });
  }

  const finalCaption =
    letter_type === 'Offer letter'
      ? [
          `Dear ${recipient.name || 'Employee'},`,
          'Please find your appointment letter attached below. Kindly review the document and acknowledge receipt.',
          'We are pleased to welcome you to our organisation and look forward to a positive and successful association.',
          'Best Regards,',
          'HR Team',
        ].join('\n\n')
      : caption;

  const openwa = await tryOpenwaForHr(req, recipient, 'document', {
    pdf_base64,
    letter_type,
    caption: finalCaption,
  });
  if (openwa?.success) return res.json(openwa);
  if (openwa?.__error) {
    return res.status(openwa.status || 502).json({ message: openwa.message, code: openwa.code });
  }

  let account;
  try {
    account = await resolveHrAccount();
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message, code: error.code });
  }

  try {
    const result = await sendHrLetterPdf(
      recipient.phone,
      { pdfBase64: pdf_base64, letterType: letter_type, workerName: recipient.name, caption: finalCaption },
      account
    );
    const log = await logSend({
      worker_id: recipient.id,
      worker_name: recipient.name,
      channel: 'document',
      letter_type: letter_type || null,
      body_preview: preview(finalCaption || letter_type),
      to_phone: normalizeHrPhone(recipient.phone),
      whatsapp_account_id: account.id,
      wa_message_id: result.waMessageId,
      send_mode: result.mode,
      status: 'sent',
      sent_by: req.user?.id ? String(req.user.id) : null,
    });
    return res.json({
      success: true,
      send_mode: result.mode,
      wa_message_id: result.waMessageId,
      document_url: result.documentUrl,
      filename: result.filename,
      log,
    });
  } catch (error) {
    const wrapped = wrapMetaError(error);
    await logSend({
      worker_id: recipient.id,
      worker_name: recipient.name,
      channel: 'document',
      letter_type: letter_type || null,
      body_preview: preview(finalCaption || letter_type),
      to_phone: normalizeHrPhone(recipient.phone),
      whatsapp_account_id: account.id,
      send_mode: null,
      status: 'failed',
      error_message: wrapped.message,
      sent_by: req.user?.id ? String(req.user.id) : null,
    });
    return res.status(wrapped.status || 500).json({ message: wrapped.message, code: wrapped.code });
  }
}

export async function history(req, res) {
  try {
    const sends = await listSends({ worker_id: req.query.worker_id, limit: req.query.limit });
    return res.json(sends);
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
}

// Lets the page show, before HR presses anything, whether a given volunteer is
// inside the 24-hour window — which decides if the send can go out free-form.
export async function serviceWindow(req, res) {
  try {
    const sessionId = await openwaSessionForWorker(req.user?.id);
    if (sessionId) {
      // OpenWA sends are not limited by Meta's 24-hour service window.
      return res.json({ within_window: true, last_inbound_at: null, provider: 'openwa' });
    }
    const account = await resolveHrAccount();
    const { withinWindow, lastInboundAt } = await isWithinServiceWindow(req.query.phone, account.id);
    return res.json({ within_window: withinWindow, last_inbound_at: lastInboundAt });
  } catch (error) {
    const wrapped = wrapMetaError(error);
    return res.status(wrapped.status || 500).json({ message: wrapped.message, code: wrapped.code });
  }
}
