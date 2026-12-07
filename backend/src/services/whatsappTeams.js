import db from '../config/db.js';
import { getSetting } from '../models/settingsModel.js';
import { groupAssignmentRows, normalizeTeam, normalizeTeamList } from '../lib/assignmentTeams.js';
import { syncBsctPromptForAssignment } from './openwaAiPromptSync.js';

export { groupAssignmentRows, normalizeTeam };

// ---------------------------------------------------------------------------
// WhatsApp team assignments.
//
// A number is assigned to an NGO + TEAM (whatsapp_number_teams). Access is not
// expanded or cached anywhere: every read resolves the team's CURRENT members
// (workers.team) that also hold the NGO (worker_ngo_allocations) and a station
// (fro_station_assignments). Moving a worker between teams, or removing their
// NGO allocation, changes WhatsApp access on the next request.
//
// Chats themselves stay owned by (ngo, station), so a team member sees their own
// station's conversations only; the team decides who may open the number.
// ---------------------------------------------------------------------------

/** The roster used when the Accounts setting is empty. Kept in step with teamController. */
export const DEFAULT_TEAMS = ['UCS1', 'UCS2', 'UCS3', 'UCS4'];

/** The assignable team roster: the Accounts setting, never the distinct workers.team values. */
export async function configuredTeams() {
  try {
    const raw = await getSetting('collection_teams');
    if (raw === null || raw === undefined || String(raw).trim() === '') return [...DEFAULT_TEAMS];
    let parsed = [];
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = [];
    }
    const teams = normalizeTeamList(parsed);
    return teams.length ? teams : [...DEFAULT_TEAMS];
  } catch {
    return [...DEFAULT_TEAMS];
  }
}

/**
 * Team cards for the assign dialog: total active members per team, plus how many
 * of them hold each NGO (the number that matters when assigning BSCT vs MANN).
 */
export async function teamDirectory() {
  const teams = await configuredTeams();
  if (!teams.length) return [];
  const [totals, perNgo] = await Promise.all([
    db._pool
      .query(
        `SELECT UPPER(BTRIM(w.team)) AS team, COUNT(DISTINCT w.id)::int AS members
           FROM workers w
          WHERE COALESCE(w.is_active, true)
            AND UPPER(BTRIM(COALESCE(w.team, ''))) = ANY($1::text[])
          GROUP BY 1`,
        [teams],
      )
      .catch(() => ({ rows: [] })),
    db._pool
      .query(
        `SELECT UPPER(BTRIM(w.team)) AS team, a.ngo_id, COUNT(DISTINCT w.id)::int AS members
           FROM workers w
           JOIN worker_ngo_allocations a ON a.worker_id = w.id
           JOIN fro_station_assignments f
             ON f.ngo_id = a.ngo_id
            AND (
              f.fro_worker_id = w.id
              OR (
                f.crm_agent_id IS NOT NULL
                AND EXISTS (
                  SELECT 1 FROM crm_agents ca
                   WHERE ca.id = f.crm_agent_id AND ca.worker_id = w.id
                )
              )
            )
          WHERE COALESCE(w.is_active, true)
            AND UPPER(BTRIM(COALESCE(w.team, ''))) = ANY($1::text[])
          GROUP BY 1, 2`,
        [teams],
      )
      .catch(() => ({ rows: [] })),
  ]);

  const totalByTeam = new Map(totals.rows.map((row) => [row.team, row.members]));
  const byTeamNgo = new Map();
  for (const row of perNgo.rows) {
    const key = `${row.team}\u0000${row.ngo_id}`;
    byTeamNgo.set(key, row.members);
  }

  return teams.map((name) => {
    const byNgo = {};
    for (const [key, members] of byTeamNgo) {
      const [team, ngoId] = key.split('\u0000');
      if (team === name) byNgo[ngoId] = members;
    }
    return { name, total: totalByTeam.get(name) || 0, byNgo };
  });
}

/**
 * Every (number, NGO, station) a number effectively serves: the explicit station
 * rows plus the stations of the currently assigned teams' members. Dynamic on
 * purpose — the result is never stored.
 *
 * Optional filters keep the callers from loading the whole registry.
 */
export async function effectiveStationRows({ numberId = null, station = null, ngoId = null } = {}) {
  try {
    const { rows } = await db._pool.query(
      `SELECT *
         FROM (
           SELECT n.id AS number_id, n.session_id, n.label AS session_name, s.ngo_id, s.station
             FROM whatsapp_numbers n
             JOIN whatsapp_number_stations s ON s.number_id = n.id
            WHERE n.session_id IS NOT NULL
           UNION
           SELECT DISTINCT n.id AS number_id, n.session_id, n.label AS session_name, t.ngo_id, f.station
             FROM whatsapp_numbers n
             JOIN whatsapp_number_teams t ON t.number_id = n.id
             JOIN workers w ON UPPER(BTRIM(COALESCE(w.team, ''))) = t.team
             JOIN worker_ngo_allocations a ON a.worker_id = w.id AND a.ngo_id = t.ngo_id
             JOIN fro_station_assignments f
               ON f.ngo_id = t.ngo_id
              AND (
                f.fro_worker_id = w.id
                OR (
                  f.crm_agent_id IS NOT NULL
                  AND EXISTS (
                    SELECT 1 FROM crm_agents ca
                     WHERE ca.id = f.crm_agent_id AND ca.worker_id = w.id
                  )
                )
              )
            WHERE n.session_id IS NOT NULL
         ) rows
        WHERE ($1::uuid IS NULL OR rows.number_id = $1)
          AND ($2::text IS NULL OR rows.station = $2)
          AND ($3::uuid IS NULL OR rows.ngo_id = $3)`,
      [numberId, station, ngoId],
    );
    return rows;
  } catch (error) {
    // Fresh deployment before the schema exists: behave as "no team grants".
    if (error?.code === '42P01' || /does not exist/i.test(error?.message || '')) return [];
    throw error;
  }
}

/** Teams stored on one number, with their NGO names, for the edit dialog. */
export async function numberTeams(numberId) {
  if (!numberId) return [];
  try {
    const { rows } = await db._pool.query(
      `SELECT t.ngo_id, t.team, n.name AS ngo_name, n.code AS ngo_code
         FROM whatsapp_number_teams t
         JOIN ngos n ON n.id = t.ngo_id
        WHERE t.number_id = $1
        ORDER BY n.name ASC, t.team ASC`,
      [numberId],
    );
    return rows;
  } catch (error) {
    if (error?.code === '42P01' || /does not exist/i.test(error?.message || '')) return [];
    throw error;
  }
}

/** Teams for several gateway sessions at once, keyed by session id. */
export async function teamsBySession(sessionIds) {
  const ids = [...new Set((sessionIds || []).filter(Boolean))];
  if (!ids.length) return new Map();
  try {
    const { rows } = await db._pool.query(
      `SELECT n.session_id, t.ngo_id, t.team
         FROM whatsapp_number_teams t
         JOIN whatsapp_numbers n ON n.id = t.number_id
        WHERE n.session_id = ANY($1::text[])
        ORDER BY t.team ASC`,
      [ids],
    );
    const map = new Map();
    for (const row of rows) {
      const key = `${row.session_id}\u0000${row.ngo_id}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row.team);
    }
    return map;
  } catch {
    return new Map();
  }
}

/** Replace one number's teams for one NGO. An empty list clears that NGO only. */
export async function replaceNumberTeams(numberId, ngoId, teams, assignedBy = null) {
  await db
    .from('whatsapp_number_teams')
    .delete()
    .eq('number_id', numberId)
    .eq('ngo_id', ngoId);
  const unique = normalizeTeamList(teams);
  if (unique.length) {
    await db.from('whatsapp_number_teams').insert(
      unique.map((team) => ({
        number_id: numberId,
        ngo_id: ngoId,
        team,
        assigned_by: assignedBy,
      })),
    );
    // A number newly assigned to BSCT should receive the BSCT wide prompt
    // without the operator having to open the NGO tab. Fire-and-forget: the
    // assignment must not wait on (or fail with) the gateway round-trip.
    void (async () => {
      try {
        const { data: number } = await db
          .from('whatsapp_numbers')
          .select('session_id')
          .eq('id', numberId)
          .maybeSingle();
        if (!number?.session_id) return;
        const result = await syncBsctPromptForAssignment({
          sessionId: number.session_id,
          ngoId,
        });
        if (!result?.ok) {
          console.warn('BSCT AI prompt sync skipped:', result?.reason || 'unknown');
        }
      } catch (error) {
        console.warn('BSCT AI prompt sync failed:', error?.message || error);
      }
    })();
  }
  return unique;
}
