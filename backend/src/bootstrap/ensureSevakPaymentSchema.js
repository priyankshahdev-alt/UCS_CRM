import db from '../config/db.js'

// Sevak Library online renewal payments. Re-applied on every boot because
// migrations are not auto-run in this deployment (same rationale as
// ensureSevakRenewalSchema). The table is additive.
const STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS public.sevak_payments (
     id                   BIGSERIAL PRIMARY KEY,
     application_id       BIGINT NOT NULL REFERENCES public.applications(id) ON DELETE CASCADE,
     ref                  TEXT,
     provider             TEXT NOT NULL DEFAULT 'youpi',
     kind                 TEXT NOT NULL DEFAULT 'renewal',
     provider_order_id    TEXT NOT NULL UNIQUE,
     provider_payment_id  TEXT UNIQUE,
     base_amount_minor    INT NOT NULL,
     amount_minor         INT NOT NULL,
     currency             TEXT NOT NULL DEFAULT 'INR',
     status               TEXT NOT NULL DEFAULT 'created',
     utr                  TEXT,
     period_end           DATE,
     checkout_url         TEXT,
     metadata             JSONB NOT NULL DEFAULT '{}',
     raw                  JSONB NOT NULL DEFAULT '{}',
     error                TEXT,
     created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
     verified_at          TIMESTAMPTZ
   )`,
  `ALTER TABLE public.sevak_payments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'renewal'`,
  `CREATE INDEX IF NOT EXISTS sevak_payments_application
     ON public.sevak_payments (application_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS sevak_payments_status
     ON public.sevak_payments (status, created_at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sevak_payments_open_application
     ON public.sevak_payments (application_id)
     WHERE status IN ('created', 'processing')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sevak_payments_open_amount
     ON public.sevak_payments (amount_minor)
     WHERE status IN ('created', 'processing')`,
  `DROP INDEX IF EXISTS public.sevak_payments_period_once`,
  `CREATE UNIQUE INDEX IF NOT EXISTS sevak_payments_period_once
     ON public.sevak_payments (application_id, kind, period_end)
     WHERE status = 'verified'`,
]

export async function ensureSevakPaymentSchema() {
  for (const statement of STATEMENTS) {
    try {
      await db._pool.query(statement)
    } catch (err) {
      console.warn('[sevak payment schema] skip:', err?.message || String(err))
    }
  }
}
