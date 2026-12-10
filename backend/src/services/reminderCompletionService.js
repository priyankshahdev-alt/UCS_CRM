import {
  createReminderHistory,
  createReminderPayment,
  getReminderById,
  getSettings,
  updateReminder,
} from '../models/reminderModel.js';
import { nextDueDate } from '../utils/reminderDates.js';

// Shared completion path used by the Bill Reminder panel and by the WhatsApp
// "paid" reply flow. Keeping the recurrence/payment/history work in one place
// means a WhatsApp reply cannot skip the next-due recalculation or the payment
// history row the panel writes.
export async function completeReminderRecord(reminderId, options = {}, meta = {}) {
  const before = await getReminderById(reminderId);
  if (!before || before.is_deleted) throw new Error('Reminder not found');

  const now = new Date();
  const { amount, paid_at, transaction_id, paid_by } = options;
  const updates = { completed_at: now.toISOString(), status: 'Completed' };
  if (amount != null && amount !== '') updates.amount = Number(amount);
  updates.paid_at = paid_at || now.toISOString();
  if (transaction_id != null && String(transaction_id).trim()) {
    updates.transaction_id = String(transaction_id).trim();
  }
  if (paid_by != null && String(paid_by).trim()) {
    updates.paid_by = String(paid_by).trim();
  }

  const settings = await getSettings();
  const autoNext = settings ? settings.auto_create_next_recurring !== false : true;

  let nextDue = null;
  if (autoNext) {
    nextDue = nextDueDate(before, now);
    if (nextDue) {
      updates.due_date = nextDue;
      updates.completed_at = null;
      updates.status = 'Upcoming';
      // renewal_date = due_date - remind_days_before (alert/lead time)
      const remindDays = parseInt(before.remind_days_before, 10);
      updates.renewal_date = remindDays > 0
        ? new Date(new Date(`${nextDue}T00:00:00`).getTime() - remindDays * 86400000)
            .toISOString().slice(0, 10)
        : null;
      if (before.renewal_date) updates.renewal_date = updates.renewal_date || before.renewal_date;
    }
  }

  const reminder = await updateReminder(reminderId, updates);

  // Record this payment as its own history row — the amount paid can differ
  // every cycle, so it must outlive the mutable reminders.amount column.
  try {
    await createReminderPayment({
      reminder_id: before.id,
      amount: updates.amount != null ? Number(updates.amount) : null,
      paid_at: updates.paid_at,
      transaction_id: updates.transaction_id || null,
      paid_by: updates.paid_by || null,
    });
  } catch (e) {
    // non-fatal — the reminder update itself already succeeded
    console.error('createReminderPayment error:', e.message);
  }

  const changedBy = meta.changedBy || 'system';
  const changedCols = {
    status: { old: before.status || 'Upcoming', new: updates.status },
  };
  if (updates.amount != null) {
    changedCols.amount = { old: before.amount ?? null, new: updates.amount };
  }
  if (nextDue) changedCols.due_date = { old: before.due_date, new: nextDue };
  if (updates.transaction_id) {
    changedCols.transaction_id = { old: before.transaction_id || null, new: updates.transaction_id };
  }
  if (updates.paid_by) {
    changedCols.paid_by = { old: before.paid_by || null, new: updates.paid_by };
  }
  try {
    await createReminderHistory({
      reminder_id: before.id,
      changed_by: changedBy,
      action: nextDue ? 'completed_and_advanced' : 'completed',
      changed_cols: changedCols,
      before_data: before,
      after_data: { ...before, ...updates },
    });
  } catch (e) {
    // non-fatal
  }

  return { before, reminder, nextDue, updates, changedBy };
}
