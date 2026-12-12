-- 205_sevak_library_whatsapp.sql
-- Delivery log for Sevak Library renewal alerts sent through the OpenWA
-- gateway. The partial unique index makes the daily scan idempotent: at most
-- one SENT message per (application, kind, membership period). FAILED rows are
-- kept for diagnostics and do not block a retry.

CREATE TABLE IF NOT EXISTS public.sevak_whatsapp_log (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS sevak_whatsapp_log_once
  ON public.sevak_whatsapp_log (application_id, kind, period_end)
  WHERE status = 'SENT';

CREATE INDEX IF NOT EXISTS sevak_whatsapp_log_created
  ON public.sevak_whatsapp_log (created_at DESC);
