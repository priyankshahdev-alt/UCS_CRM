import { api } from '../../../../../api/auth';

// CRM-side assignment endpoints (not the OpenWA gateway): which NGO + teams
// own each gateway session. `stations` remains for numbers that predate teams.
export interface OpenwaAssignment {
  id?: string;
  session_id: string;
  session_name?: string | null;
  ngo_id: string;
  ngo_name?: string | null;
  /** One row per (session, NGO); these are every team on that row. */
  teams?: string[];
  /** Direct department grants, e.g. ["HR"]. */
  departments?: string[];
  members?: Array<{
    name?: string | null;
    loginId?: string | null;
    department?: string | null;
  }>;
  /** Legacy station rows still attached to the same NGO. */
  stations?: string[];
  /** First legacy station, kept for older callers. */
  station?: string | null;
  /** The FRO/agent a legacy station belongs to, so the list can say who holds it. */
  fro_worker_id?: string | null;
  fro_name?: string | null;
  fro_login_id?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface OpenwaTeam {
  /** UCS1..UCS4, from the Accounts team roster. */
  name: string;
  /** Active workers currently in the team. */
  total: number;
  /** Active members per NGO id, for the "10 with BSCT" hint on the card. */
  byNgo: Record<string, number>;
}

export interface OpenwaNgo {
  id: string;
  name: string;
  code?: string | null;
}

export interface OpenwaStation {
  ngo_id: string;
  station: string;
  worker_id?: string | null;
  worker_name?: string | null;
  login_id?: string | null;
}

export interface OpenwaWorker {
  id: string;
  name?: string | null;
  login_id?: string | null;
  department?: string | null;
  team?: string | null;
  ngo_id?: string | null;
}

export interface OpenwaAccess {
  numberId: string;
  ngoId: string | null;
  department: string;
  mode: 'single' | 'multiple' | 'team' | 'all' | '';
  teams: string[];
  workers: Array<{
    id: string;
    name?: string | null;
    loginId?: string | null;
    department?: string | null;
    ngoId?: string | null;
  }>;
}

/** One station a WhatsApp number serves. A number can serve several. */
export interface MyAssignmentStation {
  ngoId: string;
  ngoName?: string | null;
  station: string;
  /** True when this station is reachable only through a live temporary grant. */
  viaTemporaryAccess?: boolean;
}

export interface MyAssignment {
  sessionId: string;
  sessionName?: string | null;
  /** Every station this number serves. One session = one WhatsApp, so it appears once. */
  stations?: MyAssignmentStation[];
  /** Teams behind the access, e.g. ["UCS1"]. */
  teams?: string[];
  /** First station, kept for callers that predate the grouped response. */
  station: string;
  ngoId: string;
  ngoName?: string | null;
  /** Station names joined for a tab label, e.g. "BFD-1 · BOD-1". */
  stationLabel?: string;
  /** True when every station on this number is a temporary grant. */
  viaTemporaryAccess?: boolean;
  /** The number WhatsApp reports after pairing, when the gateway could be read. */
  phone?: string | null;
  /** The account's own WhatsApp display name. */
  pushName?: string | null;
  /** Gateway session status, for the number switcher. */
  status?: string | null;
}

export const openwaAssignmentsApi = {
  meta: () =>
    api('/openwa-assignments/meta', { cache: 'no-store' }) as Promise<{
      ngos: OpenwaNgo[];
      stations: OpenwaStation[];
      teams: OpenwaTeam[];
      workers: OpenwaWorker[];
      departments: string[];
    }>,

  list: () =>
    api('/openwa-assignments', { cache: 'no-store' }) as Promise<{ assignments: OpenwaAssignment[] }>,

  assign: (payload: {
    sessionId: string;
    sessionName?: string;
    ngoId: string;
    /** Team list for the new session; omitted for a legacy station-only call. */
    teams?: string[];
    station?: string;
  }) =>
    api('/openwa-assignments', {
      method: 'POST',
      body: JSON.stringify(payload),
    }) as Promise<{ assignments: OpenwaAssignment[] }>,

  // Replace the session's team list for one NGO (empty array clears it).
  replace: (sessionId: string, payload: { sessionName?: string; ngoId: string; teams: string[] }) =>
    api(`/openwa-assignments/${encodeURIComponent(sessionId)}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }) as Promise<{ assignments: OpenwaAssignment[] }>,

  // Department-wise access: FRO single/multiple/team, or another department's
  // single/multiple/all-member allocation.
  access: (sessionId: string) =>
    api(`/openwa-assignments/${encodeURIComponent(sessionId)}/access`, {
      cache: 'no-store',
    }) as Promise<{ access: OpenwaAccess }>,

  replaceAccess: (
    sessionId: string,
    payload: {
      sessionName?: string;
      department: string;
      mode: 'single' | 'multiple' | 'team' | 'all';
      ngoId?: string;
      workerIds?: string[];
      teams?: string[];
    },
  ) =>
    api(`/openwa-assignments/${encodeURIComponent(sessionId)}/access`, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }) as Promise<{ success: boolean; access: OpenwaAccess }>,

  unassign: (sessionId: string) =>
    api(`/openwa-assignments/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }) as Promise<{ success: boolean }>,

  // Copy another number's station setup onto this session. Used when a blocked
  // number is replaced: nobody has to be reassigned by hand.
  cloneFrom: (sessionId: string, oldSessionId: string, payload: { sessionName?: string; retireOld?: boolean } = {}) =>
    api(
      `/openwa-assignments/${encodeURIComponent(sessionId)}/clone-from/${encodeURIComponent(oldSessionId)}`,
      { method: 'POST', body: JSON.stringify(payload) },
    ) as Promise<{ assignments: OpenwaAssignment[]; oldNumberId?: string | null; newNumberId?: string | null }>,

  numbers: () =>
    api('/openwa-assignments/numbers', { cache: 'no-store' }) as Promise<{
      numbers: Array<{
        id: string;
        phone?: string | null;
        label?: string | null;
        session_id?: string | null;
        status?: string | null;
        retired_at?: string | null;
        station_count: number;
      }>;
    }>,

  mine: () =>
    api('/openwa-assignments/mine', { cache: 'no-store' }) as Promise<{ assignments: MyAssignment[] }>,

  // Session notes: free text per gateway session, keyed by session id.
  notes: () =>
    api('/openwa-assignments/notes', { cache: 'no-store' }) as Promise<{
      notes: Record<string, { notes: string; updated_at?: string | null; updated_by?: string | null }>;
    }>,

  saveNote: (sessionId: string, notes: string, sessionName?: string) =>
    api(`/openwa-assignments/notes/${encodeURIComponent(sessionId)}`, {
      method: 'PUT',
      body: JSON.stringify({ notes, sessionName }),
    }) as Promise<{ sessionId: string; notes: { notes: string } }>,
};
