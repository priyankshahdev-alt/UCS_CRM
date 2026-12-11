import db from '../config/db.js';

// Idempotent re-application of migration 204 for the HR form.
// Migrations are not auto-run in this project, so a host that has not applied
// 204 yet is repaired on boot; without this table the consent record and the
// signed-PDF link both fail.
//
// The earlier worker_google_tokens table is deliberately gone: the form now
// opens the employee's own Gmail compose window instead of sending through the
// Gmail API, so no Google client id, secret or refresh token is stored.
export async function ensureHrFormSchema() {
  await db._pool.query(`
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
  `);

  await db._pool.query(`
    CREATE INDEX IF NOT EXISTS idx_hr_form_submissions_worker
      ON hr_form_submissions (worker_id, created_at DESC);
  `);

  await db._pool.query(`
    CREATE INDEX IF NOT EXISTS idx_hr_form_submissions_pending
      ON hr_form_submissions (email_sent_at)
      WHERE email_sent_at IS NULL;
  `);
}
