import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from '../../../components/Toast'
import {
  addWhatsAppAdminNumber,
  createWhatsAppAdminSession,
  deleteWhatsAppAdminNumber,
  disconnectWhatsAppAdminSession,
  getWhatsAppAdminOverview,
  getWhatsAppAdminQr,
  getWhatsAppAdminSession,
  listWhatsAppAdminSessions,
  saveWhatsAppAdminSettings,
  startWhatsAppAdminSession,
  updateWhatsAppAdminNumber,
} from '../api/auth'

const SESSION_NAME = 'NGO Admin Bot'

const card = { background: '#fff', border: '1px solid var(--line, #e5e7eb)', borderRadius: 12, padding: 16, marginBottom: 14 }
const label = { display: 'block', fontSize: 11.5, fontWeight: 700, color: 'var(--ink-soft)', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '.03em' }
const input = { width: '100%', padding: '8px 10px', fontSize: 13, border: '1px solid var(--line, #e5e7eb)', borderRadius: 7, fontFamily: 'inherit', background: '#fff' }

function fmt(value) {
  if (!value) return '—'
  return new Date(value).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

function statusOf(session) {
  if (!session) return 'Not connected'
  return session.status === 'ready' ? 'Connected' : session.status === 'qr_ready' ? 'Waiting for QR scan' : session.status || 'Unknown'
}

export default function WhatsAppAdminAutomation() {
  const [overview, setOverview] = useState(null)
  const [loading, setLoading] = useState(true)
  const [sessions, setSessions] = useState([])
  const [connecting, setConnecting] = useState(false)
  const [starting, setStarting] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [qrCode, setQrCode] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [form, setForm] = useState({ enabled: false, default_expiry: '19:30', confirm_ttl_minutes: 10, reply_unauthorized: false })
  const [numberForm, setNumberForm] = useState({ phone: '', admin_user_id: '', label: '' })
  const [saving, setSaving] = useState(false)
  const pollRef = useRef(null)
  const [polling, setPolling] = useState(false)

  const session = useMemo(
    () => sessions.find((s) => s.id === sessionId) || sessions.find((s) => String(s.name || '').toLowerCase() === SESSION_NAME.toLowerCase()) || null,
    [sessions, sessionId],
  )
  const connected = session?.status === 'ready'

  const loadSessions = useCallback(async () => {
    try {
      const res = await listWhatsAppAdminSessions()
      setSessions(Array.isArray(res?.data) ? res.data : [])
    } catch {
      setSessions([])
    }
  }, [])

  const loadOverview = useCallback(async () => {
    try {
      const data = await getWhatsAppAdminOverview()
      setOverview(data)
      const config = data?.config || {}
      setSessionId(config.session_id || '')
      setForm({
        enabled: Boolean(config.enabled),
        default_expiry: config.default_expiry || '19:30',
        confirm_ttl_minutes: config.confirm_ttl_minutes || 10,
        reply_unauthorized: Boolean(config.reply_unauthorized),
      })
    } catch (error) {
      toast(error?.message || 'Could not load WhatsApp admin settings', 'error')
    }
  }, [])

  useEffect(() => {
    let alive = true
    Promise.all([loadOverview(), loadSessions()]).finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [loadOverview, loadSessions])

  const stopPoll = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current)
    pollRef.current = null
    setPolling(false)
  }, [])

  const refreshSession = useCallback(async (id) => {
    try {
      const res = await getWhatsAppAdminSession(id)
      const next = res?.data || res
      const status = next?.status || ''
      setSessions((prev) => [...prev.filter((s) => s.id !== id), next].filter(Boolean))
      if (status === 'ready') {
        stopPoll()
        setQrOpen(false)
        setQrCode('')
        toast('NGO Admin WhatsApp connected', 'success')
        await loadOverview()
        return
      }
      if (status === 'qr_ready') {
        const qr = await getWhatsAppAdminQr(id).catch(() => null)
        if (qr?.qrCode) setQrCode(qr.qrCode)
      }
    } catch {
      /* keep polling */
    }
  }, [loadOverview, stopPoll])

  const beginQr = useCallback(async (id) => {
    stopPoll()
    setQrOpen(true)
    setQrCode('')
    setPolling(true)
    pollRef.current = setInterval(() => refreshSession(id), 4000)
    await refreshSession(id)
  }, [refreshSession, stopPoll])

  const handleConnect = async () => {
    setConnecting(true)
    try {
      let current = session
      if (!current) {
        const created = await createWhatsAppAdminSession(SESSION_NAME)
        current = created?.data || created
        if (current?.id) {
          setSessions((prev) => [...prev.filter((s) => s.id !== current.id), current])
          setSessionId(current.id)
          await saveWhatsAppAdminSettings({ session_id: current.id })
        }
      }
      if (!current?.id) throw new Error('Could not create the WhatsApp session')
      if (current.id !== sessionId) {
        setSessionId(current.id)
        await saveWhatsAppAdminSettings({ session_id: current.id })
      }
      if (current.status !== 'ready') {
        try { await startWhatsAppAdminSession(current.id) } catch (e) {
          if (!/already started|already starting|already running/i.test(e?.message || '')) throw e
        }
      }
      await loadSessions()
      await beginQr(current.id)
    } catch (error) {
      toast(error?.message || 'Could not connect WhatsApp', 'error')
    } finally {
      setConnecting(false)
    }
  }

  const handleDisconnect = async () => {
    if (!session?.id) return
    if (!window.confirm('Disconnect the NGO Admin WhatsApp number?')) return
    try {
      await disconnectWhatsAppAdminSession(session.id)
      stopPoll()
      setQrOpen(false)
      setQrCode('')
      toast('WhatsApp disconnected', 'success')
      await loadSessions()
    } catch (error) {
      toast(error?.message || 'Could not disconnect', 'error')
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await saveWhatsAppAdminSettings({
        enabled: form.enabled,
        default_expiry: form.default_expiry,
        confirm_ttl_minutes: form.confirm_ttl_minutes,
        reply_unauthorized: form.reply_unauthorized,
        session_id: sessionId || session?.id || '',
      })
      toast('WhatsApp admin settings saved', 'success')
      await loadOverview()
    } catch (error) {
      toast(error?.message || 'Could not save settings', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleAddNumber = async (e) => {
    e.preventDefault()
    if (!numberForm.phone || !numberForm.admin_user_id) {
      toast('Enter the phone number and select the admin user', 'error')
      return
    }
    setSaving(true)
    try {
      await addWhatsAppAdminNumber(numberForm)
      setNumberForm({ phone: '', admin_user_id: '', label: '' })
      toast('Admin number added', 'success')
      await loadOverview()
    } catch (error) {
      toast(error?.message || 'Could not add number', 'error')
    } finally {
      setSaving(false)
    }
  }

  const toggleNumber = async (row) => {
    try {
      await updateWhatsAppAdminNumber(row.id, { enabled: !row.enabled })
      await loadOverview()
    } catch (error) {
      toast(error?.message || 'Could not update number', 'error')
    }
  }

  const removeNumber = async (row) => {
    if (!window.confirm(`Remove ${row.phone} from admin commands?`)) return
    try {
      await deleteWhatsAppAdminNumber(row.id)
      toast('Number removed', 'success')
      await loadOverview()
    } catch (error) {
      toast(error?.message || 'Could not remove number', 'error')
    }
  }

  if (loading) return <div className="card" style={{ padding: 24 }}>Loading WhatsApp admin settings…</div>

  const numbers = overview?.numbers || []
  const users = overview?.admin_users || []
  const commands = overview?.commands || []
  const pending = overview?.pending || []

  return (
    <div style={{ maxWidth: 1100, margin: '0 auto', padding: '4px 2px 30px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 20 }}>WA Admin</h2>
          <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', marginTop: 3 }}>
            Send WhatsApp commands to grant temporary FRO/station access. The command&apos;s own message time becomes the grant start.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-outline" onClick={loadOverview}>Refresh</button>
          <div style={{ fontSize: 12, padding: '6px 10px', borderRadius: 999, background: connected ? '#ecfdf5' : '#f8fafc', border: '1px solid ' + (connected ? '#a7f3d0' : '#e2e8f0'), color: connected ? '#047857' : '#64748b', fontWeight: 700 }}>
            {statusOf(session)}
          </div>
        </div>
      </div>

      <div style={card}>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 14 }}>WhatsApp connection</div>
            <div style={{ fontSize: 12, color: 'var(--ink-soft)', marginTop: 3 }}>
              {connected
                ? `${session?.name || SESSION_NAME} · ${session?.phone || 'connected'}`
                : 'Scan one dedicated number. The bot listens only to allow-listed admin numbers.'}
            </div>
            <div style={{ fontSize: 11.5, color: '#b45309', marginTop: 4 }}>
              Command from a different phone than the connected bot number, then add that sender number below.
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {!connected ? (
              <button className="btn btn-primary" onClick={handleConnect} disabled={connecting}>
                {connecting ? 'Connecting…' : session ? 'Show QR / Reconnect' : 'Connect WhatsApp'}
              </button>
            ) : (
              <button className="btn btn-outline" onClick={handleDisconnect}>Disconnect</button>
            )}
          </div>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>Authorized admin numbers</div>
        <form onSubmit={handleAddNumber} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          <input
            style={{ ...input, flex: '1 1 190px' }}
            placeholder="WhatsApp number e.g. 9876543210"
            value={numberForm.phone}
            onChange={(e) => setNumberForm((f) => ({ ...f, phone: e.target.value }))}
            inputMode="tel"
          />
          <select
            style={{ ...input, flex: '1 1 200px' }}
            value={numberForm.admin_user_id}
            onChange={(e) => setNumberForm((f) => ({ ...f, admin_user_id: e.target.value }))}
          >
            <option value="">Select admin user…</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>{u.name || u.email || `User ${u.id}`} ({u.role})</option>
            ))}
          </select>
          <input
            style={{ ...input, flex: '1 1 140px' }}
            placeholder="Label (optional)"
            value={numberForm.label}
            onChange={(e) => setNumberForm((f) => ({ ...f, label: e.target.value }))}
          />
          <button className="btn btn-primary" type="submit" disabled={saving}>Add number</button>
        </form>

        {numbers.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--ink-soft)' }}>No numbers yet. Add the admin number that will send commands.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--ink-soft)', fontSize: 10.5, textTransform: 'uppercase' }}>
                  <th style={{ padding: '7px 6px' }}>Number</th>
                  <th style={{ padding: '7px 6px' }}>Admin user</th>
                  <th style={{ padding: '7px 6px' }}>Label</th>
                  <th style={{ padding: '7px 6px' }}>Status</th>
                  <th style={{ padding: '7px 6px', textAlign: 'right' }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {numbers.map((n) => (
                  <tr key={n.id} style={{ borderTop: '1px solid var(--line, #f1f5f9)' }}>
                    <td style={{ padding: '8px 6px', fontWeight: 600 }}>{n.phone}</td>
                    <td style={{ padding: '8px 6px' }}>{n.admin_name || n.admin_email || n.admin_user_id || '—'}</td>
                    <td style={{ padding: '8px 6px' }}>{n.label || '—'}</td>
                    <td style={{ padding: '8px 6px' }}>
                      <button className="btn btn-outline" style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => toggleNumber(n)}>
                        {n.enabled ? 'Active' : 'Paused'}
                      </button>
                    </td>
                    <td style={{ padding: '8px 6px', textAlign: 'right' }}>
                      <button className="btn btn-outline" style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => removeNumber(n)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>Automation settings</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
          <div>
            <label style={label}>Default expiry (IST)</label>
            <input type="time" style={input} value={form.default_expiry} onChange={(e) => setForm((f) => ({ ...f, default_expiry: e.target.value }))} />
          </div>
          <div>
            <label style={label}>Confirmation window (minutes)</label>
            <input type="number" min={1} max={60} style={input} value={form.confirm_ttl_minutes} onChange={(e) => setForm((f) => ({ ...f, confirm_ttl_minutes: Number(e.target.value) }))} />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, justifyContent: 'center' }}>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5 }}>
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))} />
              Enable WhatsApp admin commands
            </label>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5 }}>
              <input type="checkbox" checked={form.reply_unauthorized} onChange={(e) => setForm((f) => ({ ...f, reply_unauthorized: e.target.checked }))} />
              Reply to unauthorized numbers
            </label>
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
          <button className="btn btn-primary" onClick={handleSave} disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
        </div>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 8 }}>Command cheat-sheet</div>
        <pre style={{ margin: 0, whiteSpace: 'pre-wrap', background: '#f8fafc', border: '1px solid var(--line, #e5e7eb)', borderRadius: 8, padding: 12, fontSize: 12.5, lineHeight: 1.55 }}>
{`hello               → greeting
Archana to Pooja 8:30pm          temporary assign
AOD-6 to Pooja 9pm               station → FRO
Archana ka data Pooja mein dalna hai 8:30pm
Archana to Pooja 8:30pm task: old donors call karo

Maya ko revoke karo             single → direct revoke
Maya ke jagah Pooja ko dalo     revoke + replace same station
revoke Maya and assign Pooja
aaj ke assignments              aaj ke saare assignments
Maya ko BSCT ka BFD fresh station do   latest khali station (permanent)

Server default expiry: 7:30pm (agar time na do)
Multiple stations: number (1/2) ya station code reply karo
Station par pehle se koi assigned ho to auto revoke ho jayega`}
        </pre>
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>Recent commands</div>
        {commands.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--ink-soft)' }}>No commands yet.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--ink-soft)', fontSize: 10.5, textTransform: 'uppercase' }}>
                  <th style={{ padding: '7px 6px' }}>When</th>
                  <th style={{ padding: '7px 6px' }}>From</th>
                  <th style={{ padding: '7px 6px' }}>Command</th>
                  <th style={{ padding: '7px 6px' }}>Status</th>
                  <th style={{ padding: '7px 6px' }}>Reply / error</th>
                </tr>
              </thead>
              <tbody>
                {commands.map((c) => (
                  <tr key={c.id} style={{ borderTop: '1px solid var(--line, #f1f5f9)', verticalAlign: 'top' }}>
                    <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>{fmt(c.created_at)}</td>
                    <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>{c.chat_name || c.phone || '—'}</td>
                    <td style={{ padding: '8px 6px', maxWidth: 260, whiteSpace: 'pre-wrap' }}>{c.body || '—'}</td>
                    <td style={{ padding: '8px 6px' }}>
                      <span style={{ fontWeight: 700, color: c.status === 'processed' ? '#047857' : c.status === 'failed' ? '#b91c1c' : c.status === 'awaiting_confirm' ? '#b45309' : '#64748b' }}>{c.status}</span>
                    </td>
                    <td style={{ padding: '8px 6px', maxWidth: 330, whiteSpace: 'pre-wrap', color: c.error ? '#b91c1c' : 'var(--ink-soft)' }}>{c.error || c.response || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div style={card}>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 10 }}>Pending confirmations</div>
        {pending.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--ink-soft)' }}>No pending confirmations.</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: 'var(--ink-soft)', fontSize: 10.5, textTransform: 'uppercase' }}>
                  <th style={{ padding: '7px 6px' }}>Created</th>
                  <th style={{ padding: '7px 6px' }}>Phone</th>
                  <th style={{ padding: '7px 6px' }}>Grants</th>
                  <th style={{ padding: '7px 6px' }}>Confirm by</th>
                  <th style={{ padding: '7px 6px' }}>Status</th>
                </tr>
              </thead>
              <tbody>
                {pending.map((p) => {
                  const grants = p.payload?.grants || []
                  return (
                    <tr key={p.id} style={{ borderTop: '1px solid var(--line, #f1f5f9)', verticalAlign: 'top' }}>
                      <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>{fmt(p.created_at)}</td>
                      <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>{p.phone}</td>
                      <td style={{ padding: '8px 6px' }}>
                        {grants.map((g) => `${g.fro_name} → ${g.station} until ${fmt(g.expires_at)}`).join('\n') || '—'}
                      </td>
                      <td style={{ padding: '8px 6px', whiteSpace: 'nowrap' }}>{fmt(p.confirm_until)}</td>
                      <td style={{ padding: '8px 6px' }}>{p.status}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {qrOpen ? (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,.55)', display: 'grid', placeItems: 'center', zIndex: 1000, padding: 14 }} onClick={() => { setQrOpen(false); stopPoll() }}>
          <div style={{ background: '#fff', borderRadius: 14, padding: 20, width: 'min(380px, 94vw)' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
              <strong>Scan to connect WhatsApp</strong>
              <button className="btn btn-outline" style={{ padding: '2px 8px' }} onClick={() => { setQrOpen(false); stopPoll() }}>×</button>
            </div>
            <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', marginBottom: 12 }}>
              WhatsApp → Linked devices → Link a device, then scan.
            </div>
            <div style={{ width: 250, height: 250, margin: '0 auto', display: 'grid', placeItems: 'center', border: '1px solid #e2e8f0', borderRadius: 12, overflow: 'hidden' }}>
              {qrCode ? (
                <img src={qrCode.startsWith('data:') ? qrCode : `data:image/png;base64,${qrCode}`} alt="WhatsApp QR" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
              ) : (
                <span style={{ fontSize: 12.5, color: 'var(--ink-soft)' }}>{polling ? 'Generating QR…' : 'Waiting…'}</span>
              )}
            </div>
            <div style={{ textAlign: 'center', fontSize: 12, color: 'var(--ink-soft)', marginTop: 10 }}>
              {statusOf(session)}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
