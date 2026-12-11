// VITE_API_URL lets a local run talk to the local backend (e.g. http://localhost:5000/api).
// Falls back to production when the env var is not set.
const ENV_BASE = import.meta.env.VITE_API_URL || ''
const API_BASE = import.meta.env.DEV
  ? (ENV_BASE || '/api')
  : (/^https?:\/\//i.test(ENV_BASE)
      ? ENV_BASE.replace(/\/$/, '')
      : 'https://win-13itdvn82hk.tail703dea.ts.net/api')

const getToken = () => localStorage.getItem('ucs_token')

async function request(method, path, body) {
  const res = await fetch(`${API_BASE}/${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'ngrok-skip-browser-warning': '1',
      ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message || 'Request failed')
  return data
}

export const api = {
  // `client` identifies the caller to the backend. It is what lets this app
  // authenticate a FRO with their own @ufs login, which every other surface
  // refuses. Do not send it from anywhere else.
  login: (identifier, password) => request('POST', 'auth/worker/login', { identifier, password, client: 'hr_form' }),
  myProfile: () => request('GET', 'workers/me'),
  submitOnboarding: (body) => request('POST', 'onboarding/submit', body),
  acceptPolicies: (policyIds) => request('POST', 'onboarding/consent', { policy_ids: policyIds }),
  uploadPhoto: (photoBase64, mimeType) => request('POST', 'onboarding/upload-photo', { photo_base64: photoBase64, mime_type: mimeType }),
  uploadDocument: (documentType, fileBase64, mimeType) => request('POST', 'onboarding/upload-document', { document_type: documentType, file_base64: fileBase64, mime_type: mimeType }),
  uploadSignature: (signatureBase64, mimeType, meta = {}) => request('POST', 'onboarding/upload-signature', {
    signature_base64: signatureBase64,
    mime_type: mimeType,
    source: 'hr_form',
    ...meta,
  }),
  commitSignature: (meta = {}) => request('POST', 'onboarding/signature/commit', { source: 'hr_form', ...meta }),
  signature: () => request('GET', 'onboarding/signature'),
  policies: () => request('GET', 'onboarding/policies'),
  onboardingStatus: () => request('GET', 'onboarding/status'),
}
