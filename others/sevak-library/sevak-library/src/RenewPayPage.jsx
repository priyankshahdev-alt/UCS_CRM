import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { QRCodeSVG } from 'qrcode.react'
import {
  CheckCircle2, Loader2, ShieldCheck, Clock3, ArrowLeft, RefreshCw, XCircle,
  Smartphone, Copy, Check,
} from 'lucide-react'
import { createRenewalOrder, getRenewalStatus, getRenewalCheckout, getApplicationByRef } from './api.js'
import './renew-pay.css'

const UPI_APPS = [
  { id: 'gpay', label: 'Google Pay', scheme: 'tez://upi/pay', pkg: 'com.google.android.apps.nbu.paisa.user', color: '#4285F4' },
  { id: 'phonepe', label: 'PhonePe', scheme: 'phonepe://pay', pkg: 'com.phonepe.app', color: '#5F259F' },
  { id: 'paytm', label: 'Paytm', scheme: 'paytmmp://pay', pkg: 'net.one97.paytm', color: '#00B9F1' },
  { id: 'other', label: 'Other UPI app', scheme: 'upi://pay', pkg: null, color: '#B8F25A' },
]

const isAndroid = () =>
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || '')

function appTarget(app, query) {
  if (isAndroid()) {
    return `intent://pay?${query}#Intent;scheme=upi;${app.pkg ? `package=${app.pkg};` : ''}end`
  }
  return `${app.scheme}?${query}`
}

const clock = (total) => {
  const safe = Math.max(0, Number(total) || 0)
  return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`
}

const money = (value) =>
  `₹${Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export default function RenewPayPage({ mode = 'renewal', application = null, onPaid = null }) {
  const { ref: routeRef } = useParams()
  const ref = routeRef || application?.ref || application?.reference || ''
  const [member, setMember] = useState(application || null)
  const [order, setOrder] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [modeState, setModeState] = useState('idle')
  const [seconds, setSeconds] = useState(300)
  const [renewedTo, setRenewedTo] = useState(null)
  const [copied, setCopied] = useState(false)
  const [selectedApp, setSelectedApp] = useState('gpay')
  const completedRef = useRef(false)
  const launchedRef = useRef(false)
  const startedRef = useRef('')

  useEffect(() => {
    if (!ref || application) return
    getApplicationByRef(ref).then(setMember).catch(() => {})
  }, [ref, application])

  const start = useCallback(async () => {
    if (!ref) {
      setError('Missing application reference. Please reopen the payment page.')
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    setModeState('idle')
    completedRef.current = false
    launchedRef.current = false
    try {
      const data = await createRenewalOrder(ref)
      if (data.already_renewed || data.already_paid) {
        setOrder(data)
        setRenewedTo(data.end_date || null)
        setModeState('done')
        completedRef.current = true
        return
      }
      setOrder(data)
      setSeconds(300)
      if (data.expiresAt) {
        const left = Math.max(0, Math.round((new Date(data.expiresAt).getTime() - Date.now()) / 1000))
        if (left > 0) setSeconds(left)
      }
    } catch (err) {
      setError(err.message || 'Could not start the renewal payment.')
    } finally {
      setLoading(false)
    }
  }, [ref])

  useEffect(() => {
    if (startedRef.current === ref) return
    startedRef.current = ref
    start()
  }, [ref, start])

  useEffect(() => {
    if (!order?.paymentId || order.already_renewed) return
    getRenewalCheckout(order.paymentId)
      .then((state) => {
        if (state?.timeRemainingSeconds > 0) setSeconds(Number(state.timeRemainingSeconds))
      })
      .catch(() => {})
  }, [order?.paymentId, order?.already_renewed])

  const checkStatus = useCallback(async () => {
    if (!order?.paymentId || completedRef.current) return
    try {
      const result = await getRenewalStatus(order.paymentId)
      const status = String(result.status || '').toUpperCase()
      if (status === 'SUCCESS') {
        completedRef.current = true
        setModeState('verifying')
        setRenewedTo(result.renewed_to || null)
        window.setTimeout(() => setModeState('done'), 950)
      } else if (status === 'EXPIRED') {
        setModeState('expired')
      } else if (status === 'FAILED') {
        setModeState('failed')
      } else if (status === 'CANCELLED') {
        setModeState('failed')
      }
    } catch {
      // Keep polling while the UPI app is in front.
    }
  }, [order?.paymentId])

  useEffect(() => {
    if (!order?.paymentId || modeState === 'done' || modeState === 'expired' || modeState === 'failed') return undefined
    checkStatus()
    const timer = window.setInterval(checkStatus, 3000)
    return () => window.clearInterval(timer)
  }, [order?.paymentId, checkStatus, modeState])

  useEffect(() => {
    if (modeState === 'done' || modeState === 'expired' || modeState === 'failed') return undefined
    const timer = window.setInterval(() => {
      setSeconds((value) => {
        const next = Math.max(0, value - 1)
        if (next === 0) setModeState((current) => (current === 'done' || current === 'verifying' ? current : 'expired'))
        return next
      })
    }, 1000)
    return () => window.clearInterval(timer)
  }, [modeState])

  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && launchedRef.current) checkStatus()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [checkStatus])

  const upiUri = useMemo(() => {
    if (!order?.upiId || !order?.amount) return ''
    return `upi://pay?${new URLSearchParams({
      pa: order.upiId,
      pn: order.payeeName || 'Sevak Library',
      am: String(order.amount),
      cu: 'INR',
      tn: `Sevak Library ${(order?.kind || mode) === 'application' ? 'membership' : 'renewal'} ${order.ref || ref || ''}`,
    }).toString()}`
  }, [order, ref])

  const launchApp = (app) => {
    if (!upiUri) return
    setSelectedApp(app.id)
    launchedRef.current = true
    window.location.href = appTarget(app, upiUri.split('?')[1] || '')
  }

  const copyUpi = async () => {
    if (!order?.upiId) return
    try {
      await navigator.clipboard.writeText(order.upiId)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = order.upiId
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    }
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }

  const person = order?.member || member
  const planFee = order?.baseAmountMinor != null ? order.baseAmountMinor / 100 : Number(person?.membership_fee) || 0
  const payable = order?.amount || (order?.amountMinor != null ? (order.amountMinor / 100).toFixed(2) : '')
  const isApplication = (order?.kind || mode) === 'application'
  const already = Boolean(order?.already_paid || order?.already_renewed)
  const contextLabel = isApplication ? 'Membership payment' : 'Membership renewal'

  useEffect(() => {
    if (modeState !== 'done' || typeof onPaid !== 'function') return undefined
    const timer = window.setTimeout(() => {
      onPaid({ kind: isApplication ? 'application' : 'renewal', renewed_to: renewedTo })
    }, 1600)
    return () => window.clearTimeout(timer)
  }, [modeState, onPaid, isApplication, renewedTo])

  if (loading) {
    return (
      <div className="rp-page">
        <div className="rp-loader">
          <span className="rp-mark">SL</span>
          <Loader2 size={24} className="rp-spin" />
          <p>Preparing your secure payment...</p>
        </div>
      </div>
    )
  }

  if (modeState === 'done') {
    return (
      <div className="rp-page">
        <header className="rp-top">
          <Link to="/" className="rp-brand">
            <span className="rp-mark">SL</span>
            <span><strong>Sevak Library</strong><small>{contextLabel}</small></span>
          </Link>
          <span className="rp-secure"><ShieldCheck size={14} /> Secure UPI</span>
        </header>
        <main className="rp-success">
          <div className="rp-success-ring"><CheckCircle2 size={42} /></div>
          <h1>Payment received</h1>
          <p className="rp-success-lede">
            {already
              ? (isApplication
                  ? 'Your payment is already submitted and awaiting verification.'
                  : 'This membership is already renewed for the current period.')
              : isApplication
                ? `${person?.name || person?.full_name ? `${person.name || person.full_name}, your` : 'Your'} application has been submitted for verification. The library will approve it shortly.`
                : `${person?.name || person?.full_name ? `${person.name || person.full_name}, your` : 'Your'} Sevak Library membership has been renewed.`}
          </p>
          <div className="rp-success-card">
            <div><span>Reference</span><strong>{order?.ref || ref}</strong></div>
            {isApplication ? (
              <div><span>Status</span><strong>Awaiting verification</strong></div>
            ) : (
              renewedTo && <div><span>Valid till</span><strong>{formatDateSafe(renewedTo)}</strong></div>
            )}
            {payable && <div><span>Amount paid</span><strong>{money(payable)}</strong></div>}
          </div>
          {isApplication ? (
            <Link className="rp-primary rp-success-btn" to={`/pay/${order?.ref || ref}`}>Track application</Link>
          ) : (
            <Link className="rp-primary rp-success-btn" to="/">Back to Sevak Library</Link>
          )}
          {isApplication && <Link className="rp-secondary" to="/">Back to Sevak Library</Link>}
          <p className="rp-fine">
            {isApplication
              ? 'The library will verify the payment and approve your membership.'
              : 'A confirmation is recorded against your membership.'}
          </p>
        </main>
      </div>
    )
  }

  if (error) {
    const paidAlready = member && ['PAYMENT_SUBMITTED', 'VERIFIED'].includes(member.status)
    const notApproved = member && member.status && !['SUBMITTED', 'APPROVED'].includes(member.status)
    return (
      <div className="rp-page">
        <header className="rp-top">
          <Link to="/" className="rp-brand">
            <span className="rp-mark">SL</span>
            <span><strong>Sevak Library</strong><small>{contextLabel}</small></span>
          </Link>
        </header>
        <main className="rp-error-card">
          {paidAlready ? <CheckCircle2 size={36} /> : <XCircle size={36} />}
          <h1>
            {paidAlready
              ? 'Payment already submitted'
              : notApproved
                ? 'Payment is not available yet'
                : 'Payment could not start'}
          </h1>
          <p>
            {paidAlready
              ? 'Your payment is already submitted and waiting for the library to verify it.'
              : notApproved
                ? 'Online payment is available only for submitted or approved memberships. Please contact the library.'
                : error}
          </p>
          {!paidAlready && !notApproved && (
            <button className="rp-primary" onClick={start}><RefreshCw size={15} /> Try again</button>
          )}
          <Link className="rp-secondary" to="/"><ArrowLeft size={15} /> Back to Sevak Library</Link>
        </main>
      </div>
    )
  }

  if (modeState === 'expired' || modeState === 'failed') {
    return (
      <div className="rp-page">
        <header className="rp-top">
          <Link to="/" className="rp-brand">
            <span className="rp-mark">SL</span>
            <span><strong>Sevak Library</strong><small>{contextLabel}</small></span>
          </Link>
        </header>
        <main className="rp-error-card">
          <Clock3 size={36} />
          <h1>{modeState === 'expired' ? 'Payment window expired' : 'Payment did not go through'}</h1>
          <p>
            {modeState === 'expired'
              ? 'The 5-minute payment window closed. Start a fresh payment to renew.'
              : 'The bank did not confirm this payment. You can try again with a fresh session.'}
          </p>
          <button className="rp-primary" onClick={start}><RefreshCw size={15} /> Start fresh payment</button>
          <Link className="rp-secondary" to="/"><ArrowLeft size={15} /> Back to Sevak Library</Link>
        </main>
      </div>
    )
  }

  return (
    <div className="rp-page">
      <header className="rp-top">
        <Link to="/" className="rp-brand">
          <span className="rp-mark">SL</span>
          <span><strong>Sevak Library</strong><small>{contextLabel}</small></span>
        </Link>
        <span className="rp-secure"><ShieldCheck size={14} /> Secure UPI payment</span>
      </header>

      <main className="rp-shell">
        <aside className="rp-side">
          <h1>{isApplication ? 'Pay for your membership' : 'Renew your membership'}</h1>
          <p className="rp-lede">
            {isApplication
              ? 'Complete the payment to submit your application for verification. Pay from any UPI app; the payment is confirmed automatically.'
              : 'Keep your library access uninterrupted. Pay from any UPI app; the payment is confirmed automatically.'}
          </p>

          <div className="rp-person">
            <span className="rp-avatar">{(person?.name || person?.full_name || 'M').charAt(0).toUpperCase()}</span>
            <span>
              <strong>{person?.name || person?.full_name || 'Member'}</strong>
              <small>{person?.membershipId || person?.membership_id || ref}</small>
            </span>
          </div>

          <dl className="rp-rows">
            {isApplication ? (
              <>
                <div><dt>Membership plan</dt><dd>{person?.plan || person?.membership_type || '—'}</dd></div>
                <div>
                  <dt>Membership period</dt>
                  <dd>{formatDateSafe(person?.start_date || person?.startDate)} → {formatDateSafe(person?.end_date || person?.endDate || order?.member?.endDate)}</dd>
                </div>
                <div><dt>Amount to pay</dt><dd>{money(planFee)}</dd></div>
                <div><dt>Auto-match amount</dt><dd>{money(payable)}</dd></div>
              </>
            ) : (
              <>
                <div><dt>Plan</dt><dd>{person?.plan || person?.membership_type || '—'}</dd></div>
                <div><dt>Current expiry</dt><dd>{formatDateSafe(person?.endDate || person?.end_date || order?.member?.endDate)}</dd></div>
                <div><dt>Plan fee</dt><dd>{money(planFee)}</dd></div>
                <div><dt>Auto-match amount</dt><dd>{money(payable)}</dd></div>
              </>
            )}
          </dl>

          <div className="rp-total">
            <span>{isApplication ? 'Amount to pay' : 'Payable now'}</span>
            <strong>{money(payable)}</strong>
          </div>
          <div className={`rp-timer ${seconds <= 60 ? 'urgent' : ''}`}>
            <Clock3 size={14} /> {clock(seconds)} left
          </div>

          <p className="rp-fine">
            {isApplication
              ? 'The exact paise amount lets the library match your payment automatically. Pay that amount only.'
              : 'The exact paise amount lets the library match your bank credit automatically. Pay that amount only.'}
          </p>
        </aside>

        <section className="rp-main">
          <div className="rp-main-head">
            <h2>Pay with UPI</h2>
            <span className="rp-chip">Instant · No fee</span>
          </div>

          <div className="rp-qr-wrap">
            <div className="rp-qr">
              {upiUri
                ? <QRCodeSVG value={upiUri} size={196} bgColor="#ffffff" fgColor="#0B1410" level="M" marginSize={0} />
                : <Loader2 size={26} className="rp-spin" />}
            </div>
            <p className="rp-qr-label">Scan with any UPI app</p>
            <button className="rp-copy" onClick={copyUpi}>
              <span>{order?.upiId}</span>
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          </div>

          <div className="rp-or"><span>or pay on this phone</span></div>

          <div className="rp-apps">
            {UPI_APPS.map((app) => (
              <button
                key={app.id}
                className={`rp-app ${selectedApp === app.id ? 'active' : ''}`}
                onClick={() => launchApp(app)}
              >
                <span className="rp-app-mark" style={{ '--app-color': app.color }}>{app.label.charAt(0)}</span>
                <span className="rp-app-label">{app.label}</span>
                <span className="rp-app-arrow">→</span>
              </button>
            ))}
          </div>

          <p className="rp-auto"><span className="rp-pulse" /> Payment is detected automatically. You will return here after paying.</p>

          <div className="rp-assurance">
            <ShieldCheck size={15} />
            <p>Payments are verified from the library bank account SMS. Never share an OTP.</p>
          </div>

          {modeState === 'verifying' && (
            <div className="rp-verify">
              <div className="rp-ripple" />
              <strong>Confirming payment...</strong>
              <p>Checking with your bank. This can take a few seconds.</p>
            </div>
          )}
        </section>
      </main>

      <footer className="rp-foot">
        <span>Sevak Library · Being Sevak Charitable Trust</span>
        <span><Smartphone size={13} /> UPI payments</span>
      </footer>
    </div>
  )
}

function formatDateSafe(value) {
  if (!value) return '—'
  const s = String(value).slice(0, 10)
  const [y, m, d] = s.split('-')
  return y && m && d ? `${d}/${m}/${y}` : s
}
