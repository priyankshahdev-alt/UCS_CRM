import { api } from '../../../api/auth'

export async function login(email, password) {
  const data = await api('/auth/login', { method: 'POST', body: JSON.stringify({ identifier: email, password }), _prefix: 'ucs' })
  if (data.role !== 'admin' && data.role !== 'super_admin') throw new Error('Access denied. Admin account required.')
  return data
}

export function apiGet(path, opts = {}) { return api(path, { ...opts, _prefix: 'ucs' }) }
export function apiPost(path, body) { return api(path, { method: 'POST', body: JSON.stringify(body), _prefix: 'ucs' }) }
export function apiPut(path, body) { return api(path, { method: 'PUT', body: JSON.stringify(body), _prefix: 'ucs' }) }
export function apiPatch(path, body) { return api(path, { method: 'PATCH', body: JSON.stringify(body), _prefix: 'ucs' }) }
export function apiDelete(path) { return api(path, { method: 'DELETE', _prefix: 'ucs' }) }

export async function masterSearch(q) {
  return apiGet(`/ngo-admin/master-search?q=${encodeURIComponent(q)}`)
}

export async function getFroHourlyPerformance(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/fro-hourly-performance${qs ? '?' + qs : ''}`)
}

export async function getFroDailyStats(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/fro-daily-stats${qs ? '?' + qs : ''}`)
}

export async function getStationWiseCollection(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/station-collection${qs ? '?' + qs : ''}`)
}

export async function getTeamWiseCollection(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/team-collection${qs ? '?' + qs : ''}`)
}

export function notifyFro(workerId) {
  return apiPost('/ngo-admin/notify-fro', { workerId })
}

export function generateImpersonationCode() {
  return apiPost('/impersonation-codes/generate')
}

export function listImpersonationCodes() {
  return apiGet('/impersonation-codes')
}

export function listAllImpersonationCodes() {
  return apiGet('/impersonation-codes/all')
}

// ─── Temporary Data Access (admin permission layer) ──────────────────────────
// Wraps /ngo-admin/temporary-access*. All calls are admin-guarded server-side.

export function listTemporaryAccess(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/temporary-access${qs ? '?' + qs : ''}`)
}

export function getTemporaryAccess(id) {
  return apiGet(`/ngo-admin/temporary-access/${id}`)
}

export function validateTemporaryAccess(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/temporary-access/validate${qs ? '?' + qs : ''}`)
}

// Candidate FROs for the grant modal, fetched fresh each time the modal opens.
export function listTemporaryAccessFroCandidates() {
  return apiGet('/ngo-admin/temporary-access/fro-candidates')
}

export function createTemporaryAccess(body) {
  return apiPost('/ngo-admin/temporary-access', body)
}

export function extendTemporaryAccess(id, body) {
  return apiPost(`/ngo-admin/temporary-access/${id}/extend`, body)
}

export function revokeTemporaryAccess(id, body) {
  return apiPost(`/ngo-admin/temporary-access/${id}/revoke`, body)
}

// ─── Follow-up / Callback Loans (station → station, time-boxed) ───────────────
// Wraps /ngo-admin/followup-loans*. Admin-guarded server-side; no ownership is
// ever changed by these calls.

export function listFollowUpLoans(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/followup-loans${qs ? '?' + qs : ''}`)
}

export function previewFollowUpLoan(params = {}) {
  const qs = new URLSearchParams(params).toString()
  return apiGet(`/ngo-admin/followup-loans/preview${qs ? '?' + qs : ''}`)
}

export function listFollowUpLoanFroCandidates(ngoId) {
  return apiGet(`/ngo-admin/followup-loans/fro-candidates?ngo_id=${encodeURIComponent(ngoId || '')}`)
}

export function getFollowUpLoan(id) {
  return apiGet(`/ngo-admin/followup-loans/${id}`)
}

export function createFollowUpLoan(body) {
  return apiPost('/ngo-admin/followup-loans', body)
}

export function extendFollowUpLoan(id, body) {
  return apiPost(`/ngo-admin/followup-loans/${id}/extend`, body)
}

export function returnFollowUpLoan(id, body) {
  return apiPost(`/ngo-admin/followup-loans/${id}/return`, body)
}

export function revokeFollowUpLoan(id, body) {
  return apiPost(`/ngo-admin/followup-loans/${id}/revoke`, body)
}

// ─── Hide Old Donors (admin switch) ──────────────────────────────────────────
// Wraps /ngo-admin/hide-old-donors. When the switch is ON the field teams see
// only the new (FD-*) stations — the old station's donors, follow-ups and
// history are hidden from them until an admin turns it back off.

export function getHideOldDonors() {
  return apiGet('/ngo-admin/hide-old-donors')
}

export function setHideOldDonors(hidden) {
  return apiPut('/ngo-admin/hide-old-donors', { hidden: !!hidden })
}

// Optional daily time window on top of the switch. `hideAt` / `showAt` are
// 'HH:MM' in IST; at each boundary the switch is flipped automatically, while
// the manual button above still works in between.
export function getHideOldDonorsSchedule() {
  return apiGet('/ngo-admin/hide-old-donors/schedule')
}

export function setHideOldDonorsSchedule(body) {
  return apiPut('/ngo-admin/hide-old-donors/schedule', body)
}

// ─── WhatsApp → temporary-assignment automation ─────────────────────────────
export function getWhatsAppAdminOverview() {
  return apiGet('/ngo-admin/whatsapp-admin')
}

export function saveWhatsAppAdminSettings(body) {
  return apiPost('/ngo-admin/whatsapp-admin/settings', body)
}

export function listWhatsAppAdminCommands(limit = 50) {
  return apiGet(`/ngo-admin/whatsapp-admin/commands?limit=${encodeURIComponent(limit)}`)
}

export function listWhatsAppAdminSessions() {
  return apiGet('/ngo-admin/whatsapp-admin/sessions')
}

export function createWhatsAppAdminSession(name = 'NGO Admin Bot') {
  return apiPost('/ngo-admin/whatsapp-admin/sessions', { name })
}

export function getWhatsAppAdminSession(id) {
  return apiGet(`/ngo-admin/whatsapp-admin/sessions/${encodeURIComponent(id)}`)
}

export function getWhatsAppAdminQr(id) {
  return apiGet(`/ngo-admin/whatsapp-admin/sessions/${encodeURIComponent(id)}/qr`)
}

export function startWhatsAppAdminSession(id) {
  return apiPost(`/ngo-admin/whatsapp-admin/sessions/${encodeURIComponent(id)}/start`, {})
}

export function disconnectWhatsAppAdminSession(id) {
  return apiPost(`/ngo-admin/whatsapp-admin/sessions/${encodeURIComponent(id)}/disconnect`, {})
}

export function addWhatsAppAdminNumber(body) {
  return apiPost('/ngo-admin/whatsapp-admin/numbers', body)
}

export function updateWhatsAppAdminNumber(id, body) {
  return apiPatch(`/ngo-admin/whatsapp-admin/numbers/${encodeURIComponent(id)}`, body)
}

export function deleteWhatsAppAdminNumber(id) {
  return apiDelete(`/ngo-admin/whatsapp-admin/numbers/${encodeURIComponent(id)}`)
}

export { setSession, clearSession, getToken, getUser } from '../../../api/auth'
