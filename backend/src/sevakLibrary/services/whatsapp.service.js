import { sql } from '../../config/db.js'
import { AppError } from '../middleware/errorHandler.js'

// ---------------------------------------------------------------------------
// Sevak Library -> WhatsApp renewal alerts (OpenWA gateway, Baileys engine).
//
// The library team links one dedicated WhatsApp number from
// Library -> WhatsApp -> Connect (QR). Members whose membership is about to
// expire (default 4 days before), expires today, or expired 3 days ago get one
// message per membership period. Every attempt is written to
// sevak_whatsapp_log; a partial unique index on (application_id, kind,
// period_end) WHERE status = 'SENT' makes the scan idempotent, so a retry can
// never message the same member twice for the same period.
// ---------------------------------------------------------------------------

const SETTINGS = {
  enabled: 'sevak_wa_enabled',
  sessionId: 'sevak_wa_session_id',
  daysBefore: 'sevak_wa_days_before',
  expiry: 'sevak_wa_expiry',
  followupDays: 'sevak_wa_followup_days',
  sendTime: 'sevak_wa_send_time',
  template: 'sevak_wa_template',
  lastRun: 'sevak_wa_last_run',
}

export const DEFAULT_TEMPLATE = [
  'Hello {name},',
  '',
  'Your Sevak Library membership ({membership_id}) is {days_text}.',
  'Expiry date: {end_date}',
  '',
  'Plan: {plan}',
  'Renewal fee: Rs. {fee}',
  '',
  'Renew / view membership: {renew_url}',
  '',
  'If you have already renewed, please ignore this message.',
  '',
  '- Sevak Library, Being Sevak Charitable Trust',
].join('\n')

export const KIND_LABELS = {
  BEFORE: 'Before expiry',
  EXPIRY: 'Expiry day',
  AFTER: 'Follow-up',
  MANUAL: 'Manual',
  TEST: 'Test',
}

const CONFIG_TTL_MS = 20 * 1000
let configCache = null
let configAt = 0
let running = false

function gatewayConfig() {
  return {
    baseUrl: String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, ''),
    apiKey: String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || ''),
  }
}

export function isWhatsAppGatewayConfigured() {
  return Boolean(gatewayConfig().baseUrl)
}

async function gatewayRequest(path, { method = 'GET', body } = {}) {
  const { baseUrl, apiKey } = gatewayConfig()
  if (!baseUrl) throw new AppError('OpenWA gateway is not configured. Set OPENWA_GATEWAY_URL on the backend.', 503)

  const headers = { Accept: 'application/json' }
  if (apiKey) headers['X-API-Key'] = apiKey
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  let response
  try {
    response = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
  } catch (err) {
    throw new AppError(`Cannot reach the WhatsApp gateway: ${err.message}`, 502)
  }

  const text = await response.text()
  let payload = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }
  if (!response.ok) {
    const raw = payload && typeof payload === 'object' ? payload.message ?? payload.error : payload
    const message = Array.isArray(raw) ? raw.join(', ') : raw || `WhatsApp gateway responded ${response.status}`
    throw new AppError(String(message), response.status >= 400 && response.status < 500 ? 400 : 502)
  }
  return payload
}

// ---- dates / phones -------------------------------------------------------

export function istNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date())
  const get = (type) => parts.find((p) => p.type === type)?.value || ''
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` }
}

function daysBetween(fromIso, toIso) {
  const a = new Date(`${fromIso}T00:00:00Z`).getTime()
  const b = new Date(`${toIso}T00:00:00Z`).getTime()
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null
  return Math.round((b - a) / 86400000)
}

function dateOnly(value) {
  if (value == null || value === '') return ''
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const p = (n) => String(n).padStart(2, '0')
    return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`
  }
  return String(value).slice(0, 10)
}

export function normalizePhone(raw) {
  let digits = String(raw == null ? '' : raw).replace(/[^0-9]/g, '')
  if (!digits) return ''
  if (digits.startsWith('00')) digits = digits.slice(2)
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1)
  if (digits.length === 10) digits = `91${digits}`
  return digits.length >= 10 && digits.length <= 15 ? digits : ''
}

function prettyDate(iso) {
  const d = new Date(`${dateOnly(iso)}T00:00:00`)
  if (Number.isNaN(d.getTime())) return dateOnly(iso)
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
}

function money(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : '0'
}

// ---- config ---------------------------------------------------------------

function parseBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  return /^(1|true|yes|on)$/i.test(String(value))
}

function parseIntSetting(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function parseTime(value, fallback) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim())
  return m ? `${String(m[1]).padStart(2, '0')}:${m[2]}` : fallback
}

export async function getConfig({ fresh = false } = {}) {
  if (!fresh && configCache && Date.now() - configAt < CONFIG_TTL_MS) return configCache

  let stored = new Map()
  try {
    const rows = await sql(`SELECT key, value FROM settings WHERE key = ANY($1::text[])`, [Object.values(SETTINGS)])
    stored = new Map(rows.map((r) => [r.key, r.value == null ? '' : String(r.value)]))
  } catch {
    // A fresh database without the settings table behaves as "not configured".
  }

  const config = {
    enabled: parseBoolean(stored.get(SETTINGS.enabled), false),
    session_id: (stored.get(SETTINGS.sessionId) || '').trim(),
    days_before: Math.min(30, Math.max(1, parseIntSetting(stored.get(SETTINGS.daysBefore), 4))),
    expiry: parseBoolean(stored.get(SETTINGS.expiry), true),
    followup_days: Math.min(30, parseIntSetting(stored.get(SETTINGS.followupDays), 3)),
    send_time: parseTime(stored.get(SETTINGS.sendTime), '10:00'),
    template: (stored.get(SETTINGS.template) || '').trim() || DEFAULT_TEMPLATE,
    last_run: (stored.get(SETTINGS.lastRun) || '').trim() || null,
    gateway_configured: isWhatsAppGatewayConfigured(),
    public_app_url: String(process.env.SEVAK_PUBLIC_APP_URL || 'https://being-library.vercel.app').replace(/\/+$/, ''),
    renew_path: String(process.env.SEVAK_RENEW_PATH || '/#/renew/{ref}'),
  }
  configCache = config
  configAt = Date.now()
  return config
}

async function writeSetting(key, value) {
  if (value === undefined) return
  if (value === '' || value === null) {
    await sql(`DELETE FROM settings WHERE key = $1`, [key])
    return
  }
  await sql(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, String(value)],
  )
}

export async function saveConfig(patch = {}) {
  if (patch.enabled !== undefined) await writeSetting(SETTINGS.enabled, patch.enabled ? '1' : '0')
  if (patch.session_id !== undefined) await writeSetting(SETTINGS.sessionId, String(patch.session_id || '').trim())
  if (patch.days_before !== undefined) {
    const n = Math.min(30, Math.max(1, parseIntSetting(patch.days_before, 4)))
    await writeSetting(SETTINGS.daysBefore, String(n))
  }
  if (patch.expiry !== undefined) await writeSetting(SETTINGS.expiry, patch.expiry ? '1' : '0')
  if (patch.followup_days !== undefined) {
    const n = Math.min(30, parseIntSetting(patch.followup_days, 3))
    await writeSetting(SETTINGS.followupDays, String(n))
  }
  if (patch.send_time !== undefined) await writeSetting(SETTINGS.sendTime, parseTime(patch.send_time, '10:00'))
  if (patch.template !== undefined) {
    const template = String(patch.template || '').trim()
    await writeSetting(SETTINGS.template, template === DEFAULT_TEMPLATE ? '' : template)
  }

  configCache = null
  configAt = 0
  return getConfig({ fresh: true })
}

// ---- gateway session proxy ------------------------------------------------

export async function listSessions() {
  const payload = await gatewayRequest('/sessions')
  return Array.isArray(payload) ? payload : []
}

export async function createSession(name) {
  const clean = String(name || '').trim()
  if (!clean) throw new AppError('Session name is required', 400)
  return gatewayRequest('/sessions', { method: 'POST', body: { name: clean } })
}

export async function startSession(id) {
  if (!id) throw new AppError('Session id is required', 400)
  return gatewayRequest(`/sessions/${encodeURIComponent(id)}/start`, { method: 'POST' })
}

export async function logoutSession(id) {
  if (!id) throw new AppError('Session id is required', 400)
  return gatewayRequest(`/sessions/${encodeURIComponent(id)}/logout`, { method: 'POST' })
}

export async function getSessionQr(id) {
  if (!id) throw new AppError('Session id is required', 400)
  return gatewayRequest(`/sessions/${encodeURIComponent(id)}/qr`)
}

// ---- message building -----------------------------------------------------

function daysText(row, kind) {
  const days = Number(row.days_left)
  if (!Number.isFinite(days)) return 'expiring soon'
  if (kind === 'EXPIRY' || days === 0) return 'expiring today'
  if (days > 0) return `expiring in ${days} day${days === 1 ? '' : 's'}`
  const ago = Math.abs(days)
  return `expired ${ago} day${ago === 1 ? '' : 's'} ago`
}

export function buildMessage(row, kind, config) {
  const renewPath = String(process.env.SEVAK_RENEW_PATH || '/#/renew/{ref}').trim()
  const filled = renewPath.replace('{ref}', encodeURIComponent(row.ref || ''))
  const renewUrl = /^https?:\/\//i.test(filled)
    ? filled
    : `${config.public_app_url}${filled.startsWith('/') ? '' : '/'}${filled}`
  const values = {
    name: row.full_name || 'Member',
    membership_id: row.membership_id || row.ref || '',
    plan: row.membership_type || '',
    fee: money(row.membership_fee),
    end_date: prettyDate(row.end_date),
    days_left: String(Number(row.days_left) || 0),
    days_text: daysText(row, kind),
    renew_url: renewUrl,
    ref: row.ref || '',
  }
  return String(config.template || DEFAULT_TEMPLATE).replace(
    /\{(name|membership_id|plan|fee|end_date|days_left|days_text|renew_url|ref)\}/g,
    (_, key) => values[key] ?? '',
  )
}

// ---- data -----------------------------------------------------------------

const ELIGIBLE_PROJECTION = `
  id, ref, full_name, mobile, membership_id, membership_type, membership_fee,
  start_date, end_date, status
`

export async function listEligible({ daysBefore, followupDays } = {}) {
  const config = await getConfig()
  const before = Math.min(30, Math.max(1, parseIntSetting(daysBefore, config.days_before)))
  const after = Math.min(30, parseIntSetting(followupDays, config.followup_days))
  const today = istNow().date

  const rows = await sql(
    `SELECT ${ELIGIBLE_PROJECTION},
            (end_date - $1::date) AS days_left
       FROM public.applications
      WHERE status = 'APPROVED'
        AND mobile IS NOT NULL AND btrim(mobile) <> ''
        AND end_date IS NOT NULL
        AND end_date BETWEEN ($1::date - $3::int) AND ($1::date + $2::int)
      ORDER BY end_date ASC, full_name ASC`,
    [today, before, after],
  )

  const ids = rows.map((r) => Number(r.id)).filter((n) => Number.isFinite(n))
  let sent = new Map()
  if (ids.length) {
    const logs = await sql(
      `SELECT l.application_id, l.kind
         FROM public.sevak_whatsapp_log l
         JOIN public.applications a ON a.id = l.application_id
        WHERE l.status = 'SENT'
          AND l.application_id = ANY($1::bigint[])
          AND l.period_end = a.end_date`,
      [ids],
    )
    sent = logs.reduce((map, log) => {
      const key = String(log.application_id)
      if (!map.has(key)) map.set(key, [])
      map.get(key).push(log.kind)
      return map
    }, new Map())
  }

  return {
    today,
    days_before: before,
    followup_days: after,
    rows: rows.map((row) => ({
      ...row,
      days_left: Number(row.days_left),
      phone: normalizePhone(row.mobile),
      sent_kinds: sent.get(String(row.id)) || [],
    })),
  }
}

export async function listLog({ limit = 100 } = {}) {
  const n = Math.min(500, Math.max(1, parseIntSetting(limit, 100)))
  return sql(
    `SELECT l.id, l.application_id, l.ref, l.phone, l.kind, l.period_end,
            l.status, l.error, l.message, l.created_at,
            a.full_name, a.membership_id
       FROM public.sevak_whatsapp_log l
       LEFT JOIN public.applications a ON a.id = l.application_id
      ORDER BY l.created_at DESC
      LIMIT $1`,
    [n],
  )
}

async function alreadySent(applicationId, kind, periodEnd) {
  const rows = await sql(
    `SELECT 1 FROM public.sevak_whatsapp_log
      WHERE application_id = $1 AND kind = $2 AND period_end = $3::date AND status = 'SENT'
      LIMIT 1`,
    [applicationId, kind, periodEnd],
  )
  return rows.length > 0
}

async function logAttempt({ applicationId, ref, phone, kind, periodEnd, status, error, message, gatewayId }) {
  try {
    await sql(
      `INSERT INTO public.sevak_whatsapp_log
         (application_id, ref, phone, kind, period_end, status, error, message, gateway_message_id)
       VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9)`,
      [
        applicationId ?? null,
        ref ?? null,
        phone ?? null,
        kind,
        periodEnd || null,
        status,
        error ? String(error).slice(0, 1000) : null,
        message ?? null,
        gatewayId ?? null,
      ],
    )
  } catch (err) {
    console.error('[sevak whatsapp] failed to write log:', err.message)
  }
}

function gatewayMessageId(payload) {
  if (!payload || typeof payload !== 'object') return null
  return payload.id?._serialized || payload.id || payload.messageId || payload.message_id || null
}

async function sendToPhone(sessionId, phone, text) {
  const digits = normalizePhone(phone)
  if (!sessionId) throw new Error('Connect a WhatsApp number first')
  if (!digits) throw new Error(`Invalid WhatsApp number: ${phone}`)
  const payload = await gatewayRequest(`/sessions/${encodeURIComponent(sessionId)}/messages/send-text`, {
    method: 'POST',
    body: { chatId: `${digits}@c.us`, text },
  })
  return gatewayMessageId(payload)
}

function kindFor(days, config) {
  const d = Number(days)
  if (!Number.isFinite(d)) return null
  if (d === 0) return config.expiry ? 'EXPIRY' : null
  if (d > 0 && d <= config.days_before) return 'BEFORE'
  if (d < 0 && config.followup_days > 0 && d === -config.followup_days) return 'AFTER'
  return null
}

async function sendRow(row, kind, config, { force = false, manual = false } = {}) {
  const applicationId = Number(row.id)
  const periodEnd = dateOnly(row.end_date)
  const phone = normalizePhone(row.mobile)

  if (!manual && !force && await alreadySent(applicationId, kind, periodEnd)) {
    return { id: applicationId, name: row.full_name, phone, kind, ok: true, skipped: true }
  }

  const message = buildMessage(row, kind, config)
  if (!phone) {
    await logAttempt({
      applicationId, ref: row.ref, phone: row.mobile, kind, periodEnd,
      status: 'FAILED', error: 'Invalid mobile number', message,
    })
    return { id: applicationId, name: row.full_name, phone: row.mobile, kind, ok: false, error: 'Invalid mobile number' }
  }

  try {
    const gatewayId = await sendToPhone(config.session_id, phone, message)
    await logAttempt({
      applicationId, ref: row.ref, phone, kind, periodEnd,
      status: 'SENT', message, gatewayId,
    })
    return { id: applicationId, name: row.full_name, phone, kind, ok: true }
  } catch (err) {
    await logAttempt({
      applicationId, ref: row.ref, phone, kind, periodEnd,
      status: 'FAILED', error: err.message, message,
    })
    return { id: applicationId, name: row.full_name, phone, kind, ok: false, error: err.message }
  }
}

export async function runRenewalScan({ dryRun = false, force = false } = {}) {
  if (running) throw new AppError('A WhatsApp scan is already running', 409)
  const config = await getConfig({ fresh: true })
  if (!config.session_id) throw new AppError('Connect a WhatsApp number first.', 400)

  running = true
  try {
    const eligible = await listEligible()
    const results = []
    for (const row of eligible.rows) {
      const kind = kindFor(row.days_left, config)
      if (!kind) continue
      if (dryRun) {
        results.push({
          id: Number(row.id), name: row.full_name, phone: normalizePhone(row.mobile),
          kind, ok: true, preview: buildMessage(row, kind, config),
        })
        continue
      }
      const result = await sendRow(row, kind, config, { force })
      results.push(result)
      // Human-ish pacing so a first run cannot look like a blast to WhatsApp.
      await new Promise((resolve) => setTimeout(resolve, 1200 + Math.floor(Math.random() * 900)))
    }

    if (!dryRun) {
      const now = new Date().toISOString()
      await writeSetting(SETTINGS.lastRun, now)
      configCache = null
      configAt = 0
    }

    const sent = results.filter((r) => r.ok && !r.skipped).length
    const skipped = results.filter((r) => r.skipped).length
    const failed = results.filter((r) => !r.ok).length
    return {
      ok: true,
      dry_run: dryRun,
      scanned: eligible.rows.length,
      processed: results.length,
      sent, skipped, failed,
      results,
    }
  } finally {
    running = false
  }
}

export async function sendManual(applicationId) {
  const id = Number(applicationId)
  if (!Number.isFinite(id)) throw new AppError('Invalid application id', 400)
  const config = await getConfig({ fresh: true })
  if (!config.session_id) throw new AppError('Connect a WhatsApp number first.', 400)

  const today = istNow().date
  const rows = await sql(
    `SELECT ${ELIGIBLE_PROJECTION}, (end_date - $2::date) AS days_left
       FROM public.applications
      WHERE id = $1`,
    [id, today],
  )
  if (!rows.length) throw new AppError('Application not found', 404)
  const row = rows[0]
  if (row.status !== 'APPROVED') throw new AppError('Only approved memberships can receive renewal alerts', 400)
  if (!row.end_date) throw new AppError('This membership has no expiry date', 400)

  // If this member is inside a scheduled window and that alert has not gone
  // out yet, record the manual send under that kind so the daily scan skips it.
  // Otherwise use MANUAL, which is allowed to repeat.
  const periodEnd = dateOnly(row.end_date)
  const days = daysBetween(today, periodEnd)
  const scheduledKind = kindFor(days, config)
  let kind = 'MANUAL'
  let bypassDedupe = true
  if (scheduledKind && !(await alreadySent(id, scheduledKind, periodEnd))) {
    kind = scheduledKind
    bypassDedupe = false
  }

  const result = await sendRow(row, kind, config, { force: bypassDedupe, manual: kind === 'MANUAL' })
  return { ok: true, result }
}

export async function sendTest(phone, text) {
  const config = await getConfig({ fresh: true })
  if (!config.session_id) throw new AppError('Connect a WhatsApp number first.', 400)
  const digits = normalizePhone(phone)
  if (!digits) throw new AppError('Enter a valid WhatsApp number', 400)
  const message = String(text || '').trim() || [
    'Sevak Library test message.',
    '',
    'This number is connected and ready to send renewal alerts.',
    '',
    '- Sevak Library, Being Sevak Charitable Trust',
  ].join('\n')

  try {
    const gatewayId = await sendToPhone(config.session_id, digits, message)
    await logAttempt({ applicationId: null, ref: null, phone: digits, kind: 'TEST', periodEnd: null, status: 'SENT', message, gatewayId })
    return { ok: true, phone: digits }
  } catch (err) {
    await logAttempt({ applicationId: null, ref: null, phone: digits, kind: 'TEST', periodEnd: null, status: 'FAILED', error: err.message, message })
    throw new AppError(err.message, 502)
  }
}

// Called by the 15-minute scheduler. Returns a small status object so the boot
// log is useful without spamming the console.
export async function runScheduledScan() {
  const config = await getConfig({ fresh: true })
  if (!config.enabled) return { skipped: 'disabled' }
  if (!config.session_id) return { skipped: 'no-session' }

  const { date, time } = istNow()
  if (time < config.send_time) return { skipped: 'before-send-time' }
  if (config.last_run) {
    const lastIstDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(config.last_run))
    if (lastIstDate === date) return { skipped: 'already-ran' }
  }

  const result = await runRenewalScan()
  return { ...result, scheduled_for: `${date} ${config.send_time}` }
}
