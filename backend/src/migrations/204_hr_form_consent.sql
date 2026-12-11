-- HR form (others/hr form) consent + signed submission record.
--
-- One row per acceptance of the Terms & Conditions, carrying the policy
-- snapshot, the signature reference and the generated PDF location. The row id
-- is the idempotency key for the PDF link that goes into the employee's email.
--
-- The form does not use Google OAuth: the employee sends the mail from their own
-- Gmail compose window, so no client id, secret or refresh token is stored.
--
-- Also applied idempotently on boot by
-- backend/src/bootstrap/ensureHrFormSchema.js.

CREATE TABLE IF NOT EXISTS hr_form_submissions (
  id               BIGSERIAL PRIMARY KEY,
  worker_id        TEXT NOT NULL,
  worker_email     TEXT,
  google_email     TEXT,
  policy_ids       JSONB NOT NULL DEFAULT '[]'::jsonb,
  policy_titles    JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip               TEXT,
  user_agent       TEXT,
  signature_url    TEXT,
  pdf_url          TEXT,
  email_sent_at    TIMESTAMPTZ,
  email_message_id TEXT,
  email_error      TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hr_form_submissions_worker
  ON hr_form_submissions (worker_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_hr_form_submissions_pending
  ON hr_form_submissions (email_sent_at)
  WHERE email_sent_at IS NULL;
