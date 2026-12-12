-- 206_sevak_library_youpi.sql
-- Online renewal payments for Sevak Library through the separate you-backend
-- YouPI gateway. Each row reserves a unique paise amount (so the observer phone
-- can match the credit) and stores the provider session for idempotent
-- confirmation.

CREATE TABLE IF NOT EXISTS public.sevak_payments (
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
);

CREATE INDEX IF NOT EXISTS sevak_payments_application
  ON public.sevak_payments (application_id, created_at DESC);CREATE INDEX IF NOT EXISTS sevak_payments_status
  ON public.sevak_payments (status, created_at DESC);

-- At most one open checkout per membership and one open amount across the
-- gateway. The unique amount is what routes a bank credit to this member.
CREATE UNIQUE INDEX IF NOT EXISTS sevak_payments_open_application
  ON public.sevak_payments (application_id)
  WHERE status IN ('created', 'processing');
CREATE UNIQUE INDEX IF NOT EXISTS sevak_payments_open_amount
  ON public.sevak_payments (amount_minor)
  WHERE status IN ('created', 'processing');

-- One paid application payment and one paid renewal per membership period.
DROP INDEX IF EXISTS public.sevak_payments_period_once;
CREATE UNIQUE INDEX IF NOT EXISTS sevak_payments_period_once
  ON public.sevak_payments (application_id, kind, period_end)
  WHERE status = 'verified';
