import { Router } from 'express';
import crypto from 'crypto';
import db from '../config/db.js';
import { pluginGuardKey } from '../services/openwaPluginConfig.js';

// DND for the AI responder. The plugin tells us which chat asked, and this route
// resolves the number itself; the model never chooses somebody else's record.
const router = Router();

function sameSecret(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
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
  const keyDigits = digits(rows[0]?.chat_key);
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

/** Every NGO this number serves. Unmapped numbers fall back to every NGO. */
async function numberNgoIds(numberId) {
  if (numberId) {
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
    if (ids.length > 0) return ids;
  }
  const { rows } = await db._pool.query('SELECT id FROM ngos');
  return rows.map((row) => row.id).filter(Boolean);
}

async function findDonor(phone) {
  const { rows } = await db._pool.query(
    `SELECT id, name, mobile_number
       FROM donor_profiles
      WHERE right(regexp_replace(COALESCE(mobile_number, ''), '[^0-9]', '', 'g'), 10) = $1
      ORDER BY id DESC
      LIMIT 1`,
    [phone],
  );
  return rows[0] || null;
}

async function ensureDonor(phone, name) {
  const existing = await findDonor(phone);
  if (existing) return existing;
  const { rows } = await db._pool.query(
    `INSERT INTO donor_profiles (mobile_number, name, ngo)
     VALUES ($1, $2, NULL)
     ON CONFLICT (mobile_number) DO UPDATE SET updated_at = now()
     RETURNING id, name, mobile_number`,
    [phone, name || null],
  );
  return rows[0];
}

async function markDndForDonor(donorId, ngoId, phone, note) {
  await db._pool.query(
    `INSERT INTO donor_dnd (donor_id, ngo_id, station, reason, note, marked_by, source)
     VALUES ($1, $2, NULL, 'dnd', $3, NULL, 'whatsapp')
     ON CONFLICT (donor_id, ngo_id) WHERE released_at IS NULL
     DO UPDATE SET marked_at = now(),
                   note = EXCLUDED.note,
                   source = 'whatsapp'`,
    [donorId, ngoId, note],
  );
  await db._pool.query(
    `UPDATE fro_assignments
        SET status = 'dnd', updated_at = now()
      WHERE donor_id = $1 AND ngo_id = $2
        AND COALESCE(status, '') <> 'reassigned'`,
    [donorId, ngoId],
  );
  await db._pool
    .query('DELETE FROM work_queue WHERE donor_id = $1 AND ngo_id = $2', [donorId, ngoId])
    .catch(() => undefined);
}

// POST /api/openwa-ai/dnd — { sessionId, chatId, phone?, reason? }
router.post('/dnd', async (req, res) => {
  if (!sameSecret(req.headers['x-ai-guard-key'], pluginGuardKey())) {
    return res.status(401).json({ ok: false, dnd: false, message: 'Unauthorized' });
  }

  const sessionId = String(req.body?.sessionId || '').trim();
  const chatId = String(req.body?.chatId || '').trim();
  if (!sessionId || !chatId) {
    return res.status(400).json({ ok: false, dnd: false, message: 'sessionId and chatId are required' });
  }

  try {
    const numberId = await numberIdForSession(sessionId);
    const ownPhone = await chatPhone(numberId, chatId);
    const typed = last10(req.body?.phone);
    const phones = [];
    if (typed && /^\d{10}$/.test(typed)) phones.push(typed);
    if (ownPhone && !phones.includes(ownPhone)) phones.push(ownPhone);
    if (phones.length === 0) {
      return res.status(400).json({
        ok: false,
        dnd: false,
        message: 'I could not identify the number to put on DND.',
      });
    }

    const ngoIds = await numberNgoIds(numberId);
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    const note = reason
      ? `DND requested on WhatsApp: ${reason}`
      : 'DND requested on WhatsApp';

    const donorIds = [];
    for (const phone of phones) {
      const donor = await ensureDonor(phone, null);
      if (!donor) continue;
      donorIds.push(donor.id);
      for (const ngoId of ngoIds) {
        await markDndForDonor(donor.id, ngoId, phone, note);
      }
    }

    return res.json({
      ok: true,
      dnd: true,
      phones,
      donorIds,
      ngoIds,
      message: 'Your number has been added to our Do Not Contact list.',
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      dnd: false,
      message: error?.message || 'Could not update the DND list',
    });
  }
});

// POST /api/openwa-ai/context — { sessionId, chatId }
router.post('/context', async (req, res) => {
  if (!sameSecret(req.headers['x-ai-guard-key'], pluginGuardKey())) {
    return res.status(401).json({ dnd: false });
  }
  const sessionId = String(req.body?.sessionId || '').trim();
  const chatId = String(req.body?.chatId || '').trim();
  if (!sessionId || !chatId) return res.json({ dnd: false });

  try {
    const numberId = await numberIdForSession(sessionId);
    const phone = await chatPhone(numberId, chatId);
    if (!phone) return res.json({ dnd: false });
    const donor = await findDonor(phone);
    if (!donor) return res.json({ dnd: false });
    const ngoIds = await numberNgoIds(numberId);
    const { rows } = await db._pool.query(
      `SELECT 1 FROM donor_dnd
        WHERE donor_id = $1
          AND released_at IS NULL
          AND ($2::uuid[] = '{}' OR ngo_id = ANY($2::uuid[]))
        LIMIT 1`,
      [donor.id, ngoIds],
    );
    return res.json({ dnd: rows.length > 0, name: donor.name || null });
  } catch {
    return res.json({ dnd: false });
  }
});

export default router;
