import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  addWhatsAppRecipient,
  connectOpenwaSession,
  deleteWhatsAppRecipient,
  disconnectOpenwaSession,
  fetchWhatsAppReplies,
  fetchWhatsAppSettings,
  getOpenwaQr,
  getOpenwaSession,
  listOpenwaSessions,
  saveWhatsAppSettings,
  sendPendingWhatsApp,
  sendWhatsAppTest,
  startOpenwaSession,
  updateWhatsAppRecipient,
} from './api'
import { toast } from './Toast'

const SESSION_NAME = 'Bill Reminder'
const ALERT_OPTIONS = [
  { key: 'OVERDUE', label: 'Overdue' },
  { key: 'DUE_TODAY', label: 'Due Today' },
  { key: 'DUE_SOON', label: 'Due Soon' },
]

const STATUS_LABEL = {
  ready: 'Connected',
  qr_ready: 'Waiting for scan',
  initializing: 'Connecting…',
  authenticating: 'Linking…',
  disconnected: 'Disconnected',
  stopped: 'Stopped',
  failed: 'Failed',
  action_required: 'Action required',
}

const STATUS_COLOR = {
  ready: { fg: '#047857', bg: '#d1fae5', bd: '#a7f3d0' },
  qr_ready: { fg: '#b45309', bg: '#fef3c7', bd: '#fde68a' },
  initializing: { fg: '#1d4ed8', bg: '#dbeafe', bd: '#bfdbfe' },
  authenticating: { fg: '#1d4ed8', bg: '#dbeafe', bd: '#bfdbfe' },
  failed: { fg: '#b91c1c', bg: '#fee2e2', bd: '#fecaca' },
  action_required: { fg: '#b91c1c', bg: '#fee2e2', bd: '#fecaca' },
}

const SAMPLE = {
  status: 'Due Soon', title: 'Office Rent', amount: '25,000',
  due_date: '15 Dec 2026', category: 'Rent & TDS', owner: 'Accounts', days_left: '5',
}

function previewTemplate(template) {
  return String(template || '').replace(/\{(\w+)\}/g, (m, key) =>
    Object.prototype.hasOwnProperty.call(SAMPLE, key) ? SAMPLE[key] : m,
  )
}

function formatPhone(phone) {
  const digits = String(phone || '').replace(/[^0-9]/g, '')
  if (digits.length === 12 && digits.startsWith('91')) return `+91 ${digits.slice(2, 7)} ${digits.slice(7)}`
  return digits ? `+${digits}` : '—'
}

function formatWhen(value) {
  if (!value) return '—'
  try {
    return new Date(value).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
  } catch { return String(value) }
}

function StatusPill({ status }) {
  const c = STATUS_COLOR[status] || { fg: '#475569', bg: '#f1f5f9', bd: '#e2e8f0' }
  return (
    <span style={{
      fontSize: 11, fontWeight: 800, color: c.fg, background: c.bg, border: `1px solid ${c.bd}`,
      padding: '3px 9px', borderRadius: 999, whiteSpace: 'nowrap',
    }}>
      {STATUS_LABEL[status] || status || 'Unknown'}
    </span>
  )
}

function Card({ title, subtitle, right, children }) {
  return (
    <div className="card-block" style={{ marginBottom: 14 }}>
      <div className="tb">
        <div>
          <h3>{title}</h3>
          {subtitle ? <div className="ln">{subtitle}</div> : null}
        </div>
        {right}
      </div>
      <div className="settings-form-wrap">{children}</div>
    </div>
  )
}

function normalizeSessions(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : []
  return list
}

export default function WhatsAppAlerts() {
  const [loading, setLoading] = useState(true)
  const [accessDenied, setAccessDenied] = useState(false)
  const [sessions, setSessions] = useState([])
  const [gatewayConfigured, setGatewayConfigured] = useState(true)
  const [recipients, setRecipients] = useState([])
  const [deliveries, setDeliveries] = useState([])
  const [replies, setReplies] = useState([])
  const [sessionId, setSessionId] = useState('')
  const [form, setForm] = useState({ enabled: false, paused: false, ai_paid: true, alerts: ALERT_OPTIONS.map(o => o.key), template: '' })
  const [defaultTemplate, setDefaultTemplate] = useState('')
  const [saving, setSaving] = useState(false)
  const [sendingPending, setSendingPending] = useState(false)
  const [forceResend, setForceResend] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [connecting, setConnecting] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [qrCode, setQrCode] = useState('')
  const [pollStatus, setPollStatus] = useState('')
  const [newName, setNewName] = useState('')
  const [newPhone, setNewPhone] = useState('')
  const [adding, setAdding] = useState(false)
  const [busyRecipient, setBusyRecipient] = useState(null)
  const pollRef = useRef(null)

  const session = useMemo(
    () => sessions.find(s => s.id === sessionId) || sessions.find(s => String(s.name || '').toLowerCase() === SESSION_NAME.toLowerCase()) || null,
    [sessions, sessionId],
  )
  const connected = session?.status === 'ready'

  const loadSessions = useCallback(async () => {
    try {
      const payload = await listOpenwaSessions()
      setSessions(normalizeSessions(payload))
    } catch {
      setSessions([])
    }
  }, [])

  const loadReplies = useCallback(async () => {
    try {
      const data = await fetchWhatsAppReplies()
      if (Array.isArray(data)) setReplies(data)
    } catch { /* keep current */ }
  }, [])

  const loadSettings = useCallback(async () => {
    try {
      const data = await fetchWhatsAppSettings()
      const config = data?.config || {}
      setGatewayConfigured(data?.gateway_configured !== false)
      setRecipients(Array.isArray(data?.recipients) ? data.recipients : [])
      setDeliveries(Array.isArray(data?.deliveries) ? data.deliveries : [])
      setReplies(Array.isArray(data?.replies) ? data.replies : [])
      setDefaultTemplate(data?.default_template || '')
      setSessionId(config.session_id || '')
      setForm({
        enabled: Boolean(config.enabled),
        paused: Boolean(config.paused),
        ai_paid: config.ai_paid !== false,
        alerts: Array.isArray(config.alerts) && config.alerts.length ? config.alerts : ALERT_OPTIONS.map(o => o.key),
        template: config.template || data?.default_template || '',
      })
    } catch (error) {
      if (/whatsapp admin access/i.test(error.message || '')) setAccessDenied(true)
      else toast(error.message || 'Could not load WhatsApp settings', 'error')
    }
  }, [])

  useEffect(() => {
    let mounted = true
    ;(async () => {
      await Promise.all([loadSettings(), loadSessions()])
      if (mounted) setLoading(false)
    })()
    return () => { mounted = false }
  }, [loadSettings, loadSessions])

  // Recover a dedicated "Bill Reminder" session created earlier (or a stale
  // saved id) so the backend scheduler always has the right session id.
  useEffect(() => {
    if (loading || !session?.id || session.id === sessionId) return
    setSessionId(session.id)
    saveWhatsAppSettings({ session_id: session.id }).catch(() => {})
  }, [loading, session, sessionId])

  useEffect(() => {
    if (!gatewayConfigured) return undefined
    const timer = setInterval(loadSessions, 15000)
    return () => clearInterval(timer)
  }, [gatewayConfigured, loadSessions])

  // Only the reply list is refreshed on a timer: reloading the whole settings
  // payload would overwrite a template the user is still editing.
  useEffect(() => {
    if (accessDenied) return undefined
    const timer = setInterval(loadReplies, 30000)
    return () => clearInterval(timer)
  }, [accessDenied, loadReplies])

  const stopPolling = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current)
    pollRef.current = null
  }, [])

  const closeQr = useCallback(() => {
    stopPolling()
    setQrOpen(false)
    setQrCode('')
    setPollStatus('')
  }, [stopPolling])

  const pollQr = useCallback(async (id) => {
    try {
      const payload = await getOpenwaQr(id)
      if (payload?.qrCode) setQrCode(payload.qrCode)
    } catch { /* QR not ready yet; the next tick retries */ }
  }, [])

  const refreshSession = useCallback(async (id) => {
    try {
      const payload = await getOpenwaSession(id)
      const next = payload?.data || payload
      const status = next?.status || ''
      setPollStatus(status)
      setSessions(prev => {
        const list = prev.filter(s => s.id !== id)
        return next?.id ? [...list, next] : list
      })
      if (status === 'ready') {
        stopPolling()
        setQrOpen(false)
        setQrCode('')
        toast('WhatsApp connected successfully', 'success')
        loadSettings()
        loadSessions()
        return
      }
      if (status === 'qr_ready') await pollQr(id)
    } catch { /* keep polling */ }
  }, [loadSessions, loadSettings, pollQr, stopPolling])

  const beginQr = useCallback(async (id) => {
    stopPolling()
    setQrOpen(true)
    setQrCode('')
    setPollStatus('initializing')
    pollRef.current = setInterval(() => refreshSession(id), 4000)
    await refreshSession(id)
  }, [refreshSession, stopPolling])

  useEffect(() => () => stopPolling(), [stopPolling])

  const ensureSession = useCallback(async () => {
    if (!gatewayConfigured) {
      toast('OpenWA gateway is not configured on the backend', 'error')
      return null
    }
    setConnecting(true)
    try {
      let current = session
      if (!current) {
        const payload = await connectOpenwaSession(SESSION_NAME)
        current = payload?.data || payload
        if (current?.id) {
          setSessions(prev => [...prev.filter(s => s.id !== current.id), current])
          setSessionId(current.id)
          await saveWhatsAppSettings({ session_id: current.id })
        }
      }
      if (!current?.id) throw new Error('Could not create a WhatsApp session')
      if (current.status !== 'ready') {
        try {
          await startOpenwaSession(current.id)
        } catch (error) {
          if (!/already started|already starting|already running/i.test(error?.message || '')) throw error
        }
      }
      await loadSessions()
      return current
    } catch (error) {
      toast(error.message || 'Could not start WhatsApp session', 'error')
      return null
    } finally {
      setConnecting(false)
    }
  }, [gatewayConfigured, loadSessions, session])

  const handleConnect = async () => {
    const current = await ensureSession()
    if (current) await beginQr(current.id)
  }

  const handleDisconnect = async () => {
    if (!session?.id) return
    if (!window.confirm('Disconnect this WhatsApp number? Reminders will stop until you scan again.')) return
    try {
      await disconnectOpenwaSession(session.id)
      toast('WhatsApp disconnected', 'success')
      stopPolling()
      setQrOpen(false)
      setQrCode('')
      setPollStatus('')
      await loadSessions()
    } catch (error) {
      toast(error.message || 'Could not disconnect', 'error')
    }
  }

  const toggleAlert = (key) => {
    setForm(prev => ({
      ...prev,
      alerts: prev.alerts.includes(key) ? prev.alerts.filter(a => a !== key) : [...prev.alerts, key],
    }))
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await saveWhatsAppSettings({
        enabled: form.enabled,
        paused: form.paused,
        ai_paid: form.ai_paid,
        alerts: form.alerts,
        template: form.template,
        session_id: sessionId || '',
      })
      toast('WhatsApp reminder settings saved', 'success')
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not save settings', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleAddRecipient = async (e) => {
    e.preventDefault()
    setAdding(true)
    try {
      await addWhatsAppRecipient({ name: newName, phone: newPhone })
      setNewName('')
      setNewPhone('')
      toast('Number added', 'success')
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not add number', 'error')
    } finally {
      setAdding(false)
    }
  }

  const handleToggleRecipient = async (recipient) => {
    setBusyRecipient(recipient.id)
    try {
      await updateWhatsAppRecipient(recipient.id, { enabled: !recipient.enabled })
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not update number', 'error')
    } finally {
      setBusyRecipient(null)
    }
  }

  const handleDeleteRecipient = async (recipient) => {
    if (!window.confirm(`Remove ${formatPhone(recipient.phone)} from reminder recipients?`)) return
    setBusyRecipient(recipient.id)
    try {
      await deleteWhatsAppRecipient(recipient.id)
      toast('Number removed', 'success')
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not remove number', 'error')
    } finally {
      setBusyRecipient(null)
    }
  }

  const handleTest = async () => {
    setSaving(true)
    try {
      const res = await sendWhatsAppTest({})
      if (res?.ok) toast('Test message sent to all active numbers', 'success')
      else toast('Some numbers failed — check the delivery log', 'error')
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not send test message', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleSendPending = async () => {
    const ok = window.confirm(
      forceResend
        ? 'Resend all pending reminders on WhatsApp?\n\nThis will also resend messages already sent today.'
        : 'Send all pending reminders on WhatsApp now?\n\nReminders already sent today will be skipped, so nothing goes twice.',
    )
    if (!ok) return

    setSendingPending(true)
    try {
      const res = await sendPendingWhatsApp({ force: forceResend })
      const parts = [
        `${res?.sent || 0} message${res?.sent === 1 ? '' : 's'} sent`,
        `${res?.skipped || 0} already sent today`,
      ]
      if (res?.incomplete) parts.push(`${res.incomplete} skipped (no amount/due date)`)
      if (res?.failed) parts.push(`${res.failed} failed`)
      toast(parts.join(' · '), res?.failed ? 'error' : 'success', 6000)
      setForceResend(false)
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not send pending reminders', 'error')
    } finally {
      setSendingPending(false)
    }
  }

  const handleTogglePause = async () => {
    const next = !form.paused
    setPausing(true)
    try {
      await saveWhatsAppSettings({ paused: next })
      setForm(prev => ({ ...prev, paused: next }))
      toast(
        next ? 'WhatsApp reminders paused' : 'WhatsApp reminders resumed',
        'success',
      )
      await loadSettings()
    } catch (error) {
      toast(error.message || 'Could not update pause state', 'error')
    } finally {
      setPausing(false)
    }
  }

  if (loading) {
    return <div className="card-block" style={{ padding: 24, color: 'var(--rem-ink-soft)' }}>Loading WhatsApp settings…</div>
  }

  if (accessDenied) {
    return (
      <div className="card-block" style={{ borderColor: '#fde68a', background: '#fffbeb' }}>
        <div className="tb">
          <div>
            <h3>WhatsApp admin access required</h3>
            <div className="ln">
              Ask a super admin to grant this account WhatsApp admin access, then reload the page.
            </div>
          </div>
        </div>
      </div>
    )
  }

  const effectiveStatus = qrOpen ? (pollStatus || session?.status || '') : (session?.status || '')
  const qrSrc = qrCode ? (qrCode.startsWith('data:') ? qrCode : `data:image/png;base64,${qrCode}`) : ''
  const preview = previewTemplate(form.template || defaultTemplate)

  return (
    <div>
      {!gatewayConfigured ? (
        <div className="card-block" style={{ marginBottom: 14, borderColor: '#fecaca', background: '#fef2f2' }}>
          <div className="tb">
            <div>
              <h3 style={{ color: '#b91c1c' }}>WhatsApp gateway not configured</h3>
              <div className="ln">Set OPENWA_GATEWAY_URL on the CRM backend, then reload this page.</div>
            </div>
          </div>
        </div>
      ) : null}

      <Card
        title="WhatsApp Connection"
        subtitle="Scan once from the phone that should send bill reminders."
        right={session ? (
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            {form.paused ? (
              <span style={{
                fontSize: 11, fontWeight: 800, color: '#b45309', background: '#fef3c7',
                border: '1px solid #fde68a', padding: '3px 9px', borderRadius: 999, whiteSpace: 'nowrap',
              }}>
                Paused
              </span>
            ) : null}
            <StatusPill status={effectiveStatus || session.status} />
          </div>
        ) : null}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
            <div style={{
              width: 46, height: 46, borderRadius: 14, display: 'grid', placeItems: 'center',
              background: connected ? '#d1fae5' : '#eef2ff', color: connected ? '#047857' : '#4f46e5', fontSize: 22,
            }}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
              </svg>
            </div>
            <div>
              <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--rem-ink)' }}>
                {connected ? formatPhone(session?.phone) : 'No number connected'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--rem-ink-soft)', marginTop: 2 }}>
                {connected
                  ? `${session?.pushName || session?.name || SESSION_NAME} · ${form.paused ? 'reminders paused' : 'reminders active'}`
                  : 'Connect a number to start sending reminders on WhatsApp.'}
              </div>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!connected ? (
              <button className="rem-btn primary" onClick={handleConnect} disabled={connecting}>
                {connecting ? 'Connecting…' : session ? 'Show QR / Reconnect' : 'Connect WhatsApp'}
              </button>
            ) : (
              <>
                <button
                  className={`rem-btn ${form.paused ? 'success' : ''}`}
                  onClick={handleTogglePause}
                  disabled={pausing}
                  title={form.paused ? 'Resume WhatsApp reminders' : 'Pause WhatsApp reminders'}
                >
                  {pausing ? '…' : form.paused ? '▶ Resume Reminders' : '⏸ Pause Reminders'}
                </button>
                <button className="rem-btn" onClick={handleTest} disabled={saving || !recipients.some(r => r.enabled)}>
                  Send Test
                </button>
                <button className="rem-btn danger" onClick={handleDisconnect}>Disconnect</button>
              </>
            )}
          </div>
        </div>
      </Card>

      <Card title="Assigned Numbers" subtitle="Every active number receives each reminder alert.">
        <form onSubmit={handleAddRecipient} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <input
            className="rem-input"
            placeholder="Name (optional)"
            value={newName}
            onChange={e => setNewName(e.target.value)}
            style={{ flex: '1 1 160px' }}
          />
          <input
            className="rem-input"
            placeholder="WhatsApp number e.g. 9876543210"
            value={newPhone}
            onChange={e => setNewPhone(e.target.value)}
            style={{ flex: '1 1 220px' }}
            inputMode="tel"
            required
          />
          <button className="rem-btn primary" type="submit" disabled={adding}>
            {adding ? 'Adding…' : 'Add Number'}
          </button>
        </form>

        {recipients.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--rem-ink-soft)', padding: '8px 0' }}>
            No numbers added yet. Add the numbers that should receive bill reminders.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="rem-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Number</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {recipients.map(r => (
                  <tr key={r.id}>
                    <td>{r.name || '—'}</td>
                    <td>{formatPhone(r.phone)}</td>
                    <td>
                      <label className="row-toggle" title={r.enabled ? 'Receiving reminders' : 'Paused'}>
                        <input
                          type="checkbox"
                          checked={Boolean(r.enabled)}
                          disabled={busyRecipient === r.id}
                          onChange={() => handleToggleRecipient(r)}
                        />
                        <span className="switch"></span>
                        <span style={{ fontSize: 11.5 }}>{r.enabled ? 'Active' : 'Paused'}</span>
                      </label>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        className="rem-btn sm danger"
                        disabled={busyRecipient === r.id}
                        onClick={() => handleDeleteRecipient(r)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Alert Settings" subtitle="Alerts fire once per reminder per day.">
        <div className="form-grid">
          <div className="form-row full">
            <label className="row-toggle">
              <input type="checkbox" checked={form.enabled} onChange={e => setForm(prev => ({ ...prev, enabled: e.target.checked }))} />
              <span className="switch"></span>
              <span>Send bill reminders on WhatsApp</span>
            </label>
          </div>

          <div className="form-row full">
            <label className="row-toggle">
              <input
                type="checkbox"
                checked={form.ai_paid}
                onChange={e => setForm(prev => ({ ...prev, ai_paid: e.target.checked }))}
              />
              <span className="switch"></span>
              <span>Auto-mark paid from WhatsApp replies (AI)</span>
            </label>
            <div style={{ fontSize: 11.5, color: 'var(--rem-ink-soft)', marginTop: 2 }}>
              Contact reminder message ko quote karke “paid” / “ho gaya” / “bhugtan kar diya” likhe,
              to AI wahi reminder paid mark karega aur next due advance ho jayega.
            </div>
          </div>

          <div className="form-row full">
            <label>Send these alerts</label>
            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', paddingTop: 2 }}>
              {ALERT_OPTIONS.map(opt => (
                <label key={opt.key} className="row-toggle">
                  <input
                    type="checkbox"
                    checked={form.alerts.includes(opt.key)}
                    onChange={() => toggleAlert(opt.key)}
                  />
                  <span className="switch"></span>
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="form-row full">
            <label>Message Template</label>
            <textarea
              rows={8}
              value={form.template}
              onChange={e => setForm(prev => ({ ...prev, template: e.target.value }))}
              placeholder={defaultTemplate}
              style={{ fontFamily: 'inherit', resize: 'vertical' }}
            />
            <div style={{ fontSize: 11.5, color: 'var(--rem-ink-soft)', marginTop: 4 }}>
              Placeholders: <code>{'{title}'}</code> <code>{'{amount}'}</code> <code>{'{due_date}'}</code>{' '}
              <code>{'{status}'}</code> <code>{'{category}'}</code> <code>{'{owner}'}</code> <code>{'{days_left}'}</code>
            </div>
          </div>

          <div className="form-row full">
            <label>Preview</label>
            <div style={{
              whiteSpace: 'pre-wrap', background: '#ecfdf5', border: '1px solid #a7f3d0',
              borderRadius: 10, padding: '10px 12px', fontSize: 12.5, color: '#065f46', lineHeight: 1.6,
            }}>
              {preview || '—'}
            </div>
          </div>
        </div>

        <div style={{
          marginTop: 18, padding: '12px 14px', border: '1px dashed #bfdbfe', borderRadius: 10,
          background: '#eff6ff', display: 'flex', justifyContent: 'space-between',
          alignItems: 'center', gap: 12, flexWrap: 'wrap',
        }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13, color: '#1e3a8a' }}>Send today's pending reminders now</div>
            <div style={{ fontSize: 11.5, color: '#475569', marginTop: 2 }}>
              One message per pending reminder to every active number. Already sent today will be skipped,
              and reminders with no amount or due date are left out.
              {form.paused
                ? ' Reminders are paused — resume above to send.'
                : ' Manual send works even if automatic alerts are off.'}
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 }}>
            <label className="row-toggle" style={{ fontSize: 11.5 }} title="Also resend messages that already went out today">
              <input
                type="checkbox"
                checked={forceResend}
                onChange={e => setForceResend(e.target.checked)}
                disabled={form.paused || !connected}
              />
              <span className="switch"></span>
              <span>Resend already-sent today</span>
            </label>
            <button
              className="rem-btn primary"
              onClick={handleSendPending}
              disabled={sendingPending || form.paused || !connected || !recipients.some(r => r.enabled)}
            >
              {sendingPending ? 'Sending…' : 'Send All Pending Now'}
            </button>
          </div>
        </div>

        <div className="settings-save-btn" style={{ gap: 8 }}>
          <button className="rem-btn primary" disabled={saving} onClick={handleSave}>
            {saving ? 'Saving…' : 'Save WhatsApp Settings'}
          </button>
          {defaultTemplate ? (
            <button
              className="rem-btn"
              disabled={saving}
              onClick={() => setForm(prev => ({ ...prev, template: defaultTemplate }))}
            >
              Reset Template
            </button>
          ) : null}
        </div>
      </Card>

      <Card
        title="AI Paid Replies"
        subtitle="Quoted WhatsApp replies that AI checked for 'paid' intent."
        right={<button className="rem-btn sm" onClick={loadReplies}>Refresh</button>}
      >
        {replies.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--rem-ink-soft)', padding: '8px 0' }}>
            No replies processed yet. Quote a reminder message and reply “paid” to test it.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="rem-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Reminder</th>
                  <th>Reply</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {replies.map(r => {
                  const ok = r.status === 'processed'
                  const bad = r.status === 'failed'
                  return (
                    <tr key={r.id}>
                      <td>{formatWhen(r.processed_at || r.created_at)}</td>
                      <td>{r.reminder_title || '—'}</td>
                      <td style={{ maxWidth: 280, whiteSpace: 'normal' }}>{r.body || '—'}</td>
                      <td style={{ color: ok ? '#047857' : bad ? '#b91c1c' : '#64748b', fontWeight: 700 }}>
                        {ok ? 'Paid ✓' : bad ? 'Failed' : (r.intent || 'ignored').replace(/_/g, ' ')}
                        {r.intent_source ? (
                          <span style={{ display: 'block', fontWeight: 400, fontSize: 10.5, color: '#94a3b8' }}>
                            {r.intent_source}
                          </span>
                        ) : null}
                        {r.error ? (
                          <span style={{ display: 'block', fontWeight: 400, fontSize: 10.5, color: '#b91c1c' }}>
                            {r.error}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Recent Deliveries" subtitle="Last 50 WhatsApp sends, newest first.">
        {deliveries.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--rem-ink-soft)', padding: '8px 0' }}>No WhatsApp messages sent yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="rem-table">
              <thead>
                <tr>
                  <th>Reminder</th>
                  <th>Alert</th>
                  <th>Number</th>
                  <th>Status</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map(d => (
                  <tr key={d.id}>
                    <td>{d.title || `#${d.reminder_id}`}</td>
                    <td>{(d.alert_type || '').replace(/_/g, ' ')}</td>
                    <td>{formatPhone(d.phone)}</td>
                    <td style={{ color: d.status === 'sent' ? '#047857' : d.status === 'failed' ? '#b91c1c' : '#b45309', fontWeight: 700 }}>
                      {d.status}
                      {d.error ? <span style={{ display: 'block', fontWeight: 400, fontSize: 10.5, color: '#b91c1c' }}>{d.error}</span> : null}
                    </td>
                    <td>{formatWhen(d.sent_at || d.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {qrOpen ? (
        <div className="modal-overlay" onClick={closeQr}>
          <div className="modal" style={{ maxWidth: 380 }} onClick={e => e.stopPropagation()}>
            <div className="modal-head">
              <h3>Scan to connect WhatsApp</h3>
              <button className="modal-x" onClick={closeQr}>&times;</button>
            </div>
            <div className="modal-body" style={{ textAlign: 'center' }}>
              <p style={{ fontSize: 12.5, color: 'var(--rem-ink-soft)', margin: '0 0 12px' }}>
                Open WhatsApp on your phone → Linked devices → Link a device, then scan this code.
              </p>
              <div style={{
                width: 240, height: 240, margin: '0 auto', borderRadius: 14, border: '1px solid #e2e8f0',
                background: '#fff', display: 'grid', placeItems: 'center', overflow: 'hidden',
              }}>
                {qrSrc ? (
                  <img src={qrSrc} alt="WhatsApp pairing QR code" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
                ) : (
                  <div style={{ fontSize: 12.5, color: 'var(--rem-ink-soft)', padding: 20 }}>
                    {STATUS_LABEL[pollStatus] || 'Generating QR…'}
                  </div>
                )}
              </div>
              <div style={{ marginTop: 12, fontSize: 12, color: 'var(--rem-ink-soft)' }}>
                {STATUS_LABEL[pollStatus] || 'Waiting for the QR code…'}
              </div>
            </div>
            <div className="modal-foot">
              <button className="rem-btn" onClick={closeQr}>Close</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
