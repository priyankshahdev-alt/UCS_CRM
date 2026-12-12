import crypto from 'node:crypto'
import db, { sql } from '../../config/db.js'
import { AppError } from '../middleware/errorHandler.js'
import { renewApplication, recordPayment } from './application.service.js'
import { planFeeMap } from './plan.service.js'

// ---------------------------------------------------------------------------
// Sevak Library online renewal payments (YouPI, separate you-backend).
//
// Order flow:
//   page -> POST /payments/youpi/order { ref }
//        -> reserve a unique paise amount in sevak_payments
//        -> you-backend POST /api/v1/payments
//        -> page pays the exact amount; library phone forwards the bank SMS
//        -> you-backend webhook -> this service -> renewApplication()
//
// A partial unique index on amount_minor keeps open payable amounts unique,
// which is how the gateway routes a bank credit back to this member.
// ---------------------------------------------------------------------------

const GATEWAY_URL = String(process.env.YOUPI_GATEWAY_URL || 'http://127.0.0.1:6200').replace(/\/+$/, '')
const MERCHANT_ID = String(process.env.YOUPI_MERCHANT_ID || '00000000-0000-0000-0000-000000000001')
const MERCHANT_KEY = String(process.env.YOUPI_MERCHANT_KEY || process.env.YOUPI_WEBHOOK_SECRET || '')
const WEBHOOK_SECRET = String(process.env.YOUPI_WEBHOOK_SECRET || '')
const PUBLIC_APP = String(process.env.SEVAK_PUBLIC_APP_URL || 'https://being-library.vercel.app').replace(/\/+$/, '')
const RENEW_PATH = String(process.env.SEVAK_RENEW_PATH || '/#/renew/{ref}')
const UPI_ID = String(process.env.YOUPI_UPI_ID || '8879035035@okbizaxis')
const PAYEE_NAME = String(process.env.YOUPI_PAYEE_NAME || 'Sevak Library')
const OPEN_TTL_MINUTES = 6

function toMinor(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) throw new AppError('Invalid payment amount', 400)
  return Math.round(n * 100)
}

function toRupees(minor) {
  return (Number(minor || 0) / 100).toFixed(2)
}

function normalizePhone(raw) {
  let digits = String(raw == null ? '' : raw).replace(/[^0-9]/g, '')
  if (!digits) return ''
  if (digits.startsWith('00')) digits = digits.slice(2)
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1)
  if (digits.length === 10) digits = `91${digits}`
  return digits.length >= 10 && digits.length <= 15 ? digits : ''
}

function renewUrl(ref) {
  const path = RENEW_PATH.includes('{ref}')
    ? RENEW_PATH.replace('{ref}', encodeURIComponent(ref || ''))
    : `${RENEW_PATH}${encodeURIComponent(ref || '')}`
  return /^https?:\/\//i.test(path) ? path : `${PUBLIC_APP}${path.startsWith('/') ? '' : '/'}${path}`
}

async function gateway(path, { method = 'GET', body, headers = {}, timeout = 20000 } = {}) {
  if (!GATEWAY_URL) throw new AppError('YouPI gateway is not configured', 503)
  let response
  try {
    response = await fetch(`${GATEWAY_URL}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        'X-Merchant-Id': MERCHANT_ID,
        ...(MERCHANT_KEY ? { 'X-Merchant-Key': MERCHANT_KEY } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
  } catch (err) {
    throw new AppError(`Payment gateway is unreachable: ${err.message}`, 502)
  }

  const text = await response.text()
  let payload = null
  if (text) {
    try { payload = JSON.parse(text) } catch { payload = text }
  }
  if (!response.ok) {
    const raw = payload && typeof payload === 'object' ? payload.error || payload.message : payload
    const message = Array.isArray(raw) ? raw.join(', ') : raw || `Payment gateway responded ${response.status}`
    throw new AppError(String(message), response.status >= 400 && response.status < 500 ? 400 : 502)
  }
  return payload
}

async function findApplication(ref) {
  const clean = String(ref || '').trim()
  if (!clean) throw new AppError('Application reference is required', 400)
  const rows = await sql(
    `SELECT id, ref, full_name, email, mobile, membership_id, membership_type,
            membership_fee, start_date, end_date, status, renewal_payments
       FROM public.applications
      WHERE ref = $1
      LIMIT 1`,
    [clean],
  )
  if (!rows.length) throw new AppError('Membership not found for this reference', 404)
  return rows[0]
}

// Tariffs come from sevak_plans (editable in the CRM). Cached briefly so a
// burst of checkout clicks does not hit the table per request.
let planCache = { at: 0, map: {} }
async function currentPlanFees() {
  if (Date.now() - planCache.at < 60_000 && Object.keys(planCache.map).length) {
    return planCache.map
  }
  try {
    planCache = { at: Date.now(), map: await planFeeMap() }
  } catch {
    // Keep the last known map; planFee() still falls back to the row's fee.
  }
  return planCache.map
}

async function planFee(row) {
  // The live tariff wins so an admin rate change applies to online renewals.
  // The stored fee is the fallback (custom/imported members, or a plan that was
  // disabled after the member joined).
  const current = (await currentPlanFees())[row.membership_type]
  if (Number.isFinite(current) && current > 0) return current
  const fee = Number(row.membership_fee)
  if (Number.isFinite(fee) && fee > 0) return fee
  throw new AppError('This membership has no renewal fee configured', 400)
}

function periodEnd(row) {
  return row.end_date ? String(row.end_date).slice(0, 10) : null
}

async function findPaymentByProviderId(paymentId) {
  if (!paymentId) return null
  const rows = await sql(
    `SELECT p.*, a.full_name, a.membership_id, a.membership_type, a.email, a.mobile AS application_mobile
       FROM public.sevak_payments p
       JOIN public.applications a ON a.id = p.application_id
      WHERE p.provider_payment_id = $1
      LIMIT 1`,
    [String(paymentId)],
  )
  return rows[0] || null
}

async function findPaymentByOrderId(orderId) {
  if (!orderId) return null
  const rows = await sql(
    `SELECT p.*, a.full_name, a.membership_id, a.membership_type, a.email, a.mobile AS application_mobile
       FROM public.sevak_payments p
       JOIN public.applications a ON a.id = p.application_id
      WHERE p.provider_order_id = $1
      LIMIT 1`,
    [String(orderId)],
  )
  return rows[0] || null
}

function serializeOrder(row, session, app) {
  const source = app || row
  return {
    paymentId: session?.paymentId || row.provider_payment_id || null,
    orderId: row.provider_order_id,
    kind: row.kind || 'renewal',
    providerStatus: session?.status || null,
    amount: session?.amount || toRupees(row.amount_minor),
    amountMinor: Number(row.amount_minor),
    baseAmountMinor: Number(row.base_amount_minor),
    currency: row.currency || 'INR',
    upiId: UPI_ID,
    payeeName: PAYEE_NAME,
    ref: row.ref || source.ref,
    member: {
      name: source.full_name || '',
      ref: source.ref || row.ref,
      membershipId: source.membership_id || '',
      plan: source.membership_type || '',
      email: source.email || '',
      startDate: source.start_date ? String(source.start_date).slice(0, 10) : null,
      endDate: row.period_end,
    },
    expiresAt: session?.expiresAt || null,
    hostedCheckoutUrl: session?.checkoutUrl || row.checkout_url || null,
  }
}

export async function createOrder(ref) {
  const app = await findApplication(ref)
  const isApplication = app.status === 'SUBMITTED'
  if (!isApplication && app.status !== 'APPROVED') {
    throw new AppError(
      isApplication
        ? 'This application is not open for payment'
        : 'Only approved memberships can be renewed online',
      400,
    )
  }
  const kind = isApplication ? 'application' : 'renewal'
  const end = periodEnd(app)
  if (!end) throw new AppError('This membership has no expiry date', 400)

  // Already paid for the current period?
  const paid = await sql(
    `SELECT 1 FROM public.sevak_payments
      WHERE application_id = $1 AND status = 'verified' AND kind = $2 AND period_end = $3::date
      LIMIT 1`,
    [app.id, kind, end],
  )
  if (paid.length) {
    return {
      already_renewed: !isApplication,
      already_paid: isApplication,
      kind,
      ref: app.ref,
      end_date: end,
    }
  }

  // Reuse an open checkout for a few minutes so refreshing the page does not
  // reserve a second amount or create a second gateway session.
  const openRows = await sql(
    `SELECT * FROM public.sevak_payments
      WHERE application_id = $1 AND status IN ('created', 'processing')
      ORDER BY created_at DESC
      LIMIT 1`,
    [app.id],
  )
  if (openRows.length) {
    const existing = openRows[0]
    const ageMinutes = (Date.now() - new Date(existing.created_at).getTime()) / 60000
    if (ageMinutes < OPEN_TTL_MINUTES && existing.provider_payment_id) {
      let state = null
      try {
        state = await gateway(`/api/v1/payments/${encodeURIComponent(existing.provider_payment_id)}`)
      } catch {
        // A transient gateway error should not discard a valid checkout.
      }
      const providerStatus = String(state?.status || '').toUpperCase()
      if (providerStatus === 'SUCCESS') {
        const settled = await settlePayment(existing, {
          utr: state?.utr,
          amountPaise: state?.amountPaise,
          paymentId: existing.provider_payment_id,
        })
        return {
          already_renewed: !isApplication,
          already_paid: isApplication,
          kind,
          ref: app.ref,
          end_date: settled.renewed_to,
        }
      }
      if (!['FAILED', 'EXPIRED', 'CANCELLED'].includes(providerStatus)) {
        return serializeOrder(existing, {
          paymentId: existing.provider_payment_id,
          amount: toRupees(existing.amount_minor),
          status: existing.status,
          checkoutUrl: existing.checkout_url,
        }, app)
      }
    }
    await sql(
      `UPDATE public.sevak_payments
          SET status = 'expired', updated_at = now(), error = COALESCE(error, 'checkout abandoned')
        WHERE id = $1 AND status IN ('created', 'processing')`,
      [existing.id],
    )
  }

  const baseMinor = toMinor(await planFee(app))
  const orderId = `SLPAY-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`

  // Reserve the unique payable amount and the local row atomically.
  const client = await db._pool.connect()
  let payment
  try {
    await client.query('BEGIN')
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('sevak-youpi-amount'))`)

    const usedRows = await client.query(
      `SELECT amount_minor FROM public.sevak_payments
        WHERE (status IN ('created', 'processing'))
           OR (status = 'verified' AND verified_at > now() - interval '60 minutes')`,
    )
    const used = new Set(usedRows.rows.map((r) => Number(r.amount_minor)))
    let payableMinor = null
    for (let offset = 1; offset <= 99; offset += 1) {
      const candidate = baseMinor + offset
      if (!used.has(candidate)) {
        payableMinor = candidate
        break
      }
    }
    if (!payableMinor) throw new AppError('Too many open payments for this amount. Please retry shortly.', 409)

    const inserted = await client.query(
      `INSERT INTO public.sevak_payments
         (application_id, ref, provider, kind, provider_order_id, base_amount_minor, amount_minor,
          currency, status, period_end, metadata)
       VALUES ($1, $2, 'youpi', $3, $4, $5, $6, 'INR', 'created', $7::date, $8::jsonb)
       RETURNING *`,
      [
        app.id,
        app.ref,
        kind,
        orderId,
        baseMinor,
        payableMinor,
        end,
        JSON.stringify({ source: isApplication ? 'application-pay-page' : 'renew-page', plan: app.membership_type }),
      ],
    )
    payment = inserted.rows[0]
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    if (err?.code === '23505') {
      const existingRows = await sql(
        `SELECT * FROM public.sevak_payments
          WHERE application_id = $1 AND status IN ('created', 'processing')
          ORDER BY created_at DESC
          LIMIT 1`,
        [app.id],
      )
      if (existingRows.length) {
        return serializeOrder(existingRows[0], {
          paymentId: existingRows[0].provider_payment_id,
          amount: toRupees(existingRows[0].amount_minor),
          status: existingRows[0].status,
          checkoutUrl: existingRows[0].checkout_url,
        }, app)
      }
    }
    throw err
  } finally {
    client.release()
  }

  let session
  try {
    session = await gateway('/api/v1/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': orderId },
      body: {
        orderId,
        amount: toRupees(payment.amount_minor),
        currency: 'INR',
        description: `Sevak Library renewal ${app.ref}`,
        returnUrl: renewUrl(app.ref),
        autoActivate: true,
        customer: {
          email: app.email || undefined,
          phoneNumber: normalizePhone(app.mobile) || undefined,
          fullName: app.full_name || undefined,
        },
        metadata: {
          libraryApplicationId: Number(app.id),
          libraryPaymentId: Number(payment.id),
          libraryRef: app.ref,
        },
      },
    })
  } catch (err) {
    await sql(
      `UPDATE public.sevak_payments
          SET status = 'failed', error = $2, updated_at = now()
        WHERE id = $1`,
      [payment.id, String(err.message || err).slice(0, 1000)],
    )
    throw err
  }

  const updated = await sql(
    `UPDATE public.sevak_payments
        SET status = 'processing',
            provider_payment_id = COALESCE($2, provider_payment_id),
            checkout_url = COALESCE($3, checkout_url),
            raw = $4::jsonb,
            updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [
      payment.id,
      session?.paymentId || null,
      session?.checkoutUrl || null,
      JSON.stringify(session || {}),
    ],
  )

  return serializeOrder(updated[0] || payment, session, app)
}

export async function getCheckoutState(paymentId) {
  const row = await findPaymentByProviderId(paymentId)
  if (!row) throw new AppError('Payment not found', 404)

  let state = null
  try {
    state = await gateway(`/api/v1/checkout/${encodeURIComponent(paymentId)}/state`)
  } catch {
    // A queued/expired session may not expose state; the local row still has
    // the amount and payee details the page needs.
  }

  return {
    paymentId,
    orderId: row.provider_order_id,
    kind: row.kind || 'renewal',
    amount: state?.amount || toRupees(row.amount_minor),
    amountMinor: Number(row.amount_minor),
    currency: row.currency || 'INR',
    status: state?.status || row.status,
    timeRemainingSeconds: state?.timeRemainingSeconds ?? null,
    expiresAt: state?.expiresAt || null,
    payeeVpa: state?.payeeVpa || UPI_ID,
    payeeName: state?.payeeName || PAYEE_NAME,
    merchantName: state?.merchantName || PAYEE_NAME,
    ref: row.ref,
    member: {
      name: row.full_name,
      ref: row.ref,
      membershipId: row.membership_id,
      plan: row.membership_type,
      endDate: row.period_end,
    },
  }
}

async function settlePayment(row, { utr, amountPaise, paymentId } = {}) {
  if (!row) throw new AppError('Payment not found', 404)
  if (row.status === 'verified') {
    const appRows = await sql(`SELECT end_date, status FROM public.applications WHERE id = $1`, [row.application_id])
    return {
      verified: true,
      renewed_to: row.kind === 'application' ? null : (appRows[0]?.end_date || null),
      application_status: row.kind === 'application' ? (appRows[0]?.status || null) : undefined,
      already: true,
    }
  }

  const expected = Number(row.amount_minor)
  if (amountPaise != null && Number(amountPaise) > 0 && Number(amountPaise) !== expected) {
    throw new AppError('Payment amount does not match the reserved amount', 400)
  }

  const txn = String(utr || '').trim() || `YOUPI-${paymentId || row.provider_payment_id || row.provider_order_id}`
  const appRows = await sql(
    `SELECT id, end_date, status, transaction_id, renewal_payments FROM public.applications WHERE id = $1`,
    [row.application_id],
  )
  const app = appRows[0]
  if (!app) throw new AppError('Membership not found for this payment', 404)

  let renewed = null
  let applicationStatus = app.status
  let alreadyRecorded = false

  if (row.kind === 'application') {
    // Initial application payment: mirror record_payment() so the admin can
    // verify it exactly like a manually submitted UTR.
    alreadyRecorded = String(app.transaction_id || '') === txn || app.status !== 'SUBMITTED'
    if (!alreadyRecorded) {
      try {
        const recorded = await recordPayment(row.ref, txn)
        applicationStatus = recorded.status
      } catch (err) {
        await sql(
          `UPDATE public.sevak_payments
              SET error = $2, updated_at = now()
            WHERE id = $1`,
          [row.id, String(err.message || err).slice(0, 1000)],
        )
        throw err
      }
    } else if (app.status === 'PAYMENT_SUBMITTED' || app.status === 'VERIFIED') {
      applicationStatus = app.status
    }
  } else {
    const history = Array.isArray(app.renewal_payments) ? app.renewal_payments : []
    alreadyRecorded = history.some((entry) => entry && String(entry.txn || '') === txn)
    if (!alreadyRecorded) {
      try {
        renewed = await renewApplication(row.application_id, {
          fee: Number(row.base_amount_minor) / 100,
          transactionId: txn,
        })
      } catch (err) {
        await sql(
          `UPDATE public.sevak_payments
              SET error = $2, updated_at = now()
            WHERE id = $1`,
          [row.id, String(err.message || err).slice(0, 1000)],
        )
        throw err
      }
    }
  }

  await sql(
    `UPDATE public.sevak_payments
        SET status = 'verified',
            utr = $2,
            provider_payment_id = COALESCE($3, provider_payment_id),
            verified_at = now(),
            error = NULL,
            updated_at = now()
      WHERE id = $1`,
    [row.id, txn, paymentId || row.provider_payment_id || null],
  )

  const endRows = renewed
    ? [renewed]
    : await sql(`SELECT end_date, status FROM public.applications WHERE id = $1`, [row.application_id])

  return {
    verified: true,
    renewed_to: row.kind === 'application' ? null : (endRows[0]?.end_date || null),
    application_status: row.kind === 'application' ? (endRows[0]?.status || applicationStatus) : undefined,
    already: alreadyRecorded,
  }
}

export async function getStatus(paymentId) {
  const row = await findPaymentByProviderId(paymentId)
  if (!row) throw new AppError('Payment not found', 404)

  if (row.status === 'verified') {
    const settled = await settlePayment(row, { paymentId })
    return {
      status: 'SUCCESS',
      kind: row.kind || 'renewal',
      amountPaise: String(row.amount_minor),
      currency: row.currency || 'INR',
      renewed_to: settled.renewed_to,
      application_status: settled.application_status,
    }
  }

  let state
  try {
    state = await gateway(`/api/v1/payments/${encodeURIComponent(paymentId)}`)
  } catch (err) {
    return {
      status: String(row.status || '').toUpperCase(),
      amountPaise: String(row.amount_minor),
      currency: row.currency || 'INR',
      error: err.message,
    }
  }

  const status = String(state?.status || '').toUpperCase()
  if (status === 'SUCCESS') {
    const settled = await settlePayment(row, {
      utr: state?.utr,
      amountPaise: state?.amountPaise,
      paymentId,
    })
    return {
      status: 'SUCCESS',
      kind: row.kind || 'renewal',
      amountPaise: String(state?.amountPaise || row.amount_minor),
      currency: state?.currency || row.currency || 'INR',
      renewed_to: settled.renewed_to,
      application_status: settled.application_status,
    }
  }

  if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(status)) {
    await sql(
      `UPDATE public.sevak_payments
          SET status = $2, error = COALESCE(error, $3), updated_at = now()
        WHERE id = $1 AND status IN ('created', 'processing')`,
      [row.id, status.toLowerCase(), state?.reason || null],
    )
  }

  return {
    status,
    amountPaise: String(state?.amountPaise || row.amount_minor),
    currency: state?.currency || row.currency || 'INR',
    expiresAt: state?.expiresAt || null,
  }
}

export async function confirmPayment({ orderId, amountPaise } = {}) {
  const row = await findPaymentByOrderId(orderId)
  if (!row) throw new AppError('Payment order not found', 404)
  if (!row.provider_payment_id) throw new AppError('This payment has no gateway session yet', 400)
  const status = await getStatus(row.provider_payment_id)
  if (status.status !== 'SUCCESS') {
    return { success: false, status: status.status }
  }
  if (amountPaise != null && Number(amountPaise) !== Number(row.amount_minor)) {
    throw new AppError('Payment amount mismatch', 400)
  }
  return { success: true, ...status }
}

export async function cancelPayment(paymentId) {
  const row = await findPaymentByProviderId(paymentId)
  if (!row) throw new AppError('Payment not found', 404)
  if (row.status === 'verified') throw new AppError('This payment is already verified', 409)
  try {
    await gateway(`/api/v1/checkout/${encodeURIComponent(paymentId)}/cancel`, { method: 'POST', body: {} })
  } catch (err) {
    if (!/already|paid|success/i.test(err.message || '')) throw err
  }
  await sql(
    `UPDATE public.sevak_payments
        SET status = 'cancelled', updated_at = now()
      WHERE id = $1 AND status IN ('created', 'processing')`,
    [row.id],
  )
  return { paymentId, status: 'CANCELLED' }
}

export function verifyWebhookSignature(rawBody, signature) {
  if (!WEBHOOK_SECRET) throw new AppError('YOUPI_WEBHOOK_SECRET is not configured', 500)
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8')
  const expected = `sha256=${crypto.createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`
  const provided = String(signature || '')
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AppError('Invalid payment webhook signature', 401)
  }
}

export async function handleWebhook(rawBody, signature) {
  verifyWebhookSignature(rawBody, signature)
  const payload = typeof rawBody === 'string' ? JSON.parse(rawBody) : JSON.parse(rawBody.toString('utf8'))
  const event = String(payload.event || payload.status || '').toUpperCase()
  const orderId = payload.orderId || payload.order_id || null
  const paymentId = payload.paymentId || payload.payment_id || null
  const libraryPaymentId = payload.metadata?.libraryPaymentId

  let row = null
  if (libraryPaymentId != null) {
    const rows = await sql(
      `SELECT p.*, a.full_name, a.membership_id, a.membership_type, a.email, a.mobile AS application_mobile
         FROM public.sevak_payments p
         JOIN public.applications a ON a.id = p.application_id
        WHERE p.id = $1 LIMIT 1`,
      [Number(libraryPaymentId)],
    )
    row = rows[0] || null
  }
  if (!row) row = await findPaymentByOrderId(orderId)
  if (!row) row = await findPaymentByProviderId(paymentId)
  if (!row) throw new AppError('Payment not found for this webhook', 404)

  if (event === 'SUCCESS') {
    await settlePayment(row, {
      utr: payload.utr,
      amountPaise: payload.amountPaise ?? payload.amount_minor,
      paymentId,
    })
    return { received: true, status: 'verified' }
  }

  if (['FAILED', 'EXPIRED', 'CANCELLED'].includes(event)) {
    await sql(
      `UPDATE public.sevak_payments
          SET status = $2, error = COALESCE(error, $3), updated_at = now()
        WHERE id = $1 AND status IN ('created', 'processing')`,
      [row.id, event.toLowerCase(), payload.reason || null],
    )
    return { received: true, status: event.toLowerCase() }
  }

  return { received: true, ignored: true }
}

export async function listPayments({ limit = 100 } = {}) {
  const n = Math.min(500, Math.max(1, Number(limit) || 100))
  return sql(
    `SELECT p.*, a.full_name, a.membership_id, a.membership_type
       FROM public.sevak_payments p
       JOIN public.applications a ON a.id = p.application_id
      ORDER BY p.created_at DESC
      LIMIT $1`,
    [n],
  )
}
