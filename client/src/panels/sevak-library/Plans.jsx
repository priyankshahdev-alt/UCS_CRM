import { useEffect, useMemo, useState } from 'react'
import { IndianRupee, Loader2, RefreshCw, Save, Power } from 'lucide-react'
import { useToast } from './toast.jsx'
import { listPlans, updatePlans } from './api.js'
import { formatINR } from './formUtils.js'

// Membership tariffs used by the public admission form and by renewals.
// Editing here changes the amount for new applications immediately; existing
// members keep the fee stored on their application.
export default function Plans() {
  const toast = useToast()
  const [plans, setPlans] = useState(null)
  const [draft, setDraft] = useState({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const load = async () => {
    setLoading(true)
    try {
      const rows = await listPlans({ all: true })
      setPlans(rows)
      setDraft(Object.fromEntries(rows.map((r) => [r.id, { fee: String(r.fee), active: !!r.active }])))
      setError('')
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [])

  const dirty = useMemo(
    () =>
      (plans || []).some((p) => {
        const d = draft[p.id]
        if (!d) return false
        return String(d.fee) !== String(p.fee) || !!d.active !== !!p.active
      }),
    [plans, draft],
  )

  const setFee = (id, fee) =>
    setDraft((prev) => ({ ...prev, [id]: { ...prev[id], fee } }))

  const toggle = (id) =>
    setDraft((prev) => ({ ...prev, [id]: { ...prev[id], active: !prev[id]?.active } }))

  const reset = () => {
    if (!plans) return
    setDraft(Object.fromEntries(plans.map((p) => [p.id, { fee: String(p.fee), active: !!p.active }])))
  }

  const save = async () => {
    if (!plans) return
    const payload = plans.map((p) => ({
      id: p.id,
      fee: Number(draft[p.id]?.fee ?? p.fee),
      active: draft[p.id]?.active !== false,
    }))
    const invalid = payload.find((p) => !Number.isFinite(p.fee) || p.fee < 0)
    if (invalid) {
      toast('Enter a valid non-negative fee for every plan', 'error')
      return
    }
    setSaving(true)
    try {
      const rows = await updatePlans(payload)
      setPlans(rows)
      setDraft(Object.fromEntries(rows.map((r) => [r.id, { fee: String(r.fee), active: !!r.active }])))
      toast('Membership rates saved', 'success')
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="admin-view">
      <div className="admin-view-head">
        <div>
          <h2>Plans &amp; Rates</h2>
          <p className="admin-sub">Membership tariffs used by the public form and renewals</p>
        </div>
        <div className="admin-view-head-btns">
          <button type="button" className="btn-act" onClick={load} disabled={loading || saving} title="Reload">
            <RefreshCw size={13} className={loading ? 'spin' : ''} /> Reload
          </button>
          <button type="button" className="btn-act" onClick={reset} disabled={!dirty || saving}>
            Reset
          </button>
          <button type="button" className="btn-export" onClick={save} disabled={!dirty || saving || !plans}>
            {saving ? <Loader2 size={14} className="spin" /> : <Save size={14} />} Save rates
          </button>
        </div>
      </div>

      {error && <p className="admin-empty">{error}</p>}
      {loading && !plans && (
        <div className="admin-loading">
          <Loader2 size={24} className="spin" />
          <p>Loading plans...</p>
        </div>
      )}

      {plans && (
        <div className="app-table-wrap">
          <table className="app-table">
            <thead>
              <tr>
                <th>Plan</th>
                <th>Current rate</th>
                <th>New rate (Rs.)</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => {
                const d = draft[p.id] || { fee: String(p.fee), active: !!p.active }
                const changed = String(d.fee) !== String(p.fee) || !!d.active !== !!p.active
                return (
                  <tr key={p.id}>
                    <td>
                      <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                        <IndianRupee size={13} /> {p.name}
                      </strong>
                    </td>
                    <td>{formatINR(p.fee)}</td>
                    <td>
                      <div className="edit-field" style={{ margin: 0 }}>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={d.fee}
                          onChange={(e) => setFee(p.id, e.target.value)}
                          style={{ width: 130 }}
                          aria-label={`${p.name} rate`}
                        />
                      </div>
                      {changed && <span className="edit-error" style={{ display: 'block', marginTop: 4 }}>Unsaved change</span>}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn-act"
                        onClick={() => toggle(p.id)}
                        title={d.active ? 'Disable this plan on the public form' : 'Enable this plan'}
                      >
                        <Power size={13} /> {d.active ? 'Active' : 'Disabled'}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="admin-sub" style={{ marginTop: 14 }}>
        New applications and renewals use these rates. A disabled plan disappears from the public form.
        Existing members keep the fee saved on their application.
      </p>
    </div>
  )
}
