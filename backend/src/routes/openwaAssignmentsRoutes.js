import { Router } from 'express';
import db from '../config/db.js';
import { authenticate, authenticateRole, normalizeRole } from '../middleware/authMiddleware.js';
import { getActiveGrantPairs } from '../services/temporaryAccessService.js';
import { rankLeadSessions, whatsappDigits } from '../lib/leadSessionRouting.js';
import { assignmentBelongsToWorker } from '../lib/stationAccess.js';
import {
  configuredTeams,
  effectiveStationRows,
  groupAssignmentRows,
  normalizeTeam,
  replaceNumberTeams,
  teamDirectory,
  teamsBySession,
} from '../services/whatsappTeams.js';
import { syncBsctPromptForAssignment } from '../services/openwaAiPromptSync.js';

const router = Router();

// The staff roles that manage the WhatsApp connections (the same set the Accounts
// panel uses for the OpenWA pages).
const ADMIN_ROLES = ['master', 'super_admin', 'accounts', 'admin'];
const requireAdmin = authenticateRole(...ADMIN_ROLES);

// Newly assigned BSCT numbers inherit the BSCT wide prompt (see
// services/openwaAiPromptSync.js). Keep the API response free of the gateway
// round-trip; log a skipped sync instead of failing the assignment.
function queueBsctPromptSync(sessionId, ngoId) {
  void syncBsctPromptForAssignment({ sessionId, ngoId })
    .then((result) => {
      if (result && result.ok === false) {
        console.warn('BSCT AI prompt sync skipped:', result.reason || 'unknown');
      }
    })
    .catch((error) => {
      console.warn('BSCT AI prompt sync failed:', error?.message || error);
    });
}

function gatewayConfig() {
  return {
    baseUrl: String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, ''),
    apiKey: String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || ''),
  };
}

// The old per-session table stays the admin's editing surface; the number copy is
// what chat visibility reads. Dynamic import avoids a module cycle with the chat
// scope service (which reads this module's identity helpers).
async function mirrorNumberStations(sessionId) {
  try {
    const { mirroredStationsForSession } = await import('../services/whatsappChatScope.js');
    await mirroredStationsForSession(sessionId);
  } catch (error) {
    console.error('whatsapp number station mirror failed:', error?.message || error);
  }
}

async function numberForSession(sessionId, options) {
  const { getNumberForSession } = await import('../services/whatsappChatScope.js');
  return getNumberForSession(sessionId, options);
}

/** One session's assignments in the grouped shape, with NGO names. */
async function sessionAssignmentRows(sessionId) {
  const [{ data }, teamMap] = await Promise.all([
    db.from('whatsapp_session_assignments').select('*').eq('session_id', sessionId),
    teamsBySession([sessionId]),
  ]);
  const teamRows = [];
  for (const [key, teams] of teamMap) {
    const [sid, ngoId] = key.split('\u0000');
    for (const team of teams) teamRows.push({ session_id: sid, ngo_id: ngoId, team });
  }
  const grouped = groupAssignmentRows(data || [], teamRows);
  const ngos = await ngoNameMap(grouped.map((row) => row.ngo_id));
  return grouped.map((row) => ({
    ...row,
    ngo_name: ngos.get(row.ngo_id)?.name || null,
  }));
}

// The gateway's session list, keyed by id. Used only for the phone number/status shown in the
// number picker; a failure just leaves those blank and never changes which numbers are offered.
async function fetchGatewaySessions({ baseUrl, apiKey }) {
  if (!baseUrl) return new Map();
  try {
    const response = await fetch(`${baseUrl}/api/sessions`, {
      headers: {
        Accept: 'application/json',
        ...(apiKey ? { 'X-API-Key': apiKey } : {}),
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!response.ok) return new Map();
    const payload = await response.json().catch(() => null);
    const list = Array.isArray(payload) ? payload : payload?.data ?? [];
    return new Map(
      (Array.isArray(list) ? list : [])
        .filter((session) => session?.id)
        .map((session) => [session.id, session]),
    );
  } catch {
    return new Map();
  }
}

// One number's stored history with this donor. A read failure is reported as such (and ranked
// as unknown), never as "no messages": that distinction is what keeps a gateway hiccup from
// hiding a working number.
async function fetchChatHistory(sessionId, digits, { baseUrl, apiKey }) {
  if (!baseUrl) return { sessionId, messages: [], lookupFailed: true };
  const chatId = `${digits}@c.us`;
  const query = new URLSearchParams({ chatId, limit: '40', inlineMedia: 'false' });
  try {
    const response = await fetch(
      `${baseUrl}/api/sessions/${encodeURIComponent(sessionId)}/messages?${query.toString()}`,
      {
        headers: {
          Accept: 'application/json',
          ...(apiKey ? { 'X-API-Key': apiKey } : {}),
        },
        // A click waits on this; keep it short. A read that times out is ranked as unknown.
        signal: AbortSignal.timeout(3500),
      },
    );
    if (!response.ok) return { sessionId, messages: [], lookupFailed: true };
    const payload = await response.json().catch(() => null);
    const messages = Array.isArray(payload?.messages)
      ? payload.messages
      : Array.isArray(payload)
        ? payload
        : [];
    return { sessionId, messages };
  } catch {
    return { sessionId, messages: [], lookupFailed: true };
  }
}

// `fro_station_assignments.station` is the source of truth for station names and
// which FRO runs each station. A row may name the FRO directly (fro_worker_id) or
// through a CRM agent login (crm_agent_id -> crm_agents.worker_id), so both are
// resolved to the worker behind them.
async function loadStationDirectory() {
  const { data: stationRows } = await db
    .from('fro_station_assignments')
    .select('ngo_id, station, fro_worker_id, crm_agent_id');

  const rows = Array.isArray(stationRows) ? stationRows : [];

  const directWorkerIds = new Set();
  const agentIds = new Set();
  for (const row of rows) {
    if (row.fro_worker_id) directWorkerIds.add(row.fro_worker_id);
    if (row.crm_agent_id) agentIds.add(row.crm_agent_id);
  }

  const agents = agentIds.size
    ? (await db.from('crm_agents').select('id, worker_id, login_id, label').in('id', [...agentIds])).data || []
    : [];
  for (const agent of agents) {
    if (agent.worker_id) directWorkerIds.add(agent.worker_id);
  }

  const workers = directWorkerIds.size
    ? (await db.from('workers').select('id, name, login_id').in('id', [...directWorkerIds])).data || []
    : [];

  const workerById = new Map(workers.map((worker) => [worker.id, worker]));
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));

  const directory = new Map();
  for (const row of rows) {
    if (!row.station) continue;
    const agent = row.crm_agent_id ? agentById.get(row.crm_agent_id) : null;
    const workerId = row.fro_worker_id || agent?.worker_id || null;
    const worker = workerId ? workerById.get(workerId) : null;
    const key = `${row.ngo_id}\u0000${row.station}`;
    const entry = {
      ngo_id: row.ngo_id,
      station: row.station,
      worker_id: workerId,
      worker_name: worker?.name || agent?.label || null,
      login_id: worker?.login_id || agent?.login_id || null,
    };
    const existing = directory.get(key);
    if (!existing || (!existing.worker_name && entry.worker_name)) directory.set(key, entry);
  }

  return {
    stations: [...directory.values()].sort((a, b) =>
      a.station.localeCompare(b.station, undefined, { numeric: true, sensitivity: 'base' }),
    ),
    rows,
  };
}

async function ngoNameMap(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (unique.length === 0) return new Map();
  const { data } = await db.from('ngos').select('id, name, code').in('id', unique);
  return new Map((data || []).map((ngo) => [ngo.id, ngo]));
}

// Resolve the worker (and agent login) behind an authenticated FRO token.
async function resolveFroIdentity(req) {
  const agentId = req.user?.agent_user_id || null;

  if (agentId) {
    const { data: agent } = await db
      .from('crm_agents')
      .select('id, worker_id, is_active')
      .eq('id', agentId)
      .maybeSingle();
    if (!agent || agent.is_active === false || !agent.worker_id) return null;
    return { workerId: agent.worker_id, agentId };
  }

  if (!req.user?.id) return null;
  // FRO and every other department worker log in with the workers.id; direct
  // member grants are keyed by that id. Admins fall through here too and simply
  // have no direct grant unless one was saved for them.
  return { workerId: req.user.id, agentId: agentId || null };
}

export { resolveFroIdentity };

const stationKey = (ngoId, station) => `${ngoId}\u0000${station}`;

// The (ngo_id, station) pairs this worker may open in WhatsApp. `permanent` comes from
// fro_station_assignments (directly or through an agent login); `temporary` comes from a
// live temporary_data_assignments grant. A temp grant only ADDS access: the permanent
// owner keeps their tab, and the temporary FRO gets it too until the grant expires or is
// revoked. Callers union the two sets.
export async function stationAccessForWorker(workerId, agentId) {
  const { data: agents } = await db.from('crm_agents').select('id').eq('worker_id', workerId);
  const agentIds = new Set((agents || []).map((agent) => agent.id));
  if (agentId) agentIds.add(agentId);

  const { data: stationRows } = await db
    .from('fro_station_assignments')
    .select('ngo_id, station, fro_worker_id, crm_agent_id');

  const permanent = new Set();
  for (const row of stationRows || []) {
    if (!row.station) continue;
    // The direct worker is authoritative; the agent is only the fallback for a row that
    // names no worker. A stale agent of record used to grant a second station's WhatsApp.
    if (assignmentBelongsToWorker(row, workerId, agentIds)) {
      permanent.add(stationKey(row.ngo_id, row.station));
    }
  }

  // getActiveGrantPairs already re-checks the live window and fails closed, so an
  // expired/revoked grant stops granting the station's WhatsApp on the next read.
  // Any live grant (whatever its donor scope) opens that station's WhatsApp: the
  // inbox is a station-level resource, not a per-donor slice.
  const temporary = new Set();
  for (const grant of await getActiveGrantPairs(workerId)) {
    if (grant.station) temporary.add(stationKey(grant.ngo_id, grant.station));
  }

  return { permanent, temporary };
}

// GET /meta — NGOs, station directory and the team roster for the assign dialog.
router.get('/meta', requireAdmin, async (req, res) => {
  try {
    const [{ data: ngos }, { stations }, teams, { data: workers }, { rows: deptRows }] = await Promise.all([
      db.from('ngos').select('id, name, code, is_active').eq('is_active', true).order('name'),
      loadStationDirectory(),
      teamDirectory(),
      db
        .from('workers')
        .select('id, name, login_id, department, team, ngo_id, is_active')
        .eq('is_active', true)
        .order('name'),
      db._pool.query(
        `SELECT DISTINCT department FROM workers
          WHERE COALESCE(is_active, true) AND department IS NOT NULL AND BTRIM(department) <> ''
          ORDER BY department`,
      ),
    ]);
    return res.json({
      ngos: ngos || [],
      stations,
      teams,
      workers: workers || [],
      departments: deptRows.map((row) => row.department),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not load assignment data' });
  }
});

// GET /notes — free-text notes for every session, keyed by session id.
//
// Declared before the /:sessionId routes so a note route can never be read as a session id.
router.get('/notes', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await db
      .from('whatsapp_session_notes')
      .select('session_id, notes, updated_by, updated_at');
    if (error) throw error;
    const notes = {};
    for (const row of data || []) {
      notes[row.session_id] = {
        notes: row.notes || '',
        updated_by: row.updated_by || null,
        updated_at: row.updated_at || null,
      };
    }
    return res.json({ notes });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not load session notes' });
  }
});

// PUT /notes/:sessionId — save one session's note. An empty note clears it, and clearing removes
// the row so "no note" stays distinguishable from "an empty note".
router.put('/notes/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const sessionName = String(req.body?.sessionName || '').trim() || null;
  const notes = String(req.body?.notes ?? '');

  if (!sessionId) return res.status(400).json({ message: 'sessionId is required' });
  if (notes.length > 4000) return res.status(400).json({ message: 'A note may not exceed 4000 characters' });

  try {
    if (notes.trim() === '') {
      await db.from('whatsapp_session_notes').delete().eq('session_id', sessionId);
      return res.json({ sessionId, notes: { notes: '' } });
    }

    await db.from('whatsapp_session_notes').upsert(
      {
        session_id: sessionId,
        session_name: sessionName,
        notes,
        updated_by: req.user?.id || null,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'session_id' },
    );

    return res.json({ sessionId, notes: { notes } });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not save the session note' });
  }
});

// GET / — every session assignment, grouped to one row per (session, NGO) with its
// teams and any legacy station rows. The Accounts session list reads this shape.
router.get('/', requireAdmin, async (req, res) => {
  try {
    const [{ data }, { stations }] = await Promise.all([
      db.from('whatsapp_session_assignments').select('*'),
      loadStationDirectory(),
    ]);

    let teamRows = [];
    try {
      const { rows } = await db._pool.query(
        `SELECT n.session_id, n.label AS session_name, t.ngo_id, t.team
           FROM whatsapp_number_teams t
           JOIN whatsapp_numbers n ON n.id = t.number_id
          WHERE n.session_id IS NOT NULL`,
      );
      teamRows = rows;
    } catch {
      // Table not created yet on an old deployment: legacy rows still answer.
      teamRows = [];
    }

    const grouped = groupAssignmentRows(data || [], teamRows);

    // Direct department grants (HR, Accounts, …) are not teams. Surface them so
    // the Sessions list can show "HR" instead of a stale NGO/team.
    try {
      const { rows: memberRows } = await db._pool.query(
        `SELECT n.session_id, m.ngo_id, m.department, w.name, w.login_id
           FROM whatsapp_number_members m
           JOIN whatsapp_numbers n ON n.id = m.number_id
           LEFT JOIN workers w ON w.id = m.worker_id
          WHERE n.session_id IS NOT NULL
            AND (m.ngo_id IS NULL OR UPPER(BTRIM(COALESCE(m.department, ''))) <> 'FRO')
          ORDER BY m.created_at ASC`,
      );
      const bySession = new Map(grouped.map((row) => [row.session_id, row]));
      for (const member of memberRows) {
        let row = bySession.get(member.session_id);
        if (!row) {
          row = {
            session_id: member.session_id,
            session_name: null,
            ngo_id: member.ngo_id || null,
            teams: [],
            stations: [],
            departments: [],
            members: [],
          };
          grouped.push(row);
          bySession.set(member.session_id, row);
        }
        if (!row.ngo_id && member.ngo_id) row.ngo_id = member.ngo_id;
        row.departments = row.departments || [];
        row.members = row.members || [];
        if (member.department && !row.departments.includes(member.department)) {
          row.departments.push(member.department);
        }
        row.members.push({
          name: member.name || null,
          loginId: member.login_id || null,
          department: member.department || null,
        });
      }
    } catch {
      // The member table is created on boot; old deployments keep team rows.
    }

    const ngos = await ngoNameMap(grouped.map((row) => row.ngo_id));
    const stationOwner = new Map(
      stations.map((row) => [stationKey(row.ngo_id, row.station), row]),
    );
    return res.json({
      assignments: grouped.map((row) => {
        const owner = row.stations.length
          ? stationOwner.get(stationKey(row.ngo_id, row.stations[0]))
          : null;
        return {
          ...row,
          ngo_name: ngos.get(row.ngo_id)?.name || null,
          fro_worker_id: owner?.worker_id || null,
          fro_name: owner?.worker_name || null,
          fro_login_id: owner?.login_id || null,
        };
      }),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not load assignments' });
  }
});

// POST / — create or replace a session's NGO assignment (team list, or one legacy station).
router.post('/', requireAdmin, async (req, res) => {
  const sessionId = String(req.body?.sessionId || '').trim();
  const sessionName = String(req.body?.sessionName || '').trim() || null;
  const ngoId = String(req.body?.ngoId || '').trim();
  const station = String(req.body?.station || '').trim() || null;
  const hasTeams = Array.isArray(req.body?.teams);

  if (!sessionId) return res.status(400).json({ message: 'sessionId is required' });
  if (!ngoId) return res.status(400).json({ message: 'ngoId is required' });

  try {
    const { data: ngo } = await db.from('ngos').select('id, name').eq('id', ngoId).maybeSingle();
    if (!ngo) return res.status(400).json({ message: 'Unknown NGO' });

    if (hasTeams) {
      const roster = new Set(await configuredTeams());
      const teams = [...new Set(req.body.teams.map(normalizeTeam).filter(Boolean))];
      const invalid = teams.find((team) => !roster.has(team));
      if (invalid) {
        return res.status(400).json({ message: `${invalid} is not a configured team` });
      }
      // refresh: a session that was just paired gets a new number row; the cached
      // lookup may still point at the provisional one.
      const number = await numberForSession(sessionId, { refresh: true });
      if (!number?.id) return res.status(409).json({ message: 'This session has no number yet' });
      await replaceNumberTeams(number.id, ngoId, teams, req.user?.id || null);
      // Teams own this NGO's access; legacy station rows would be a second, stale grant.
      await db.from('whatsapp_session_assignments').delete().eq('session_id', sessionId).eq('ngo_id', ngoId);
      // Drop only THIS NGO's direct stations. A full mirror would also wipe the rows of
      // other NGOs that were not part of this save.
      await db._pool.query(
        'DELETE FROM whatsapp_number_stations WHERE number_id = $1 AND ngo_id = $2',
        [number.id, ngoId],
      );
      return res.json({ assignments: await sessionAssignmentRows(sessionId) });
    }

    if (station) {
      const { stations } = await loadStationDirectory();
      const valid = stations.some((row) => row.ngo_id === ngoId && row.station === station);
      if (!valid) {
        return res.status(400).json({ message: `Station ${station} is not assigned in NGO ${ngo.name}` });
      }
    }

    const payload = {
      session_id: sessionId,
      session_name: sessionName,
      ngo_id: ngoId,
      station,
      assigned_by: req.user?.id || null,
      updated_at: new Date().toISOString(),
    };

    // A session may hold several stations (and a null-station row before one is chosen),
    // so match the exact row rather than assuming one per session.
    const { data: rows } = await db
      .from('whatsapp_session_assignments')
      .select('*')
      .eq('session_id', sessionId);
    const existing = (rows || []).find((row) =>
      row.ngo_id === ngoId && (station ? row.station === station : !row.station),
    );

    if (existing?.id) {
      await db.from('whatsapp_session_assignments').update(payload).eq('id', existing.id);
    } else {
      await db.from('whatsapp_session_assignments').insert(payload);
    }
    await mirrorNumberStations(sessionId);
    queueBsctPromptSync(sessionId, ngoId);

    return res.json({ assignments: await sessionAssignmentRows(sessionId) });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not save the assignment' });
  }
});

// POST /:sessionId/clone-from/:oldSessionId — copy another number's station setup
// onto this session. This is the "blocked, scan a new number" path: the new
// session inherits every NGO/station the old one served, so nobody is reassigned.
router.post('/:sessionId/clone-from/:oldSessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const oldSessionId = String(req.params.oldSessionId || '').trim();
  const sessionName = String(req.body?.sessionName || '').trim() || null;

  if (!sessionId || !oldSessionId || sessionId === oldSessionId) {
    return res.status(400).json({ message: 'A different old and new session are required' });
  }

  try {
    const [{ data: oldRows }, oldTeamMap] = await Promise.all([
      db
        .from('whatsapp_session_assignments')
        .select('session_id, session_name, ngo_id, station')
        .eq('session_id', oldSessionId),
      teamsBySession([oldSessionId]),
    ]);

    const rows = (oldRows || []).filter((row) => row.station);
    const oldTeams = [];
    for (const [key, teams] of oldTeamMap) {
      const [, ngoId] = key.split('\u0000');
      for (const team of teams) oldTeams.push({ ngo_id: ngoId, team });
    }
    if (rows.length === 0 && oldTeams.length === 0) {
      return res.status(400).json({ message: 'That number has nothing to copy' });
    }

    if (rows.length) {
      await db.from('whatsapp_session_assignments').upsert(
        rows.map((row) => ({
          session_id: sessionId,
          session_name: sessionName || row.session_name,
          ngo_id: row.ngo_id,
          station: row.station,
          assigned_by: req.user?.id || null,
          updated_at: new Date().toISOString(),
        })),
        { onConflict: 'session_id,ngo_id,station' },
      );
    }

    await mirrorNumberStations(sessionId);

    let oldNumberId = null;
    let newNumberId = null;
    try {
      const [oldNumber, newNumber] = await Promise.all([
        numberForSession(oldSessionId, { refresh: true }),
        numberForSession(sessionId, { refresh: true }),
      ]);
      oldNumberId = oldNumber?.id || null;
      newNumberId = newNumber?.id || null;

      // Teams hang off the number, so they copy independently of the legacy rows.
      if (newNumber?.id && oldTeams.length) {
        await db.from('whatsapp_number_teams').upsert(
          oldTeams.map((row) => ({
            number_id: newNumber.id,
            ngo_id: row.ngo_id,
            team: row.team,
            assigned_by: req.user?.id || null,
          })),
          { onConflict: 'number_id,ngo_id,team' },
        );
      }

      if (oldNumber?.id && newNumber?.id && oldNumber.id !== newNumber.id) {
        await db._pool.query(
          `UPDATE whatsapp_numbers
              SET replaces_number_id = $1, updated_at = now()
            WHERE id = $2`,
          [oldNumber.id, newNumber.id],
        );
        if (req.body?.retireOld !== false) {
          await db._pool.query(
            `UPDATE whatsapp_numbers SET retired_at = COALESCE(retired_at, now()), updated_at = now() WHERE id = $1`,
            [oldNumber.id],
          );
        }
      }
    } catch {
      // Number ids are advisory; the rows above already grant access.
    }

    // A blocked number replaced by a new session inherits the wide prompt too.
    const copiedNgoIds = new Set([
      ...rows.map((row) => row.ngo_id),
      ...oldTeams.map((row) => row.ngo_id),
    ]);
    for (const copiedNgoId of copiedNgoIds) {
      queueBsctPromptSync(sessionId, copiedNgoId);
    }

    return res.json({
      assignments: await sessionAssignmentRows(sessionId),
      oldNumberId,
      newNumberId,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not copy the assignments' });
  }
});

// GET /numbers — the WhatsApp numbers on record, for the "copy from" picker.
router.get('/numbers', requireAdmin, async (_req, res) => {
  try {
    const { rows } = await db._pool.query(`
      SELECT n.id, n.phone, n.label, n.session_id, n.status, n.retired_at,
             COUNT(s.id)::int AS station_count,
             (SELECT COUNT(*)::int FROM whatsapp_number_teams t WHERE t.number_id = n.id) AS team_count
        FROM whatsapp_numbers n
        LEFT JOIN whatsapp_number_stations s ON s.number_id = n.id
       GROUP BY n.id
       ORDER BY n.retired_at NULLS FIRST, n.updated_at DESC
    `);
    return res.json({ numbers: rows });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not load numbers' });
  }
});

// PUT /:sessionId — replace one NGO's assignment for this session.
// The access selector in the Sessions dialog. One number can have:
//   - FRO team access (whatsapp_number_teams), or
//   - FRO single/multiple access (whatsapp_number_members with an NGO), or
//   - department single/multiple/all-member access (members with no NGO).
// The NGO dropdown is only meaningful for FRO, which is why the route takes the
// department and mode explicitly.
async function accessShape(sessionId) {
  const number = await numberForSession(sessionId, { refresh: true });
  if (!number?.id) return null;

  const { rows } = await db._pool.query(
    `SELECT m.worker_id, m.ngo_id, m.department, m.mode, w.name, w.login_id
       FROM whatsapp_number_members m
       LEFT JOIN workers w ON w.id = m.worker_id
      WHERE m.number_id = $1
      ORDER BY w.name NULLS LAST`,
    [number.id],
  );
  const { data: teamRows } = await db
    .from('whatsapp_number_teams')
    .select('ngo_id, team')
    .eq('number_id', number.id);

  const teams = [...new Set((teamRows || []).map((row) => row.team).filter(Boolean))];
  const primary = rows[0];
  const primaryDepartment =
    primary?.department || (teams.length || rows.length ? 'FRO' : '');
  const isFroScope = String(primaryDepartment).toUpperCase() === 'FRO';
  return {
    numberId: number.id,
    ngoId: primary?.ngo_id || (teamRows || [])[0]?.ngo_id || null,
    department: primaryDepartment,
    mode: isFroScope
      ? teams.length
        ? 'team'
        : rows.length > 1
          ? 'multiple'
          : 'single'
      : primary?.mode || (rows.length > 1 ? 'multiple' : 'single'),
    teams,
    workers: rows.map((row) => ({
      id: row.worker_id,
      name: row.name || null,
      loginId: row.login_id || null,
      department: row.department || (row.ngo_id ? 'FRO' : null),
      ngoId: row.ngo_id || null,
    })),
  };
}

router.get('/:sessionId/access', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  if (!sessionId) return res.status(400).json({ message: 'sessionId is required' });
  try {
    const access = await accessShape(sessionId);
    if (!access) return res.status(409).json({ message: 'This session has no number yet' });
    return res.json({ access });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not load the access' });
  }
});

router.put('/:sessionId/access', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const sessionName = String(req.body?.sessionName || '').trim() || null;
  const department = String(req.body?.department || '').trim();
  const mode = String(req.body?.mode || '').trim();
  const ngoId = String(req.body?.ngoId || '').trim();
  const workerIds = [
    ...new Set((Array.isArray(req.body?.workerIds) ? req.body.workerIds : []).map(String).filter(Boolean)),
  ];
  const teams = [
    ...new Set((Array.isArray(req.body?.teams) ? req.body.teams : []).map(normalizeTeam).filter(Boolean)),
  ];

  if (!sessionId) return res.status(400).json({ message: 'sessionId is required' });
  if (!department) return res.status(400).json({ message: 'department is required' });
  if (!['single', 'multiple', 'team', 'all'].includes(mode)) {
    return res.status(400).json({ message: 'mode must be single, multiple, team or all' });
  }

  try {
    const isFro = department.toUpperCase() === 'FRO';
    const departmentIsAdmin = department.toUpperCase() === 'ADMIN';
    if ((isFro || departmentIsAdmin) && !ngoId) {
      return res.status(400).json({ message: 'ngoId is required for FRO and Admin access' });
    }

    // Admin/accounts tokens can carry an integer id; created_by/assigned_by are uuid.
    const actorId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      String(req.user?.id || ''),
    )
      ? req.user.id
      : null;

    const number = await numberForSession(sessionId, { refresh: true });
    if (!number?.id) return res.status(409).json({ message: 'This session has no number yet' });

    if (isFro) {
      const { data: ngo } = await db.from('ngos').select('id').eq('id', ngoId).maybeSingle();
      if (!ngo) return res.status(400).json({ message: 'Unknown NGO' });

      if (mode === 'team') {
        if (!teams.length) return res.status(400).json({ message: 'Select at least one team' });
        const roster = new Set(await configuredTeams());
        const invalid = teams.find((team) => !roster.has(team));
        if (invalid) return res.status(400).json({ message: `${invalid} is not a configured team` });

        await replaceNumberTeams(number.id, ngoId, teams, actorId);
        // A FRO team assignment replaces any department access on this number.
        await db._pool.query(
          'DELETE FROM whatsapp_number_members WHERE number_id = $1 AND UPPER(BTRIM(COALESCE(department, \'\'))) <> \'FRO\'',
          [number.id],
        );
        // Teams replace every other grant for this number + NGO.
        await db._pool.query(
          'DELETE FROM whatsapp_number_members WHERE number_id = $1 AND ngo_id = $2',
          [number.id, ngoId],
        );
        await db._pool.query(
          'DELETE FROM whatsapp_number_stations WHERE number_id = $1 AND ngo_id = $2',
          [number.id, ngoId],
        );
        await db.from('whatsapp_session_assignments').delete().eq('session_id', sessionId).eq('ngo_id', ngoId);
      } else {
        if (mode === 'single' && workerIds.length !== 1) {
          return res.status(400).json({ message: 'Single assignment needs exactly one FRO' });
        }
        if (mode === 'multiple' && workerIds.length < 2) {
          return res.status(400).json({ message: 'Multiple assignment needs at least two FROs' });
        }
        if (!workerIds.length) return res.status(400).json({ message: 'Select at least one FRO' });

        const { rows: workers } = await db._pool.query(
          `SELECT id, department FROM workers
            WHERE id = ANY($1::uuid[]) AND COALESCE(is_active, true)`,
          [workerIds],
        );
        if (workers.length !== workerIds.length) {
          return res.status(400).json({ message: 'One of the selected workers is not active' });
        }
        const notFro = workers.find((row) => String(row.department || '').trim().toUpperCase() !== 'FRO');
        if (notFro) return res.status(400).json({ message: 'Every selected worker must be in the FRO department' });

        // Single/multiple replaces team access for this number + NGO.
        await db.from('whatsapp_number_teams').delete().eq('number_id', number.id).eq('ngo_id', ngoId);
        await db._pool.query(
          'DELETE FROM whatsapp_number_members WHERE number_id = $1 AND UPPER(BTRIM(COALESCE(department, \'\'))) <> \'FRO\'',
          [number.id],
        );
        await db._pool.query(
          'DELETE FROM whatsapp_number_stations WHERE number_id = $1 AND ngo_id = $2',
          [number.id, ngoId],
        );
        await db._pool.query(
          'DELETE FROM whatsapp_number_members WHERE number_id = $1 AND ngo_id = $2',
          [number.id, ngoId],
        );
        await db.from('whatsapp_session_assignments').delete().eq('session_id', sessionId).eq('ngo_id', ngoId);
        await db.from('whatsapp_session_assignments').insert({
          session_id: sessionId,
          session_name: sessionName,
          ngo_id: ngoId,
          station: null,
          assigned_by: actorId,
          updated_at: new Date().toISOString(),
        });
        await db._pool.query(
          `INSERT INTO whatsapp_number_members (number_id, worker_id, ngo_id, department, mode, created_by)
           SELECT $1, t.worker_id, $2, 'FRO', $3, $4
             FROM unnest($5::uuid[]) AS t(worker_id)`,
          [number.id, ngoId, mode, actorId, workerIds],
        );
      }
    } else {
      if (mode === 'team') {
        return res.status(400).json({ message: 'Team assignment is only available for the FRO department' });
      }

      if (departmentIsAdmin) {
        const { data: ngo } = await db.from('ngos').select('id').eq('id', ngoId).maybeSingle();
        if (!ngo) return res.status(400).json({ message: 'Unknown NGO' });
      }

      let selected = workerIds;
      if (mode === 'all') {
        const { rows } = await db._pool.query(
          `SELECT id FROM workers
            WHERE COALESCE(is_active, true)
              AND UPPER(BTRIM(COALESCE(department, ''))) = UPPER(BTRIM($1))`,
          [department],
        );
        selected = rows.map((row) => row.id);
        if (!selected.length) return res.status(400).json({ message: 'No active members in this department' });
      } else {
        if (mode === 'single' && selected.length !== 1) {
          return res.status(400).json({ message: 'Single allocation needs exactly one member' });
        }
        if (mode === 'multiple' && selected.length < 2) {
          return res.status(400).json({ message: 'Multiple allocation needs at least two members' });
        }
        if (!selected.length) return res.status(400).json({ message: 'Select at least one member' });

        const { rows: workers } = await db._pool.query(
          `SELECT id FROM workers
            WHERE id = ANY($1::uuid[])
              AND COALESCE(is_active, true)
              AND UPPER(BTRIM(COALESCE(department, ''))) = UPPER(BTRIM($2))`,
          [selected, department],
        );
        if (workers.length !== selected.length) {
          return res.status(400).json({ message: `Every selected member must be in ${department}` });
        }
      }

      // A department assignment owns the number: clear the FRO team/station/legacy
      // access so the list cannot keep showing a previous NGO + team.
      await db.from('whatsapp_number_teams').delete().eq('number_id', number.id);
      await db._pool.query(
        'DELETE FROM whatsapp_number_stations WHERE number_id = $1',
        [number.id],
      );
      await db.from('whatsapp_session_assignments').delete().eq('session_id', sessionId);
      // A department save replaces only that department's direct grants.
      await db._pool.query(
        `DELETE FROM whatsapp_number_members
          WHERE number_id = $1
            AND UPPER(BTRIM(COALESCE(department, ''))) = UPPER(BTRIM($2))`,
        [number.id, department],
      );
      await db._pool.query(
        `INSERT INTO whatsapp_number_members (number_id, worker_id, ngo_id, department, mode, created_by)
         SELECT $1, t.worker_id, $6, $2, $3, $4
           FROM unnest($5::uuid[]) AS t(worker_id)`,
        [number.id, department, mode, actorId, selected, departmentIsAdmin ? ngoId : null],
      );
    }

    if (isFro && ngoId) queueBsctPromptSync(sessionId, ngoId);

    return res.json({ success: true, access: await accessShape(sessionId) });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not save the access' });
  }
});

// The dialog now sends `teams` (UCS1..UCS4). `stations` is still accepted for
// older callers and for a number that predates the team model.
router.put('/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const sessionName = String(req.body?.sessionName || '').trim() || null;
  const ngoId = String(req.body?.ngoId || '').trim();
  const hasTeams = Array.isArray(req.body?.teams);
  const requested = Array.isArray(req.body?.stations) ? req.body.stations : [];
  const stations = [...new Set(requested.map((station) => String(station).trim()).filter(Boolean))];

  if (!sessionId) return res.status(400).json({ message: 'sessionId is required' });
  if (!ngoId) return res.status(400).json({ message: 'ngoId is required' });

  try {
    const { data: ngo } = await db.from('ngos').select('id, name').eq('id', ngoId).maybeSingle();
    if (!ngo) return res.status(400).json({ message: 'Unknown NGO' });

    if (hasTeams) {
      const roster = new Set(await configuredTeams());
      const teams = [...new Set(req.body.teams.map(normalizeTeam).filter(Boolean))];
      const invalid = teams.find((team) => !roster.has(team));
      if (invalid) {
        return res.status(400).json({ message: `${invalid} is not a configured team` });
      }

      const number = await numberForSession(sessionId, { refresh: true });
      if (!number?.id) return res.status(409).json({ message: 'This session has no number yet' });

      await replaceNumberTeams(number.id, ngoId, teams, req.user?.id || null);
      // Teams own this NGO's access; keeping station rows would be a second, stale grant.
      await db
        .from('whatsapp_session_assignments')
        .delete()
        .eq('session_id', sessionId)
        .eq('ngo_id', ngoId);
      // Remove only this NGO's direct stations so a save for MANN cannot drop BSCT/AFLF.
      await db._pool.query(
        'DELETE FROM whatsapp_number_stations WHERE number_id = $1 AND ngo_id = $2',
        [number.id, ngoId],
      );

      return res.json({ assignments: await sessionAssignmentRows(sessionId) });
    }

    const { stations: directory } = await loadStationDirectory();
    const valid = new Set(
      directory.filter((row) => row.ngo_id === ngoId).map((row) => row.station),
    );
    const invalid = stations.find((station) => !valid.has(station));
    if (invalid) {
      return res.status(400).json({ message: `Station ${invalid} is not assigned in NGO ${ngo.name}` });
    }

    await db
      .from('whatsapp_session_assignments')
      .delete()
      .eq('session_id', sessionId)
      .eq('ngo_id', ngoId);

    if (stations.length > 0) {
      await db.from('whatsapp_session_assignments').insert(
        stations.map((station) => ({
          session_id: sessionId,
          session_name: sessionName,
          ngo_id: ngoId,
          station,
          assigned_by: req.user?.id || null,
          updated_at: new Date().toISOString(),
        })),
      );
    }
    await mirrorNumberStations(sessionId);
    queueBsctPromptSync(sessionId, ngoId);

    return res.json({ assignments: await sessionAssignmentRows(sessionId) });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not save the assignments' });
  }
});

// DELETE /:sessionId — remove an assignment (the session keeps running).
router.delete('/:sessionId', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  try {
    await db
      .from('whatsapp_session_assignments')
      .delete()
      .eq('session_id', sessionId);
    try {
      const { rows } = await db._pool.query(
        'SELECT id FROM whatsapp_numbers WHERE session_id = $1 LIMIT 1',
        [sessionId],
      );
      if (rows[0]?.id) {
        await db.from('whatsapp_number_teams').delete().eq('number_id', rows[0].id);
        await db._pool
          .query('DELETE FROM whatsapp_number_members WHERE number_id = $1', [rows[0].id])
          .catch(() => undefined);
      }
    } catch {
      // Table missing on an old deployment: the legacy rows above are the assignment.
    }
    await mirrorNumberStations(sessionId);
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not remove the assignment' });
  }
});

// GET /lead-route — which of the FRO's assigned numbers should open for this lead.
//
// A donor can block one number and still answer another, and WhatsApp gives no block signal:
// a message to a blocking contact stays "sent" forever. So the choice is made from each number's
// recent history with the donor (reply / delivered = good, stuck undelivered = suspected). The
// client falls back to its old first-match behaviour when this route has no candidate.
router.get('/lead-route', authenticate, async (req, res) => {
  const station = String(req.query.station || '').trim();
  const ngoId = String(req.query.ngoId || '').trim();
  const digits = whatsappDigits(req.query.mobile);

  if (!station) return res.status(400).json({ message: 'station is required' });
  if (!digits) return res.status(400).json({ message: 'mobile is required' });
  res.set('Cache-Control', 'no-store');

  try {
    const identity = await resolveFroIdentity(req);
    if (!identity) return res.status(403).json({ message: 'Forbidden' });

    const { permanent, temporary } = await stationAccessForWorker(
      identity.workerId,
      identity.agentId,
    );
    const allowed = new Set([...permanent, ...temporary]);
    if (allowed.size === 0) {
      return res.json({ sessionId: null, reason: 'no-assignment', checked: 0 });
    }

    const { data } = await db
      .from('whatsapp_session_assignments')
      .select('session_id, session_name, ngo_id, station')
      .eq('station', station)
      .order('created_at', { ascending: true });

    // Numbers carry their stations across a session replacement, so include the
    // number-side rows too (direct stations + current team members' stations).
    let numberRows = [];
    try {
      const rows = await effectiveStationRows({ station });
      numberRows = rows.map((row) => ({
        session_id: row.session_id,
        session_name: row.session_name,
        ngo_id: row.ngo_id,
        station: row.station,
      }));
    } catch {
      numberRows = [];
    }

    const seenCandidates = new Set();
    const rows = [];
    for (const row of [...(data || []), ...numberRows]) {
      if (!row.session_id || !row.station) continue;
      if (!allowed.has(stationKey(row.ngo_id, row.station))) continue;
      const key = `${row.session_id}\u0000${row.ngo_id}\u0000${row.station}`;
      if (seenCandidates.has(key)) continue;
      seenCandidates.add(key);
      rows.push(row);
    }
    // Prefer the exact (NGO, station) pair, as the client always has. Only when the lead's NGO
    // has no session on that station do we fall back to any NGO's session there.
    const exact = ngoId ? rows.filter((row) => row.ngo_id === ngoId) : [];
    const scoped = exact.length > 0 ? exact : rows;

    const seen = new Set();
    const candidates = [];
    for (const row of scoped) {
      if (!row.session_id || seen.has(row.session_id)) continue;
      seen.add(row.session_id);
      candidates.push({
        sessionId: row.session_id,
        sessionName: row.session_name,
        station: row.station,
        ngoId: row.ngo_id,
      });
    }
    if (candidates.length === 0) {
      return res.json({ sessionId: null, reason: 'no-assignment', checked: 0 });
    }

    const config = gatewayConfig();
    const [histories, gatewaySessions] = await Promise.all([
      Promise.all(
        candidates.map((candidate) => fetchChatHistory(candidate.sessionId, digits, config)),
      ),
      fetchGatewaySessions(config),
    ]);
    const result = rankLeadSessions(candidates, histories);
    const describe = (row, index) => {
      const session = gatewaySessions.get(row.sessionId);
      return {
        sessionId: row.sessionId,
        sessionName: row.sessionName,
        station: row.station,
        ngoId: row.ngoId,
        phone: session?.phone || null,
        status: session?.status || null,
        state: row.state,
        recommended: index === 0,
      };
    };

    return res.json({
      sessionId: result.best?.sessionId || null,
      sessionName: result.best?.sessionName || null,
      station: result.best?.station || station,
      ngoId: result.best?.ngoId || ngoId || null,
      phone: gatewaySessions.get(result.best?.sessionId)?.phone || null,
      reason: result.best?.state || 'unknown',
      allBlocked: result.allBlocked,
      blockedCount: result.blockedCount,
      checked: candidates.length,
      candidates: result.ranked.map(describe),
    });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not choose a WhatsApp number' });
  }
});

// GET /mine — sessions this FRO may open: their permanent stations plus any live
// temporary grant. One gateway session is one WhatsApp number, so it is returned
// ONCE with every station it serves. Returning a row per station made a number
// assigned to BFD-1 and BOD-1 appear as two identical tabs.
router.get('/mine', authenticate, async (req, res) => {
  try {
    const identity = await resolveFroIdentity(req);
    if (!identity) return res.json({ assignments: [] });

    const { permanent, temporary } = await stationAccessForWorker(
      identity.workerId,
      identity.agentId,
    );
    const allowed = new Set([...permanent, ...temporary]);
    // Direct member grants (FRO single/multiple, or a department member) are
    // independent of the team/station pairs, so they are read even when the
    // worker holds no station.
    const { rows: directRows } = await db._pool.query(
      `SELECT m.ngo_id, m.department, m.mode, n.session_id, n.label AS session_name
         FROM whatsapp_number_members m
         JOIN whatsapp_numbers n ON n.id = m.number_id
        WHERE m.worker_id = $1 AND n.session_id IS NOT NULL`,
      [identity.workerId],
    );
    if (allowed.size === 0 && directRows.length === 0) return res.json({ assignments: [] });

    const { data } = await db
      .from('whatsapp_session_assignments')
      .select('session_id, session_name, ngo_id, station')
      .order('created_at', { ascending: true });
    const legacyRows = data || [];

    // Numbers carry their access independently of the gateway session, so a
    // replacement session (same phone) still reaches its users without the admin
    // reassigning them. Effective rows include the current members of each team.
    let numberRows = [];
    try {
      const rows = await effectiveStationRows();
      numberRows = rows.map((row) => ({
        session_id: row.session_id,
        session_name: row.session_name,
        ngo_id: row.ngo_id,
        station: row.station,
      }));
    } catch {
      numberRows = [];
    }

    const seenPairs = new Set();
    const rows = [];
    for (const row of [...legacyRows, ...numberRows]) {
      if (!row.station || !allowed.has(stationKey(row.ngo_id, row.station))) continue;
      const key = `${row.session_id}\u0000${row.ngo_id}\u0000${row.station}`;
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      rows.push(row);
    }

    for (const direct of directRows) {
      const directDepartment = String(direct.department || '').trim().toUpperCase();
      if (directDepartment && directDepartment !== 'FRO') {
        // Admin (and any other department) can belong to an NGO without being
        // station-scoped. Keep the department label and still return the NGO.
        const key = `${direct.session_id}\u0000department\u0000${directDepartment}\u0000${direct.ngo_id || ''}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        rows.push({
          session_id: direct.session_id,
          session_name: direct.session_name,
          ngo_id: direct.ngo_id || null,
          station: '',
          department: direct.department,
        });
      } else if (direct.ngo_id) {
        const stations = [...permanent, ...temporary]
          .filter((key) => key.startsWith(`${direct.ngo_id}\u0000`))
          .map((key) => key.split('\u0000')[1])
          .filter(Boolean);
        const list = stations.length ? stations : [''];
        for (const station of list) {
          const key = `${direct.session_id}\u0000${direct.ngo_id}\u0000${station}`;
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);
          rows.push({
            session_id: direct.session_id,
            session_name: direct.session_name,
            ngo_id: direct.ngo_id,
            station,
          });
        }
      } else {
        const key = `${direct.session_id}\u0000department\u0000${direct.department || ''}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        rows.push({
          session_id: direct.session_id,
          session_name: direct.session_name,
          ngo_id: null,
          station: '',
          department: direct.department || null,
        });
      }
    }

    // Permanent grants first, temporary grants after them (BSCT, MANN, then BOD-1 (temp)).
    const isTemporary = (row) =>
      !permanent.has(stationKey(row.ngo_id, row.station)) &&
      temporary.has(stationKey(row.ngo_id, row.station));
    // A stable partition: the Map below keeps the order rows arrive in.
    const ordered = [...rows].sort(
      (a, b) => Number(isTemporary(a)) - Number(isTemporary(b)),
    );

    const ngos = await ngoNameMap(ordered.map((row) => row.ngo_id));

    // Group by sessionId. A session may serve several stations (and several NGOs),
    // so its rows collapse into one entry with a `stations` list.
    const grouped = new Map();
    for (const row of ordered) {
      const ngoName = ngos.get(row.ngo_id)?.name || null;
      const station = {
        ngoId: row.ngo_id,
        ngoName,
        station: row.station,
        viaTemporaryAccess: isTemporary(row),
      };
      const entry = grouped.get(row.session_id);
      if (entry) {
        entry.stations.push(station);
        entry.viaTemporaryAccess = entry.viaTemporaryAccess && station.viaTemporaryAccess;
        if (row.department) entry.department = row.department;
        if (!row.station) entry.direct = true;
        continue;
      }
      grouped.set(row.session_id, {
        sessionId: row.session_id,
        sessionName: row.session_name,
        stations: [station],
        teams: [],
        department: row.department || null,
        direct: !row.station,
        viaTemporaryAccess: station.viaTemporaryAccess,
      });
    }

    // The team labels behind the number's access, for the switcher's tooltip and the
    // "assigned by team" line. Purely additive: a gateway read failure leaves them empty.
    try {
      const teamMap = await teamsBySession([...grouped.keys()]);
      for (const [key, teams] of teamMap) {
        const [sessionId] = key.split('\u0000');
        const entry = grouped.get(sessionId);
        if (!entry) continue;
        for (const team of teams) if (!entry.teams.includes(team)) entry.teams.push(team);
      }
      for (const entry of grouped.values()) entry.teams.sort();
    } catch {
      // Teams are additive metadata here; access already came from the station pairs.
    }

    // The number's own phone/push name, for the in-page number switcher. A gateway read failure
    // only leaves these null; it never changes which numbers the FRO may open.
    const gatewaySessions = await fetchGatewaySessions(gatewayConfig());

    const assignments = [...grouped.values()]
      // Only sessions that still exist in the gateway. Assignments left behind by a
      // deleted session must not show up as tabs in the FRO's number switcher.
      .filter((entry) => gatewaySessions.has(entry.sessionId))
      .map((entry) => {
      const [primary] = entry.stations;
      const session = gatewaySessions.get(entry.sessionId);
      return {
        ...entry,
        // Back-compat for callers that read the single-station fields.
        station: primary?.station || '',
        ngoId: primary?.ngoId || null,
        ngoName: primary?.ngoName || null,
        stationLabel: entry.stations.length
          ? [...new Set(entry.stations.map((row) => row.station).filter(Boolean))].join(' · ')
          : entry.department || '',
        direct: Boolean(entry.direct),
        department: entry.department || null,
        phone: session?.phone || null,
        pushName: session?.pushName || null,
        status: session?.status || null,
      };
    });

    return res.json({ assignments });
  } catch (error) {
    return res.status(500).json({ message: error.message || 'Could not load your assignment' });
  }
});

export default router;
