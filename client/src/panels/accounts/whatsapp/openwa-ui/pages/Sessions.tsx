import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Trans, useTranslation } from 'react-i18next';
import {
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
  Loader2,
  Play,
  Square,
  Search,
  Filter,
  Skull,
  Unlink,
  Pencil,
  MapPin,
  X,
  AlertCircle,
  Building2,
  StickyNote,
  MoreVertical,
  type LucideIcon,
} from 'lucide-react';
import {
  sessionApi,
  type Session,
  type SessionConfig,
  type SessionProxy,
  type AccountRestriction,
} from '../services/api';
import { queryKeys } from '../hooks/queries';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import {
  awaitsPairing,
  canForceKillSession,
  canUnlinkSession,
  classifyUnlinkError,
  isSessionStarted,
  replaceSession,
} from '../utils/sessionActions';
import { invalidateSessionQueries, reconcileSessionCache } from '../utils/sessionMutation';
import {
  canCreateSession,
  filterSessions,
  isValidPairingPhone,
  isValidProxyUrl,
  sessionNameIssues,
} from '../utils/sessionForm';
import { useToast } from '../hooks/useToast';
import { useRole } from '../hooks/useRole';
import { useSessionPairing } from '../hooks/useSessionPairing';
import type { TFunction } from 'i18next';
import { useSessionFeed } from '../hooks/useSessionFeed';
import { useSessionCreateForm } from '../hooks/useSessionCreateForm';
import { PageHeader } from '../components/PageHeader';
import { CustomSelect } from '../components/CustomSelect';
import { Modal } from '../components/Modal';
import './Sessions.css';
import { formatSessionStatus } from '../utils/sessionDisplay';
import {
  openwaAssignmentsApi,
  type OpenwaAssignment,
  type OpenwaNgo,
  type OpenwaStation,
  type OpenwaTeam,
  type OpenwaWorker,
} from '../services/crmAssignments';
import { normalizePhoneText } from '../utils/phone';
import { isComposingKey } from '../utils/composition';

/**
 * The hover title for a restriction: the engine's own cause token, plus when enforcement ends if
 * WhatsApp said. The visible label stays the translated kind — `code` is a raw upstream token
 * (`TOS_BLOCK`, `BIZ_QUALITY`) that is searchable but not readable, so it belongs in the tooltip.
 */
function restrictionTitle(restriction: AccountRestriction, t: TFunction): string {
  const parts = [t(`sessions.restriction.${restriction.kind}`), restriction.code];
  if (restriction.expiresAt) {
    parts.push(t('sessions.restriction.until', { date: new Date(restriction.expiresAt).toLocaleString() }));
  }
  return parts.join(' · ');
}

// How long the list reads that pushes ask for are held so that the pushes around them share one read.
const PUSHED_READ_WINDOW_MS = 250;

// The most digits a phone number has. A longer paste is kept whole and refused, never cut to a number nobody typed.
const PAIRING_PHONE_MAX_DIGITS = 15;
// What a number may be written with besides its digits: a plus, spaces (a no-break space included), hyphens, dots and
// parentheses. The plus comes first, but may follow an opening parenthesis, as in "(+62) 812-3456-7890".
const PHONE_FORMATTING = /^[\s(]*\+?[\d\s().-]*$/;
// A number written that way is read to its digits. Any other text (a letter, an extension, a sentence around the
// number) is kept as pasted and refused, since joining its digit groups would make a number nobody typed.
const readPairingPhone = (text: string) => {
  const normalized = normalizePhoneText(text);
  return PHONE_FORMATTING.test(normalized.trim()) ? normalized.replace(/\D/g, '') : normalized;
};
const pairingPhoneRefused = (text: string) => {
  const normalized = normalizePhoneText(text);
  return !PHONE_FORMATTING.test(normalized.trim()) || normalized.replace(/\D/g, '').length > PAIRING_PHONE_MAX_DIGITS;
};

// FRO and Admin are the two departments whose numbers belong to an NGO.
const departmentNeedsNgo = (department: string) => {
  const key = String(department || '').trim().toUpperCase();
  return key === 'FRO' || key === 'ADMIN';
};

export function Sessions() {
  const { t } = useTranslation();
  useDocumentTitle(t('sessions.title'));
  const toast = useToast();
  const { canWrite, isAdmin, scoped } = useRole();
  // Creating a session and changing its proxy are refused for any session-scoped key, whatever its role.
  const canCreate = canWrite && !scoped;
  const canEditProxy = isAdmin && !scoped;
  const queryClient = useQueryClient();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  // The full-page spinner belongs to the FIRST load only (see fetchSessions).
  const initialLoadDone = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // Whether the last list read failed. `error` also carries a refused create, which says nothing about the list.
  const [listFailed, setListFailed] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [ngoFilter, setNgoFilter] = useState('all');
  // Only the id: the detail modal renders the row as it is in `sessions` now, so a status push or a
  // list read shows there too, and a row that is gone closes it.
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const selectedSession = selectedSessionId ? (sessions.find(s => s.id === selectedSessionId) ?? null) : null;
  // The per-row overflow menu. Only one is open at a time, and it is portaled to the body so the
  // list's scroll container cannot clip it.
  const [sessionMenu, setSessionMenu] = useState<{ sessionId: string; rect: DOMRect } | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  // Rename modal: the row it edits plus the draft. The draft is validated against the other rows'
  // names, so the current name is never reported as a duplicate of itself.
  const [renameSession, setRenameSession] = useState<Session | null>(null);
  const [renameName, setRenameName] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const renameIssues = sessionNameIssues(
    renameName,
    sessions.filter(session => session.id !== renameSession?.id).map(session => session.name),
  );
  const renameDirty = renameName !== renameSession?.name;
  const renameDisabled = renameBusy || renameIssues.length > 0 || !renameDirty;
  const [killConfirmId, setKillConfirmId] = useState<string | null>(null);
  const [unlinkConfirmId, setUnlinkConfirmId] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [killingId, setKillingId] = useState<string | null>(null);
  // Sessions whose Start or Reconnect click is still being handled. A start can wait seconds before its
  // engine exists, and a second click in that window is refused as "already starting" while the first
  // one proceeds.
  const [startingIds, setStartingIds] = useState<ReadonlySet<string>>(new Set());
  // Session config is not on the list payload — the API never returns the config column, so it is
  // fetched per session when the detail modal opens rather than N times to render the list.
  const [sessionConfig, setSessionConfig] = useState<SessionConfig | null>(null);
  // Ids of sessions with an auto-reject save in flight. Per session, because Close stays enabled while
  // one saves: the modal reopened for that session must stay locked, and another session's must not.
  const [savingConfigIds, setSavingConfigIds] = useState<ReadonlySet<string>>(new Set());
  const [proxySession, setProxySession] = useState<Session | null>(null);
  const [proxyInfo, setProxyInfo] = useState<SessionProxy | null>(null);
  const [proxyLoading, setProxyLoading] = useState(false);
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [proxyUrl, setProxyUrl] = useState('');
  const [proxyUrlError, setProxyUrlError] = useState<string | null>(null);
  // A failed read must not look like "no proxy configured": saving from that state would clear a
  // proxy, and the credentials with it, that the operator never got to see.
  const [proxyLoadFailed, setProxyLoadFailed] = useState(false);

  // Set while the last list read failed. Cleared as a read starts, so a connect that already triggered
  // a reload (onReconnect) is not followed by a second read from the recovery effect below.
  const listReadFailed = useRef(false);
  // The wait, in ms, the last failed read was told to observe (Retry-After on a throttled read).
  const listRetryAfterMs = useRef(0);
  // Spends the one retry the recovery effect below is allowed per connect. Given back by a read that
  // actually succeeded, so a later independent failure on the same connection is retried too.
  const retriedThisConnect = useRef(false);
  // List reads overlap (every status push that needs server fields starts one) and can answer out of
  // order, and a read is a snapshot from before any row the page wrote while it was in flight. So a
  // read is applied only if no newer read has been applied and no row was written since it started;
  // `rowWrites` counts those writes. A read that loses to a write is sent again, unless a newer read
  // is already on its way, so what it would have brought (a restriction, the rows after a socket gap)
  // still arrives. A read dropped for a newer applied one returns the rows the page holds; one dropped
  // while a newer read is in flight answers with that read (`latestList`), so a caller deciding on
  // server fields (the disconnect handler's engine check) never decides on rows a push wrote.
  const listRequest = useRef(0);
  const listApplied = useRef(0);
  const rowWrites = useRef(0);
  const latestList = useRef<Promise<Session[]>>(Promise.resolve([]));
  // The read the pushes of the current window share (see readForPush), until it is sent.
  const pushedRead = useRef<{ rows: Promise<Session[]>; timer: ReturnType<typeof setTimeout> } | null>(null);

  // Mirror the latest sessions in a ref so the WS handler can compare against the current status without
  // depending on `sessions` (which would churn the callback identity and re-subscribe the socket). Every
  // writer moves the ref in the same tick as its setState (a list read directly, row writes through
  // `updateSessions`), so a push handled before React re-renders sees what the last write produced. No
  // effect copies `sessions` back in: one flushing after such a push would move the ref to an older list.
  const sessionsRef = useRef<Session[]>([]);
  // A row write: applied to the ref now, and to state as a functional update, so it builds on every
  // write queued before it instead of replacing the list with an older copy.
  const updateSessions = useCallback((update: (list: Session[]) => Session[]) => {
    sessionsRef.current = update(sessionsRef.current);
    setSessions(update);
  }, []);

  const readSessions = useCallback(async (): Promise<Session[]> => {
    listReadFailed.current = false;
    let request = 0;
    try {
      // Background refetches — a websocket push, a mutation reloading the list — would otherwise
      // replace the whole page with a spinner for the length of a round-trip, so a restriction
      // arriving on a live page reads as a full reload.
      if (!initialLoadDone.current) setLoading(true);
      let data: Session[];
      for (;;) {
        request = ++listRequest.current;
        const writes = rowWrites.current;
        data = await sessionApi.list();
        if (request < listApplied.current) return sessionsRef.current;
        if (rowWrites.current === writes) break;
        // Only the most recently started read can hold the newest request, so this is never itself.
        if (request !== listRequest.current) return latestList.current;
        // A read pushes have queued since is sent after that write, so it brings what this one would have.
        if (pushedRead.current) return pushedRead.current.rows;
      }
      listApplied.current = request;
      sessionsRef.current = data;
      setSessions(data);
      // The list is current again, so an error left by an earlier failed read (or a create, whose toast
      // already reported it) no longer describes the page, and the recovery retry is available again.
      setError(null);
      setListFailed(false);
      retriedThisConnect.current = false;
      // Keep the shared React Query cache (read by the Dashboard via useSessionsQuery /
      // useSessionStatsQuery) in sync after this page's mutations reload local state — otherwise the
      // Dashboard shows stale session counts/status. This runs on every reload (mount / WS-failed /
      // mutation), which is harmless: the Sessions page holds no active observer on a ['sessions', …]
      // query, so invalidation only marks the shared cache stale (no refetch here, no loop) and the
      // Dashboard/other views refetch lazily on next mount. Prefix-matches every session-scoped key
      // (sessions, sessionStats, per-session groups/chats/templates).
      void invalidateSessionQueries(queryClient, queryKeys.sessions);
      return data;
    } catch (err) {
      // A failure older than a read already applied says nothing about the list on screen.
      if (request < listApplied.current) return sessionsRef.current;
      listReadFailed.current = true;
      listRetryAfterMs.current = ((err as { retryAfterSeconds?: number }).retryAfterSeconds ?? 0) * 1000;
      setError(err instanceof Error ? err.message : t('sessions.create.errorDefault'));
      setListFailed(true);
      return [];
    } finally {
      initialLoadDone.current = true;
      setLoading(false);
    }
  }, [t, queryClient]);
  const fetchSessions = useCallback(() => (latestList.current = readSessions()), [readSessions]);
  // A push needs only the server fields of a read that starts after it, so the pushes of one window share a read
  // sent when the window closes. One read per push sent a burst (every session coming back after a network drop)
  // past the gateway's limit on this route, 10 reads a second per client, and the newest read was the one refused.
  const readForPush = useCallback((): Promise<Session[]> => {
    if (!pushedRead.current) {
      let timer!: ReturnType<typeof setTimeout>;
      const rows = new Promise<void>(resolve => (timer = setTimeout(resolve, PUSHED_READ_WINDOW_MS))).then(() => {
        pushedRead.current = null;
        return fetchSessions();
      });
      pushedRead.current = { rows, timer };
    }
    return pushedRead.current.rows;
  }, [fetchSessions]);

  const {
    qrData,
    pairingMode,
    phoneNumber,
    pairingCode,
    requestingPairing,
    pairingError,
    setPhoneNumber,
    selectPairingTab,
    handleChangeNumber,
    handleGeneratePairingCode,
    handleShowQR,
    handleCloseQRModal,
    applyQrPush,
    dismissQrForSession,
    clearQrCodeForSession,
  } = useSessionPairing({ sessions, sessionsRef, reloadSessions: fetchSessions });

  // CRM-side assignment: which NGO owns this session, and which teams may open it.
  const [assignMeta, setAssignMeta] = useState<{
    ngos: OpenwaNgo[];
    stations: OpenwaStation[];
    teams: OpenwaTeam[];
    workers: OpenwaWorker[];
    departments: string[];
  }>({
    ngos: [],
    stations: [],
    teams: [],
    workers: [],
    departments: [],
  });
  const [assignments, setAssignments] = useState<Record<string, OpenwaAssignment[]>>({});
  const [createNgo, setCreateNgo] = useState('');
  const [createTeams, setCreateTeams] = useState<string[]>([]);
  const [createDepartment, setCreateDepartment] = useState('FRO');
  const [createMode, setCreateMode] = useState<'single' | 'multiple' | 'team' | 'all'>('team');
  const [createWorkerIds, setCreateWorkerIds] = useState<string[]>([]);
  const [assignTarget, setAssignTarget] = useState<Session | null>(null);
  const [assignNgo, setAssignNgo] = useState('');
  const [assignTeams, setAssignTeams] = useState<string[]>([]);
  const [assignDepartment, setAssignDepartment] = useState('FRO');
  const [assignMode, setAssignMode] = useState<'single' | 'multiple' | 'team' | 'all'>('team');
  const [assignWorkerIds, setAssignWorkerIds] = useState<string[]>([]);
  const [assignSaving, setAssignSaving] = useState(false);
  const [cloneSource, setCloneSource] = useState('');
  const [cloneSaving, setCloneSaving] = useState(false);
  const [assignMetaStatus, setAssignMetaStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [sessionNotes, setSessionNotes] = useState<Record<string, string>>({});
  const [noteTarget, setNoteTarget] = useState<Session | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteBusy, setNoteBusy] = useState(false);
  const notesRead = useRef(0);
  // Older list reads must never overwrite a newer one (mount + StrictMode + post-save reload).
  const assignmentsRead = useRef(0);

  const reloadAssignments = useCallback(async () => {
    const request = ++assignmentsRead.current;
    try {
      const data = await openwaAssignmentsApi.list();
      if (request !== assignmentsRead.current) return;
      const grouped: Record<string, OpenwaAssignment[]> = {};
      for (const row of data.assignments || []) {
        (grouped[row.session_id] ||= []).push(row);
      }
      setAssignments(grouped);
    } catch {
      /* Assignment metadata is auxiliary; a failed read must not block the session list. */
    }
  }, []);

  const loadAssignMeta = useCallback(async () => {
    setAssignMetaStatus('loading');
    try {
      const data = await openwaAssignmentsApi.meta();
      setAssignMeta({
        ngos: data.ngos || [],
        stations: data.stations || [],
        teams: data.teams || [],
        workers: data.workers || [],
        departments: data.departments || [],
      });
      setAssignMetaStatus('ready');
    } catch {
      // Keep the dialog honest: an empty NGO list must not silently look like
      // "there are no NGOs", or Create stays disabled with no explanation.
      setAssignMetaStatus('error');
    }
  }, []);

  const reloadNotes = useCallback(async () => {
    const request = ++notesRead.current;
    try {
      const data = await openwaAssignmentsApi.notes();
      if (request !== notesRead.current) return;
      const map: Record<string, string> = {};
      for (const [sessionId, row] of Object.entries(data.notes || {})) map[sessionId] = row.notes || '';
      setSessionNotes(map);
    } catch {
      /* Notes are auxiliary; a failed read must not block the session list. */
    }
  }, []);

  useEffect(() => {
    void loadAssignMeta();
    void reloadAssignments();
    void reloadNotes();
  }, [loadAssignMeta, reloadAssignments, reloadNotes]);

  // The overflow menu is anchored to a button's viewport rect, so a resize or scroll would leave
  // it pointing at the wrong place. Escape and the backdrop close it too.
  useEffect(() => {
    if (!sessionMenu) return undefined;
    const close = () => setSessionMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [sessionMenu]);

  const {
    showCreateModal,
    setShowCreateModal,
    newSessionName,
    setNewSessionName,
    useProxy,
    setUseProxy,
    proxyUrl: createProxyUrl,
    setProxyUrl: setCreateProxyUrl,
    creating,
    handleCreate,
  } = useSessionCreateForm({
    onCreated: newSession => {
      // Functional append: never capture a stale `sessions` (a WS or fetch between the await and the
      // setState would otherwise drop a row). Then invalidate the prefix so stats/groups/chats refresh.
      rowWrites.current += 1;
      updateSessions(current => [...current, newSession]);
      // A refused earlier attempt left its message in the banner; nothing re-reads the list after a
      // create, so clear it here. A failed list read keeps its banner.
      if (!listReadFailed.current) setError(null);
      void invalidateSessionQueries(queryClient, queryKeys.sessions);

      // The NGO + teams chosen in the create dialog are stored CRM-side against the
      // new session, so the number is reachable the moment the QR is scanned.
      if (createDepartment) {
        const department = createDepartment;
        const mode = createMode;
        const ngoId = departmentNeedsNgo(department) ? createNgo : undefined;
        const workerIds = createWorkerIds;
        const teams = mode === 'team' ? createTeams : [];
        setCreateNgo('');
        setCreateTeams([]);
        setCreateWorkerIds([]);
        void openwaAssignmentsApi
          .replaceAccess(newSession.id, {
            sessionName: newSession.name,
            department,
            mode,
            ngoId,
            workerIds,
            teams,
          })
          .then(reloadAssignments)
          .catch((err) =>
            toast.error('Assignment failed', err instanceof Error ? err.message : undefined),
          );
      }
    },
    // The hook's toast reports the refusal; a failed list read keeps the banner, since it still
    // describes the list on screen.
    onFailed: msg => {
      if (!listReadFailed.current) setError(msg);
    },
  });

  // Reconcile the LOCAL view with an authoritative Session response. The previous handlers discarded
  // the response and fabricated `{ status: 'disconnected' }`, losing phone:null, timestamps, and other
  // server-owned fields; this keeps the card and the selected-session modal byte-for-byte with the
  // server. Functional updates (no captured stale `sessions`) feed both the list and the selected row,
  // and the shared cache is reconciled + invalidated so sibling views refetch. The QR modal is cleared
  // (via the pairing hook's dismisser) when the session that owned it stops, so it never hangs on a
  // disconnected session's stale code.
  const applySessionResponse = useCallback(
    async (updated: Session) => {
      rowWrites.current += 1;
      updateSessions(current => replaceSession(current, updated));
      dismissQrForSession(updated.id);
      await reconcileSessionCache(queryClient, queryKeys.sessions, updated);
    },
    [queryClient, dismissQrForSession, updateSessions],
  );

  // A restriction push and a recovered socket mean the same thing to this page: the local list may be
  // behind the server, re-read it. (The badge renders from the server projection
  // `session.restriction`, and a restriction can arrive with no status transition at all, because the
  // Baileys reachout timelock rides a connect probe, so that push is purely a refetch signal.)
  const refetchSessions = useCallback(() => {
    void readForPush();
  }, [readForPush]);

  const { isConnected, connectionFailed, reconnect } = useSessionFeed({
    sessions,
    sessionsRef,
    onQRCode: applyQrPush,
    onSessionRestriction: refetchSessions,
    // Everything pushed during a socket gap is lost, and nothing else on this page re-reads the list
    // after mount, so a card would sit on its pre-gap status until the operator reloaded.
    onReconnect: refetchSessions,
    onSessionStatus: useCallback(
      (event: { sessionId: string; status: string }) => {
        const prev = sessionsRef.current.find(s => s.id === event.sessionId);
        // Some engines double-signal one transition; only react to an ACTUAL status change so the toast
        // and the failed-refresh don't fire on every redundant envelope. `updateSessions` moves the ref
        // synchronously, so a duplicate arriving before React re-renders is also caught.
        if (prev && prev.status === event.status) return;
        // A push for a row the page does not hold yet changes nothing, so it must not void the read
        // that is about to bring that row (the mount read, before any row is on screen).
        if (prev) rowWrites.current += 1;
        // Drop `engineLoaded` alongside the status patch: it is server-owned live state the status
        // envelope does not carry, so keeping the previous value would pair a fresh status with a
        // stale engine answer and the card could offer Start to a running session (or Unlink to one
        // with no engine). Clearing it makes isSessionStarted fall back to the status set until an
        // authoritative response arrives — and for `disconnected`, where that fallback is knowingly
        // wrong, the branch below refetches.
        updateSessions(current =>
          current.map(s =>
            s.id === event.sessionId ? { ...s, status: event.status as Session['status'], engineLoaded: undefined } : s,
          ),
        );
        // Mark the shared session queries stale so sibling views refetch — but ONLY on a real
        // transition (the dedup guard above already swallows the redundant double-signals, so this
        // does not re-invalidate on duplicate envelopes).
        void invalidateSessionQueries(queryClient, queryKeys.sessions);
        if (event.status === 'ready') {
          // Refresh so the card picks up the phone and lastActive the gateway writes on READY.
          void readForPush();
          toast.success(t('sessions.toasts.readyTitle'), t('sessions.toasts.readyDesc'));
        } else if (event.status === 'disconnected') {
          // Refresh so the card picks up `engineLoaded` from the API. `disconnected` is the one status
          // that means two different things — an engine still registered through its automatic
          // reconnect backoff, or a session stopped with no engine at all — and only the server can
          // say which, so the offered actions must not be guessed from the status here.
          // The same answer decides whether an open QR modal for it can be closed outright.
          // Either way the code on screen was minted by a connection that is now gone, so blank it
          // first: scanning it cannot work, and the modal shows its loading state until the session
          // is back at `qr_ready` with a fresh one.
          clearQrCodeForSession(event.sessionId);
          void readForPush().then(rows => {
            if (rows.find(s => s.id === event.sessionId)?.engineLoaded === false) {
              // Only if nothing arrived while the answer was in flight: a reconnect that completed
              // in that window has already pushed a fresh code into the modal blanked above, and
              // that code is scannable.
              dismissQrForSession(event.sessionId, true);
            }
          });
          toast.warning(t('sessions.toasts.disconnectedTitle'), t('sessions.toasts.disconnectedDesc'));
        } else if (event.status === 'action_required') {
          // Refresh so the card picks up the lastError reason (what the operator must do) from the API.
          void readForPush();
          toast.warning(t('sessions.toasts.actionRequiredTitle'), t('sessions.toasts.actionRequiredDesc'));
        } else if (event.status === 'failed') {
          // Refresh so the card picks up the lastError reason from the API. Every FAILED write evicts the
          // engine, so an open QR modal for this session can never show a code: close it, uncovering the card.
          void readForPush();
          dismissQrForSession(event.sessionId);
          toast.error(t('sessions.toasts.failedTitle'), t('sessions.toasts.failedDesc'));
        } else if (event.status === 'initializing' && prev?.status === 'qr_ready') {
          // The wait to be linked ended with its connection (on Baileys also a pairing code left unused for five
          // minutes), and the session registers again with a new QR. Neither the QR nor a pairing code on screen can
          // link any more. From authenticating the code was used, and the modal closes on the ready that follows.
          clearQrCodeForSession(event.sessionId);
        }
      },
      [toast, t, readForPush, queryClient, dismissQrForSession, clearQrCodeForSession, updateSessions],
    ),
  });

  useEffect(() => {
    fetchSessions();
    // A read still waiting for its window goes with the page, so nothing reads the list for a page that is gone.
    return () => clearTimeout(pushedRead.current?.timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The CRM has no gateway socket (the API key stays server-side), so poll the list to keep statuses,
  // phone numbers and last-active times current.
  useEffect(() => {
    const timer = setInterval(() => {
      void fetchSessions();
    }, 10000);
    return () => clearInterval(timer);
  }, [fetchSessions]);

  // A connected feed means the gateway answers again, but the feed only reports a RECONNECT: a first
  // connect that lands after socket.io's own retries (the gateway was restarting at mount) fires no
  // onReconnect, and no status push re-reads the list, so the failed mount read would stay on screen
  // with no cards. `error` is a dependency so a read that fails after the connect is retried too, but
  // only once per connect: failures whose messages differ (a 502, then a 504) would otherwise each
  // change `error` and re-read the list with no backoff for as long as the upstream stays down. The
  // allowance (declared with `listReadFailed` above) is given back by a successful read, so the loop
  // stays closed while a later failure on the same connection is still retried. A refused read names its wait
  // (Retry-After), and a retry sent sooner is refused in the same window, so the retry waits it out. It goes through
  // readForPush, so it shares the read a connect's onReconnect has queued instead of adding one.
  useEffect(() => {
    if (!isConnected) {
      retriedThisConnect.current = false;
      return;
    }
    if (!listReadFailed.current || retriedThisConnect.current) return;
    retriedThisConnect.current = true;
    let asked = false;
    const timer = setTimeout(() => {
      asked = true;
      void readForPush();
    }, listRetryAfterMs.current);
    // Cleared before it asked (another failure changed `error`, or the page closed), the retry is not spent.
    return () => {
      clearTimeout(timer);
      if (!asked) retriedThisConnect.current = false;
    };
  }, [isConnected, error, readForPush]);

  const handleDelete = async (id: string) => {
    // The confirm modal stays open until the request answers, so a double-click would delete twice and
    // report the second, failed delete after the first one's success.
    if (deletingId) return;
    setDeletingId(id);
    const session = sessions.find(s => s.id === id);
    try {
      await sessionApi.delete(id);
      // Keep the NGO/station rows. A blocked number is replaced and the new
      // session copies them; deleting the rows here is what used to force a
      // manual reassignment of every station.
      await reloadAssignments();
      // Functional removal (no stale `sessions` capture), then invalidate the prefix.
      rowWrites.current += 1;
      updateSessions(current => current.filter(s => s.id !== id));
      await invalidateSessionQueries(queryClient, queryKeys.sessions);
      toast.success(
        t('sessions.delete.successTitle'),
        session
          ? t('sessions.delete.successDescNamed', { name: session.name })
          : t('sessions.delete.successDescGeneric'),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('sessions.delete.errorDefault');
      console.error('Failed to delete:', err);
      toast.error(t('sessions.delete.errorTitle'), msg);
    } finally {
      setDeletingId(null);
      setDeleteConfirmId(null);
    }
  };

  const openRename = (session: Session) => {
    setRenameSession(session);
    setRenameName(session.name);
  };

  const handleRename = async () => {
    if (!renameSession || renameDisabled) return;
    setRenameBusy(true);
    try {
      const updated = await sessionApi.updateDetails(renameSession.id, {
        name: renameName,
      });
      rowWrites.current += 1;
      updateSessions(current => replaceSession(current, updated));
      await invalidateSessionQueries(queryClient, queryKeys.sessions);
      toast.success(t('sessions.rename.successTitle'), t('sessions.rename.successDesc', { name: updated.name }));
      setRenameSession(null);
    } catch (err) {
      toast.error(
        t('sessions.rename.errorTitle'),
        err instanceof Error && err.message ? err.message : t('common.unknownError'),
      );
    } finally {
      setRenameBusy(false);
    }
  };

  // Session notes: everything an operator wants the next person to know about this number
  // ("SIM with Sakshi", "don't unlink, bank OTP"), stored on the CRM side.
  const openNotes = (session: Session) => {
    setNoteTarget(session);
    setNoteDraft(sessionNotes[session.id] || '');
  };

  const handleSaveNote = async () => {
    if (!noteTarget) return;
    setNoteBusy(true);
    try {
      await openwaAssignmentsApi.saveNote(noteTarget.id, noteDraft, noteTarget.name);
      setSessionNotes(prev => ({ ...prev, [noteTarget.id]: noteDraft.trim() ? noteDraft : '' }));
      toast.success('Note saved', noteDraft.trim() ? 'The note was updated.' : 'The note was cleared.');
      setNoteTarget(null);
    } catch (err) {
      toast.error('Could not save the note', err instanceof Error && err.message ? err.message : t('common.unknownError'));
    } finally {
      setNoteBusy(false);
    }
  };

  // Start and Reconnect only render for a card with no engine behind it, so they always call the
  // gateway. A leftover `initializing` or `qr_ready` status (a node that died mid-pairing) is no reason
  // to open the QR modal instead: GET /qr answers 400 until something starts the session.
  const handleStart = async (id: string) => {
    setStartingIds(current => new Set(current).add(id));
    try {
      // Use the authoritative response instead of fabricating a status. The old code wrote a local
      // `status: 'connecting'` — a value the gateway never emits — while keeping every other field
      // from before the start, which now includes `engineLoaded` and would leave the card offering
      // Start for a session that just acquired an engine.
      const started = await sessionApi.start(id);
      rowWrites.current += 1;
      updateSessions(current => replaceSession(current, started));
      // A 200 does not promise the engine is still there when the list is read back: a concurrent stop
      // retires the start, and an engine can fail right after answering. Skip the modal when the re-read
      // shows the session without one. A failed re-read gives no answer, so the start's success decides.
      const row = (await fetchSessions()).find(s => s.id === id);
      // A session that came back already linked has nothing to scan. Decided from the re-read rather
      // than left to handleShowQR's own guard, which reads the sessions state this render still
      // holds: that state predates both the start response and the re-read, so it would let the
      // modal open over a connected session and then poll for a QR that can never arrive. A stopped session keeps
      // its link, and a start answers before the engine connects, so `initializing` with a phone is linked too.
      if (row?.status === 'ready') return;
      if (!row || (isSessionStarted(row) && awaitsPairing(row))) handleShowQR(id);
    } catch (err) {
      console.error('Failed to start:', err);
      // A credential teardown for this name is still settling — the backend fails closed with 409 +
      // SESSION_NAME_TEARDOWN_PENDING. It is retryable, so warn with the server message and do NOT
      // open a QR modal (there is no engine to scan yet). Any other start error re-reads the list. An
      // engine that is still coming up (a reverse proxy timing out a slow start) gets the QR modal. A
      // start that left no engine gets the gateway's answer instead: the modal's poll waits for a qr_ready
      // that cannot arrive, so it would spin until closed, over the card's error row or, for a refusal that
      // records nothing (the concurrency cap), with the reason only in the console.
      const code = (err as { code?: string } | null | undefined)?.code;
      if (code === 'SESSION_NAME_TEARDOWN_PENDING') {
        const msg = err instanceof Error && err.message ? err.message : t('sessions.start.teardownPending');
        toast.warning(t('sessions.start.teardownPendingTitle'), msg);
        await fetchSessions();
        return;
      }
      const fresh = await fetchSessions();
      const current = fresh.find(s => s.id === id);
      if (current && isSessionStarted(current)) {
        if (awaitsPairing(current)) handleShowQR(id);
        return;
      }
      // The answer to this request, not the row's lastError: that is shown on the card, and it can be the
      // terse cause behind a diagnostic 504 or a reason left from an earlier attempt.
      toast.error(
        t('sessions.start.errorTitle'),
        err instanceof Error && err.message ? err.message : t('common.unknownError'),
      );
    } finally {
      setStartingIds(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  // Load the config when the detail modal opens and drop it when it closes, so a value fetched for
  // one session can never render against another. A toggle's answer checks `configSessionId` for the
  // same reason: Close stays enabled while it saves, so another session's modal may be open by then.
  const configSessionId = useRef<string | null>(null);
  useEffect(() => {
    configSessionId.current = selectedSessionId;
    setSessionConfig(null);
    if (!selectedSessionId) return;
    let cancelled = false;
    sessionApi
      .getConfig(selectedSessionId)
      .then(cfg => {
        if (!cancelled) setSessionConfig(cfg);
      })
      .catch(() => {
        // Leave the row absent rather than defaulting the toggle to off: rendering it off would
        // assert that auto-reject is disabled for a session we failed to ask about.
      });
    return () => {
      cancelled = true;
    };
  }, [selectedSessionId]);

  const handleAutoRejectToggle = async (next: boolean) => {
    if (!selectedSessionId || !sessionConfig) return;
    const id = selectedSessionId;
    const previous = sessionConfig;
    setSessionConfig({ ...sessionConfig, autoRejectCalls: next });
    setSavingConfigIds(current => new Set(current).add(id));
    try {
      const saved = await sessionApi.updateConfig(id, { autoRejectCalls: next });
      if (configSessionId.current === id) setSessionConfig(saved);
    } catch (err) {
      // Revert: an optimistic toggle left flipped would tell the operator calls are being rejected
      // when the gateway never accepted the change.
      if (configSessionId.current === id) setSessionConfig(previous);
      toast.error(t('sessions.details.autoRejectCalls'), err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      setSavingConfigIds(current => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  };

  const proxySessionId = proxySession?.id ?? null;
  // Cancel stays enabled while a save runs, so a save that answers after its modal closed must neither
  // close nor unlock whichever proxy modal is open by then.
  const proxyVisit = useRef(0);
  useEffect(() => {
    proxyVisit.current += 1;
    setProxySaving(false);
    setProxyInfo(null);
    setProxyEnabled(false);
    setProxyUrl('');
    setProxyUrlError(null);
    setProxyLoadFailed(false);
    if (!proxySessionId) return;
    let cancelled = false;
    setProxyLoading(true);
    sessionApi
      .getProxy(proxySessionId)
      .then(data => {
        if (cancelled) return;
        setProxyInfo(data);
        setProxyEnabled(data.enabled);
      })
      .catch(err => {
        if (!cancelled) {
          setProxyLoadFailed(true);
          toast.error(t('dashboard.loadError'), err instanceof Error ? err.message : t('common.unknownError'));
        }
      })
      .finally(() => {
        if (!cancelled) setProxyLoading(false);
      });
    return () => {
      cancelled = true;
      proxyVisit.current += 1;
    };
    // Only the session being edited belongs in here. `t` and `toast` are recreated on every render of
    // their providers (ToastContext hands out a fresh object literal), so listing them re-runs this
    // effect whenever any toast appears or auto-dismisses, wiping the URL mid-typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proxySessionId]);

  const handleProxySave = async () => {
    if (!proxySession) return;
    if (proxyEnabled) {
      const trimmed = proxyUrl.trim();
      if (!trimmed && !proxyInfo?.enabled) {
        setProxyUrlError(t('sessions.proxy.invalidUrl'));
        return;
      }
      if (trimmed && !isValidProxyUrl(trimmed)) {
        setProxyUrlError(t('sessions.proxy.invalidUrl'));
        return;
      }
    }
    setProxyUrlError(null);
    const id = proxySession.id;
    const visit = proxyVisit.current;
    setProxySaving(true);
    try {
      if (!proxyEnabled) {
        await sessionApi.updateProxy(id, { proxyUrl: null });
      } else if (proxyUrl.trim()) {
        await sessionApi.updateProxy(id, { proxyUrl: proxyUrl.trim() });
      } else if (proxyInfo?.enabled) {
        setProxySession(null);
        return;
      } else {
        return;
      }
      toast.success(t('sessions.proxy.saveSuccessTitle'), t('sessions.proxy.saveSuccess'));
      if (proxyVisit.current === visit) setProxySession(null);
    } catch (err) {
      toast.error(t('sessions.proxy.saveError'), err instanceof Error ? err.message : t('common.unknownError'));
    } finally {
      if (proxyVisit.current === visit) setProxySaving(false);
    }
  };

  const handleStop = async (id: string) => {
    try {
      const updated = await sessionApi.stop(id);
      await applySessionResponse(updated);
    } catch (err) {
      console.error('Failed to stop:', err);
      toast.error(t('sessions.toasts.stopFailedTitle'), err instanceof Error ? err.message : t('common.unknownError'));
      // The error response carries no Session body, so re-fetch the authoritative state — phone:null
      // and the real status come from the list endpoint, not the error envelope.
      await fetchSessions();
    }
  };

  const handleForceKill = async (id: string) => {
    // Same double-click guard as handleDelete.
    if (killingId) return;
    setKillingId(id);
    try {
      const updated = await sessionApi.forceKill(id);
      await applySessionResponse(updated);
      toast.success(t('sessions.forceKill.successTitle'), t('sessions.forceKill.success'));
    } catch (err) {
      console.error('Failed to force-kill:', err);
      // 502 + SESSION_FORCE_KILL_INCOMPLETE: the session is stopped, but the engine process may still
      // run. Show the gateway's guidance (restart the node). Any other error, a reverse-proxy 502
      // without that code included, stays generic.
      const incomplete = (err as { code?: string } | null)?.code === 'SESSION_FORCE_KILL_INCOMPLETE';
      toast.error(
        t('sessions.forceKill.failedTitle'),
        incomplete && err instanceof Error && err.message ? err.message : t('sessions.forceKill.failed'),
      );
      await fetchSessions();
    } finally {
      setKillingId(null);
      setKillConfirmId(null);
    }
  };

  const handleUnlink = async (id: string) => {
    // Guard against a second concurrent request: the button is disabled while in flight, but a
    // rapid double-click would otherwise fire overlapping logouts and race the teardown tracking.
    if (unlinkingId) return;
    setUnlinkingId(id);
    try {
      const updated = await sessionApi.logout(id);
      await applySessionResponse(updated);
      toast.success(t('sessions.unlink.successTitle'), t('sessions.unlink.success'));
    } catch (err) {
      console.error('Failed to unlink:', err);
      // The error response carries no Session body, so re-fetch authoritative state regardless of
      // how we classify the toast — phone:null/status come from the list endpoint.
      await fetchSessions();
      const kind = classifyUnlinkError(err);
      if (kind === 'incomplete') {
        // 502 + SESSION_LOGOUT_INCOMPLETE — the session stopped locally but the unlink operation is
        // incomplete. Surface the server's specific message/retry guidance as a warning, not an error.
        const msg = err instanceof Error && err.message ? err.message : t('sessions.unlink.incomplete');
        toast.warning(t('sessions.unlink.incompleteTitle'), msg);
      } else if (kind === 'notLinked') {
        // 409: the session has no linked device, so there was nothing to unlink. The gateway's message says it was
        // stopped and to start or delete it instead.
        toast.error(t('sessions.unlink.failedTitle'), err instanceof Error ? err.message : t('sessions.unlink.failed'));
      } else {
        // A reverse-proxy 502 (bare or JSON without the exact code) may never have reached the
        // gateway, so nothing was stopped — generic failure, not retry guidance.
        toast.error(t('sessions.unlink.failedTitle'), t('sessions.unlink.failed'));
      }
    } finally {
      setUnlinkConfirmId(null);
      setUnlinkingId(null);
    }
  };

  const openAssign = (session: Session) => {
    const list = assignments[session.id] || [];
    const ngoId = list[0]?.ngo_id || '';
    setAssignTarget(session);
    setAssignNgo(ngoId);
    setAssignTeams([
      ...new Set(list.filter((row) => row.ngo_id === ngoId).flatMap((row) => row.teams || [])),
    ]);
    setAssignDepartment('FRO');
    setAssignMode('team');
    setAssignWorkerIds([]);
    setAssignDepartment('FRO');
    setAssignMode('team');
    setAssignWorkerIds([]);
    if (assignMetaStatus !== 'ready') void loadAssignMeta();
    void openwaAssignmentsApi
      .access(session.id)
      .then(({ access }) => {
        if (!access) return;
        const department = access.department || 'FRO';
        setAssignDepartment(department);
        setAssignMode(
          (access.mode || (department === 'FRO' ? 'team' : 'single')) as
            | 'single'
            | 'multiple'
            | 'team'
            | 'all',
        );
        if (access.ngoId) setAssignNgo(access.ngoId);
        setAssignTeams(access.teams || []);
        setAssignWorkerIds(
          (access.workers || [])
            .filter(
              (worker) =>
                String(worker.department || '').trim().toUpperCase() ===
                department.trim().toUpperCase(),
            )
            .map((worker) => worker.id),
        );
      })
      .catch(() => {
        /* Keep the team editor usable when access metadata is unavailable. */
      });
  };

  const saveAccess = async () => {
    if (!assignTarget || !assignDepartment) return;
    if (assignDepartment === 'FRO' && !assignNgo) {
      toast.error('Select an NGO', 'FRO access belongs to one NGO.');
      return;
    }
    if (assignMode !== 'team' && assignMode !== 'all' && assignWorkerIds.length === 0) {
      toast.error('Select at least one member');
      return;
    }
    setAssignSaving(true);
    try {
      const result = await openwaAssignmentsApi.replaceAccess(assignTarget.id, {
        sessionName: assignTarget.name,
        department: assignDepartment,
        mode: assignMode,
        ngoId: departmentNeedsNgo(assignDepartment) ? assignNgo : undefined,
        workerIds: assignWorkerIds,
        teams: assignMode === 'team' ? assignTeams : [],
      });
      await reloadAssignments();
      const saved = result?.access;
      const count =
        saved?.mode === 'team'
          ? `${saved.teams.length} team${saved.teams.length === 1 ? '' : 's'}`
          : saved?.mode === 'all'
            ? 'all members'
            : `${saved?.workers.length || assignWorkerIds.length} member${
                (saved?.workers.length || assignWorkerIds.length) === 1 ? '' : 's'
              }`;
      toast.success(
        'Access saved',
        `${assignDepartment}${assignDepartment === 'FRO' ? ` · ${assignMode}` : ''} · ${count}`,
      );
      setAssignTarget(null);
    } catch (err) {
      toast.error('Could not save access', err instanceof Error ? err.message : undefined);
    } finally {
      setAssignSaving(false);
    }
  };

  // Switching the NGO in the dialog loads that NGO's saved teams, so one number can
  // be assigned to several NGOs without losing the others (each save touches one NGO).
  const selectAssignNgo = (ngoId: string) => {
    setAssignNgo(ngoId);
    const list = assignTarget ? assignments[assignTarget.id] || [] : [];
    setAssignTeams([
      ...new Set(list.filter((row) => row.ngo_id === ngoId).flatMap((row) => row.teams || [])),
    ]);
  };

  const saveAssignment = async () => {
    if (!assignTarget || !assignNgo) return;
    setAssignSaving(true);
    try {
      await openwaAssignmentsApi.replace(assignTarget.id, {
        sessionName: assignTarget.name,
        ngoId: assignNgo,
        teams: assignTeams,
      });
      await reloadAssignments();

      // Keep a team-prefixed session name in step with the assigned team: UCS4-771
      // moved to UCS1 becomes UCS1-771. Only the TEAM-123 shape is touched, and a
      // rename failure never undoes the assignment.
      let savedName = assignTarget.name;
      const firstTeam = assignTeams[0];
      const match = String(assignTarget.name || '').match(/^([A-Za-z]+\d+)-(\d{3})$/);
      if (firstTeam && match && match[1].toUpperCase() !== firstTeam.toUpperCase()) {
        savedName = `${firstTeam.toUpperCase()}-${match[2]}`;
        try {
          const renamed = await sessionApi.updateDetails(assignTarget.id, { name: savedName });
          rowWrites.current += 1;
          updateSessions(current => replaceSession(current, renamed));
          await invalidateSessionQueries(queryClient, queryKeys.sessions);
        } catch {
          savedName = assignTarget.name;
        }
      }

      toast.success(
        'Assignments saved',
        assignTeams.length
          ? `${savedName}: ${assignTeams.length} team${assignTeams.length === 1 ? '' : 's'}`
          : `${savedName}: access removed for this NGO`,
      );
      setAssignTarget(null);
    } catch (err) {
      toast.error('Assignment failed', err instanceof Error ? err.message : undefined);
    } finally {
      setAssignSaving(false);
    }
  };

  const clearAssignment = async () => {
    if (!assignTarget) return;
    setAssignSaving(true);
    try {
      await openwaAssignmentsApi.unassign(assignTarget.id);
      await reloadAssignments();
      toast.success('Assignment removed');
      setAssignTarget(null);
    } catch (err) {
      toast.error('Could not remove the assignment', err instanceof Error ? err.message : undefined);
    } finally {
      setAssignSaving(false);
    }
  };

  // A blocked number is replaced by a new session. Copying the old team setup means
  // the admin never has to tick the teams again.
  const copyStationsFrom = async (oldSessionId: string) => {
    if (!assignTarget || !oldSessionId) return;
    setCloneSaving(true);
    try {
      const result = await openwaAssignmentsApi.cloneFrom(assignTarget.id, oldSessionId, {
        sessionName: assignTarget.name,
      });
      const ngoForTeams = assignNgo || (result.assignments || [])[0]?.ngo_id || '';
      if (!assignNgo && ngoForTeams) setAssignNgo(ngoForTeams);
      const copied = (result.assignments || []).filter((row) => row.ngo_id === ngoForTeams);
      setAssignTeams([...new Set(copied.flatMap((row) => row.teams || []))]);
      await reloadAssignments();
      toast.success('Assignments copied', 'The new number now serves the same teams');
      setCloneSource('');
    } catch (err) {
      toast.error('Could not copy the assignments', err instanceof Error ? err.message : undefined);
    } finally {
      setCloneSaving(false);
    }
  };

  const assignmentNgos = (sessionId: string): string[] => {
    const list = assignments[sessionId] || [];
    return [
      ...new Set(
        list.map(row => row.ngo_name || row.ngo_id).filter((name): name is string => !!name),
      ),
    ];
  };

  const assignmentTeams = (sessionId: string): string[] => {
    const list = assignments[sessionId] || [];
    const teams = list.flatMap(row => row.teams || []);
    if (teams.length) return [...new Set(teams)];
    const departments = list.flatMap(row => row.departments || []);
    if (departments.length) return [...new Set(departments)];
    // A number that still uses the old station model: its stations are the access.
    return [
      ...new Set(
        list.flatMap(row => row.stations || (row.station ? [row.station] : [])),
      ),
    ];
  };

  // Everything the old icon row offered, as menu entries. The order is the order an operator
  // reaches for them: pair/rename/assign first, lifecycle next, destructive last.
  const sessionMenuActions = (session: Session) => {
    const actions: {
      key: string;
      label: string;
      icon: LucideIcon;
      disabled?: boolean;
      danger?: boolean;
      run: () => void;
    }[] = [];

    if (awaitsPairing(session) && canWrite) {
      actions.push({
        key: 'qr',
        label: session.status === 'qr_ready' ? t('sessions.qr.showQr') : t('sessions.qr.loading'),
        icon: QrCode,
        disabled: session.status !== 'qr_ready',
        run: () => handleShowQR(session.id),
      });
    }
    if (canWrite) {
      actions.push({
        key: 'rename',
        label: t('sessions.actions.rename'),
        icon: Pencil,
        run: () => openRename(session),
      });
    }
    if (canCreate) {
      actions.push({
        key: 'assign',
        label: assignments[session.id]?.length ? 'Reassign' : 'Assign',
        icon: MapPin,
        run: () => openAssign(session),
      });
    }
    actions.push({
      key: 'notes',
      label: sessionNotes[session.id] ? 'Edit note' : 'Notes',
      icon: StickyNote,
      run: () => openNotes(session),
    });
    if (canWrite && isSessionStarted(session)) {
      actions.push({
        key: 'stop',
        label: t('sessions.actions.stop'),
        icon: Square,
        run: () => handleStop(session.id),
      });
    } else if (canWrite && (session.status === 'created' || session.status === 'disconnected')) {
      actions.push({
        key: 'start',
        label: t('sessions.actions.start'),
        icon: Play,
        disabled: startingIds.has(session.id),
        run: () => handleStart(session.id),
      });
    } else if (canWrite) {
      actions.push({
        key: 'reconnect',
        label: t('sessions.actions.reconnect'),
        icon: RefreshCw,
        disabled: startingIds.has(session.id),
        run: () => handleStart(session.id),
      });
    }
    if (canUnlinkSession(session, canWrite)) {
      actions.push({
        key: 'unlink',
        label: t('sessions.actions.unlink'),
        icon: Unlink,
        danger: true,
        run: () => setUnlinkConfirmId(session.id),
      });
    }
    if (canWrite) {
      actions.push({
        key: 'delete',
        label: t('sessions.actions.delete'),
        icon: Trash2,
        danger: true,
        run: () => setDeleteConfirmId(session.id),
      });
    }
    if (canForceKillSession(session, canWrite)) {
      actions.push({
        key: 'kill',
        label: t('sessions.actions.killStuck'),
        icon: Skull,
        danger: true,
        run: () => setKillConfirmId(session.id),
      });
    }
    return actions;
  };

  const menuSession = sessionMenu ? (sessions.find(s => s.id === sessionMenu.sessionId) ?? null) : null;
  const menuActions = menuSession ? sessionMenuActions(menuSession) : [];
  const menuHeight = menuActions.length * 34 + 8;
  const menuTop = sessionMenu
    ? sessionMenu.rect.bottom + 4 + menuHeight > window.innerHeight
      ? Math.max(8, sessionMenu.rect.top - menuHeight - 4)
      : sessionMenu.rect.bottom + 4
    : 0;
  const menuLeft = sessionMenu
    ? Math.max(8, Math.min(window.innerWidth - 218, sessionMenu.rect.right - 210))
    : 0;

  // Legacy station grants still attached to the selected NGO, shown as a note: saving
  // teams replaces them, so the dialog says so before the save.
  const legacyStationsForNgo = assignTarget
    ? [
        ...new Set(
          (assignments[assignTarget.id] || [])
            .filter((row) => row.ngo_id === assignNgo)
            .flatMap((row) => row.stations || (row.station ? [row.station] : [])),
        ),
      ]
    : [];

  // Other numbers that already have teams or stations: the source of a "blocked
  // number" copy, so a replacement session does not start from an empty assignment.
  const cloneCandidates = useMemo(() => {
    const target = assignTarget?.id;
    return Object.entries(assignments)
      .filter(([id, rows]) =>
        id !== target &&
        rows.some((row) => (row.teams?.length || 0) + (row.stations?.length || 0) > 0),
      )
      .map(([id, rows]) => ({
        id,
        name: rows[0]?.session_name || id,
        count: rows.reduce(
          (total, row) => total + (row.teams?.length || 0) + (row.stations?.length || 0),
          0,
        ),
      }));
  }, [assignments, assignTarget?.id]);

  // Members offered for the selected department (FRO included).
  const assignDepartmentWorkers = assignMeta.workers.filter(
    (worker) =>
      String(worker.department || '').trim().toUpperCase() ===
      assignDepartment.trim().toUpperCase(),
  );
  const createDepartmentWorkers = assignMeta.workers.filter(
    (worker) =>
      String(worker.department || '').trim().toUpperCase() ===
      createDepartment.trim().toUpperCase(),
  );

  const pairingPhoneInvalid = pairingPhoneRefused(phoneNumber);

  // NGOs the filter offers: the active list plus any NGO an existing assignment names (an
  // inactive NGO can still own a number), and "No NGO" for a session with no assignment at all.
  const ngoFilterOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const ngo of assignMeta.ngos) byId.set(ngo.id, ngo.name || ngo.code || ngo.id);
    for (const rows of Object.values(assignments)) {
      for (const row of rows) {
        if (row.ngo_id && !byId.has(row.ngo_id)) byId.set(row.ngo_id, row.ngo_name || row.ngo_id);
      }
    }
    return [
      { value: 'all', label: 'All NGOs' },
      ...[...byId.entries()]
        .map(([id, label]) => ({ value: id, label }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      { value: 'none', label: 'No NGO' },
    ];
  }, [assignMeta.ngos, assignments]);

  // Search covers the assignment too: typing an FRO/agent, station, NGO or phone number finds
  // every number that matches, not only the gateway session name.
  const filteredSessions = filterSessions(sessions, searchQuery, statusFilter, session => {
    const rows = assignments[session.id] || [];
    return [
      session.androidName,
      session.phone,
      String(session.phone || '').replace(/\D/g, ''),
      ...rows.flatMap(row => [
        row.ngo_name,
        ...(row.teams || []),
        ...(row.stations || (row.station ? [row.station] : [])),
        row.fro_name,
        row.fro_login_id,
      ]),
    ]
      .filter(Boolean)
      .join(' ');
  }).filter(session => {
    if (ngoFilter === 'all') return true;
    const rows = assignments[session.id] || [];
    if (ngoFilter === 'none') return rows.length === 0;
    return rows.some(row => row.ngo_id === ngoFilter);
  });
  // A failed read says nothing about how many sessions there are: with none held, the banner is the only message.
  const listUnknown = listFailed && sessions.length === 0;
  const existingSessionNames = useMemo(() => sessions.map(s => s.name), [sessions]);
  // Auto session name: the ticked team (or the NGO when no team is picked) plus a random
  // 3-digit suffix, e.g. UCS1-482. Retries on a collision so Create is never blocked by a
  // name another session already holds.
  useEffect(() => {
    if (!showCreateModal) return;
    const ngo = assignMeta.ngos.find(item => item.id === createNgo);
    const source =
      createTeams[0] ||
      ngo?.code ||
      ngo?.name ||
      (createDepartment !== 'FRO' ? createDepartment : 'WA');
    const prefix = String(source).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 30) || 'WA';
    let candidate = '';
    for (let attempt = 0; attempt < 25; attempt += 1) {
      candidate = `${prefix}-${Math.floor(100 + Math.random() * 900)}`;
      if (!existingSessionNames.includes(candidate)) break;
    }
    setNewSessionName(candidate);
  }, [showCreateModal, createNgo, createTeams, createDepartment, assignMeta.ngos, existingSessionNames]);
  // One term: isValidProxyUrl rejects '' too, so the emptiness check was redundant, and its
  // `string && boolean` shape widened this to `boolean | ""`, which the disabled prop rejects.
  const createProxyInvalid = useProxy && !isValidProxyUrl(createProxyUrl.trim());
  // Shared by the Create button and the name field's Enter key, which would otherwise post a name
  // the button refuses, or post the same name twice while the first create is in flight.
  const createAccessReady = departmentNeedsNgo(createDepartment)
    ? Boolean(createNgo) &&
      (createDepartment === 'FRO' && createMode === 'team'
        ? createTeams.length > 0
        : createWorkerIds.length > 0)
    : createMode === 'all' || createWorkerIds.length > 0;
  const createDisabled =
    creating ||
    !canCreateSession(newSessionName, existingSessionNames) ||
    createProxyInvalid ||
    !createAccessReady;

  if (loading) {
    return (
      <div
        className="sessions-page"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '400px' }}
      >
        <Loader2 className="animate-spin" size={32} />
      </div>
    );
  }

  return (
    <div className="sessions-page">
      <PageHeader
        title={t('sessions.title')}
        subtitle={t('sessions.subtitle')}
        actions={
          canCreate && (
            <button
              className="btn-primary"
              onClick={() => {
                setShowCreateModal(true);
                // A failed/earlier empty load must not leave the NGO dropdown unusable.
                if (assignMetaStatus !== 'ready') void loadAssignMeta();
              }}
            >
              <Plus size={18} />
              {t('sessions.newSession')}
            </button>
          )
        }
      />

      {/* The live feed is dead until the operator retries: the socket exhausted its attempts, or the
          server closed it. Without this the cards freeze on their last pushed status and a session
          that has since dropped is indistinguishable from a healthy idle page. */}
      {connectionFailed && (
        <div className="error-banner" role="alert">
          <AlertCircle size={20} />
          <span className="error-banner-text">{t('sessions.feedDisconnected')}</span>
          <button className="btn-secondary" style={{ marginInlineStart: 'auto' }} onClick={reconnect}>
            {t('common.refresh')}
          </button>
        </div>
      )}

      <div className="filters-bar">
        <div className="search-input">
          <Search size={18} />
          <input
            type="text"
            placeholder={t('sessions.searchPlaceholder')}
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
          />
        </div>

        <div className="filter-group">
          <Filter size={16} />
          <CustomSelect
            value={statusFilter}
            onChange={setStatusFilter}
            options={[
              { value: 'all', label: t('sessions.filter.all') },
              { value: 'active', label: t('sessions.filter.active') },
              { value: 'inactive', label: t('sessions.filter.inactive') },
              { value: 'connecting', label: t('sessions.filter.connecting') },
            ]}
            ariaLabel={t('sessions.details.status')}
          />
        </div>

        <div className="filter-group">
          <Building2 size={16} />
          <CustomSelect
            value={ngoFilter}
            onChange={setNgoFilter}
            options={ngoFilterOptions}
            ariaLabel="NGO"
          />
        </div>
      </div>

      {error && (
        <div
          style={{
            background: 'rgba(239, 68, 68, 0.12)',
            padding: '1rem',
            borderRadius: '8px',
            color: 'var(--error-text)',
            marginBottom: '1rem',
          }}
        >
          {error}
        </div>
      )}

      {showCreateModal && (
        <Modal
          open
          onClose={() => {
            setShowCreateModal(false);
            setCreateTeams([]);
          }}
          title={t('sessions.create.title')}
          closeLabel={t('common.close')}
          className="session-create-modal"
          footer={
            <>
              <button
                className="btn-secondary"
                onClick={() => {
                  setShowCreateModal(false);
                  setCreateTeams([]);
                }}
              >
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={handleCreate} disabled={createDisabled}>
                {creating ? <Loader2 className="animate-spin" size={16} /> : t('common.create')}
              </button>
            </>
          }
        >
          <div className="form-field">
            <label htmlFor="sess-department">Department *</label>
            <select
              id="sess-department"
              value={createDepartment}
              onChange={e => {
                const department = e.target.value;
                setCreateDepartment(department);
                setCreateMode(department === 'FRO' ? 'team' : 'single');
                setCreateWorkerIds([]);
                setCreateTeams([]);
                if (!departmentNeedsNgo(department)) setCreateNgo('');
              }}
              disabled={creating}
            >
              <option value="FRO">FRO</option>
              {[...new Set(assignMeta.departments)]
                .filter(department => String(department).toUpperCase() !== 'FRO')
                .map(department => (
                  <option key={department} value={department}>
                    {department}
                  </option>
                ))}
            </select>
          </div>

          <div className="form-field">
            <label htmlFor="sess-mode">Mode *</label>
            <select
              id="sess-mode"
              value={createMode}
              onChange={e => {
                const mode = e.target.value as 'single' | 'multiple' | 'team' | 'all';
                setCreateMode(mode);
                setCreateWorkerIds([]);
                if (mode !== 'team') setCreateTeams([]);
              }}
              disabled={creating}
            >
              {createDepartment === 'FRO' ? (
                <>
                  <option value="team">Team assignment</option>
                  <option value="single">Single FRO</option>
                  <option value="multiple">Multiple FROs</option>
                </>
              ) : (
                <>
                  <option value="single">Single member</option>
                  <option value="multiple">Multiple members</option>
                  <option value="all">All members</option>
                </>
              )}
            </select>
          </div>

          {departmentNeedsNgo(createDepartment) && (
            <div className="form-field">
              <label htmlFor="sess-ngo">NGO *</label>
              <select
                id="sess-ngo"
                value={createNgo}
                onChange={e => {
                  setCreateNgo(e.target.value);
                  // Teams belong to the previous NGO's counts; a fresh pick starts clean.
                  setCreateTeams([]);
                }}
                disabled={creating}
              >
                <option value="">Select an NGO</option>
                {assignMeta.ngos.map(ngo => (
                  <option key={ngo.id} value={ngo.id}>
                    {ngo.name}
                  </option>
                ))}
              </select>
              {assignMetaStatus === 'error' && (
                <p className="input-error">
                  Could not load NGOs.{' '}
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void loadAssignMeta()}
                    disabled={assignMetaStatus === 'loading'}
                  >
                    Retry
                  </button>
                </p>
              )}
              {assignMetaStatus === 'loading' && assignMeta.ngos.length === 0 && (
                <p className="input-hint">Loading NGOs…</p>
              )}
              {assignMetaStatus === 'ready' && assignMeta.ngos.length === 0 && (
                <p className="input-error">No active NGOs found. Add an NGO first.</p>
              )}
            </div>
          )}

          {createDepartment === 'FRO' && createMode === 'team' && createNgo && (
            <div className="form-field">
              <label>Teams</label>
              <div className="assign-station-grid">
                {assignMeta.teams.length === 0 ? (
                  <p className="input-hint" style={{ gridColumn: '1 / -1' }}>
                    No teams configured. Add UCS1–UCS4 to the team roster first.
                  </p>
                ) : (
                  assignMeta.teams.map(team => {
                    const checked = createTeams.includes(team.name);
                    const withNgo = team.byNgo[createNgo] || 0;
                    const ngoLabel =
                      assignMeta.ngos.find(ngo => ngo.id === createNgo)?.name || 'this NGO';
                    return (
                      <label
                        key={team.name}
                        className={`assign-station-card ${checked ? 'checked' : ''}`}
                      >
                        <span className="assign-station-info">
                          <span className="assign-station-name">{team.name}</span>
                          <span className="assign-station-fro">
                            {withNgo} with {ngoLabel} · {team.total} member{team.total === 1 ? '' : 's'}
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={creating}
                          onChange={event =>
                            setCreateTeams(current =>
                              event.target.checked
                                ? [...new Set([...current, team.name])]
                                : current.filter(value => value !== team.name),
                            )
                          }
                        />
                      </label>
                    );
                  })
                )}
              </div>
              <p className="input-hint">
                Only members of the ticked teams who have {assignMeta.ngos.find(ngo => ngo.id === createNgo)?.name || 'this NGO'} and a
                station will see this number.
              </p>
            </div>
          )}

          {(createMode === 'single' || createMode === 'multiple') && (
            <div className="form-field">
              <label>Members</label>
              <div className="assign-station-grid">
                {createDepartmentWorkers.length === 0 ? (
                  <p className="input-hint" style={{ gridColumn: '1 / -1' }}>
                    No active {createDepartment} members.
                  </p>
                ) : (
                  createDepartmentWorkers.map(worker => {
                    const checked = createWorkerIds.includes(worker.id);
                    return (
                      <label
                        key={worker.id}
                        className={`assign-station-card ${checked ? 'checked' : ''}`}
                      >
                        <span className="assign-station-info">
                          <span className="assign-station-name">
                            {worker.name || worker.login_id || worker.id}
                          </span>
                          <span className="assign-station-fro">
                            {worker.login_id ? worker.login_id : 'Member'}
                            {worker.team ? ` · ${worker.team}` : ''}
                          </span>
                        </span>
                        <input
                          type={createMode === 'single' ? 'radio' : 'checkbox'}
                          name="create-worker"
                          checked={checked}
                          disabled={creating}
                          onChange={event => {
                            if (createMode === 'single') {
                              setCreateWorkerIds([worker.id]);
                              return;
                            }
                            setCreateWorkerIds(current =>
                              event.target.checked
                                ? [...new Set([...current, worker.id])]
                                : current.filter(id => id !== worker.id),
                            );
                          }}
                        />
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {createMode === 'all' && (
            <p className="input-hint">
              Every active {createDepartment} member gets access to this number.
            </p>
          )}

          <div className="form-field">
            <label htmlFor="sess-1">{t('sessions.create.label')}</label>
            <p className="input-hint" style={{ margin: 0 }}>
              Generated from the team: <strong>{newSessionName || '—'}</strong>
            </p>
          </div>

          {/* The API refuses proxyUrl from a key below ADMIN, so the section is not offered. */}
          {canEditProxy && (
            <div className="form-field">
              <label className="form-toggle" htmlFor="create-use-proxy">
                <span>{t('sessions.proxy.enabled')}</span>
                <input
                  id="create-use-proxy"
                  type="checkbox"
                  checked={useProxy}
                  onChange={e => setUseProxy(e.target.checked)}
                />
              </label>
              {useProxy && (
                <>
                  <label htmlFor="create-proxy-url">{t('sessions.proxy.url')}</label>
                  <input
                    id="create-proxy-url"
                    type="text"
                    placeholder={t('sessions.proxy.urlPlaceholder')}
                    value={createProxyUrl}
                    onChange={e => setCreateProxyUrl(e.target.value)}
                  />
                  {createProxyInvalid && createProxyUrl.trim() && (
                    <p className="input-error">{t('sessions.proxy.invalidUrl')}</p>
                  )}
                </>
              )}
            </div>
          )}
        </Modal>
      )}

      {renameSession && (
        <Modal
          open
          onClose={() => {
            if (!renameBusy) setRenameSession(null);
          }}
          title={t('sessions.rename.title')}
          closeLabel={t('common.close')}
          className="session-create-modal"
          footer={
            <>
              <button className="btn-secondary" onClick={() => setRenameSession(null)} disabled={renameBusy}>
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={() => void handleRename()} disabled={renameDisabled}>
                {renameBusy ? <Loader2 className="animate-spin" size={16} /> : t('common.save')}
              </button>
            </>
          }
        >
          <div className="form-field">
            <label htmlFor="sess-rename">{t('sessions.rename.label')}</label>
            <input
              id="sess-rename"
              type="text"
              placeholder={t('sessions.create.placeholder')}
              value={renameName}
              maxLength={50}
              onChange={e => setRenameName(e.target.value)}
              onKeyDown={e =>
                e.key === 'Enter' && !isComposingKey(e.nativeEvent) && !renameDisabled && void handleRename()
              }
            />
            {renameIssues.includes('format') && <p className="input-error">{t('sessions.create.invalidChars')}</p>}
            {renameIssues.includes('too-short') && <p className="input-error">{t('sessions.create.tooShort')}</p>}
            {renameIssues.includes('too-long') && (
              <p className="input-error">{t('sessions.create.tooLong', { length: renameName.length })}</p>
            )}
            {renameIssues.includes('duplicate') && <p className="input-error">{t('sessions.create.duplicate')}</p>}
          </div>
        </Modal>
      )}

      {noteTarget && (
        <Modal
          open
          onClose={() => {
            if (!noteBusy) setNoteTarget(null);
          }}
          title={`Notes — ${noteTarget.name}`}
          closeLabel={t('common.close')}
          className="session-create-modal"
          footer={
            <>
              <button className="btn-secondary" onClick={() => setNoteTarget(null)} disabled={noteBusy}>
                {t('common.cancel')}
              </button>
              <button className="btn-primary" onClick={() => void handleSaveNote()} disabled={noteBusy}>
                {noteBusy ? <Loader2 className="animate-spin" size={16} /> : t('common.save')}
              </button>
            </>
          }
        >
          <div className="form-field">
            <label htmlFor="sess-note">Session note</label>
            <textarea
              id="sess-note"
              rows={8}
              maxLength={4000}
              value={noteDraft}
              placeholder="Anything the next person should know about this number — SIM holder, don't unlink, bank OTP, etc."
              onChange={e => setNoteDraft(e.target.value)}
              style={{
                width: '100%',
                minHeight: 140,
                padding: '10px 12px',
                borderRadius: 10,
                border: '1px solid var(--line, #d8dbe3)',
                font: 'inherit',
                resize: 'vertical',
              }}
            />
            <p className="row-note" style={{ marginTop: 6 }}>
              {noteDraft.trim().length} / 4000
            </p>
          </div>
        </Modal>
      )}

      {qrData && (
        <Modal
          open
          onClose={handleCloseQRModal}
          className="qr-modal"
          closeLabel={t('common.close')}
          title={
            <span className="modal-title">
              {pairingMode ? t('sessions.pairing.tabPhone') : t('sessions.qr.title')}
              <span className="session-name">{qrData.sessionName}</span>
            </span>
          }
        >
          <div style={{ textAlign: 'center' }}>
            {!pairingCode && (
              <div className="pairing-tabs" role="tablist">
                <button
                  role="tab"
                  aria-selected={!pairingMode}
                  className={`pairing-tab-btn ${!pairingMode ? 'active' : ''}`}
                  onClick={() => selectPairingTab(false)}
                >
                  {t('sessions.pairing.tabQr')}
                </button>
                <button
                  role="tab"
                  aria-selected={pairingMode}
                  className={`pairing-tab-btn ${pairingMode ? 'active' : ''}`}
                  onClick={() => selectPairingTab(true)}
                >
                  {t('sessions.pairing.tabPhone')}
                </button>
              </div>
            )}

            {!pairingMode ? (
              // QR Code Content
              qrData.qrCode ? (
                <>
                  <div className="qr-code-frame">
                    <img src={qrData.qrCode} alt="QR" />
                  </div>
                  <div className="qr-instructions">
                    <p className="qr-step">
                      <Trans i18nKey="sessions.qr.step1" components={{ strong: <strong /> }} />
                    </p>
                    <p className="qr-step">
                      <Trans i18nKey="sessions.qr.step2" components={{ strong: <strong /> }} />
                    </p>
                    <p className="qr-step">
                      <Trans i18nKey="sessions.qr.step3" components={{ strong: <strong /> }} />
                    </p>
                  </div>
                  <p className="qr-auto-refresh">
                    <RefreshCw size={14} className="spin-slow" /> {t('sessions.qr.autoRefresh')}
                  </p>
                </>
              ) : (
                <div style={{ padding: '2rem' }}>
                  <Loader2 className="animate-spin" size={48} />
                  <p>{t('sessions.qr.generating')}</p>
                </div>
              )
            ) : (
              // Pairing Code Content
              <div className="pairing-container" role="tabpanel">
                {pairingError && <div className="pairing-error">{pairingError}</div>}
                {/* On whatsapp-web.js a code requested for a number linked elsewhere has been seen to unlink
                    that device. The gateway refuses a number another of its sessions holds, but it cannot
                    know of a device linked outside it. The copy names the engine, so it is shown on both. */}
                <div className="pairing-warning">{t('sessions.pairing.relinkWarning')}</div>

                {!pairingCode ? (
                  <div className="pairing-form">
                    <label htmlFor="pairing-phone" className="pairing-label">
                      {t('sessions.pairing.phoneLabel')}
                    </label>
                    <input
                      id="pairing-phone"
                      className="pairing-input"
                      type="tel"
                      inputMode="numeric"
                      placeholder={t('sessions.pairing.phonePlaceholder')}
                      value={phoneNumber}
                      // A composition in progress is left as typed, since rewriting it garbles what the IME commits;
                      // it is read when the composition ends. Pasted and directly typed text is read at once.
                      // No native maxLength: it counts the separators of a pasted "+62 812-3456-7890" and cuts it
                      // short. A paste of more than 15 digits, or with other characters, is kept and refused below.
                      aria-invalid={pairingPhoneInvalid || undefined}
                      aria-describedby={pairingPhoneInvalid ? 'pairing-phone-error' : undefined}
                      onChange={e =>
                        setPhoneNumber(
                          (e.nativeEvent as InputEvent).isComposing ? e.target.value : readPairingPhone(e.target.value),
                        )
                      }
                      onCompositionEnd={e => setPhoneNumber(readPairingPhone(e.currentTarget.value))}
                      onKeyDown={e =>
                        e.key === 'Enter' &&
                        !isComposingKey(e.nativeEvent) &&
                        !pairingPhoneInvalid &&
                        handleGeneratePairingCode()
                      }
                    />
                    {pairingPhoneInvalid && (
                      <p id="pairing-phone-error" className="input-error" role="alert">
                        {t('sessions.pairing.invalidPhone')}
                      </p>
                    )}
                    <p className="input-hint" style={{ marginBottom: '1.5rem' }}>
                      {t('sessions.pairing.phoneHint')}
                    </p>
                    <button
                      className="btn-primary"
                      onClick={handleGeneratePairingCode}
                      disabled={requestingPairing || !isValidPairingPhone(phoneNumber)}
                      style={{ width: '100%', justifyContent: 'center' }}
                    >
                      {requestingPairing ? (
                        <>
                          <Loader2 className="animate-spin" size={16} />
                          <span style={{ marginInlineStart: '0.5rem' }}>{t('sessions.pairing.generating')}</span>
                        </>
                      ) : (
                        t('sessions.pairing.generateButton')
                      )}
                    </button>
                  </div>
                ) : (
                  <>
                    <label style={{ display: 'block', fontWeight: 600, color: 'var(--text-secondary)' }}>
                      {t('sessions.pairing.codeLabel')}
                    </label>
                    <div className="pairing-code-display">
                      {pairingCode.substring(0, 4)} - {pairingCode.substring(4)}
                    </div>

                    <div className="qr-instructions">
                      <p className="pairing-instructions-title">{t('sessions.pairing.instructions')}</p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step1" components={{ strong: <strong /> }} />
                      </p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step2" components={{ strong: <strong /> }} />
                      </p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step3" components={{ strong: <strong /> }} />
                      </p>
                      <p className="qr-step">
                        <Trans i18nKey="sessions.pairing.step4" components={{ strong: <strong /> }} />
                      </p>
                    </div>

                    <div style={{ marginTop: '1.5rem' }}>
                      <button className="btn-secondary" onClick={handleChangeNumber} style={{ width: '100%' }}>
                        {t('sessions.pairing.changeNumber')}
                      </button>
                    </div>

                    <p className="qr-auto-refresh">
                      <RefreshCw size={14} className="spin-slow" /> {t('sessions.pairing.waitingConnection')}
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}

      {selectedSession && (
        <Modal
          open
          onClose={() => setSelectedSessionId(null)}
          title={t('sessions.details.title')}
          closeLabel={t('common.close')}
          className="session-detail-modal"
          footer={
            <button className="btn-secondary" onClick={() => setSelectedSessionId(null)}>
              {t('common.close')}
            </button>
          }
        >
          <div className="detail-grid">
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.name')}</span>
              <span className="detail-value">{selectedSession.name}</span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.status')}</span>
              <span className={`status-badge ${selectedSession.status}`}>
                {formatSessionStatus(t, selectedSession.status)}
              </span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.phone')}</span>
              <span className="detail-value">{selectedSession.phone || t('sessions.details.phoneNone')}</span>
            </div>
            {selectedSession.androidName && (
              <div className="detail-item">
                <span className="detail-label">{t('sessions.card.androidName')}</span>
                <span className="detail-value">{selectedSession.androidName}</span>
              </div>
            )}
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.created')}</span>
              <span className="detail-value">{new Date(selectedSession.createdAt).toLocaleString()}</span>
            </div>
            <div className="detail-item">
              <span className="detail-label">{t('sessions.details.lastActive')}</span>
              <span className="detail-value">
                {selectedSession.lastActive ? new Date(selectedSession.lastActive).toLocaleString() : t('common.never')}
              </span>
            </div>
            {sessionConfig && (
              <div className="detail-item detail-item-toggle">
                <div className="detail-toggle-row">
                  <span className="detail-label" id="auto-reject-calls-label">
                    {t('sessions.details.autoRejectCalls')}
                  </span>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      aria-labelledby="auto-reject-calls-label"
                      checked={sessionConfig.autoRejectCalls}
                      disabled={!canWrite || savingConfigIds.has(selectedSession.id)}
                      onChange={e => void handleAutoRejectToggle(e.target.checked)}
                    />
                    <span className="toggle-slider"></span>
                  </label>
                </div>
              </div>
            )}
          </div>
        </Modal>
      )}

      {proxySession && (
        <Modal
          open
          onClose={() => setProxySession(null)}
          title={
            <span className="modal-title">
              {t('sessions.proxy.title')}
              <span className="session-name">{proxySession.name}</span>
            </span>
          }
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setProxySession(null)}>
                {t('common.cancel')}
              </button>
              {canEditProxy && !proxyLoadFailed && (
                <button
                  className="btn-primary"
                  onClick={() => void handleProxySave()}
                  disabled={proxySaving || proxyLoading}
                >
                  {proxySaving ? <Loader2 className="animate-spin" size={16} /> : t('common.save')}
                </button>
              )}
            </>
          }
        >
          {proxyLoading ? (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '2rem' }}>
              <Loader2 className="animate-spin" size={24} />
            </div>
          ) : proxyLoadFailed ? (
            // No form at all: an editable form defaulting to "off" invites a Save that clears a
            // proxy nobody could read back, credentials included.
            <div className="detail-grid proxy-form-section">
              <div className="detail-item">
                <span className="detail-value">{t('dashboard.loadError')}</span>
              </div>
            </div>
          ) : (
            <div className="detail-grid proxy-form-section">
              <div className="detail-item">
                <span className="detail-label">{t('sessions.proxy.status')}</span>
                <span className="detail-value">
                  {proxyInfo?.enabled
                    ? t('sessions.proxy.configured', {
                        host: proxyInfo.proxyHost ?? '—',
                        type: proxyInfo.proxyType ?? 'http',
                      })
                    : t('sessions.proxy.noProxy')}
                </span>
                {proxyInfo?.hasCredentials ? (
                  <small className="detail-hint">{t('sessions.proxy.hasCredentials')}</small>
                ) : null}
              </div>
              <div className="detail-item detail-item-toggle">
                <div className="detail-toggle-row">
                  <span className="detail-label" id="proxy-enabled-label">
                    {t('sessions.proxy.enabled')}
                  </span>
                  <label className="toggle-switch">
                    <input
                      type="checkbox"
                      aria-labelledby="proxy-enabled-label"
                      checked={proxyEnabled}
                      disabled={!canEditProxy || proxySaving}
                      onChange={e => setProxyEnabled(e.target.checked)}
                    />
                    <span className="toggle-slider"></span>
                  </label>
                </div>
              </div>
              {proxyEnabled && (
                <>
                  <div className="detail-item">
                    <label className="detail-label" htmlFor="proxy-url">
                      {t('sessions.proxy.url')}
                    </label>
                    <input
                      id="proxy-url"
                      type="text"
                      placeholder={
                        proxyInfo?.enabled
                          ? t('sessions.proxy.urlKeepPlaceholder', { host: proxyInfo.proxyHost ?? '' })
                          : t('sessions.proxy.urlPlaceholder')
                      }
                      value={proxyUrl}
                      disabled={!canEditProxy || proxySaving}
                      onChange={e => {
                        setProxyUrl(e.target.value);
                        setProxyUrlError(null);
                      }}
                    />
                    {proxyUrlError ? <p className="input-error">{proxyUrlError}</p> : null}
                  </div>
                </>
              )}
              <p className="input-hint">{t('sessions.proxy.hint')}</p>
            </div>
          )}
        </Modal>
      )}

      {deleteConfirmId && (
        <Modal
          open
          onClose={() => setDeleteConfirmId(null)}
          title={t('sessions.delete.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setDeleteConfirmId(null)}>
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => handleDelete(deleteConfirmId)}
                disabled={deletingId !== null}
              >
                {t('common.delete')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.delete.message"
              values={{ name: sessions.find(s => s.id === deleteConfirmId)?.name }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.delete.warning')}</p>
        </Modal>
      )}

      {killConfirmId && (
        <Modal
          open
          onClose={() => setKillConfirmId(null)}
          title={t('sessions.forceKill.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setKillConfirmId(null)}>
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => handleForceKill(killConfirmId)}
                disabled={killingId !== null}
              >
                {t('sessions.forceKill.confirm')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.forceKill.message"
              values={{ name: sessions.find(s => s.id === killConfirmId)?.name }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.forceKill.warning')}</p>
        </Modal>
      )}

      {unlinkConfirmId && (
        <Modal
          open
          onClose={() => setUnlinkConfirmId(null)}
          title={t('sessions.unlink.title')}
          className="confirm-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setUnlinkConfirmId(null)}>
                {t('common.cancel')}
              </button>
              <button
                className="btn-danger"
                onClick={() => handleUnlink(unlinkConfirmId)}
                disabled={unlinkingId !== null}
              >
                {t('sessions.unlink.confirm')}
              </button>
            </>
          }
        >
          <p>
            <Trans
              i18nKey="sessions.unlink.message"
              values={{ name: sessions.find(s => s.id === unlinkConfirmId)?.name }}
              components={{ strong: <strong /> }}
            />
          </p>
          <p className="text-muted">{t('sessions.unlink.warning')}</p>
        </Modal>
      )}

      {assignTarget && (
        <Modal
          open
          onClose={() => setAssignTarget(null)}
          title={`Assign access · ${assignTarget.name}`}
          className="assign-modal"
          closeLabel={t('common.close')}
          footer={
            <>
              <button className="btn-secondary" onClick={() => setAssignTarget(null)}>
                {t('common.cancel')}
              </button>
              <button
                className="btn-primary"
                onClick={() => void saveAccess()}
                disabled={
                  assignSaving ||
                  (departmentNeedsNgo(assignDepartment) && !assignNgo) ||
                  (assignMode !== 'team' && assignMode !== 'all' && assignWorkerIds.length === 0)
                }
              >
                {assignSaving ? <Loader2 size={16} className="animate-spin" /> : 'Save access'}
              </button>
            </>
          }
        >
          <div className="assign-ngo-row">
            <span className="assign-ngo-label">Department</span>
            <select
              className="assign-ngo-select"
              value={assignDepartment}
              onChange={(event) => {
                const department = event.target.value;
                setAssignDepartment(department);
                setAssignMode(department === 'FRO' ? 'team' : 'single');
                setAssignWorkerIds([]);
                setAssignTeams([]);
                if (!departmentNeedsNgo(department)) setAssignNgo('');
              }}
              disabled={assignSaving}
            >
              <option value="FRO">FRO</option>
              {[...new Set(assignMeta.departments)]
                .filter((department) => String(department).toUpperCase() !== 'FRO')
                .map((department) => (
                  <option key={department} value={department}>
                    {department}
                  </option>
                ))}
            </select>
          </div>

          <div className="assign-ngo-row">
            <span className="assign-ngo-label">Mode</span>
            <select
              className="assign-ngo-select"
              value={assignMode}
              onChange={(event) => {
                const mode = event.target.value as 'single' | 'multiple' | 'team' | 'all';
                setAssignMode(mode);
                setAssignWorkerIds([]);
                if (mode !== 'team') setAssignTeams([]);
              }}
              disabled={assignSaving}
            >
              {assignDepartment === 'FRO' ? (
                <>
                  <option value="team">Team assignment</option>
                  <option value="single">Single FRO</option>
                  <option value="multiple">Multiple FROs</option>
                </>
              ) : (
                <>
                  <option value="single">Single member</option>
                  <option value="multiple">Multiple members</option>
                  <option value="all">All members</option>
                </>
              )}
            </select>
          </div>

          {departmentNeedsNgo(assignDepartment) && (
            <div className="assign-ngo-row">
              <span className="assign-ngo-label">NGO</span>
              <select
                className="assign-ngo-select"
                value={assignNgo}
                onChange={(event) => selectAssignNgo(event.target.value)}
                disabled={assignSaving}
              >
                <option value="" disabled>
                  Select NGO…
                </option>
                {assignNgo && !assignMeta.ngos.some((ngo) => ngo.id === assignNgo) && (
                  <option value={assignNgo}>
                    {(assignments[assignTarget.id] || [])[0]?.ngo_name || 'Current NGO'}
                  </option>
                )}
                {assignMeta.ngos.map((ngo) => (
                  <option key={ngo.id} value={ngo.id}>
                    {ngo.name || ngo.code || ngo.id}
                  </option>
                ))}
              </select>
            </div>
          )}
          {cloneCandidates.length > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                flexWrap: 'wrap',
                margin: '0 0 12px',
                padding: '10px 12px',
                border: '1px solid var(--border, #e2e8f0)',
                borderRadius: 8,
                background: 'var(--bg-light, #f8fafc)',
                fontSize: 12,
              }}
            >
              <span style={{ color: 'var(--text-secondary, #475569)' }}>
                Blocked number? Copy its teams:
              </span>
              <select
                value={cloneSource}
                onChange={(event) => setCloneSource(event.target.value)}
                disabled={cloneSaving}
                style={{ minWidth: 180, height: 30, fontSize: 12 }}
              >
                <option value="">Choose a number…</option>
                {cloneCandidates.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.name} · {candidate.count} assignment{candidate.count === 1 ? '' : 's'}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-secondary"
                disabled={!cloneSource || cloneSaving}
                onClick={() => void copyStationsFrom(cloneSource)}
              >
                {cloneSaving ? <Loader2 size={14} className="animate-spin" /> : 'Copy assignments'}
              </button>
            </div>
          )}

          {departmentNeedsNgo(assignDepartment) && !assignNgo && (
            <p className="input-error">
              This session has no NGO. Delete it and create a new session with an NGO to assign access.
            </p>
          )}

          {/* Every NGO this number already serves, so a multi-NGO number is visible
              without switching the dropdown. Clicking a row loads its teams. */}
          {(assignments[assignTarget.id] || []).length > 0 && (
            <div className="assign-existing" aria-live="polite">
              {(assignments[assignTarget.id] || []).map((row) => {
                const access = [
                  ...(row.departments || []),
                  ...(row.teams || []),
                  ...(row.stations || (row.station ? [row.station] : [])),
                ];
                return (
                  <button
                    key={row.ngo_id || row.departments?.join(',') || 'department'}
                    type="button"
                    className={`assign-existing-row ${row.ngo_id === assignNgo ? 'active' : ''}`}
                    onClick={() => selectAssignNgo(row.ngo_id)}
                    disabled={assignSaving}
                  >
                    <span className="assign-existing-ngo">
                      {row.ngo_name || row.departments?.join(' · ') || row.ngo_id || 'Department'}
                    </span>
                    <span className="assign-existing-teams">
                      {access.length ? access.join(' · ') : 'No access'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {assignMode === 'team' && assignDepartment === 'FRO' && (
            <>
              <div className="assign-selected" aria-live="polite">
                {assignTeams.length === 0 ? (
                  <span className="assign-selected-empty">
                    No team selected yet — saving removes access for this NGO.
                  </span>
                ) : (
                  assignTeams.map((team) => (
                    <button
                      type="button"
                      key={team}
                      className="assign-chip"
                      disabled={assignSaving}
                      onClick={() => setAssignTeams((current) => current.filter((value) => value !== team))}
                      title={`Remove ${team}`}
                    >
                      {team}
                      <X size={12} />
                    </button>
                  ))
                )}
              </div>

              <div className="assign-station-grid">
                {assignMeta.teams.length === 0 ? (
                  <p className="input-hint" style={{ gridColumn: '1 / -1', margin: '0.5rem' }}>
                    No teams configured. Add UCS1–UCS4 to the team roster first.
                  </p>
                ) : (
                  assignMeta.teams.map((team) => {
                    const checked = assignTeams.includes(team.name);
                    const withNgo = team.byNgo[assignNgo] || 0;
                    const ngoLabel =
                      assignMeta.ngos.find((ngo) => ngo.id === assignNgo)?.name || 'this NGO';
                    return (
                      <label
                        key={team.name}
                        className={`assign-station-card ${checked ? 'checked' : ''}`}
                      >
                        <span className="assign-station-info">
                          <span className="assign-station-name">{team.name}</span>
                          <span className="assign-station-fro">
                            {withNgo} with {ngoLabel} · {team.total} member{team.total === 1 ? '' : 's'}
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={assignSaving}
                          onChange={(event) =>
                            setAssignTeams((current) =>
                              event.target.checked
                                ? [...new Set([...current, team.name])]
                                : current.filter((value) => value !== team.name),
                            )
                          }
                        />
                      </label>
                    );
                  })
                )}
              </div>
            </>
          )}

          {(assignMode === 'single' || assignMode === 'multiple') && (
            <div className="assign-station-grid">
              {assignDepartmentWorkers.length === 0 ? (
                <p className="input-hint" style={{ gridColumn: '1 / -1', margin: '0.5rem' }}>
                  No active {assignDepartment} members.
                </p>
              ) : (
                assignDepartmentWorkers.map((worker) => {
                  const checked = assignWorkerIds.includes(worker.id);
                  return (
                    <label
                      key={worker.id}
                      className={`assign-station-card ${checked ? 'checked' : ''}`}
                    >
                      <span className="assign-station-info">
                        <span className="assign-station-name">
                          {worker.name || worker.login_id || worker.id}
                        </span>
                        <span className="assign-station-fro">
                          {worker.login_id ? worker.login_id : 'Member'}
                          {worker.team ? ` · ${worker.team}` : ''}
                        </span>
                      </span>
                      <input
                        type={assignMode === 'single' ? 'radio' : 'checkbox'}
                        name="assign-worker"
                        checked={checked}
                        disabled={assignSaving}
                        onChange={(event) => {
                          if (assignMode === 'single') {
                            setAssignWorkerIds([worker.id]);
                            return;
                          }
                          setAssignWorkerIds((current) =>
                            event.target.checked
                              ? [...new Set([...current, worker.id])]
                              : current.filter((id) => id !== worker.id),
                          );
                        }}
                      />
                    </label>
                  );
                })
              )}
            </div>
          )}

          {assignMode === 'all' && (
            <p className="input-hint">
              Every active {assignDepartment} member gets access to this number.
            </p>
          )}

          {assignDepartment === 'FRO' && assignNgo && legacyStationsForNgo.length > 0 && (
            <p className="input-hint">
              This NGO still has {legacyStationsForNgo.length} direct station grant
              {legacyStationsForNgo.length === 1 ? '' : 's'} ({legacyStationsForNgo.slice(0, 4).join(', ')}
              {legacyStationsForNgo.length > 4 ? '…' : ''}). Saving replaces them with the selected access.
            </p>
          )}

          {assignments[assignTarget.id]?.length > 0 && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '0.75rem' }}>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void clearAssignment()}
                disabled={assignSaving}
              >
                Remove all assignments
              </button>
            </div>
          )}
        </Modal>
      )}

      {filteredSessions.length === 0 && !listUnknown ? (
        <div className="empty-state">
          <QrCode size={48} />
          <h3>{t('sessions.empty.title')}</h3>
          <p>{t('sessions.empty.description')}</p>
        </div>
      ) : (
        <div className="sessions-list-wrap">
          <div className="sessions-list" role="table" aria-label="WhatsApp sessions">
            <div className="sessions-list-head" role="row">
              <span role="columnheader">Session</span>
              <span role="columnheader">Status</span>
              <span role="columnheader">NGO</span>
              <span role="columnheader">Team</span>
              <span role="columnheader">{t('sessions.card.phone')}</span>
              <span role="columnheader" className="col-actions">Actions</span>
            </div>

            {filteredSessions.map(session => {
              const assignedNgos = assignmentNgos(session.id);
              const assignedTeams = assignmentTeams(session.id);
              return (
                <div
                  key={session.id}
                  className="session-row"
                  role="row"
                  tabIndex={0}
                  aria-label={`${session.name} — ${formatSessionStatus(t, session.status)}`}
                  onClick={() => setSelectedSessionId(session.id)}
                  onKeyDown={event => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedSessionId(session.id);
                    }
                  }}
                >
                  <div className="row-session" role="cell">
                    {/* The session name is generated from the team (UCS1-482), so it is the
                        first column; it used to show the Android account name instead. */}
                    <strong className="row-session-name" title={session.name}>
                      {session.name || '—'}
                    </strong>
                    {awaitsPairing(session) && (
                      <span className="row-note">
                        {session.status === 'qr_ready' ? 'QR ready' : 'Preparing QR'}
                      </span>
                    )}
                    {(session.status === 'failed' || session.status === 'action_required') && session.lastError ? (
                      <span className="row-note error" title={session.lastError}>{session.lastError}</span>
                    ) : null}
                    {session.restriction ? (
                      <span className="row-note warn" title={restrictionTitle(session.restriction, t)}>
                        {t(`sessions.restriction.${session.restriction.kind}`)}
                      </span>
                    ) : null}
                    {sessionNotes[session.id] ? (
                      <span className="row-note" title={sessionNotes[session.id]}>
                        <StickyNote size={12} style={{ marginRight: 4, verticalAlign: '-2px' }} />
                        Note
                      </span>
                    ) : null}
                  </div>

                  <div role="cell">
                    <span className={`status-pill ${session.status}`}>{formatSessionStatus(t, session.status)}</span>
                  </div>

                  <div className="row-pill-stack" role="cell">
                    {assignedNgos.length ? (
                      assignedNgos.map(name => (
                        <span key={name} className="ngo-pill" title={name}>{name}</span>
                      ))
                    ) : (
                      <span className="row-muted">—</span>
                    )}
                  </div>

                  <div className="row-pill-stack" role="cell">
                    {assignedTeams.length ? (
                      assignedTeams.map(team => (
                        <span key={team} className="row-station-chip">{team}</span>
                      ))
                    ) : (
                      <span className="row-muted">
                        {assignments[session.id]?.length ? 'No team' : '—'}
                      </span>
                    )}
                  </div>

                  <div className="row-phone" role="cell">{session.phone || '—'}</div>

                  <div className="row-actions" role="cell" onClick={event => event.stopPropagation()}>
                    <button
                      type="button"
                      className="icon-action"
                      title="Actions"
                      aria-label="Actions"
                      aria-haspopup="menu"
                      aria-expanded={sessionMenu?.sessionId === session.id}
                      onClick={event => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setSessionMenu(current =>
                          current?.sessionId === session.id ? null : { sessionId: session.id, rect },
                        );
                      }}
                    >
                      <MoreVertical size={16} />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {sessionMenu && menuSession && createPortal(
        <>
          <div
            className="session-actions-backdrop"
            onMouseDown={() => setSessionMenu(null)}
          />
          <div
            className="session-actions-menu"
            role="menu"
            style={{ top: menuTop, left: menuLeft }}
            onMouseDown={event => event.stopPropagation()}
          >
            {menuActions.map(action => {
              const Icon = action.icon;
              return (
                <button
                  key={action.key}
                  type="button"
                  role="menuitem"
                  disabled={action.disabled}
                  className={`session-actions-item${action.danger ? ' danger' : ''}`}
                  onClick={() => {
                    setSessionMenu(null);
                    action.run();
                  }}
                >
                  <Icon size={14} />
                  <span>{action.label}</span>
                </button>
              );
            })}
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}

