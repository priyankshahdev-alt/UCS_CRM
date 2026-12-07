import { Router } from 'express';
import crypto from 'crypto';
import db from '../config/db.js';
import { pluginGuardKey } from '../services/openwaPluginConfig.js';
import { buildReceiptPdfViaBrowser, buildReceiptPdfKit, receiptFileName, formatAmount } from '../services/receiptPdf.js';

// Receipt-on-request for the AI responder. The plugin asks with the chat's own id; the
// CRM resolves the phone from the chat registry and returns up to two PDFs (latest, or
// receipts from a named date). Only that phone's receipts are ever returned.
const router = Router();

function sameSecret(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function selfBase() {
  return (
    String(process.env.OPENWA_MEDIA_LIBRARY_BASE_URL || '').replace(/\/+$/, '') ||
    `http://127.0.0.1:${process.env.PORT || 5000}`
  );
}

const digits = (value) => String(value || '').replace(/[^0-9]/g, '');
const last10 = (value) => digits(value).slice(-10);

async function numberIdForSession(sessionId) {
  const { rows } = await db._pool.query(
    'SELECT id FROM whatsapp_numbers WHERE session_id = $1 LIMIT 1',
    [sessionId],
  );
  return rows[0]?.id || null;
}

/**
 * The phone behind a chat: the registry's own number first, then the alias table, then
 * the gateway's lid mapping. A `@lid` id is not a phone and is never used as one.
 */
async function chatPhone(numberId, chatId) {
  if (!numberId || !chatId) return null;
  const { rows } = await db._pool.query(
    `SELECT chat_phone, chat_key
       FROM whatsapp_chats
      WHERE number_id = $1 AND (chat_id = $2 OR chat_key = $2)
      ORDER BY (station IS NOT NULL) DESC, COALESCE(last_message_at, 0) DESC
      LIMIT 1`,
    [numberId, chatId],
  );
  const direct = last10(rows[0]?.chat_phone);
  if (/^\d{10}$/.test(direct)) return direct;
  // A `chat_key` can be a WhatsApp LID (15 digits). Only a real phone-length key
  // may be used as a phone; the LID mapping below is the correct fallback.
  const keyDigits = String(rows[0]?.chat_key || '').replace(/[^0-9]/g, '');
  if (/^\d{10,13}$/.test(keyDigits)) return last10(keyDigits);

  const { rows: alias } = await db._pool.query(
    'SELECT chat_key FROM whatsapp_chat_aliases WHERE number_id = $1 AND chat_id = $2 LIMIT 1',
    [numberId, chatId],
  );
  const aliased = last10(alias[0]?.chat_key);
  if (/^\d{10}$/.test(aliased)) return aliased;

  const lid = String(chatId).split('@')[0].replace(/[^0-9]/g, '');
  if (lid) {
    const { rows: mapped } = await db._pool.query(
      'SELECT phone FROM openwa.lid_mappings WHERE lid = $1 LIMIT 1',
      [lid],
    );
    const phone = last10(mapped[0]?.phone);
    if (/^\d{10}$/.test(phone)) return phone;
  }
  return null;
}

function parseDate(value) {
  const text = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/**
 * The NGO project keys (bsct / aflf / mann) this WhatsApp number serves. A number
 * assigned only to BSCT must never return another NGO's receipt for the same donor.
 * An unmapped number returns [] and keeps the old unscoped behaviour.
 */
async function numberProjectKeys(numberId) {
  if (!numberId) return [];
  const { rows } = await db._pool.query(
    `SELECT DISTINCT ngo_id FROM whatsapp_number_teams WHERE number_id = $1
     UNION
     SELECT DISTINCT ngo_id FROM whatsapp_number_stations WHERE number_id = $1
     UNION
     SELECT DISTINCT ngo_id FROM whatsapp_number_members
      WHERE number_id = $1 AND ngo_id IS NOT NULL`,
    [numberId],
  );
  const ids = rows.map((row) => row.ngo_id).filter(Boolean);
  if (ids.length === 0) return [];
  const { rows: ngos } = await db._pool.query(
    'SELECT code, name FROM ngos WHERE id = ANY($1::uuid[])',
    [ids],
  );
  const keys = new Set();
  for (const ngo of ngos) {
    const code = String(ngo.code || '').trim().toLowerCase();
    const name = String(ngo.name || '').trim().toLowerCase();
    if (code) keys.add(code);
    if (name) keys.add(name);
  }
  return [...keys];
}

function captionFor(receipt) {
  const date = String(receipt.receipt_date || '').slice(0, 10).split('-').reverse().join('/');
  return `Receipt ${receipt.receipt_no || ''} · Rs.${formatAmount(receipt.amount)} · ${date}`;
}

// The Accounts page template is rendered in headless Chrome. Keep a hard ceiling below
// the plugin's 20-second lookup timeout so a missing/slow browser still gets a PDF.
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('browser template timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// POST /lookup — plugin -> CRM. Header carries the same shared key as the scope guard.
router.post('/lookup', async (req, res) => {
  if (!sameSecret(req.headers['x-ai-guard-key'], pluginGuardKey())) {
    return res.status(401).json({ found: false, message: 'Unauthorized' });
  }

  const sessionId = String(req.body?.sessionId || '').trim();
  const chatId = String(req.body?.chatId || '').trim();
  const wantedDate = parseDate(req.body?.date);
  if (!sessionId || !chatId) {
    return res.status(400).json({ found: false, message: 'sessionId and chatId are required' });
  }

  try {
    const numberId = await numberIdForSession(sessionId);
    const allowedProjects = await numberProjectKeys(numberId);
    const chatPhoneValue = await chatPhone(numberId, chatId);
    const requested = last10(req.body?.phone);
    const typedPhone = /^\d{10}$/.test(requested) ? requested : null;
    let sessionPhone = null;
    if (numberId) {
      const { rows: own } = await db._pool.query(
        'SELECT phone FROM whatsapp_numbers WHERE id = $1 LIMIT 1',
        [numberId],
      );
      sessionPhone = last10(own[0]?.phone);
    }
    // Search the number the donor typed first, then the chat's own number, then the
    // number the message arrived on. The chat/LID mapping can be stale (a recycled or
    // re-assigned WhatsApp account), and it must not hide a receipt for the number the
    // donor has just given us.
    const candidates = [];
    for (const candidate of [typedPhone, chatPhoneValue, sessionPhone]) {
      if (/^\d{10}$/.test(String(candidate || '')) && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
    if (candidates.length === 0) {
      return res.json({
        found: false,
        message: 'I could not match this number to a donation receipt. Please share the mobile number used for the donation.',
      });
    }

    // Housekeeping: a receipt PDF only needs to live long enough for the gateway to
    // fetch it.
    await db._pool
      .query("DELETE FROM whatsapp_receipt_files WHERE created_at < now() - interval '24 hours'")
      .catch(() => undefined);

    let usable = [];
    for (const candidate of candidates) {
      const { rows } = await db._pool.query(
        `SELECT id, receipt_no, receipt_date, amount, donor_name, donor_mobile, address, address_2,
                pan_number, email, mode, purpose, payment_id, account_of, bank_payer_name, station,
                agent_name, project_id, voided_at
           FROM receipts
          WHERE right(regexp_replace(COALESCE(donor_mobile, ''), '[^0-9]', '', 'g'), 10) = $1
            AND ($2::date IS NULL OR receipt_date = $2::date)
            AND ($3::text[] = '{}' OR lower(COALESCE(project_id, '')) = ANY($3::text[]))
          ORDER BY receipt_date DESC NULLS LAST, id DESC
          LIMIT 2`,
        [candidate, wantedDate, allowedProjects],
      );
      const found = rows.filter((row) => !row.voided_at && row.receipt_no);
      if (found.length > 0) {
        usable = found;
        break;
      }
    }

    if (usable.length === 0) {
      const { rows: latest } = await db._pool.query(
        `SELECT receipt_date
           FROM receipts
          WHERE right(regexp_replace(COALESCE(donor_mobile, ''), '[^0-9]', '', 'g'), 10) = $1
            AND ($2::text[] = '{}' OR lower(COALESCE(project_id, '')) = ANY($2::text[]))
            AND voided_at IS NULL AND receipt_no IS NOT NULL
          ORDER BY receipt_date DESC NULLS LAST, id DESC
          LIMIT 1`,
        [candidates[0], allowedProjects],
      );
      const latestDate = latest[0]?.receipt_date
        ? String(latest[0].receipt_date).slice(0, 10).split('-').reverse().join('/')
        : null;
      return res.json({
        found: false,
        latestDate,
        message: wantedDate
          ? `No receipt was found for that date.${latestDate ? ` Your latest receipt is dated ${latestDate}.` : ''}`
          : 'No receipt was found for this number.',
      });
    }

    const items = [];
    // A built `client/dist` can lag behind the running frontend and miss /receipt-print.
    // The WhatsApp receipt uses the live frontend so it matches the Accounts panel; if
    // that frontend is down the pdfkit fallback below still produces a PDF.
    const receiptClientUrl =
      process.env.OPENWA_RECEIPT_CLIENT_URL || 'http://127.0.0.1:5173';
    let browserUsable = true;
    for (const receipt of usable) {
      const token = crypto.randomBytes(24).toString('hex');
      let pdf = null;
      let renderer = 'browser';
      let browserError = null;
      if (browserUsable) {
        try {
          // Same template the Accounts panel downloads: render the live client's
          // /receipt-print page in headless Chrome, bounded by the plugin's timeout.
          pdf = await withTimeout(
            buildReceiptPdfViaBrowser(receipt, { clientUrl: receiptClientUrl }),
            8000,
          );
        } catch (error) {
          browserUsable = false;
          browserError = error instanceof Error ? error.message : String(error);
          console.warn(
            `[openwaReceipt] browser template failed for ${receipt.receipt_no || receipt.id}; using pdfkit:`,
            browserError,
          );
        }
      }
      if (!pdf) {
        try {
          pdf = await buildReceiptPdfKit(receipt);
          renderer = 'pdfkit';
        } catch {
          return res.json({
            found: false,
            message: 'I could not prepare the receipt PDF right now. Please try again in a moment.',
          });
        }
      }
      const fileName = receiptFileName(receipt);
      await db._pool.query(
        `INSERT INTO whatsapp_receipt_files (token, receipt_id, session_id, chat_id, file_name, data)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [token, receipt.id, sessionId, chatId, fileName, pdf],
      );
      items.push({
        url: `${selfBase()}/api/openwa-receipts/file/${token}`,
        fileName,
        receiptNo: receipt.receipt_no || null,
        date: String(receipt.receipt_date || '').slice(0, 10) || null,
        amount: receipt.amount,
        caption: captionFor(receipt),
        projectId: receipt.project_id,
        renderer,
        ...(browserError ? { browserError: browserError.slice(0, 160) } : {}),
      });
    }

    return res.json({ found: true, count: items.length, items });
  } catch (error) {
    return res.status(500).json({ found: false, message: error?.message || 'Could not look up the receipt' });
  }
});

// GET /file/:token — the gateway fetches the PDF here; the token is unguessable.
router.get('/file/:token', async (req, res) => {
  try {
    const { rows } = await db._pool.query(
      'SELECT file_name, data FROM whatsapp_receipt_files WHERE token = $1 LIMIT 1',
      [String(req.params.token || '')],
    );
    if (!rows[0]) return res.status(404).end();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${rows[0].file_name || 'receipt.pdf'}"`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(rows[0].data);
  } catch {
    return res.status(500).end();
  }
});

export default router;
