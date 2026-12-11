import db from '../config/db.js';

// ---- Consent / submission rows ----
//
// One row per acceptance of the Terms & Conditions. The row id doubles as the
// idempotency key for the signed PDF link, so a retry never creates a second
// document.

export const createHrFormConsent = async ({
  workerId,
  workerEmail,
  googleEmail,
  policyIds,
  policyTitles,
  ip,
  userAgent,
}) => {
  const { rows } = await db._pool.query(
    `INSERT INTO hr_form_submissions
       (worker_id, worker_email, google_email, policy_ids, policy_titles, ip, user_agent)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
     RETURNING *`,
    [
      String(workerId),
      workerEmail || null,
      googleEmail || null,
      JSON.stringify(Array.isArray(policyIds) ? policyIds : []),
      JSON.stringify(Array.isArray(policyTitles) ? policyTitles : []),
      ip || null,
      userAgent || null,
    ],
  );
  return rows[0];
};

export const getHrFormSubmission = async (id, workerId) => {
  const { rows } = await db._pool.query(
    `SELECT * FROM hr_form_submissions WHERE id = $1::bigint AND worker_id = $2`,
    [id, String(workerId)],
  );
  return rows[0] || null;
};

// Used by the public PDF link, which has no session and therefore no worker id.
export const getHrFormSubmissionById = async (id) => {
  const { rows } = await db._pool.query(
    `SELECT * FROM hr_form_submissions WHERE id = $1::bigint`,
    [id],
  );
  return rows[0] || null;
};

export const attachSubmissionFiles = async (id, { signatureUrl, pdfUrl }) => {
  const sets = [];
  const values = [];
  let i = 1;
  if (signatureUrl !== undefined) {
    sets.push(`signature_url = $${i++}`);
    values.push(signatureUrl || null);
  }
  if (pdfUrl !== undefined) {
    sets.push(`pdf_url = $${i++}`);
    values.push(pdfUrl || null);
  }
  if (!sets.length) return;
  sets.push('updated_at = NOW()');
  values.push(id);
  await db._pool.query(
    `UPDATE hr_form_submissions SET ${sets.join(', ')} WHERE id = $${i}::bigint`,
    values,
  );
};

export const markSubmissionEmailSent = async (id, messageId) => {
  await db._pool.query(
    `UPDATE hr_form_submissions
        SET email_sent_at = NOW(), email_message_id = $2, email_error = NULL, updated_at = NOW()
      WHERE id = $1::bigint`,
    [id, messageId || null],
  );
};

export const markSubmissionEmailError = async (id, message) => {
  await db._pool.query(
    `UPDATE hr_form_submissions
        SET email_error = $2, updated_at = NOW()
      WHERE id = $1::bigint`,
    [id, String(message || 'send failed').slice(0, 1000)],
  );
};
