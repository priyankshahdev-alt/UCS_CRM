import { Router } from 'express';
import {
  addReminder,
  listReminders,
  getReminder,
  editReminder,
  removeReminder,
  historyForReminder,
  paymentsForReminder,
  listAllReminderPayments,
  completeReminder,
  snoozeReminder,
  listNotifications,
  notificationsForReminder,
  markRead,
  markAllRead,
  removeNotification,
  getReminderSettings,
  saveReminderSettings,
  importReminders,
  addDeviceToken,
  deleteDeviceToken,
  sendTestPush,
  createTestEntry,
} from '../controllers/reminderController.js';
import {
  addReminderWhatsAppRecipient,
  editReminderWhatsAppRecipient,
  getReminderWhatsAppSettings,
  listReminderWhatsAppDeliveries,
  listReminderWhatsAppDigests,
  listReminderWhatsAppReplies,
  removeReminderWhatsAppRecipient,
  saveReminderWhatsAppSettings,
  sendPendingReminderWhatsApp,
  sendReminderWhatsAppTest,
} from '../controllers/reminderWhatsAppController.js';
import { authenticate, requireWhatsAppAdmin } from '../middleware/authMiddleware.js';

const router = Router();

const ANY_AUTH = authenticate;
const WA_ADMIN = [ANY_AUTH, requireWhatsAppAdmin];

router.get('/', ANY_AUTH, listReminders);
router.get('/payments', ANY_AUTH, listAllReminderPayments);
router.get('/notifications', ANY_AUTH, listNotifications);
router.get('/settings', ANY_AUTH, getReminderSettings);

// Bill Reminder → WhatsApp. These literal paths must stay above `/:id`.
router.get('/whatsapp', ...WA_ADMIN, getReminderWhatsAppSettings);
router.get('/whatsapp/deliveries', ...WA_ADMIN, listReminderWhatsAppDeliveries);
router.get('/whatsapp/replies', ...WA_ADMIN, listReminderWhatsAppReplies);
router.get('/whatsapp/digests', ...WA_ADMIN, listReminderWhatsAppDigests);
router.post('/whatsapp/settings', ...WA_ADMIN, saveReminderWhatsAppSettings);
router.post('/whatsapp/recipients', ...WA_ADMIN, addReminderWhatsAppRecipient);
router.post('/whatsapp/test', ...WA_ADMIN, sendReminderWhatsAppTest);
router.post('/whatsapp/send-pending', ...WA_ADMIN, sendPendingReminderWhatsApp);
router.patch('/whatsapp/recipients/:id', ...WA_ADMIN, editReminderWhatsAppRecipient);
router.delete('/whatsapp/recipients/:id', ...WA_ADMIN, removeReminderWhatsAppRecipient);

router.get('/:id', ANY_AUTH, getReminder);
router.get('/:id/history', ANY_AUTH, historyForReminder);
router.get('/:id/payments', ANY_AUTH, paymentsForReminder);
router.get('/:id/notifications', ANY_AUTH, notificationsForReminder);

router.post('/', ANY_AUTH, addReminder);
router.post('/import', ANY_AUTH, importReminders);
router.post('/device-token', ANY_AUTH, addDeviceToken);
router.post('/test-push', ANY_AUTH, sendTestPush);
router.post('/test-entry', ANY_AUTH, createTestEntry);
router.post('/settings', ANY_AUTH, saveReminderSettings);
router.post('/notifications/mark-all-read', ANY_AUTH, markAllRead);
router.post('/notifications/:id', ANY_AUTH, markRead);
router.post('/:id/complete', ANY_AUTH, completeReminder);
router.post('/:id/snooze', ANY_AUTH, snoozeReminder);

router.put('/:id', ANY_AUTH, editReminder);
router.delete('/:id', ANY_AUTH, removeReminder);
router.delete('/device-token/:token', ANY_AUTH, deleteDeviceToken);
router.delete('/notifications/:id', ANY_AUTH, removeNotification);

export default router;
