import db from '../config/db.js';
import { normalizeRole } from '../middleware/authMiddleware.js';
import { resolveFroIdentity, stationAccessForWorker } from '../routes/openwaAssignmentsRoutes.js';
import { normalizePhoneDigits } from '../bootstrap/ensureWhatsAppChatScopeSchema.js';
import { effectiveStationRows } from './whatsappTeams.js';

// Station-owned WhatsApp chats.
//
// A gateway session is one WhatsApp number. The number is assigned to NGO +
// station pairs; a user reaches it through the stations they hold (permanent, or
// a live temporary grant). Inside that number every chat belongs to exactly one
// station, or to nobody (`station IS NULL` -> the admin-only Leads page).
//
// Everything here is keyed by the NUMBER's id, never by the gateway session id,
// so re-pairing the same phone or replacing the session keeps the assignments and
// the chat ownership intact.

const ADMIN_ROLES = new Set(['master', 'super_admin', 'accounts', 'admin']);
export const ADMIN_ROLE_LIST = [...ADMIN_ROLES];

const pairKey = (ngoId, station) => `${String(ngoId || '')}\u0000${String(station || '').trim()}`;

function gatewayConfig() {
  return {
    baseUrl: String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, ''),
    apiKey: String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || ''),
    timeoutMs: Number(process.env.OPENWA_GATEWAY_TIMEOUT_MS) || 12000,
  };
}

async function gatewayGet(path) {
  const { baseUrl, apiKey, timeoutMs } = gatewayConfig();
  if (!baseUrl) throw new Error('OpenWA gateway is not configured');
  const response = await fetch(`${baseUrl}/api${path}`, {
    headers: {
      Accept: 'application/json',
      ...(apiKey ? { 'X-API-Key': apiKey } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Gateway ${path} answered ${response.status}`);
  return response.json();
}

// ── Identity / scope ────────────────────────────────────────────────────────

/**
 * The caller's station scope.
 *
 * `admin` sees every chat. Otherwise `pairs` is the union of the user's permanent
 * stations and any live temporary grant, exactly as the existing FRO access
 * model computes it. Empty pairs means no number and no chat.
 */
export async function stationScopeForRequest(req) {
  const role = normalizeRole(req.user?.role);
  if (ADMIN_ROLES.has(role)) {
    return { admin: true, pairs: new Set(), workerId: null, agentId: null, role };
  }

  const identity = await resolveFroIdentity(req);
  if (!identity) {
    return { admin: false, pairs: new Set(), workerId: null, agentId: null, role };
  }
  const { permanent, temporary } = await stationAccessForWorker(identity.workerId, identity.agentId);
  const pairs = new Set([...permanent, ...temporary]);
  // Direct member grants are outside the station/team model: FRO single/multiple
  // access, and department members who hold no station. A department grant gets
  // the whole session; an FRO grant is narrowed to their stations when they hold
  // one for that NGO, otherwise it is also a full inbox.
  let directSessions = new Set();
  let fullNumbers = new Set();
  try {
    const { rows } = await db._pool.query(
      `SELECT m.ngo_id, m.department, n.id AS number_id, n.session_id
         FROM whatsapp_number_members m
         JOIN whatsapp_numbers n ON n.id = m.number_id
        WHERE m.worker_id = $1`,
      [identity.workerId],
    );
    for (const row of rows) {
      if (row.session_id) directSessions.add(row.session_id);
      if (!row.number_id) continue;
      const department = String(row.department || '').trim().toUpperCase();
      if (!row.ngo_id || (department && department !== 'FRO')) {
        fullNumbers.add(row.number_id);
        continue;
      }
      const hasStationForNgo = [...pairs].some((key) => key.startsWith(`${row.ngo_id}\u0000`));
      if (!hasStationForNgo) fullNumbers.add(row.number_id);
    }
  } catch {
    // The members table is created on boot; an older deployment keeps station access.
    directSessions = new Set();
    fullNumbers = new Set();
  }
  return {
    admin: false,
    pairs,
    workerId: identity.workerId,
    agentId: identity.agentId,
    role,
    directSessions,
    fullNumbers,
  };
}

export function scopeAllowsPair(scope, ngoId, station) {
  if (!scope || scope.admin) return true;
  return Boolean(station) && scope.pairs.has(pairKey(ngoId, station));
}

// ── Numbers ─────────────────────────────────────────────────────────────────

const numberCache = new Map(); // sessionId -> { value, at }
const NUMBER_CACHE_MS = 15_000;

function cacheNumber(sessionId, value) {
  if (!sessionId) return value;
  numberCache.set(String(sessionId), { value, at: Date.now() });
  if (numberCache.size > 500) {
    const cutoff = Date.now() - NUMBER_CACHE_MS;
    for (const [key, entry] of numberCache) if (entry.at < cutoff) numberCache.delete(key);
  }
  return value;
}

/**
 * The number row for a gateway session, creating/linking it if needed.
 *
 * If the gateway session carries a phone, the registry matches by phone first, so
 * a re-paired or replacement session lands on the SAME number row (and therefore
 * keeps its stations). A session without a phone gets a provisional row keyed by
 * its session id until the QR is scanned.
 */
export async function getNumberForSession(sessionId, options = {}) {
  try {
    return await getNumberForSessionInner(sessionId, options);
  } catch (error) {
    console.error('[whatsappChatScope] number lookup failed:', error?.message || error);
    return null;
  }
}

async function getNumberForSessionInner(sessionId, { refresh = false, sessionInfo = null } = {}) {
  if (!sessionId) return null;
  const key = String(sessionId);
  if (!refresh) {
    const hit = numberCache.get(key);
    if (hit && Date.now() - hit.at < NUMBER_CACHE_MS) return hit.value;
  }

  let info = sessionInfo;
  if (!info) {
    const { data } = await db.from('whatsapp_numbers').select('*').eq('session_id', key).maybeSingle();
    if (data && data.phone && !refresh) return cacheNumber(key, data);
    if (data) {
      // A provisional row (created before the QR scan) has no phone. Ask the
      // gateway so it can be linked to the real number on this read.
      try {
        info = await gatewayGet(`/sessions/${encodeURIComponent(key)}`);
      } catch {
        if (!refresh) return cacheNumber(key, data);
        info = null;
      }
    }
  }

  if (!info) {
    try {
      info = await gatewayGet(`/sessions/${encodeURIComponent(key)}`);
    } catch {
      info = null;
    }
  }

  const row = await ensureNumber({
    sessionId: key,
    phone: info?.phone || null,
    label: info?.name || null,
    status: info?.status || null,
  });
  return cacheNumber(key, row);
}

/**
 * Drop a provisional number row that still owns `sessionId`, so the real
 * phone-matched row can take the session. A provisional row with chats is kept
 * (detached) instead of cascade-deleting the conversations.
 */
async function releaseSessionClash(sessionId, keepId) {
  const { rows } = await db._pool.query(
    'SELECT id FROM whatsapp_numbers WHERE session_id = $1 AND id <> $2',
    [sessionId, keepId],
  );
  for (const row of rows) {
    const { rows: chats } = await db._pool.query(
      'SELECT 1 FROM whatsapp_chats WHERE number_id = $1 LIMIT 1',
      [row.id],
    );
    if (!chats.length) {
      await db._pool.query('DELETE FROM whatsapp_numbers WHERE id = $1', [row.id]);
    } else {
      await db._pool.query(
        'UPDATE whatsapp_numbers SET session_id = NULL, retired_at = now() WHERE id = $1',
        [row.id],
      );
    }
  }
}

/**
 * Move team/station access stored on a session's provisional number onto the real
 * phone-matched number before the provisional row is released. Teams hang off the
 * number, so without this an assignment made before the QR scan would be lost the
 * moment WhatsApp reports the phone.
 */
async function carryNumberAccess(sessionId, keepId) {
  try {
    const { rows } = await db._pool.query(
      'SELECT id FROM whatsapp_numbers WHERE session_id = $1 AND id <> $2',
      [sessionId, keepId],
    );
    for (const row of rows) {
      await db._pool.query(
        `INSERT INTO whatsapp_number_teams (number_id, ngo_id, team, assigned_by)
         SELECT $1, ngo_id, team, assigned_by FROM whatsapp_number_teams WHERE number_id = $2
         ON CONFLICT (number_id, ngo_id, team) DO NOTHING`,
        [keepId, row.id],
      );
      await db._pool.query(
        `INSERT INTO whatsapp_number_stations (number_id, ngo_id, station, assigned_by)
         SELECT $1, ngo_id, station, assigned_by FROM whatsapp_number_stations WHERE number_id = $2
         ON CONFLICT (number_id, ngo_id, station) DO NOTHING`,
        [keepId, row.id],
      );
    }
  } catch (error) {
    if (error?.code !== '42P01' && !/does not exist/i.test(error?.message || '')) {
      console.error('[whatsappChatScope] number access carry failed:', error.message);
    }
  }
}

async function ensureNumber({ sessionId, phone, label, status }) {
  const normalized = normalizePhoneDigits(phone) || null;

  if (normalized) {
    const { rows } = await db._pool.query('SELECT * FROM whatsapp_numbers WHERE phone = $1 LIMIT 1', [normalized]);
    if (rows[0]) {
      // A provisional row created before the QR scan may still hold this session
      // id. Carry its team/station access first, then release it: `session_id` is
      // unique, and if it holds no chats it is safe to drop.
      await carryNumberAccess(sessionId, rows[0].id);
      await releaseSessionClash(sessionId, rows[0].id);
      const previousSession = rows[0].session_id;
      const { rows: saved } = await db._pool.query(
        `UPDATE whatsapp_numbers
            SET session_id = $1,
                label = COALESCE($2, label),
                status = COALESCE($3, status),
                retired_at = NULL,
                updated_at = now()
          WHERE id = $4
        RETURNING *`,
        [sessionId, label, status, rows[0].id],
      );
      // Same phone, new gateway session (re-pair / re-scan): the station setup is
      // a property of the number, so carry it onto the new session silently.
      if (previousSession && previousSession !== sessionId) {
        await carryStationAssignments(previousSession, sessionId, label);
        await mirrorNumberStationsById(rows[0].id, sessionId);
      }
      return saved[0];
    }
  }

  const { rows: bySession } = await db._pool.query('SELECT * FROM whatsapp_numbers WHERE session_id = $1 LIMIT 1', [sessionId]);
  if (bySession[0]) {
    const { rows: saved } = await db._pool.query(
      `UPDATE whatsapp_numbers
          SET phone = COALESCE($1, phone),
              label = COALESCE($2, label),
              status = COALESCE($3, status),
              updated_at = now()
        WHERE id = $4
      RETURNING *`,
      [normalized, label, status, bySession[0].id],
    );
    return saved[0];
  }

  const { rows: inserted } = await db._pool.query(
    `INSERT INTO whatsapp_numbers (phone, session_id, label, status)
     VALUES ($1, $2, $3, $4)
     RETURNING *`,
    [normalized, sessionId, label, status],
  );
  return inserted[0];
}

/**
 * Copy a number's old per-session station rows onto its new session. The number
 * registry is the identity; the legacy table is the admin's editing surface, so
 * both have to agree after a re-pair.
 */
async function carryStationAssignments(fromSessionId, toSessionId, sessionName) {
  await db._pool.query(
    `INSERT INTO whatsapp_session_assignments
       (session_id, session_name, ngo_id, station, assigned_by, created_at, updated_at)
     SELECT $1, COALESCE($2, session_name), ngo_id, station, assigned_by, now(), now()
       FROM whatsapp_session_assignments
      WHERE session_id = $3 AND station IS NOT NULL
     ON CONFLICT (session_id, ngo_id, station) DO NOTHING`,
    [toSessionId, sessionName || null, fromSessionId],
  ).catch((error) => {
    if (error?.code !== '42P01' && !/does not exist/i.test(error?.message || '')) {
      console.error('[whatsappChatScope] station carry failed:', error.message);
    }
  });
}

/** Stations assigned to a number, as `{ ngoId, station }` pairs. */
export async function numberStations(numberId) {
  if (!numberId) return [];
  try {
    // Direct station rows plus the stations of the number's current team members.
    // Teams are resolved on every read, so membership changes need no re-save.
    const rows = await effectiveStationRows({ numberId });
    if (rows.length) return rows.map((row) => ({ ngoId: row.ngo_id, station: row.station }));

    // A boot that has not mirrored yet, or a number created a moment ago: the
    // legacy per-session table is still the source the admin edits. Read it and
    // repair the number copy in place.
    const { rows: numberRows } = await db._pool.query(
      `SELECT session_id FROM whatsapp_numbers WHERE id = $1 LIMIT 1`,
      [numberId],
    );
    const sessionId = numberRows[0]?.session_id;
    if (!sessionId) return [];
    const mirrored = await mirrorNumberStationsById(numberId, sessionId);
    return (mirrored || []).map((row) => ({ ngoId: row.ngo_id, station: row.station }));
  } catch (error) {
    console.error('[whatsappChatScope] number stations read failed:', error?.message || error);
    return [];
  }
}

/**
 * Replace a number's station list with the legacy table's current view of one
 * session. Called from the assignment routes so both sources stay in step.
 */
export async function mirrorNumberStationsById(numberId, sessionId) {
  if (!numberId || !sessionId) return [];
  const { rows } = await db._pool.query(
    `SELECT ngo_id, station
       FROM whatsapp_session_assignments
      WHERE session_id = $1 AND station IS NOT NULL`,
    [sessionId],
  );
  await db._pool.query('DELETE FROM whatsapp_number_stations WHERE number_id = $1', [numberId]);
  if (rows.length) {
    const values = [];
    const params = [];
    rows.forEach((row) => {
      params.push(numberId, row.ngo_id, row.station);
      values.push(`($${params.length - 2}, $${params.length - 1}, $${params.length})`);
    });
    await db._pool.query(
      `INSERT INTO whatsapp_number_stations (number_id, ngo_id, station)
       VALUES ${values.join(', ')}
       ON CONFLICT (number_id, ngo_id, station) DO NOTHING`,
      params,
    );
  }
  return rows;
}

export async function mirroredStationsForSession(sessionId) {
  const number = await getNumberForSession(sessionId, { refresh: true });
  if (!number) return [];
  return mirrorNumberStationsById(number.id, sessionId);
}

/** Gateway sessions the caller may open, or null for an admin (all sessions). */
export async function sessionIdsForScope(scope) {
  if (!scope || scope.admin) return null;
  const ids = new Set(scope.directSessions || []);
  if (scope.pairs.size === 0) return ids;

  try {
    // Direct station grants plus the current members of the number's teams.
    const rows = await effectiveStationRows();
    for (const row of rows) {
      if (scope.pairs.has(pairKey(row.ngo_id, row.station)) && row.session_id) ids.add(row.session_id);
    }
  } catch {
    // The number tables may not exist yet on a fresh deployment; the legacy
    // table below still grants its sessions.
  }

  // Legacy per-session grants are always unioned in, not only when the number
  // table is empty: a deployment mid-migration must not lose a station between
  // the two reads.
  const { rows: legacy } = await db._pool.query(
    `SELECT session_id, ngo_id, station FROM whatsapp_session_assignments WHERE station IS NOT NULL`,
  );
  for (const row of legacy) {
    if (scope.pairs.has(pairKey(row.ngo_id, row.station)) && row.session_id) ids.add(row.session_id);
  }
  return ids;
}

// ── Chat identity ───────────────────────────────────────────────────────────

export function chatIdKind(chatId) {
  const id = String(chatId || '');
  if (id === 'status@broadcast' || id.includes('@broadcast')) return 'status';
  if (id.endsWith('@g.us')) return 'group';
  if (id.endsWith('@lid')) return 'lid';
  if (id.endsWith('@c.us') || id.endsWith('@s.whatsapp.net')) return 'phone';
  if (id.includes('@newsletter')) return 'newsletter';
  return 'other';
}

export function chatPhone(chatId) {
  if (!chatId) return '';
  const id = String(chatId);
  const kind = chatIdKind(id);
  if (kind !== 'phone') return '';
  return normalizePhoneDigits(id.split('@')[0].split(':')[0]);
}

async function lidMapFor(chatIds) {
  const lids = [...new Set(
    (chatIds || [])
      .filter((id) => chatIdKind(id) === 'lid')
      .map((id) => String(id).split('@')[0].split(':')[0])
      .filter(Boolean),
  )];
  if (lids.length === 0) return new Map();
  try {
    const { rows } = await db._pool.query(
      `SELECT lid, phone FROM openwa.lid_mappings WHERE lid = ANY($1::text[])`,
      [lids],
    );
    return new Map(rows.filter((row) => row.phone).map((row) => [String(row.lid), normalizePhoneDigits(row.phone)]));
  } catch {
    return new Map();
  }
}

/**
 * Stable chat key for ownership and archive rows.
 *  - phone chat -> digits (`9198...`)
 *  - group      -> `group:<jid>`
 *  - resolved lid -> digits; unresolved lid -> `lid:<lid>`
 */
export function canonicalChatKey(chatId, lidMap = new Map()) {
  const id = String(chatId || '');
  const kind = chatIdKind(id);
  if (kind === 'phone') return normalizePhoneDigits(id.split('@')[0].split(':')[0]);
  if (kind === 'group') return `group:${id}`;
  if (kind === 'status') return 'status:broadcast';
  if (kind === 'newsletter') return `newsletter:${id}`;
  if (kind === 'lid') {
    const lid = id.split('@')[0].split(':')[0];
    const phone = lidMap.get(lid);
    return phone ? normalizePhoneDigits(phone) : `lid:${lid}`;
  }
  return `raw:${id}`;
}

export async function canonicalChatKeyFor(chatId) {
  const kind = chatIdKind(chatId);
  if (kind !== 'lid') return canonicalChatKey(chatId);
  const map = await lidMapFor([chatId]);
  return canonicalChatKey(chatId, map);
}

export function phoneVariants(...values) {
  const out = new Set();
  for (const value of values.flat()) {
    const digits = String(value ?? '').replace(/[^0-9]/g, '');
    if (!digits) continue;
    out.add(digits);
    if (digits.startsWith('91') && digits.length === 12) out.add(digits.slice(2));
    else if (digits.length === 10) out.add(`91${digits}`);
    else if (digits.length === 11 && digits.startsWith('0')) {
      out.add(digits.slice(1));
      out.add(`91${digits.slice(1)}`);
    }
  }
  return [...out];
}

// ── Donor matching ──────────────────────────────────────────────────────────

/**
 * phone digits -> `{ ngoId, station }` for the donors currently allotted to a
 * worker. fro_assignments.station is the live station; donor_profiles.station is
 * the fallback for an old row that predates it.
 */
async function resolveDonorStations(phones) {
  const variants = phoneVariants([...new Set((phones || []).filter(Boolean))]);
  if (variants.length === 0) return new Map();

  const { rows } = await db._pool.query(
    `SELECT fa.ngo_id,
            COALESCE(NULLIF(fa.station, ''), NULLIF(dp.station, '')) AS station,
            regexp_replace(dp.mobile_number, '\\D', '', 'g') AS mobile,
            regexp_replace(COALESCE(dp.mobile_2, ''), '\\D', '', 'g') AS mobile2
       FROM fro_assignments fa
       JOIN donor_profiles dp ON dp.id = fa.donor_id
      WHERE (fa.status IS NULL OR fa.status <> 'reassigned')
        AND COALESCE(NULLIF(fa.station, ''), NULLIF(dp.station, '')) IS NOT NULL
        AND (
              regexp_replace(dp.mobile_number, '\\D', '', 'g') = ANY($1::text[])
           OR regexp_replace(COALESCE(dp.mobile_2, ''), '\\D', '', 'g') = ANY($1::text[])
        )
      ORDER BY COALESCE(fa.updated_at, fa.assigned_at) DESC NULLS LAST`,
    [variants],
  );

  const byPhone = new Map();
  for (const row of rows) {
    const match = { ngoId: row.ngo_id, station: row.station };
    for (const variant of phoneVariants(row.mobile, row.mobile2)) {
      const list = byPhone.get(variant) || [];
      if (!list.some((item) => item.ngoId === match.ngoId && item.station === match.station)) {
        list.push(match);
      }
      byPhone.set(variant, list);
    }
  }
  return byPhone;
}

/** The station a single chat belongs to, or null when nothing matches. */
export async function resolveChatStation(phone, numberId) {
  if (!phone) return null;
  const numberPairs = await numberStations(numberId);
  if (numberPairs.length === 0) return null;
  const allowed = new Set(numberPairs.map((row) => pairKey(row.ngoId, row.station)));
  const matches = await resolveDonorStations([phone]);
  for (const variant of phoneVariants(phone)) {
    for (const match of matches.get(variant) || []) {
      if (allowed.has(pairKey(match.ngoId, match.station))) return match;
    }
  }
  return null;
}

// ── Chat registry ───────────────────────────────────────────────────────────

const lastSync = new Map(); // sessionId -> timestamp
const SYNC_TTL_MS = 3_000;

/**
 * Upsert the gateway's chat list into the CRM registry and stamp each new chat
 * with the station its donor belongs to.
 *
 * Safe to call on every chat-list read: it is throttled per session unless
 * `force` is set. A manual assignment is never overwritten.
 */
export async function syncSessionChats(sessionId, chats, { force = false, sessionInfo = null } = {}) {
  if (!sessionId || !Array.isArray(chats)) return null;
  const key = String(sessionId);
  const last = lastSync.get(key) || 0;
  if (!force && Date.now() - last < SYNC_TTL_MS) return null;
  lastSync.set(key, Date.now());

  const number = await getNumberForSession(sessionId, { sessionInfo });
  if (!number) return null;

  const lidMap = await lidMapFor(chats.map((chat) => chat?.id).filter(Boolean));
  const stations = await numberStations(number.id);
  const allowed = new Set(stations.map((row) => pairKey(row.ngoId, row.station)));

  const entries = [];
  for (const chat of chats) {
    if (!chat?.id) continue;
    const chatKey = canonicalChatKey(chat.id, lidMap);
    if (!chatKey) continue;
    const phone = chatPhone(chat.id) || (lidMap.get(String(chat.id).split('@')[0].split(':')[0]) || '');
    entries.push({
      chatId: String(chat.id),
      chatKey,
      phone: phone || null,
      name: chat.name || null,
      isGroup: Boolean(chat.isGroup) || chatIdKind(chat.id) === 'group',
      lastMessageAt: Number.isFinite(Number(chat.timestamp)) ? Number(chat.timestamp) : null,
      lastMessage: chat.lastMessage || null,
      lastMessageType: chat.lastMessageType || null,
      unreadCount: Number.isFinite(Number(chat.unreadCount)) ? Number(chat.unreadCount) : 0,
      archived: Boolean(chat.archived),
      pinned: Boolean(chat.pinned),
      muted: Boolean(chat.muted),
    });
  }
  if (entries.length === 0) return number;

  // WhatsApp can return the same contact twice, once as `@c.us` and once as
  // `@lid`. Both canonicalise to the same chat_key, and a single INSERT cannot
  // update one conflict row twice, so keep one entry per key (newest wins).
  const uniqueByKey = new Map();
  for (const entry of entries) {
    const prior = uniqueByKey.get(entry.chatKey);
    if (!prior) {
      uniqueByKey.set(entry.chatKey, entry);
      continue;
    }
    if (Number(entry.lastMessageAt || 0) > Number(prior.lastMessageAt || 0)) {
      uniqueByKey.set(entry.chatKey, {
        ...prior,
        ...entry,
        name: entry.name || prior.name,
        phone: entry.phone || prior.phone,
        chatId: entry.chatId || prior.chatId,
      });
    } else {
      prior.name = prior.name || entry.name;
      prior.phone = prior.phone || entry.phone;
      prior.chatId = prior.chatId || entry.chatId;
    }
  }
  const uniqueEntries = [...uniqueByKey.values()];

  const donorStations = await resolveDonorStations(uniqueEntries.map((entry) => entry.phone));
  for (const entry of uniqueEntries) {
    entry.ngoId = null;
    entry.station = null;
    entry.clearStation = false;
    if (entry.isGroup) continue;
    let sawDonor = false;
    for (const variant of phoneVariants(entry.phone)) {
      const matches = donorStations.get(variant) || [];
      if (matches.length) sawDonor = true;
      for (const match of matches) {
        if (allowed.has(pairKey(match.ngoId, match.station))) {
          entry.ngoId = match.ngoId;
          entry.station = match.station;
          break;
        }
      }
      if (entry.station) break;
    }
    // The donor exists but belongs to a station this number does not serve (it
    // moved to another station, or was removed). Drop the old auto assignment
    // instead of keeping the chat visible to the previous station.
    if (sawDonor && !entry.station) entry.clearStation = true;
  }

  // A 3-second poll must not rewrite every row each time. Read the current rows
  // once and write only what changed; a manual station is compared without its
  // station fields so the donor matcher can never undo it.
  const { rows: existingRows } = await db._pool.query(
    `SELECT chat_key, chat_id, chat_name, last_message_at, unread_count,
            archived, pinned, muted, ngo_id, station, assignment_source
       FROM whatsapp_chats
      WHERE number_id = $1`,
    [number.id],
  );
  const existing = new Map(existingRows.map((row) => [row.chat_key, row]));
  const changed = uniqueEntries.filter((entry) => {
    const old = existing.get(entry.chatKey);
    if (!old) return true;
    if (
      String(old.chat_id || '') !== entry.chatId ||
      String(old.chat_name || '') !== String(entry.name || '') ||
      Number(old.last_message_at || 0) !== Number(entry.lastMessageAt || 0) ||
      Number(old.unread_count || 0) !== entry.unreadCount ||
      Boolean(old.archived) !== entry.archived ||
      Boolean(old.pinned) !== entry.pinned ||
      Boolean(old.muted) !== entry.muted
    ) {
      return true;
    }
    if (old.assignment_source === 'manual') return false;
    return (
      String(old.ngo_id || '') !== String(entry.ngoId || '') ||
      String(old.station || '') !== String(entry.station || '')
    );
  });
  if (changed.length === 0) return number;

  const columns = [
    'number_id', 'chat_key', 'chat_id', 'chat_phone', 'chat_name', 'is_group',
    'ngo_id', 'station', 'last_message_at', 'last_message', 'last_message_type',
    'unread_count', 'archived', 'pinned', 'muted',
  ];
  const params = [];
  const rows = [];
  for (const entry of changed) {
    params.push(
      number.id, entry.chatKey, entry.chatId, entry.phone, entry.name, entry.isGroup,
      entry.ngoId, entry.station,
      entry.lastMessageAt, entry.lastMessage, entry.lastMessageType,
      entry.unreadCount, entry.archived, entry.pinned, entry.muted,
    );
    const base = params.length - columns.length;
    rows.push(`(${columns.map((_, index) => `$${base + index + 1}`).join(', ')})`);
  }

  await db._pool.query(
    `INSERT INTO whatsapp_chats (${columns.join(', ')})
     VALUES ${rows.join(', ')}
     ON CONFLICT (number_id, chat_key) DO UPDATE SET
       chat_id = EXCLUDED.chat_id,
       chat_phone = COALESCE(EXCLUDED.chat_phone, whatsapp_chats.chat_phone),
       chat_name = COALESCE(NULLIF(EXCLUDED.chat_name, ''), whatsapp_chats.chat_name),
       is_group = EXCLUDED.is_group,
       last_message_at = GREATEST(
         COALESCE(whatsapp_chats.last_message_at, 0),
         COALESCE(EXCLUDED.last_message_at, 0)
       ),
       last_message = CASE
         WHEN COALESCE(EXCLUDED.last_message_at, 0) >= COALESCE(whatsapp_chats.last_message_at, 0)
           THEN COALESCE(EXCLUDED.last_message, whatsapp_chats.last_message)
         ELSE whatsapp_chats.last_message END,
       last_message_type = CASE
         WHEN COALESCE(EXCLUDED.last_message_at, 0) >= COALESCE(whatsapp_chats.last_message_at, 0)
           THEN COALESCE(EXCLUDED.last_message_type, whatsapp_chats.last_message_type)
         ELSE whatsapp_chats.last_message_type END,
       unread_count = EXCLUDED.unread_count,
       archived = EXCLUDED.archived,
       pinned = EXCLUDED.pinned,
       muted = EXCLUDED.muted,
       ngo_id = CASE WHEN whatsapp_chats.assignment_source = 'manual'
                     THEN whatsapp_chats.ngo_id
                     ELSE COALESCE(EXCLUDED.ngo_id, whatsapp_chats.ngo_id) END,
       station = CASE WHEN whatsapp_chats.assignment_source = 'manual'
                      THEN whatsapp_chats.station
                      ELSE COALESCE(EXCLUDED.station, whatsapp_chats.station) END,
       updated_at = now()`,
    params,
  ).catch((error) => {
    console.error('[whatsappChatScope] chat upsert failed:', error.message);
  });

  // A donor who moved to a station this number does not serve must not stay in
  // the old station's inbox. Manual assignments are deliberately left alone.
  const clearKeys = uniqueEntries
    .filter((entry) => entry.clearStation)
    .map((entry) => entry.chatKey);
  if (clearKeys.length) {
    await db._pool.query(
      `UPDATE whatsapp_chats
          SET ngo_id = NULL,
              station = NULL,
              updated_at = now()
        WHERE number_id = $1
          AND chat_key = ANY($2::text[])
          AND assignment_source = 'auto'`,
      [number.id, clearKeys],
    ).catch((error) => {
      console.error('[whatsappChatScope] chat unassign failed:', error.message);
    });
  }

  // Remember the alternate id spellings (phone JID / LID) so a later ownership
  // check on either form finds the same registry row.
  const aliases = changed
    .filter((entry) => entry.chatId && entry.chatId !== entry.chatKey)
    .map((entry) => [number.id, entry.chatKey, entry.chatId]);
  if (aliases.length) {
    const aliasParams = [];
    const aliasRows = aliases.map(([numberId, chatKey, chatId]) => {
      aliasParams.push(numberId, chatKey, chatId);
      const base = aliasParams.length - 3;
      return `($${base + 1}, $${base + 2}, $${base + 3})`;
    });
    await db._pool.query(
      `INSERT INTO whatsapp_chat_aliases (number_id, chat_key, chat_id)
       VALUES ${aliasRows.join(', ')}
       ON CONFLICT (number_id, chat_id) DO UPDATE SET chat_key = EXCLUDED.chat_key`,
      aliasParams,
    ).catch(() => undefined);
  }

  return number;
}

/**
 * Read-only view of a number's chats for a dead/disconnected session. The UI
 * receives the same ChatSummary shape it gets from the gateway, so the existing
 * chat page can open the archived thread without a separate screen.
 */
export async function archivedChatList(numberId, scope) {
  if (!numberId) return [];
  const { rows } = await db._pool.query(
    `SELECT chat_key, chat_id, chat_phone, chat_name, is_group, ngo_id, station,
            last_message_at, last_message, last_message_type
       FROM whatsapp_chats
      WHERE number_id = $1
      ORDER BY COALESCE(last_message_at, 0) DESC`,
    [numberId],
  );
  const numberPairs = new Set((await numberStations(numberId)).map((row) => pairKey(row.ngoId, row.station)));
  const canUseNumber = [...numberPairs].some((pair) => scope.pairs.has(pair));
  const visibleRows = (rows || []).filter((row) => {
    if (scope?.admin) return true;
    if (row.is_group) return canUseNumber;
    const pair = pairKey(row.ngo_id, row.station);
    return Boolean(row.station) && scope.pairs.has(pair) && numberPairs.has(pair);
  });
  return visibleRows.map((row) => ({
    id: row.chat_id || row.chat_key,
    name: row.chat_name || row.chat_phone || row.chat_key,
    isGroup: Boolean(row.is_group),
    kind: row.is_group ? 'group' : 'individual',
    unreadCount: 0,
    timestamp: Number(row.last_message_at) || 0,
    lastMessage: row.last_message || '',
    lastMessageType: row.last_message_type || 'text',
    archived: false,
    pinned: false,
    muted: false,
  }));
}

/**
 * Archived thread, shaped like the gateway's message list. `chatId` may be the
 * phone JID, the LID or the canonical key; the alias table maps all three.
 */
export async function archivedMessages(numberId, chatId, { limit = 50, offset = 0 } = {}) {
  if (!numberId || !chatId) return { messages: [], total: 0 };
  const chatKey = await canonicalChatKeyFor(chatId);
  const { rows: aliasRows } = await db._pool.query(
    `SELECT chat_key FROM whatsapp_chat_aliases WHERE number_id = $1 AND chat_id = $2 LIMIT 1`,
    [numberId, String(chatId)],
  ).catch(() => ({ rows: [] }));
  const keys = [...new Set([chatKey, aliasRows[0]?.chat_key, String(chatId)].filter(Boolean))];

  const [{ rows }, { rows: countRows }] = await Promise.all([
    db._pool.query(
      `SELECT wa_message_id, chat_id, chat_name, author, direction, body, message_type,
              status, message_timestamp, metadata, source_created_at, created_at
         FROM whatsapp_messages_archive
        WHERE number_id = $1 AND chat_key = ANY($2::text[])
        ORDER BY COALESCE(message_timestamp, 0) DESC, source_created_at DESC
        LIMIT $3 OFFSET $4`,
      [numberId, keys, Math.min(Math.max(Number(limit) || 50, 1), 500), Math.max(Number(offset) || 0, 0)],
    ),
    db._pool.query(
      `SELECT COUNT(*)::int AS total
         FROM whatsapp_messages_archive
        WHERE number_id = $1 AND chat_key = ANY($2::text[])`,
      [numberId, keys],
    ),
  ]);

  const messages = (rows || []).map((row) => ({
    id: row.wa_message_id,
    waMessageId: row.wa_message_id,
    chatId: row.chat_id || chatId,
    chatName: row.chat_name || null,
    author: row.author || undefined,
    from: row.direction === 'incoming' ? (row.author || row.chat_id || chatId) : '',
    to: row.direction === 'outgoing' ? (row.chat_id || chatId) : '',
    body: row.body || '',
    type: row.message_type || 'text',
    direction: row.direction || 'incoming',
    status: row.status || 'sent',
    timestamp: Number(row.message_timestamp) || undefined,
    createdAt: row.source_created_at || row.created_at,
    metadata: row.metadata || undefined,
  }));
  return { messages, total: countRows[0]?.total || 0 };
}

/** Chat keys a scope may see on one number; null means "all" (admin). */
export async function visibleChatKeys(numberId, scope, lidMap = new Map()) {
  if (!scope || scope.admin) return null;
  if (!scope.pairs.size) return new Set();
  let rows;
  try {
    ({ rows } = await db._pool.query(
      `SELECT chat_key, chat_id, is_group, ngo_id, station
         FROM whatsapp_chats
        WHERE number_id = $1 AND (station IS NOT NULL OR is_group = true)`,
      [numberId],
    ));
  } catch {
    // Fail closed: with no registry there is no safe chat to show.
    return new Set();
  }
  const numberPairs = new Set((await numberStations(numberId)).map((row) => pairKey(row.ngoId, row.station)));
  // The caller must hold at least one station served by this number.
  const canUseNumber = [...numberPairs].some((pair) => scope.pairs.has(pair));
  if (!canUseNumber) return new Set();

  const keys = new Set();
  for (const row of rows) {
    // Groups are shared: every station that can use the number sees them.
    if (row.is_group) {
      keys.add(row.chat_key);
      if (row.chat_id) {
        keys.add(String(row.chat_id));
        keys.add(canonicalChatKey(row.chat_id, lidMap));
      }
      continue;
    }
    const pair = pairKey(row.ngo_id, row.station);
    // The chat must still belong to a station on THIS number: removing a station
    // from the number hides its chats immediately.
    if (!scope.pairs.has(pair) || !numberPairs.has(pair)) continue;
    keys.add(row.chat_key);
    if (row.chat_id) {
      keys.add(String(row.chat_id));
      keys.add(canonicalChatKey(row.chat_id, lidMap));
    }
  }
  return keys;
}

/** Same, but resolves the LID aliases present in a gateway chat list. */
export async function visibleChatKeysForList(numberId, scope, chatIds) {
  if (!scope || scope.admin) return null;
  // A department grant is a full inbox: no station filter on any chat.
  if (scope.fullNumbers?.has(numberId)) return null;
  const lidMap = await lidMapFor(chatIds);
  return visibleChatKeys(numberId, scope, lidMap);
}

/**
 * May this caller read/act on this chat? Admins always may. A chat that is not
 * in the registry yet is matched against the donor book and registered on the
 * spot, so a brand-new conversation is not invisible until the next list poll.
 */
export async function assertChatVisible(req, scope, sessionId, chatId) {
  try {
    return await assertChatVisibleInner(req, scope, sessionId, chatId);
  } catch (error) {
    // A registry failure must not open a chat; refuse and let the caller report it.
    console.error('[whatsappChatScope] chat access check failed:', error?.message || error);
    return false;
  }
}

async function assertChatVisibleInner(req, scope, sessionId, chatId) {
  if (!chatId) return false;
  if (scope?.admin) return true;

  const number = await getNumberForSession(sessionId);
  if (!number) return false;
  // Department members hold the whole number, not one station's chats.
  if (scope.fullNumbers?.has(number.id)) return true;

  // Groups are shared across every station that can use this number. They are
  // never station-owned and never become Leads.
  if (chatIdKind(chatId) === 'group') {
    const pairs = await numberStations(number.id);
    return pairs.some((row) => scope.pairs.has(pairKey(row.ngoId, row.station)));
  }

  const chatKey = await canonicalChatKeyFor(chatId);

  const { rows } = await db._pool.query(
    `SELECT chat_key, chat_phone, ngo_id, station, assignment_source
       FROM whatsapp_chats
      WHERE number_id = $1
        AND (chat_key = $2 OR chat_id = $3)
      LIMIT 1`,
    [number.id, chatKey, String(chatId)],
  );
  let chat = rows[0] || null;
  if (!chat) {
    const alias = await db._pool.query(
      `SELECT c.chat_key, c.chat_phone, c.ngo_id, c.station, c.assignment_source
         FROM whatsapp_chat_aliases a
         JOIN whatsapp_chats c ON c.number_id = a.number_id AND c.chat_key = a.chat_key
        WHERE a.number_id = $1 AND a.chat_id = $2
        LIMIT 1`,
      [number.id, String(chatId)],
    ).catch(() => ({ rows: [] }));
    chat = alias.rows[0] || null;
  }

  if (!chat) {
    // A LID chat has no phone in its id; canonicalChatKeyFor resolves it through
    // lid_mappings. When it resolved, chatKey is the donor's digits, so use it
    // as the phone for the donor-book match.
    const phone = chatPhone(chatId) || (/^\d{10,15}$/.test(chatKey) ? chatKey : '');
    if (!phone) return false;
    const match = await resolveChatStation(phone, number.id);
    if (!match) return false;
    const inserted = await db._pool.query(
      `INSERT INTO whatsapp_chats
         (number_id, chat_key, chat_id, chat_phone, ngo_id, station, assignment_source, assigned_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'auto', now())
       ON CONFLICT (number_id, chat_key) DO UPDATE SET chat_id = EXCLUDED.chat_id
       RETURNING chat_key, ngo_id, station, assignment_source`,
      [number.id, chatKey, String(chatId), phone, match.ngoId, match.station],
    );
    chat = inserted.rows[0] || null;
  } else if (!chat.station) {
    // The chat is already registered but unassigned: the donor matcher did not
    // place it yet (or its LID was unresolved at sync time). Claim it now for
    // the donor's station, exactly as the automatic router would.
    const phone = chatPhone(chatId) || chat.chat_phone || (/^\d{10,15}$/.test(chatKey) ? chatKey : '');
    if (!phone) return false;
    const match = await resolveChatStation(phone, number.id);
    if (!match) return false;
    const claimed = await db._pool.query(
      `UPDATE whatsapp_chats
          SET ngo_id = $1,
              station = $2,
              assignment_source = 'auto',
              assigned_at = now(),
              updated_at = now()
        WHERE number_id = $3 AND chat_key = $4 AND station IS NULL
        RETURNING chat_key, ngo_id, station, assignment_source`,
      [match.ngoId, match.station, number.id, chatKey],
    );
    chat = claimed.rows[0] || null;
  }

  if (!chat || !chat.station) return false;
  if (!scope.pairs.has(pairKey(chat.ngo_id, chat.station))) return false;

  // The station must still be assigned to the number (it can be removed).
  const pairs = await numberStations(number.id);
  return pairs.some((row) => pairKey(row.ngoId, row.station) === pairKey(chat.ngo_id, chat.station));
}

// ── Leads (unassigned chats, admin only) ────────────────────────────────────

/** Fetch every session's chat list from the gateway and register it. */
export async function syncAllGatewayChats({ concurrency = 3 } = {}) {
  const sessions = await gatewayGet('/sessions').catch(() => []);
  const list = Array.isArray(sessions) ? sessions : sessions?.data || [];
  const queue = [...list];
  let registered = 0;
  const failures = [];

  const worker = async () => {
    while (queue.length) {
      const session = queue.shift();
      if (!session?.id) continue;
      try {
        const payload = await gatewayGet(`/sessions/${encodeURIComponent(session.id)}/chats?limit=1000`);
        const chats = Array.isArray(payload) ? payload : payload?.data || [];
        await syncSessionChats(session.id, chats, { force: true, sessionInfo: session });
        registered += chats.length;
      } catch (error) {
        failures.push({ sessionId: session.id, message: error.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return { sessions: list.length, registered, failures };
}

export async function listLeads({ limit = 100, offset = 0, includeIgnored = false, includeAll = false } = {}) {
  const { rows } = await db._pool.query(
    `SELECT c.id,
            c.chat_key,
            c.chat_id,
            c.chat_phone,
            c.chat_name,
            c.is_group,
            c.last_message_at,
            c.last_message,
            c.last_message_type,
            c.ignored_at,
            c.created_at,
            n.id AS number_id,
            n.phone AS number_phone,
            n.label AS number_label,
            n.session_id,
            n.status AS session_status
       FROM whatsapp_chats c
       JOIN whatsapp_numbers n ON n.id = c.number_id
      WHERE c.station IS NULL
        AND c.is_group = false
        ${includeIgnored ? '' : 'AND c.ignored_at IS NULL'}
        ${includeAll ? '' : `AND COALESCE(c.last_message_at, 0) > EXTRACT(EPOCH FROM now() - interval '2 days')::bigint`}
      ORDER BY COALESCE(c.last_message_at, 0) DESC, c.created_at DESC
      LIMIT $1 OFFSET $2`,
    [Math.min(Math.max(Number(limit) || 100, 1), 500), Math.max(Number(offset) || 0, 0)],
  );
  const { rows: countRows } = await db._pool.query(
    `SELECT COUNT(*)::int AS total
       FROM whatsapp_chats
      WHERE station IS NULL
        AND is_group = false
        ${includeIgnored ? '' : 'AND ignored_at IS NULL'}
        ${includeAll ? '' : `AND COALESCE(last_message_at, 0) > EXTRACT(EPOCH FROM now() - interval '2 days')::bigint`}`,
  );
  return { leads: rows, total: countRows[0]?.total || 0 };
}

/** Stations available for a lead's number, for the assign dialog. */
export async function stationsForNumber(numberId) {
  const pairs = await numberStations(numberId);
  if (!pairs.length) return [];
  const ngoIds = [...new Set(pairs.map((row) => row.ngoId).filter(Boolean))];
  let names = new Map();
  if (ngoIds.length) {
    const { data } = await db.from('ngos').select('id, name').in('id', ngoIds);
    names = new Map((data || []).map((ngo) => [ngo.id, ngo.name]));
  }
  return pairs
    .map((row) => ({
      ngo_id: row.ngoId,
      station: row.station,
      ngo_name: names.get(row.ngoId) || null,
    }))
    .sort(
      (a, b) =>
        String(a.ngo_name || '').localeCompare(String(b.ngo_name || '')) ||
        a.station.localeCompare(b.station, undefined, { numeric: true, sensitivity: 'base' }),
    );
}

export async function assignLead({ chatId, ngoId, station, userId }) {
  const { rows: chats } = await db._pool.query(
    `SELECT id, number_id, chat_key, station FROM whatsapp_chats WHERE id = $1 LIMIT 1`,
    [chatId],
  );
  const chat = chats[0];
  if (!chat) {
    const error = new Error('Chat not found');
    error.status = 404;
    throw error;
  }
  if (!ngoId || !station) {
    const error = new Error('ngoId and station are required');
    error.status = 400;
    throw error;
  }
  const pairs = await numberStations(chat.number_id);
  if (!pairs.some((row) => pairKey(row.ngoId, row.station) === pairKey(ngoId, station))) {
    const error = new Error('That station is not assigned to this WhatsApp number');
    error.status = 400;
    throw error;
  }

  const { rows } = await db._pool.query(
    `UPDATE whatsapp_chats
        SET ngo_id = $1,
            station = $2,
            assignment_source = 'manual',
            assigned_by = $3,
            assigned_at = now(),
            ignored_at = NULL,
            updated_at = now()
      WHERE id = $4
    RETURNING *`,
    [ngoId, station, userId || null, chatId],
  );
  return rows[0];
}

export async function ignoreLead({ chatId, ignored = true }) {
  const { rows } = await db._pool.query(
    `UPDATE whatsapp_chats
        SET ignored_at = ${ignored ? 'now()' : 'NULL'},
            updated_at = now()
      WHERE id = $1 AND station IS NULL
    RETURNING *`,
    [chatId],
  );
  if (!rows[0]) {
    const error = new Error('Lead not found');
    error.status = 404;
    throw error;
  }
  return rows[0];
}
