import { Readable } from 'node:stream';
import { Router } from 'express';
import db from '../config/db.js';
import { authenticate } from '../middleware/authMiddleware.js';
import {
  archivedChatList,
  archivedMessages,
  assertChatVisible,
  chatIdKind,
  getNumberForSession,
  sessionIdsForScope,
  stationScopeForRequest,
  syncSessionChats,
  visibleChatKeysForList,
} from '../services/whatsappChatScope.js';

// A session- and chat-scoped gateway proxy for station users. It only forwards the
// chat side of a number they hold — never another session's list, never session
// lifecycle, plugins, logs or API keys.
//
// One number can serve several stations. The old proxy checked only "does this
// user hold the session"; this one also checks "does this CHAT belong to one of
// their stations". A chat with no station (a lead) is invisible to every user
// and appears only on the admin Leads page.
const router = Router();

const GATEWAY_PREFIX = '/api';
const FORWARDED_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'cache-control',
  'etag',
  'last-modified',
];

// Chat-side sections a station user may read/write. Session lifecycle
// (start/stop/logout/pairing), config, proxy, templates, webhooks and plugins are
// deliberately absent.
const ALLOWED_SESSION_SECTIONS = new Set([
  'chats',
  'messages',
  'contacts',
  'status',
  'groups',
  'profile',
  'labels',
]);

function gatewayConfig() {
  return {
    baseUrl: String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, ''),
    apiKey: String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || ''),
  };
}

function gatewayHeaders(req) {
  const { apiKey } = gatewayConfig();
  const headers = { Accept: req.headers.accept || 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (req.headers.range) headers.Range = req.headers.range;
  return headers;
}

async function forwardStream(req, res, targetUrl, body) {
  const response = await fetch(targetUrl, {
    method: req.method,
    headers: gatewayHeaders(req),
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(120_000),
  });
  res.status(response.status);
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers.get(name);
    if (value) res.setHeader(name, value);
  }
  if (!response.body) return res.end();
  Readable.fromWeb(response.body)
    .on('error', () => res.end())
    .pipe(res);
}

async function forwardJson(req, targetUrl, body) {
  const response = await fetch(targetUrl, {
    method: req.method,
    headers: gatewayHeaders(req),
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(Number(process.env.OPENWA_GATEWAY_TIMEOUT_MS) || 10_000),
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
  return { status: response.status, payload, headers: response.headers };
}

function sendJson(res, status, payload) {
  res.status(status).set('Cache-Control', 'no-store').json(payload);
}

function pathChatId(segments) {
  for (const segment of segments) {
    let value = segment;
    try {
      value = decodeURIComponent(segment);
    } catch {
      /* keep raw */
    }
    const kind = chatIdKind(value);
    if (kind !== 'other') return value;
  }
  return null;
}

function requestChatId(req, segments, params) {
  const bodyChat = req.body?.chatId;
  if (bodyChat) return String(bodyChat);
  const queryChat = params.get('chatId');
  if (queryChat) return queryChat;
  return pathChatId(segments);
}

function chatMatches(visible, chatId) {
  if (!visible) return true;
  if (!chatId) return false;
  if (visible.has(String(chatId))) return true;
  const kind = chatIdKind(chatId);
  if (kind === 'phone') {
    const digits = String(chatId).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    return visible.has(digits) || visible.has(`91${digits}`) || visible.has(digits.replace(/^91/, ''));
  }
  return false;
}

router.use(authenticate);

router.all('/gateway/*', async (req, res) => {
  const { baseUrl } = gatewayConfig();
  if (!baseUrl) {
    return res.status(503).json({ message: 'OpenWA gateway is not configured on the backend.' });
  }

  try {
    const scope = await stationScopeForRequest(req);
    if (
      !scope.admin &&
      scope.pairs.size === 0 &&
      !(scope.directSessions?.size) &&
      !(scope.fullNumbers?.size)
    ) {
      return res.status(403).json({ message: 'No WhatsApp session is assigned to you.' });
    }

    // Session allow-list. Admins are unbounded; station users see only the
    // numbers that serve one of their stations (permanent or live temporary).
    const allowedSessions = await sessionIdsForScope(scope);

    const subPath = req.params[0] || '';
    const segments = subPath.split('/').filter(Boolean);
    const first = segments[0] || '';
    const queryIndex = req.originalUrl.indexOf('?');
    const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex);
    const params = new URLSearchParams(query);

    if (allowedSessions && allowedSessions.size === 0) {
      return res.status(403).json({ message: 'No WhatsApp session is assigned to you.' });
    }

    // ── Global search: filter hits to the caller's chats ───────────────────
    if (first === 'search') {
      const requested = params.get('sessionId');
      if (requested) {
        if (allowedSessions && !allowedSessions.has(requested)) {
          return res.status(403).json({ message: 'Forbidden' });
        }
      }

      // A station user may hold several numbers, and the gateway search takes one
      // session at a time. Search each allowed number and merge, rather than
      // refusing a search the page offers by default.
      if (!requested && allowedSessions && allowedSessions.size > 1) {
        const limit = Math.min(Math.max(parseInt(params.get('limit') || '20', 10) || 20, 1), 100);
        const offset = Math.max(parseInt(params.get('offset') || '0', 10) || 0, 0);
        const perSession = Math.min(100, limit + offset);
        const lists = await Promise.all([...allowedSessions].map(async (sid) => {
          const scoped = new URLSearchParams(params);
          scoped.set('sessionId', sid);
          scoped.set('limit', String(perSession));
          scoped.set('offset', '0');
          const { payload } = await forwardJson(
            req,
            `${baseUrl}${GATEWAY_PREFIX}/${subPath}?${scoped.toString()}`,
          );
          if (!Array.isArray(payload?.hits)) return [];
          const number = await getNumberForSession(sid);
          if (!number) return [];
          const visible = await visibleChatKeysForList(number.id, scope, payload.hits.map((hit) => hit.chatId));
          return payload.hits.filter((hit) => chatMatches(visible, hit.chatId));
        }));
        const all = lists.flat().sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0));
        return sendJson(res, 200, {
          provider: 'crm-merged',
          hits: all.slice(offset, offset + limit),
          total: all.length,
        });
      }

      if (!requested && allowedSessions && allowedSessions.size === 1) {
        params.set('sessionId', [...allowedSessions][0]);
      } else if (!requested && allowedSessions) {
        return res.status(403).json({ message: 'sessionId is required' });
      }
      const suffix = params.toString() ? `?${params.toString()}` : '';
      const { status, payload } = await forwardJson(req, `${baseUrl}${GATEWAY_PREFIX}/${subPath}${suffix}`);
      if (!payload || !Array.isArray(payload.hits)) return sendJson(res, status, payload);
      const targetSession = params.get('sessionId');
      const number = targetSession ? await getNumberForSession(targetSession) : null;
      if (!number) return sendJson(res, status, { ...payload, hits: [], total: 0 });
      const visible = await visibleChatKeysForList(number.id, scope, payload.hits.map((hit) => hit.chatId));
      const hits = payload.hits.filter((hit) => chatMatches(visible, hit.chatId));
      return sendJson(res, status, { ...payload, hits, total: hits.length });
    }

    // Session list: only the sessions this user is assigned to.
    if (first === 'sessions' && segments.length === 1) {
      if (req.method !== 'GET') return res.status(403).json({ message: 'Forbidden' });
      const { status, payload } = await forwardJson(req, `${baseUrl}${GATEWAY_PREFIX}/sessions${query}`);
      if (!Array.isArray(payload)) return sendJson(res, status, { message: 'Unexpected gateway response' });
      const filtered = allowedSessions ? payload.filter((session) => allowedSessions.has(session.id)) : payload;

      // A deleted/blocked session is no longer in the gateway list, but its
      // archived chats are still readable. Add it back as disconnected so the
      // page can open the read-only history.
      if (allowedSessions) {
        const present = new Set(filtered.map((session) => session.id));
        const missing = [...allowedSessions].filter((id) => !present.has(id));
        if (missing.length) {
          try {
            const { rows } = await db._pool.query(
              `SELECT session_id, phone, label, status, updated_at
                 FROM whatsapp_numbers
                WHERE session_id = ANY($1::text[])`,
              [missing],
            );
            for (const row of rows) {
              filtered.push({
                id: row.session_id,
                name: row.label || row.phone || 'Archived number',
                status: 'disconnected',
                phone: row.phone || null,
                pushName: null,
                engineLoaded: false,
                archived: true,
                createdAt: row.updated_at,
                updatedAt: row.updated_at,
              });
            }
          } catch {
            /* registry unavailable: keep the gateway list as it is */
          }
        }
      }
      return sendJson(res, status, filtered);
    }

    if (first !== 'sessions' || !segments[1]) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    const sessionId = decodeURIComponent(segments[1]);
    if (allowedSessions && !allowedSessions.has(sessionId)) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    const rest = segments.slice(2);
    if (rest.length === 0) {
      if (req.method !== 'GET') return res.status(403).json({ message: 'Forbidden' });
    } else if (!ALLOWED_SESSION_SECTIONS.has(rest[0])) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    const targetFor = (extraQuery = params) => {
      const suffix = extraQuery.toString() ? `?${extraQuery.toString()}` : '';
      return `${baseUrl}${GATEWAY_PREFIX}/${subPath}${suffix}`;
    };

    // One session's details. A deleted session answers from the number registry
    // so an archived number still has a name/phone for its read-only page.
    if (rest.length === 0 && req.method === 'GET') {
      const { status, payload } = await forwardJson(req, targetFor(params));
      if (status < 400 && payload) return sendJson(res, status, payload);
      try {
        const { rows } = await db._pool.query(
          `SELECT session_id, phone, label, status, updated_at
             FROM whatsapp_numbers WHERE session_id = $1 LIMIT 1`,
          [sessionId],
        );
        if (rows[0]) {
          return sendJson(res, 200, {
            id: rows[0].session_id,
            name: rows[0].label || rows[0].phone || 'Archived number',
            status: 'disconnected',
            phone: rows[0].phone || null,
            pushName: null,
            engineLoaded: false,
            archived: true,
            createdAt: rows[0].updated_at,
            updatedAt: rows[0].updated_at,
          });
        }
      } catch {
        /* fall through to the gateway answer */
      }
      return sendJson(res, status, payload);
    }

    // ── Chat list: filter to chats owned by the caller's stations ──────────
    if (rest[0] === 'chats' && rest.length === 1 && req.method === 'GET') {
      const { status, payload } = await forwardJson(req, targetFor(params));
      const number = await getNumberForSession(sessionId);
      if (!Array.isArray(payload)) {
        // The session is gone (blocked number, deleted session). Its chat list
        // and archive still exist in the CRM, so show that instead of an error.
        if (number) return sendJson(res, 200, await archivedChatList(number.id, scope));
        return sendJson(res, status, payload);
      }
      if (!number) return sendJson(res, status, []);
      await syncSessionChats(sessionId, payload).catch(() => null);
      const visible = await visibleChatKeysForList(number.id, scope, payload.map((chat) => chat?.id));
      if (!visible) return sendJson(res, status, payload);
      const filtered = payload.filter((chat) => chatMatches(visible, chat?.id));
      return sendJson(res, status, filtered);
    }

    // ── Contacts: only contacts whose chats the caller may see ─────────────
    if (rest[0] === 'contacts' && rest.length === 1 && req.method === 'GET') {
      const { status, payload } = await forwardJson(req, targetFor(params));
      if (!Array.isArray(payload)) return sendJson(res, status, payload);
      const number = await getNumberForSession(sessionId);
      if (!number) return sendJson(res, status, []);
      const visible = await visibleChatKeysForList(number.id, scope, payload.map((contact) => contact?.id));
      if (!visible) return sendJson(res, status, payload);
      const filtered = payload.filter((contact) => {
        if (chatMatches(visible, contact?.id)) return true;
        const digits = String(contact?.number || '').replace(/[^0-9]/g, '');
        if (!digits) return false;
        return visible.has(digits)
          || visible.has(`91${digits}`)
          || (digits.startsWith('91') && visible.has(digits.slice(2)));
      });
      return sendJson(res, status, filtered);
    }

    // A single contact route names a contact id; treat it as the chat it belongs
    // to so another station's contact cannot be read.
    if (rest[0] === 'contacts' && rest[1] && !['profile-pictures', 'blocked', 'check'].includes(rest[1])) {
      if (rest[2] === 'lid') {
        // A number -> lid lookup is not a conversation read.
      } else {
        const contactChat = pathChatId(rest) || decodeURIComponent(rest[1]);
        if (contactChat) {
          const allowed = await assertChatVisible(req, scope, sessionId, contactChat);
          if (!allowed) return res.status(403).json({ message: 'This contact belongs to another station' });
        }
      }
    }
    // The blocked-contact list is account-wide; a station user gets none.
    if (rest[0] === 'contacts' && rest[1] === 'blocked') {
      return sendJson(res, 200, []);
    }

    // ── Status / stories: shared across every station, so station users get
    //    none rather than a list of other stations' contacts.
    if (rest[0] === 'status') {
      if (req.method === 'GET' && rest.length === 1) return sendJson(res, 200, []);
      return res.status(403).json({ message: 'Forbidden' });
    }

    // ── Groups are chats too: a group must have been assigned to a station.
    if (rest[0] === 'groups') {
      if (req.method === 'GET' && rest.length === 1) {
        const { status, payload } = await forwardJson(req, targetFor(params));
        if (!Array.isArray(payload)) return sendJson(res, status, payload);
        const number = await getNumberForSession(sessionId);
        if (!number) return sendJson(res, status, []);
        const visible = await visibleChatKeysForList(number.id, scope, payload.map((group) => group?.id));
        return sendJson(res, status, visible ? payload.filter((group) => chatMatches(visible, group?.id)) : payload);
      }
      const groupChat = pathChatId(rest);
      if (groupChat) {
        const allowed = await assertChatVisible(req, scope, sessionId, groupChat);
        if (!allowed) return res.status(403).json({ message: 'This group belongs to another station' });
      } else if (req.method !== 'GET') {
        return res.status(403).json({ message: 'Forbidden' });
      }
    }

    // ── Message history: a caller without a specific chat would read every
    //    station's thread, so require the chat and check ownership.
    if (rest[0] === 'messages') {
      const chatId = requestChatId(req, rest, params);
      // A multipart upload hides its fields from express.json, so it cannot be
      // checked here. The chat must then be named in the query string.
      if (
        req.method !== 'GET' &&
        String(req.headers['content-type'] || '').includes('multipart/form-data') &&
        !chatId
      ) {
        return res.status(403).json({ message: 'chatId is required for uploads' });
      }
      if (req.method === 'GET' && !chatId) {
        return res.status(403).json({ message: 'chatId is required' });
      }
      if (chatId) {
        const allowed = await assertChatVisible(req, scope, sessionId, chatId);
        if (!allowed) return res.status(403).json({ message: 'This chat belongs to another station' });
      }

      // Read one thread from the archive when the live session cannot answer.
      if (req.method === 'GET' && rest.length === 1 && chatId) {
        const { status, payload } = await forwardJson(req, targetFor(params));
        if (payload && Array.isArray(payload.messages)) return sendJson(res, status, payload);
        const number = await getNumberForSession(sessionId);
        if (!number) return sendJson(res, status, payload);
        const limit = Math.min(Math.max(parseInt(params.get('limit') || '50', 10) || 50, 1), 500);
        const offset = Math.max(parseInt(params.get('offset') || '0', 10) || 0, 0);
        const archived = await archivedMessages(number.id, chatId, { limit, offset });
        return sendJson(res, 200, archived);
      }
      // A bulk send can carry many chats; verify each one.
      if (rest[1] === 'send-bulk' && Array.isArray(req.body?.messages)) {
        for (const message of req.body.messages) {
          if (!message?.chatId) continue;
          const allowed = await assertChatVisible(req, scope, sessionId, message.chatId);
          if (!allowed) return res.status(403).json({ message: 'This chat belongs to another station' });
        }
      }
    }

    // ── Chat actions (read/unread/archive/pin/mute/delete/typing) ──────────
    if (rest[0] === 'chats') {
      const chatId = requestChatId(req, rest, params);
      if (!chatId) return res.status(403).json({ message: 'chatId is required' });
      const allowed = await assertChatVisible(req, scope, sessionId, chatId);
      if (!allowed) return res.status(403).json({ message: 'This chat belongs to another station' });
    }

    // Forward the body exactly as before: express.json has parsed JSON, anything
    // else (multipart media) is still on the request stream.
    let body;
    let streaming = false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.body !== undefined) {
        body = JSON.stringify(req.body);
      } else if (req.readable && !req.readableEnded) {
        body = req;
        streaming = true;
      }
    }

    const target = targetFor();
    if (streaming) return forwardStream(req, res, target, req);
    return forwardStream(req, res, target, body);
  } catch (error) {
    if (res.headersSent) return res.end();
    return res.status(502).json({ message: `Cannot reach OpenWA gateway: ${error.message}` });
  }
});

export default router;
