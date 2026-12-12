import { useCallback, useEffect, useMemo, useState } from 'react'
import { CreditCard, RefreshCw, Loader2, CheckCircle2, Clock3, XCircle, ExternalLink } from 'lucide-react'
import { listLibraryPayments } from './api.js'

const STATUS = {
  verified: { label: 'Paid', cls: 'APPROVED', icon: CheckCircle2 },
  processing: { label: 'Awaiting payment', cls: 'PAYMENT_SUBMITTED', icon: Clock3 },
  created: { label: 'Checkout open', cls: 'PAYMENT_SUBMITTED', icon: Clock3 },
  failed: { label: 'Failed', cls: 'REJECTED', icon: XCircle },
  expired: { label: 'Expired', cls: 'REJECTED', icon: XCircle },
  cancelled: { label: 'Cancelled', cls: 'REJECTED', icon: XCircle },
}

function money(minor) {
  return `₹${(Number(minor || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function when(value) {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 16).replace('T', ' ')
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export default function Payments() {
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('ALL')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setRows(await listLibraryPayments(200))
    } catch (e) {
      setError(e.message || 'Could not load payments')
      setRows([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const stats = useMemo(() => {
    const total = rows.length
    const paid = rows.filter((r) => r.status === 'verified')
    const open = rows.filter((r) => ['created', 'processing'].includes(r.status))
    const revenue = paid.reduce((sum, r) => sum + Number(r.base_amount_minor || 0), 0)
    return { total, paid: paid.length, open: open.length, revenue }
  }, [rows])

  const filtered = useMemo(() => {
    if (filter === 'ALL') return rows
    if (filter === 'PAID') return rows.filter((r) => r.status === 'verified')
    if (filter === 'OPEN') return rows.filter((r) => ['created', 'processing'].includes(r.status))
    return rows.filter((r) => ['failed', 'expired', 'cancelled'].includes(r.status))
  }, [rows, filter])

  return (
    <div className="admin-view">
      <div className="admin-view-head">
        <div>
          <h2 className="view-title-spec">Payments</h2>
          <p className="admin-sub">Online renewal payments confirmed from the library bank SMS</p>
        </div>
        <div className="admin-view-head-btns">
          <button type="button" className="btn-export" onClick={load} disabled={loading}>
            {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />} Refresh
          </button>
        </div>
      </div>

      <div className="hero-stats metrics-rail">
        <div className="stat-card" style={{ '--stat-color': '#0ea5e9' }}>
          <div className="stat-icon" style={{ background: '#0ea5e91a', color: '#0ea5e9' }}><CreditCard size={18} /></div>
          <div className="stat-body">
            <span className="stat-label">Total payments</span>
            <strong className="stat-value">{stats.total}</strong>
          </div>
        </div>
        <div className="stat-card" style={{ '--stat-color': '#22c55e' }}>
          <div className="stat-icon" style={{ background: '#22c55e1a', color: '#22c55e' }}><CheckCircle2 size={18} /></div>
          <div className="stat-body">
            <span className="stat-label">Paid renewals</span>
            <strong className="stat-value">{stats.paid}</strong>
          </div>
        </div>
        <div className="stat-card" style={{ '--stat-color': '#f59e0b' }}>
          <div className="stat-icon" style={{ background: '#f59e0b1a', color: '#f59e0b' }}><Clock3 size={18} /></div>
          <div className="stat-body">
            <span className="stat-label">Open checkouts</span>
            <strong className="stat-value">{stats.open}</strong>
          </div>
        </div>
        <div className="stat-card" style={{ '--stat-color': '#475569' }}>
          <div className="stat-icon" style={{ background: '#4755691a', color: '#475569' }}><CreditCard size={18} /></div>
          <div className="stat-body">
            <span className="stat-label">Collected</span>
            <strong className="stat-value">{money(stats.revenue)}</strong>
          </div>
        </div>
      </div>

      <div className="status-chips">
        {[
          ['ALL', 'All'],
          ['PAID', 'Paid'],
          ['OPEN', 'Open'],
          ['FAILED', 'Failed'],
        ].map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`chip ${filter === key ? 'active' : ''}`}
            onClick={() => setFilter(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {error && (
        <div className="admin-empty-block app-empty">
          <XCircle size={30} />
          <p className="empty-title">Could not load payments</p>
          <p className="empty-sub">{error}</p>
        </div>
      )}

      {!error && loading && rows.length === 0 && (
        <div className="admin-loading"><Loader2 size={22} className="spin" /><p>Loading payments...</p></div>
      )}

      {!error && !loading && filtered.length === 0 && (
        <div className="admin-empty-block app-empty">
          <CreditCard size={30} />
          <p className="empty-title">No payments here</p>
          <p className="empty-sub">Online renewals will appear once a member starts a payment.</p>
        </div>
      )}

      {filtered.length > 0 && (
        <div className="app-table-wrap app-table-desktop">
          <table className="app-table">
            <thead>
              <tr>
                <th>When</th>
                <th>Member</th>
                <th className="col-fee">Amount</th>
                <th>Status</th>
                <th>UTR / Reference</th>
                <th className="col-expire">Period</th>
                <th className="col-actions" />
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => {
                const meta = STATUS[row.status] || { label: row.status, cls: 'SUBMITTED' }
                return (
                  <tr key={row.id} className="app-row">
                    <td className="date-cell">{when(row.created_at)}</td>
                    <td>
                      <div className="cell-name">
                        <span className="cell-avatar">{(row.full_name || '?').charAt(0).toUpperCase()}</span>
                        <span>
                          <strong>{row.full_name || '—'}</strong>
                          <small>{row.membership_id || row.ref} · {row.membership_type || '—'}</small>
                        </span>
                      </div>
                    </td>
                    <td className="col-fee num-td">{money(row.amount_minor)}</td>
                    <td>
                      <span className={`admin-badge ${meta.cls}`}>{meta.label}</span>
                      {row.error && <div className="wa-log-error">{row.error}</div>}
                    </td>
                    <td className="mono">{row.utr || '—'}</td>
                    <td className="date-cell col-expire">{row.period_end ? String(row.period_end).slice(0, 10) : '—'}</td>
                    <td className="actions-cell col-actions">
                      {row.checkout_url && (
                        <a className="btn-view" href={row.checkout_url} target="_blank" rel="noreferrer">
                          <ExternalLink size={12} /> Gateway
                        </a>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
