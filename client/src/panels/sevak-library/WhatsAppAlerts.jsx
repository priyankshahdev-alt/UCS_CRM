import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  MessageCircle, QrCode, Loader2, RefreshCw, Send, CheckCircle2, AlertTriangle,
  Smartphone, Power, LogOut, Wifi, WifiOff, Clock, Users, FileText, X,
  Settings2, Play, Eye, Save,
} from 'lucide-react'
import { useToast } from './toast.jsx'
import { formatDate } from './formUtils.js'
import {
  getWhatsAppConfig, saveWhatsAppConfig, listWhatsAppEligible, listWhatsAppLog,
  runWhatsAppScan, sendWhatsAppTest, sendApplicationWhatsApp,
  listWhatsAppSessions, connectWhatsAppSession, startWhatsAppSession,
  logoutWhatsAppSession, getWhatsAppQr,
} from './api.js'

const PLACEHOLDERS = ['{name}', '{membership_id}', '{plan}', '{fee}', '{end_date}', '{days_text}', '{renew_url}']

const KIND_LABEL = {
  BEFORE: 'Before expiry',
  EXPIRY: 'Expiry day',
  AFTER: 'Follow-up',
  MANUAL: 'Manual',
  TEST: 'Test',
}

function extractQr(data) {
  if (!data) return ''
  if (typeof data === 'string') return data
  return data.qrCode || data.qr || data.code || data.qr_code || data.data?.qrCode || ''
}

function sessionState(session) {
  const status = String(session?.status || '').toLowerCase()
  if (status === 'ready' || status === 'connected' || status === 'working') return { label: 'Connected', tone: 'on' }
  if (status === 'qr' || status === 'scan_qr' || status === 'pairing') return { label: 'Waiting for scan', tone: 'wait' }
  if (status === 'starting' || status === 'initializing') return { label: 'Starting', tone: 'wait' }
  if (status === 'failed' || status === 'error') return { label: 'Failed', tone: 'off' }
  if (status === 'stopped' || status === 'stop') return { label: 'Stopped', tone: 'off' }
  return { label: session?.status || 'Offline', tone: 'off' }
}

function daysTone(days) {
  if (days < 0) return 'red'
  if (days === 0) return 'red'
  if (days <= 6) return 'orange'
  if (days <= 14) return 'yellow'
  return 'green'
}

function daysLabel(days) {
  if (days < 0) return `Expired ${Math.abs(days)}d ago`
  if (days === 0) return 'Expires today'
  return `${days} day${days === 1 ? '' : 's'}`
}

export default function WhatsAppAlerts() {
  const toast = useToast()
  const [config, setConfig] = useState(null)
  const [draft, setDraft] = useState(null)
  const [sessions, setSessions] = useState([])
  const [sessionId, setSessionId] = useState('')
  const [eligible, setEligible] = useState({ rows: [], today: '' })
  const [logs, setLogs] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [running, setRunning] = useState(false)
  const [testing, setTesting] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [busyRow, setBusyRow] = useState(null)
  const [error, setError] = useState('')
  const [testPhone, setTestPhone] = useState('')
  const [lastResult, setLastResult] = useState(null)
  const [preview, setPreview] = useState(null)
  const [qrOpen, setQrOpen] = useState(false)
  const [qr, setQr] = useState(null)
  const qrNotified = useRef(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [cfg, sess, elig, log] = await Promise.all([
        getWhatsAppConfig(),
        listWhatsAppSessions().catch(() => []),
        listWhatsAppEligible(),
        listWhatsAppLog(80),
      ])
      setConfig(cfg)
      setDraft({ ...cfg })
      setSessions(Array.isArray(sess) ? sess : [])
      setEligible(elig || { rows: [] })
      setLogs(Array.isArray(log) ? log : [])
      const preferred =
        cfg?.session_id ||
        (Array.isArray(sess) ? sess.find((s) => String(s.status).toLowerCase() === 'ready')?.id : '') ||
        (Array.isArray(sess) ? sess[0]?.id : '') ||
        ''
      setSessionId(preferred)
    } catch (e) {
      setError(e.message || 'Could not load WhatsApp settings')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  // Poll the pairing QR while the modal is open; close on ready.
  useEffect(() => {
    if (!qrOpen || !qr?.id) return undefined
    const tick = async () => {
      try {
        const list = await listWhatsAppSessions()
        setSessions(Array.isArray(list) ? list : [])
        const current = (Array.isArray(list) ? list : []).find((s) => s.id === qr.id)
        if (String(current?.status).toLowerCase() === 'ready') {
          setQr((q) => (q ? { ...q, status: 'ready', code: '' } : q))
          if (!qrNotified.current) {
            qrNotified.current = true
            toast('WhatsApp number connected.')
            setTimeout(() => setQrOpen(false), 1200)
          }
          return
        }
        const data = await getWhatsAppQr(qr.id)
        setQr((q) => (q ? { ...q, code: extractQr(data) || q.code, status: data?.status || current?.status || q.status, loading: false } : q))
      } catch {
        // A 400/409 while WhatsApp is still starting is normal.
      }
    }
    const timer = setInterval(tick, 12000)
    return () => clearInterval(timer)
  }, [qrOpen, qr?.id, toast])

  const refreshData = useCallback(async () => {
    const [elig, log] = await Promise.all([
      listWhatsAppEligible().catch(() => null),
      listWhatsAppLog(80).catch(() => null),
    ])
    if (elig) setEligible(elig)
    if (log) setLogs(Array.isArray(log) ? log : [])
  }, [])

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === sessionId) || null,
    [sessions, sessionId],
  )
  const activeState = sessionState(activeSession)
  const isConnected = activeState.tone === 'on'

  const readyCount = useMemo(() => {
    const before = Number(draft?.days_before ?? 4)
    const after = Number(draft?.followup_days ?? 3)
    return (eligible.rows || []).filter((row) => {
      if (row.sent_kinds?.includes('BEFORE') && row.sent_kinds?.includes('EXPIRY') && row.sent_kinds?.includes('AFTER')) return false
      if (row.days_left > 0 && row.days_left <= before && !row.sent_kinds?.includes('BEFORE')) return true
      if (row.days_left === 0 && draft?.expiry && !row.sent_kinds?.includes('EXPIRY')) return true
      if (row.days_left < 0 && after > 0 && row.days_left === -after && !row.sent_kinds?.includes('AFTER')) return true
      return false
    }).length
  }, [eligible.rows, draft])

  const saveSettings = async () => {
    if (!draft) return
    setSaving(true)
    try {
      const saved = await saveWhatsAppConfig({
        enabled: draft.enabled,
        session_id: sessionId,
        days_before: draft.days_before,
        expiry: draft.expiry,
        followup_days: draft.followup_days,
        send_time: draft.send_time,
        template: draft.template,
      })
      setConfig(saved)
      setDraft({ ...saved })
      toast('WhatsApp automation settings saved.')
    } catch (e) {
      toast(e.message || 'Could not save settings', 'error')
    } finally {
      setSaving(false)
    }
  }

  const connect = async () => {
    setConnecting(true)
    qrNotified.current = false
    try {
      let id = sessionId
      if (!id) {
        const created = await connectWhatsAppSession('Sevak Library')
        id = created?.id || created?.session?.id || created?.data?.id || ''
        if (!id) throw new Error('The gateway created a session but did not return its id.')
        const list = await listWhatsAppSessions()
        setSessions(Array.isArray(list) ? list : [])
      }
      setSessionId(id)
      try {
        await startWhatsAppSession(id)
      } catch {
        // Already running is fine.
      }
      await saveWhatsAppConfig({ session_id: id })
      const list = await listWhatsAppSessions()
      setSessions(Array.isArray(list) ? list : [])
      const current = (Array.isArray(list) ? list : []).find((s) => s.id === id)
      if (String(current?.status).toLowerCase() === 'ready') {
        setQr({ id, code: '', status: 'ready', loading: false })
        setQrOpen(true)
        return
      }
      setQr({ id, code: '', status: current?.status || 'starting', loading: true })
      setQrOpen(true)
      try {
        const data = await getWhatsAppQr(id)
        setQr((q) => (q ? { ...q, code: extractQr(data), status: data?.status || q.status, loading: false } : q))
      } catch (e) {
        setQr((q) => (q ? { ...q, loading: false, error: e.message } : q))
      }
    } catch (e) {
      toast(e.message || 'Could not start WhatsApp pairing', 'error')
    } finally {
      setConnecting(false)
    }
  }

  const refreshQr = async () => {
    if (!qr?.id) return
    setQr((q) => ({ ...q, loading: true }))
    try {
      const data = await getWhatsAppQr(qr.id)
      setQr((q) => ({ ...q, code: extractQr(data), status: data?.status || q.status, loading: false }))
    } catch (e) {
      setQr((q) => ({ ...q, loading: false, error: e.message }))
    }
  }

  const disconnect = async () => {
    if (!sessionId) return
    if (!window.confirm('Disconnect this WhatsApp number? Automatic alerts will stop until you scan again.')) return
    setConnecting(true)
    try {
      await logoutWhatsAppSession(sessionId)
      const list = await listWhatsAppSessions()
      setSessions(Array.isArray(list) ? list : [])
      toast('WhatsApp number disconnected.')
    } catch (e) {
      toast(e.message || 'Could not disconnect', 'error')
    } finally {
      setConnecting(false)
    }
  }

  const changeSession = async (id) => {
    setSessionId(id)
    try {
      await saveWhatsAppConfig({ session_id: id })
      const next = await getWhatsAppConfig()
      setConfig(next)
      setDraft((d) => (d ? { ...d, session_id: id } : d))
    } catch (e) {
      toast(e.message || 'Could not switch session', 'error')
    }
  }

  const runNow = async (dryRun) => {
    if (!dryRun && readyCount > 0) {
      const ok = window.confirm(`Send ${readyCount} WhatsApp reminder${readyCount === 1 ? '' : 's'} now?`)
      if (!ok) return
    }
    setRunning(true)
    setLastResult(null)
    try {
      const result = await runWhatsAppScan({ dryRun })
      setLastResult(result)
      if (dryRun) {
        setPreview(result.results || [])
      } else {
        toast(`Sent ${result.sent || 0}, skipped ${result.skipped || 0}, failed ${result.failed || 0}.`)
        await refreshData()
      }
    } catch (e) {
      toast(e.message || 'Could not run the scan', 'error')
    } finally {
      setRunning(false)
    }
  }

  const sendTest = async () => {
    if (!testPhone.trim()) {
      toast('Enter a WhatsApp number for the test.', 'error')
      return
    }
    setTesting(true)
    try {
      await sendWhatsAppTest(testPhone.trim())
      toast(`Test message sent to ${testPhone.trim()}.`)
      setTestPhone('')
      const log = await listWhatsAppLog(80)
      setLogs(Array.isArray(log) ? log : [])
    } catch (e) {
      toast(e.message || 'Test message failed', 'error')
    } finally {
      setTesting(false)
    }
  }

  const sendOne = async (row) => {
    setBusyRow(row.id)
    try {
      await sendApplicationWhatsApp(row.id)
      toast(`WhatsApp reminder sent to ${row.full_name || row.phone}.`)
      await refreshData()
    } catch (e) {
      toast(e.message || 'Could not send the reminder', 'error')
    } finally {
      setBusyRow(null)
    }
  }

  const insertPlaceholder = (token) => {
    setDraft((d) => (d ? { ...d, template: `${d.template || ''}${d.template ? ' ' : ''}${token}` } : d))
  }

  const sampleRow = useMemo(() => {
    const row = eligible.rows?.[0]
    if (row) return row
    return {
      full_name: 'Member name',
      membership_id: 'SL-2026-0001',
      membership_type: 'Monthly',
      membership_fee: 1650,
      end_date: '2026-12-31',
      days_left: 4,
      ref: 'SL-2026-0001',
    }
  }, [eligible.rows])

  const previewMessage = useMemo(() => {
    const days = Number(sampleRow.days_left) || 0
    const daysText = days > 0
      ? `expiring in ${days} day${days === 1 ? '' : 's'}`
      : days === 0
        ? 'expiring today'
        : `expired ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`
    const path = (config?.renew_path || '/#/').replace('{ref}', encodeURIComponent(sampleRow.ref || ''))
    const base = config?.public_app_url || 'https://sevak-library.vercel.app'
    const renewUrl = /^https?:\/\//i.test(path) ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`
    const values = {
      name: sampleRow.full_name || 'Member',
      membership_id: sampleRow.membership_id || sampleRow.ref || '',
      plan: sampleRow.membership_type || '',
      fee: Number(sampleRow.membership_fee || 0).toLocaleString('en-IN'),
      end_date: formatDate(sampleRow.end_date),
      days_left: String(days),
      days_text: daysText,
      renew_url: renewUrl,
      ref: sampleRow.ref || '',
    }
    return String(draft?.template || '').replace(
      /\{(name|membership_id|plan|fee|end_date|days_left|days_text|renew_url|ref)\}/g,
      (_, key) => values[key] ?? '',
    )
  }, [draft?.template, sampleRow, config])

  if (loading) {
    return (
      <div className="wa-loading">
        <Loader2 size={26} className="spin" />
        <p>Loading WhatsApp settings...</p>
      </div>
    )
  }

  return (
    <div className="wa-view">
      <div className="wa-hero">
        <div className="wa-hero-copy">
          <h2>WhatsApp renewal alerts</h2>
          <p>One dedicated number, automatic reminders before expiry, on expiry day and after. Only approved members with a mobile number are messaged.</p>
        </div>
        <div className="wa-hero-side">
          <span className={`wa-conn ${isConnected ? 'on' : 'off'}`}>
            <i />
            {isConnected ? `Connected${activeSession?.phoneNumber || activeSession?.phone ? ` · ${activeSession.phoneNumber || activeSession.phone}` : ''}` : activeState.label}
          </span>
          <button type="button" className="wa-btn primary" onClick={connect} disabled={connecting}>
            {connecting ? <Loader2 size={15} className="spin" /> : <QrCode size={15} />}
            {sessionId ? 'Scan / reconnect' : 'Connect WhatsApp'}
          </button>
        </div>
      </div>

      {error && (
        <div className="wa-banner danger">
          <AlertTriangle size={16} />
          <span>{error}</span>
          <button type="button" onClick={load}>Retry</button>
        </div>
      )}
      {!config?.gateway_configured && (
        <div className="wa-banner warning">
          <WifiOff size={16} />
          <span>The OpenWA gateway is not configured on the backend. Set <code>OPENWA_GATEWAY_URL</code> before connecting a number.</span>
        </div>
      )}

      <section className="wa-card wa-connection">
        <div className="wa-card-head">
          <div>
            <h3><Smartphone size={16} /> Sending number</h3>
            <p>The library number that sends renewal alerts. Scan the QR once; keep the phone online.</p>
          </div>
          <span className={`wa-state ${activeState.tone}`}><i />{activeState.label}</span>
        </div>
        <div className="wa-connection-row">
          <label className="wa-field grow">
            <span>Connected session</span>
            <select value={sessionId} onChange={(e) => changeSession(e.target.value)}>
              {sessions.length === 0 && <option value="">No session yet</option>}
              {sessions.map((s) => {
                const state = sessionState(s)
                return (
                  <option key={s.id} value={s.id}>
                    {(s.name || s.id) + ' · ' + state.label}
                  </option>
                )
              })}
            </select>
          </label>
          <div className="wa-connection-actions">
            <button type="button" className="wa-btn" onClick={connect} disabled={connecting}>
              <QrCode size={14} /> {connecting ? 'Opening...' : 'Show QR'}
            </button>
            <button type="button" className="wa-btn" onClick={load} disabled={connecting}>
              <RefreshCw size={14} /> Refresh
            </button>
            {sessionId && (
              <button type="button" className="wa-btn danger" onClick={disconnect} disabled={connecting}>
                <LogOut size={14} /> Disconnect
              </button>
            )}
          </div>
        </div>
      </section>

      <div className="wa-grid">
        <section className="wa-card">
          <div className="wa-card-head">
            <div>
              <h3><Settings2 size={16} /> Automation</h3>
              <p>Choose when the reminder goes out. Each member gets one message per membership period.</p>
            </div>
            <label className="wa-switch">
              <input
                type="checkbox"
                checked={!!draft?.enabled}
                onChange={(e) => setDraft((d) => ({ ...d, enabled: e.target.checked }))}
              />
              <span />
              <em>{draft?.enabled ? 'On' : 'Off'}</em>
            </label>
          </div>

          <div className="wa-form">
            <label className="wa-field">
              <span>Days before expiry</span>
              <input
                type="number"
                min="1"
                max="30"
                value={draft?.days_before ?? 4}
                onChange={(e) => setDraft((d) => ({ ...d, days_before: e.target.value }))}
              />
              <small>Default 4 days before the end date.</small>
            </label>
            <label className="wa-field">
              <span>Send time (IST)</span>
              <input
                type="time"
                value={draft?.send_time || '10:00'}
                onChange={(e) => setDraft((d) => ({ ...d, send_time: e.target.value }))}
              />
              <small>Runs once per day after this time.</small>
            </label>
            <label className="wa-field">
              <span>Follow-up after expiry</span>
              <input
                type="number"
                min="0"
                max="30"
                value={draft?.followup_days ?? 3}
                onChange={(e) => setDraft((d) => ({ ...d, followup_days: e.target.value }))}
              />
              <small>0 turns the follow-up off.</small>
            </label>
            <label className="wa-check">
              <input
                type="checkbox"
                checked={!!draft?.expiry}
                onChange={(e) => setDraft((d) => ({ ...d, expiry: e.target.checked }))}
              />
              Send on the expiry day too
            </label>
          </div>

          <div className="wa-template">
            <div className="wa-template-head">
              <span>Message template</span>
              <small>{draft?.template?.length || 0} characters</small>
            </div>
            <textarea
              rows={9}
              value={draft?.template || ''}
              onChange={(e) => setDraft((d) => ({ ...d, template: e.target.value }))}
            />
            <div className="wa-chips">
              {PLACEHOLDERS.map((token) => (
                <button type="button" key={token} onClick={() => insertPlaceholder(token)}>{token}</button>
              ))}
            </div>
          </div>

          <div className="wa-actions">
            <button type="button" className="wa-btn primary" onClick={saveSettings} disabled={saving}>
              {saving ? <Loader2 size={14} className="spin" /> : <Save size={14} />} Save settings
            </button>
            <button type="button" className="wa-btn" onClick={() => runNow(true)} disabled={running || !sessionId}>
              {running ? <Loader2 size={14} className="spin" /> : <Eye size={14} />} Preview due
            </button>
            <button type="button" className="wa-btn" onClick={() => runNow(false)} disabled={running || !sessionId || !isConnected}>
              {running ? <Loader2 size={14} className="spin" /> : <Play size={14} />} Send due now
            </button>
          </div>
          {lastResult && !lastResult.dry_run && (
            <p className="wa-result">
              <CheckCircle2 size={14} /> Scanned {lastResult.scanned || 0} · sent {lastResult.sent || 0} · skipped {lastResult.skipped || 0} · failed {lastResult.failed || 0}
            </p>
          )}
        </section>

        <div className="wa-side">
        <section className="wa-card">
          <div className="wa-card-head">
            <div>
              <h3><Send size={16} /> Test &amp; status</h3>
              <p>Send a test before the first real run.</p>
            </div>
          </div>
          <div className="wa-test">
            <input
              value={testPhone}
              onChange={(e) => setTestPhone(e.target.value)}
              placeholder="WhatsApp number, e.g. 9876543210"
            />
            <button type="button" className="wa-btn primary" onClick={sendTest} disabled={testing || !isConnected}>
              {testing ? <Loader2 size={14} className="spin" /> : <Send size={14} />} Send
            </button>
          </div>
          {!isConnected && <p className="wa-hint"><Wifi size={13} /> Connect a number to enable test messages.</p>}

          <div className="wa-stats">
            <div><span><Users size={13} /> Eligible this cycle</span><strong>{eligible.rows?.length || 0}</strong></div>
            <div><span><Send size={13} /> Ready to send</span><strong>{readyCount}</strong></div>
            <div><span><Clock size={13} /> Last run</span><strong>{config?.last_run ? new Date(config.last_run).toLocaleString('en-IN') : 'Never'}</strong></div>
          </div>

          <div className="wa-note">
            <FileText size={15} />
            <p>Renewal link uses your public library app. Set <code>SEVAK_PUBLIC_APP_URL</code> and optionally <code>SEVAK_RENEW_PATH</code> on the backend.</p>
          </div>
        </section>

        <section className="wa-card wa-preview-card">
          <div className="wa-card-head">
            <div>
              <h3><MessageCircle size={16} /> Message preview</h3>
              <p>Exactly what the member receives, using the first eligible member.</p>
            </div>
          </div>
          <pre className="wa-msg-preview">{previewMessage || 'Write a template to see the preview.'}</pre>
        </section>
        </div>
      </div>

      <section className="wa-card wa-table-card">
        <div className="wa-card-head">
          <div>
            <h3><Users size={16} /> This cycle</h3>
            <p>Approved members with a mobile number, inside the reminder window. Send one manually if needed.</p>
          </div>
          <button type="button" className="wa-btn" onClick={load}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
        {eligible.rows?.length ? (
          <div className="wa-table-wrap">
            <table className="wa-table">
              <thead>
                <tr>
                  <th>Member</th>
                  <th>Phone</th>
                  <th>Plan</th>
                  <th>Expiry</th>
                  <th>Remaining</th>
                  <th>Alerts</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {eligible.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <div className="wa-member">
                        <span className="wa-avatar">{(row.full_name || '?').charAt(0).toUpperCase()}</span>
                        <span>
                          <strong>{row.full_name || '—'}</strong>
                          <small>{row.membership_id || row.ref}</small>
                        </span>
                      </div>
                    </td>
                    <td className="mono">{row.phone ? `+${row.phone}` : '—'}</td>
                    <td>{row.membership_type || '—'}</td>
                    <td>{row.end_date ? formatDate(row.end_date) : '—'}</td>
                    <td>
                      <span className={`wa-days tone-${daysTone(row.days_left)}`}>{daysLabel(row.days_left)}</span>
                    </td>
                    <td>
                      <div className="wa-kinds">
                        {['BEFORE', 'EXPIRY', 'AFTER'].map((kind) => {
                          const sent = row.sent_kinds?.includes(kind)
                          return (
                            <span key={kind} className={`wa-kind ${sent ? 'sent' : 'pending'}`} title={KIND_LABEL[kind]}>
                              {KIND_LABEL[kind]}
                            </span>
                          )
                        })}
                      </div>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="wa-btn small"
                        onClick={() => sendOne(row)}
                        disabled={busyRow === row.id || !row.phone}
                      >
                        {busyRow === row.id ? <Loader2 size={13} className="spin" /> : <Send size={13} />} Send
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wa-empty">
            <MessageCircle size={26} />
            <strong>No one is due right now</strong>
            <p>Approved memberships inside the reminder window will appear here.</p>
          </div>
        )}
      </section>

      <section className="wa-card wa-table-card">
        <div className="wa-card-head">
          <div>
            <h3><Clock size={16} /> Delivery log</h3>
            <p>Every attempt, including failures, so nothing silently disappears.</p>
          </div>
        </div>
        {logs.length ? (
          <div className="wa-table-wrap">
            <table className="wa-table wa-log">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Member</th>
                  <th>Phone</th>
                  <th>Alert</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((entry) => (
                  <tr key={entry.id}>
                    <td>{new Date(entry.created_at).toLocaleString('en-IN')}</td>
                    <td>{entry.full_name || entry.ref || (entry.kind === 'TEST' ? 'Test message' : '—')}</td>
                    <td className="mono">{entry.phone ? `+${entry.phone}` : '—'}</td>
                    <td>{KIND_LABEL[entry.kind] || entry.kind}</td>
                    <td>
                      <span className={`wa-log-status ${String(entry.status).toLowerCase()}`}>
                        <i />{entry.status === 'SENT' ? 'Sent' : 'Failed'}
                      </span>
                      {entry.error && <small className="wa-log-error">{entry.error}</small>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="wa-empty">
            <Clock size={26} />
            <strong>No messages yet</strong>
            <p>The first run will show up here.</p>
          </div>
        )}
      </section>

      {qrOpen && (
        <div className="wa-modal-backdrop" role="dialog" aria-modal="true" aria-label="WhatsApp QR pairing">
          <div className="wa-modal">
            <div className="wa-modal-head">
              <div>
                <h3>Scan to connect WhatsApp</h3>
                <p>{qr?.status === 'ready' ? 'This number is connected.' : 'WhatsApp → Linked devices → Link a device.'}</p>
              </div>
              <button type="button" className="wa-icon-btn" onClick={() => setQrOpen(false)} aria-label="Close">
                <X size={16} />
              </button>
            </div>

            {qr?.status === 'ready' ? (
              <div className="wa-qr-ready">
                <CheckCircle2 size={42} />
                <strong>Connected successfully</strong>
                <p>Renewal alerts can now be sent from this number.</p>
              </div>
            ) : (
              <>
                <div className="wa-qr-box">
                  {qr?.loading ? (
                    <Loader2 size={30} className="spin" />
                  ) : qr?.code ? (
                    <img src={qr.code} alt="WhatsApp pairing QR code" />
                  ) : (
                    <div className="wa-qr-empty"><QrCode size={38} /><span>Waiting for the gateway to issue a QR...</span></div>
                  )}
                </div>
                {qr?.error && <p className="wa-qr-error">{qr.error}</p>}
                <ol className="wa-qr-steps">
                  <li>Open WhatsApp on the library phone.</li>
                  <li>Tap <strong>Linked devices</strong> → <strong>Link a device</strong>.</li>
                  <li>Scan this QR. It refreshes automatically.</li>
                </ol>
                <div className="wa-modal-actions">
                  <button type="button" className="wa-btn" onClick={refreshQr} disabled={qr?.loading}>
                    <RefreshCw size={14} /> Refresh QR
                  </button>
                  <button type="button" className="wa-btn" onClick={connect} disabled={connecting}>
                    <Power size={14} /> Restart session
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {preview && (
        <div className="wa-modal-backdrop" role="dialog" aria-modal="true" aria-label="Reminder preview">
          <div className="wa-modal wa-preview-modal">
            <div className="wa-modal-head">
              <div>
                <h3>Preview — {preview.length} message{preview.length === 1 ? '' : 's'}</h3>
                <p>Nothing has been sent yet.</p>
              </div>
              <button type="button" className="wa-icon-btn" onClick={() => setPreview(null)} aria-label="Close">
                <X size={16} />
              </button>
            </div>
            <div className="wa-preview-list">
              {preview.map((item, i) => (
                <div className="wa-preview-item" key={`${item.id}-${i}`}>
                  <div className="wa-preview-meta">
                    <strong>{item.name || 'Member'}</strong>
                    <span>{KIND_LABEL[item.kind] || item.kind} · +{item.phone}</span>
                  </div>
                  <pre>{item.preview}</pre>
                </div>
              ))}
              {preview.length === 0 && <p className="wa-hint">No one is inside the reminder window right now.</p>}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
