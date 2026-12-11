import db from '../config/db.js';

// Bill Reminder WhatsApp alerts (OpenWA / Baileys).
//
// reminder_whatsapp_recipients holds the numbers the accounts team assigns to
// receive bill reminders. reminder_whatsapp_deliveries is the per-number send
// log: the unique (reminder, alert_type, day, phone) key is what stops the
// 5-minute scheduler from messaging the same alert twice in one day while
// still letting each number be retried independently.
//
// Re-runs safely on every boot (IF NOT EXISTS), matching the other reminder
// schema bootstraps.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS reminder_whatsapp_recipients (
     id          BIGSERIAL PRIMARY KEY,
     name        TEXT,
     phone       TEXT NOT NULL,
     enabled     BOOLEAN NOT NULL DEFAULT true,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     UNIQUE (phone)
   )`,
  `CREATE TABLE IF NOT EXISTS reminder_whatsapp_deliveries (
     id              BIGSERIAL PRIMARY KEY,
     reminder_id     BIGINT REFERENCES reminders(id) ON DELETE CASCADE,
     alert_type      TEXT NOT NULL,
     sent_date       DATE NOT NULL DEFAULT CURRENT_DATE,
     phone           TEXT NOT NULL,
     status          TEXT NOT NULL DEFAULT 'pending',
     error           TEXT,
     attempts        INTEGER NOT NULL DEFAULT 0,
     last_attempt_at TIMESTAMPTZ,
     sent_at         TIMESTAMPTZ,
     wa_message_id   TEXT,
     created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
     UNIQUE (reminder_id, alert_type, sent_date, phone)
   )`,
  `ALTER TABLE reminder_whatsapp_deliveries ADD COLUMN IF NOT EXISTS wa_message_id TEXT`,
  `ALTER TABLE reminder_whatsapp_deliveries ADD COLUMN IF NOT EXISTS paid_marked_at TIMESTAMPTZ`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_wa_deliveries_message
     ON reminder_whatsapp_deliveries (wa_message_id)
     WHERE wa_message_id IS NOT NULL`,
  // Inbound reply log. The unique wa_message_id is the dedupe key: the poller
  // inserts a row before classifying, so a repeated poll or a gateway retry can
  // never mark the same reminder paid twice.
  `CREATE TABLE IF NOT EXISTS reminder_whatsapp_inbound (
     id                BIGSERIAL PRIMARY KEY,
     wa_message_id     TEXT UNIQUE NOT NULL,
     session_id        TEXT,
     chat_id           TEXT,
     chat_name         TEXT,
     body              TEXT,
     quoted_message_id TEXT,
     quoted_body       TEXT,
     delivery_id       BIGINT REFERENCES reminder_whatsapp_deliveries(id) ON DELETE SET NULL,
     reminder_id       BIGINT REFERENCES reminders(id) ON DELETE SET NULL,
     intent            TEXT,
     intent_source     TEXT,
     confidence        NUMERIC,
     status            TEXT NOT NULL DEFAULT 'processing',
     error             TEXT,
     attempts          INTEGER NOT NULL DEFAULT 0,
     last_attempt_at   TIMESTAMPTZ,
     processed_at      TIMESTAMPTZ,
     created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_wa_inbound_created
     ON reminder_whatsapp_inbound (created_at DESC)`,
  // One row per recipient per sent digest. The items table is the serial-number
  // snapshot: a later "1 paid" reply resolves position 1 to this exact reminder.
  `CREATE TABLE IF NOT EXISTS reminder_whatsapp_digests (
     id              BIGSERIAL PRIMARY KEY,
     session_id      TEXT,
     recipient_phone TEXT NOT NULL,
     chat_id         TEXT,
     wa_message_id   TEXT,
     sent_date       DATE NOT NULL DEFAULT CURRENT_DATE,
     trigger         TEXT NOT NULL DEFAULT 'manual',
     item_count      INTEGER NOT NULL DEFAULT 0,
     message_text    TEXT,
     created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_wa_digests_phone
     ON reminder_whatsapp_digests (recipient_phone, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_wa_digests_message
     ON reminder_whatsapp_digests (wa_message_id)
     WHERE wa_message_id IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS reminder_whatsapp_digest_items (
     digest_id       BIGINT NOT NULL REFERENCES reminder_whatsapp_digests(id) ON DELETE CASCADE,
     position        INTEGER NOT NULL,
     reminder_id     BIGINT NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
     paid_marked_at  TIMESTAMPTZ,
     PRIMARY KEY (digest_id, position)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_wa_deliveries_pending
     ON reminder_whatsapp_deliveries (created_at)
     WHERE sent_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_reminder_wa_recipients_enabled
     ON reminder_whatsapp_recipients (enabled)`,
];

export async function ensureReminderWhatsAppSchema() {
  for (const statement of STATEMENTS) {
    try {
      await db._pool.query(statement);
    } catch (e) {
      // A fresh DB without `reminders` only blocks the delivery table; the
      // recipient list and every other bootstrap must still be created.
      console.warn('[reminder whatsapp schema] skip:', e?.message || String(e));
    }
  }
}

export default ensureReminderWhatsAppSchema;
