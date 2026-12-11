import crypto from 'crypto';

// HMAC link tokens for the signed-form PDF. The employee's email contains a
// link the HR mailbox must be able to open without a CRM login, so the link has
// to be self-authorising. The token is bound to the submission id and the
// secret, cannot be guessed from the id, and never expires — which is what a
// HR record needs. Rotating HR_FORM_PDF_SECRET invalidates old links.
const secret = () =>
  String(process.env.HR_FORM_PDF_SECRET || process.env.JWT_SECRET || 'hr-form-pdf');

export function signSubmissionId(submissionId) {
  return crypto
    .createHmac('sha256', secret())
    .update(String(submissionId))
    .digest('hex')
    .slice(0, 40);
}

export function verifySubmissionToken(submissionId, token) {
  const expected = signSubmissionId(submissionId);
  const given = String(token || '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
