import db from '../config/db.js';

// WhatsApp → NGO Admin temporary-assignment automation.
//
// The dedicated gateway session reads commands from allow-listed admin numbers.
// The tables here hold that allow-list, the inbound command log (dedupe by
// WhatsApp message id), and the YES/CANCEL confirmation state.
//
// temporary_data_assignments also gains the task text the admin sends
// ("old donors call karo") and the source (panel vs whatsapp), so the FRO
// dashboard and the Temporary Access table can show what to do.
const STATEMENTS = [
  `ALTER TABLE temporary_data_assignments ADD COLUMN IF NOT EXISTS instructions TEXT`,
  `ALTER TABLE temporary_data_assignments ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'panel'`,

  `CREATE TABLE IF NOT EXISTS whatsapp_admin_numbers (
     id            BIGSERIAL PRIMARY KEY,
     phone         TEXT UNIQUE NOT NULL,
     admin_user_id UUID,
     label         TEXT,
     enabled       BOOLEAN NOT NULL DEFAULT true,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `DO $$
   BEGIN
     IF EXISTS (
       SELECT 1 FROM information_schema.columns
        WHERE table_name = 'whatsapp_admin_numbers'
          AND column_name = 'admin_user_id'
          AND data_type <> 'uuid'
     ) THEN
       ALTER TABLE whatsapp_admin_numbers ALTER COLUMN admin_user_id TYPE UUID USING NULL;
     END IF;
   END $$`,

  `CREATE TABLE IF NOT EXISTS whatsapp_admin_commands (
     id            BIGSERIAL PRIMARY KEY,
     wa_message_id TEXT UNIQUE NOT NULL,
     session_id    TEXT,
     phone         TEXT,
     chat_id       TEXT,
     chat_name     TEXT,
     body          TEXT,
     message_at    TIMESTAMPTZ,
     action        TEXT,
     parsed        JSONB,
     status        TEXT NOT NULL DEFAULT 'processing',
     response      TEXT,
     error         TEXT,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     processed_at  TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS idx_whatsapp_admin_commands_created
     ON whatsapp_admin_commands (created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS whatsapp_admin_pending (
     id            BIGSERIAL PRIMARY KEY,
     phone         TEXT NOT NULL,
     command_id    BIGINT REFERENCES whatsapp_admin_commands(id) ON DELETE CASCADE,
     action        TEXT NOT NULL,
     payload       JSONB NOT NULL,
     starts_at     TIMESTAMPTZ NOT NULL,
     expires_at    TIMESTAMPTZ NOT NULL,
     status        TEXT NOT NULL DEFAULT 'pending',
     confirm_until TIMESTAMPTZ NOT NULL,
     created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS idx_whatsapp_admin_pending_phone
     ON whatsapp_admin_pending (phone, status, created_at DESC)`,
];

export async function ensureWhatsAppAdminSchema() {
  for (const statement of STATEMENTS) {
    try {
      await db._pool.query(statement);
    } catch (e) {
      console.warn('[whatsapp admin schema] skip:', e?.message || String(e));
    }
  }
}

export default ensureWhatsAppAdminSchema;
