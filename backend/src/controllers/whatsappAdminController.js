import {
  addAdminNumber,
  listAdminNumbers,
  listAdminUsers,
  listCommands,
  listPending,
  removeAdminNumber,
  saveAdminConfig,
  updateAdminNumber,
  readAdminConfig,
} from '../services/whatsappAdminAutomationService.js';
import { isWhatsAppGatewayConfigured } from '../services/reminderWhatsAppService.js';

function fail(res, error, status = 500) {
  return res.status(status).json({ message: error?.message || 'Unexpected error' });
}

export const getWhatsAppAdminOverview = async (req, res) => {
  try {
    const [config, numbers, users, commands, pending] = await Promise.all([
      readAdminConfig(),
      listAdminNumbers(),
      listAdminUsers(),
      listCommands({ limit: 50 }),
      listPending(),
    ]);
    return res.json({
      config,
      numbers,
      admin_users: users,
      commands,
      pending,
      gateway_configured: isWhatsAppGatewayConfigured(),
    });
  } catch (error) {
    return fail(res, error);
  }
};

export const saveWhatsAppAdminSettings = async (req, res) => {
  try {
    const config = await saveAdminConfig(req.body || {});
    return res.json({ message: 'WhatsApp admin settings saved', config });
  } catch (error) {
    return fail(res, error);
  }
};

export const addWhatsAppAdminNumber = async (req, res) => {
  try {
    const number = await addAdminNumber(req.body || {});
    return res.status(201).json({ message: 'Number added', number });
  } catch (error) {
    return fail(res, error, /valid WhatsApp number|Select the admin/i.test(error?.message || '') ? 400 : 500);
  }
};

export const editWhatsAppAdminNumber = async (req, res) => {
  try {
    const number = await updateAdminNumber(req.params.id, req.body || {});
    if (!number) return res.status(404).json({ message: 'Number not found' });
    return res.json({ message: 'Number updated', number });
  } catch (error) {
    return fail(res, error, /valid WhatsApp number/i.test(error?.message || '') ? 400 : 500);
  }
};

export const deleteWhatsAppAdminNumber = async (req, res) => {
  try {
    const result = await removeAdminNumber(req.params.id);
    return res.json(result);
  } catch (error) {
    return fail(res, error, /not found/i.test(error?.message || '') ? 404 : 500);
  }
};

export const listWhatsAppAdminCommands = async (req, res) => {
  try {
    const rows = await listCommands({ limit: req.query.limit });
    return res.json(rows);
  } catch (error) {
    return fail(res, error);
  }
};

export const listWhatsAppAdminPending = async (req, res) => {
  try {
    return res.json(await listPending());
  } catch (error) {
    return fail(res, error);
  }
};

// ─── Dedicated gateway session proxy (admin-only) ────────────────────────────
// NGO Admin users are role `admin`, which the general /api/openwa guard does
// not admit. The automation gets its own tiny proxy instead of widening that
// guard for every NGO admin.

function gatewayConfig() {
  return {
    baseUrl: String(process.env.OPENWA_GATEWAY_URL || process.env.OPENWA_URL || '').replace(/\/+$/, ''),
    apiKey: String(process.env.OPENWA_GATEWAY_API_KEY || process.env.OPENWA_API_KEY || ''),
  };
}

async function gatewayRequest(path, { method = 'GET', body } = {}) {
  const { baseUrl, apiKey } = gatewayConfig();
  if (!baseUrl) throw Object.assign(new Error('OpenWA gateway is not configured on the backend'), { status: 503 });
  const headers = { Accept: 'application/json' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let payload = null;
  if (text) {
    try { payload = JSON.parse(text); } catch { payload = text; }
  }
  if (!response.ok) {
    const raw = payload && typeof payload === 'object' ? payload.message ?? payload.error : payload;
    throw Object.assign(new Error(String(raw || `OpenWA gateway responded ${response.status}`)), { status: response.status });
  }
  return payload;
}

export const listWhatsAppAdminSessions = async (req, res) => {
  try {
    const payload = await gatewayRequest('/sessions');
    const sessions = Array.isArray(payload) ? payload : payload?.data ?? [];
    return res.json({ success: true, data: sessions });
  } catch (error) {
    return fail(res, error, error?.status || 500);
  }
};

export const createWhatsAppAdminSession = async (req, res) => {
  try {
    const name = String(req.body?.name || 'NGO Admin Bot').trim() || 'NGO Admin Bot';
    const session = await gatewayRequest('/sessions', { method: 'POST', body: { name } });
    return res.status(201).json({ success: true, data: session });
  } catch (error) {
    return fail(res, error, error?.status || 500);
  }
};

export const startWhatsAppAdminSession = async (req, res) => {
  try {
    const result = await gatewayRequest(`/sessions/${encodeURIComponent(req.params.id)}/start`, { method: 'POST' });
    return res.json({ success: true, data: result });
  } catch (error) {
    return fail(res, error, error?.status || 500);
  }
};

export const getWhatsAppAdminSession = async (req, res) => {
  try {
    const result = await gatewayRequest(`/sessions/${encodeURIComponent(req.params.id)}`);
    return res.json({ success: true, data: result });
  } catch (error) {
    return fail(res, error, error?.status || 500);
  }
};

export const getWhatsAppAdminQr = async (req, res) => {
  try {
    const payload = await gatewayRequest(`/sessions/${encodeURIComponent(req.params.id)}/qr`);
    return res.json({ success: true, qrCode: payload?.qrCode ?? null, status: payload?.status ?? null, data: payload });
  } catch (error) {
    return fail(res, error, error?.status || 500);
  }
};

export const disconnectWhatsAppAdminSession = async (req, res) => {
  try {
    const result = await gatewayRequest(`/sessions/${encodeURIComponent(req.params.id)}/logout`, { method: 'POST' });
    return res.json({ success: true, data: result });
  } catch (error) {
    return fail(res, error, error?.status || 500);
  }
};
