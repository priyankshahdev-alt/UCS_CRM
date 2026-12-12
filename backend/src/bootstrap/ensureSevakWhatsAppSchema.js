import db from '../config/db.js'

// Sevak Library WhatsApp delivery log. Re-applied on every boot because this
// deployment does not auto-run migrations (same rationale as
// ensureSevakRenewalSchema). The table is additive; existing rows are never
// touched.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS public.sevak_whatsapp_log (
     id                 BIGSERIAL PRIMARY KEY,
     application_id     BIGINT REFERENCES public.applications(id) ON DELETE CASCADE,
     ref                TEXT,
     phone              TEXT,
     kind               TEXT NOT NULL,
     period_end         DATE,
     status             TEXT NOT NULL DEFAULT 'SENT',
     error              TEXT,
     message            TEXT,
     gateway_message_id TEXT,
     created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sevak_whatsapp_log_once
     ON public.sevak_whatsapp_log (application_id, kind, period_end)
     WHERE status = 'SENT'`,
  `CREATE INDEX IF NOT EXISTS sevak_whatsapp_log_created
     ON public.sevak_whatsapp_log (created_at DESC)`,
]

export async function ensureSevakWhatsAppSchema() {
  for (const statement of STATEMENTS) {
    try {
      await db._pool.query(statement)
    } catch (err) {
      console.warn('[sevak whatsapp schema] skip:', err?.message || String(err))
    }
  }
}
