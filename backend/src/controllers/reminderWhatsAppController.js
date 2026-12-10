import {
  DEFAULT_TEMPLATE,
  addRecipient,
  getReminderWhatsAppConfig,
  isWhatsAppGatewayConfigured,
  listDeliveries,
  listRecipients,
  removeRecipient,
  saveReminderWhatsAppConfig,
  sendPendingRemindersNow,
  sendTestReminderWhatsApp,
  updateRecipient,
} from '../services/reminderWhatsAppService.js';
import { listInboundReplies } from '../services/reminderWhatsAppReplyService.js';

function fail(res, error, status = 500) {
  return res.status(status).json({ message: error?.message || 'Unexpected error' });
}

export const getReminderWhatsAppSettings = async (req, res) => {
  try {
    const [config, recipients, deliveries] = await Promise.all([
      getReminderWhatsAppConfig({ fresh: true }),
      listRecipients(),
      listDeliveries({ limit: 50 }),
    ]);
    const replies = await listInboundReplies({ limit: 20 }).catch(() => []);
    return res.json({
      config,
      recipients,
      deliveries,
      replies,
      gateway_configured: isWhatsAppGatewayConfigured(),
      default_template: DEFAULT_TEMPLATE,
    });
  } catch (error) {
    return fail(res, error);
  }
};

export const saveReminderWhatsAppSettings = async (req, res) => {
  try {
    const body = req.body || {};
    const patch = {};
    if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
    if (body.paused !== undefined) patch.paused = Boolean(body.paused);
    if (body.ai_paid !== undefined) patch.ai_paid = Boolean(body.ai_paid);
    if (body.session_id !== undefined) patch.session_id = body.session_id;
    if (body.alerts !== undefined) patch.alerts = body.alerts;
    if (body.template !== undefined) patch.template = body.template;

    const config = await saveReminderWhatsAppConfig(patch);
    return res.json({ message: 'WhatsApp settings saved', config });
  } catch (error) {
    return fail(res, error);
  }
};

export const addReminderWhatsAppRecipient = async (req, res) => {
  try {
    const recipient = await addRecipient(req.body || {});
    return res.status(201).json({ message: 'Number added', recipient });
  } catch (error) {
    return fail(res, error, /valid WhatsApp number/i.test(error?.message || '') ? 400 : 500);
  }
};

export const editReminderWhatsAppRecipient = async (req, res) => {
  try {
    const recipient = await updateRecipient(req.params.id, req.body || {});
    return res.json({ message: 'Number updated', recipient });
  } catch (error) {
    const message = error?.message || '';
    const status = /not found/i.test(message) ? 404 : /valid WhatsApp number|already in the list/i.test(message) ? 400 : 500;
    return fail(res, error, status);
  }
};

export const removeReminderWhatsAppRecipient = async (req, res) => {
  try {
    const result = await removeRecipient(req.params.id);
    return res.json(result);
  } catch (error) {
    return fail(res, error, /not found/i.test(error?.message || '') ? 404 : 500);
  }
};

export const sendReminderWhatsAppTest = async (req, res) => {
  try {
    const result = await sendTestReminderWhatsApp(req.body || {});
    return res.json({ message: result.ok ? 'Test message sent' : 'Some numbers failed', ...result });
  } catch (error) {
    const message = error?.message || '';
    return fail(res, error, /Connect a WhatsApp number|Add at least one/i.test(message) ? 400 : 500);
  }
};

export const sendPendingReminderWhatsApp = async (req, res) => {
  try {
    const result = await sendPendingRemindersNow({ force: Boolean(req.body?.force) });
    const parts = [
      `${result.sent} message${result.sent === 1 ? '' : 's'} sent`,
      `${result.skipped} already sent today`,
    ];
    if (result.incomplete) parts.push(`${result.incomplete} skipped (no amount/due date)`);
    if (result.failed) parts.push(`${result.failed} failed`);
    return res.json({ message: parts.join(' · '), ...result });
  } catch (error) {
    const message = error?.message || '';
    return fail(res, error, /Connect a WhatsApp number|Add at least one/i.test(message) ? 400 : 500);
  }
};

export const listReminderWhatsAppDeliveries = async (req, res) => {
  try {
    const rows = await listDeliveries({ limit: req.query.limit });
    return res.json(rows);
  } catch (error) {
    return fail(res, error);
  }
};

export const listReminderWhatsAppReplies = async (req, res) => {
  try {
    const rows = await listInboundReplies({ limit: req.query.limit });
    return res.json(rows);
  } catch (error) {
    return fail(res, error);
  }
};
