import db from '../config/db.js';
import { getFullWorkerProfile, getActivePolicies } from '../models/onboardingModel.js';
import {
  getHrFormSubmission,
  getHrFormSubmissionById,
  attachSubmissionFiles,
} from '../models/hrFormModel.js';
import { buildHrFormPdf } from './hrFormPdf.js';
import { signSubmissionId } from './hrFormPdfLink.js';
import { referenceNumber } from './hrFormReference.js';

// Prepares the signed PDF and the "send it yourself" details.
//
// The employee sends the mail from their own Gmail compose window, so the
// backend never needs an OAuth grant. What it must guarantee is the document:
// one frozen PDF per submission, reachable by a link HR can open later.

const BUCKET = 'worker-documents';

const esc = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const formatDate = (value) => {
  const d = new Date(value || Date.now());
  if (Number.isNaN(d.getTime())) return String(value || '');
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

// v2 key: the old summary PDFs are not the seven-page joining pack, so a new
// prefix guarantees an old file can never be served by mistake.
const pdfKey = (workerId, submissionId) => `hr_form_pdfs/joining-form/${workerId}_${submissionId}.pdf`;

async function readStoredPdf(workerId, submissionId) {
  const { data, error } = await db.storage.from(BUCKET).download(pdfKey(workerId, submissionId));
  if (error || !data) return null;
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

async function uploadPdf(workerId, submissionId, buffer) {
  const upload = () =>
    db.storage.from(BUCKET).upload(pdfKey(workerId, submissionId), buffer, {
      contentType: 'application/pdf',
      upsert: true,
    });

  let { error } = await upload();
  if (error && String(error.message || '').toLowerCase().includes('bucket')) {
    await db.storage.createBucket(BUCKET, { public: true }).catch(() => {});
    ({ error } = await upload());
  }
  if (error) {
    // The email link can still be served by regenerating the PDF on demand, so
    // a storage hiccup is logged rather than thrown.
    console.warn('[hr-form share] pdf upload failed:', error.message);
    return null;
  }
  const { data } = db.storage.from(BUCKET).getPublicUrl(pdfKey(workerId, submissionId));
  return data?.publicUrl || null;
}

/**
 * The frozen PDF for a submission. Reads the stored copy first; regenerates
 * (and stores) it when storage is empty, so a link in an old email keeps
 * working even after a storage migration.
 */
export async function ensureSubmissionPdf({ workerId, submissionId, consent }) {
  const stored = await readStoredPdf(workerId, submissionId);
  if (stored) return stored;

  const profile = await getFullWorkerProfile(workerId);
  const pdf = await buildHrFormPdf({ profile, consent });
  await uploadPdf(workerId, submissionId, pdf);
  await attachSubmissionFiles(submissionId, {
    signatureUrl: profile?.signature_url || null,
  }).catch(() => {});
  return pdf;
}

/** Absolute public base for links that leave the app (email). */
export function publicBaseUrl(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');

  const protoHeader = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = protoHeader || req?.protocol || 'https';
  const host = String(req?.headers?.['x-forwarded-host'] || req?.get?.('host') || '').trim();
  return host ? `${proto}://${host}` : '';
}

function buildShareMessage({ profile, policies, consent, pdfLink, reference }) {
  const name = String(profile?.name || 'Volunteer').trim();
  const email = String(profile?.email || '').trim();
  const titles = policies.map((p) => String(p.title || '').trim()).filter(Boolean);
  const submittedAt = formatDate(consent?.accepted_at);

  const subject = `Signed Onboarding Form - ${name}${
    profile?.login_id ? ` (${profile.login_id})` : ''
  }${reference ? ` - Ref ${reference}` : ''}`;

  const lines = [
    'Dear HR Team,',
    '',
    `I, ${name}${email ? ` (${email})` : ''}, hereby declare that I have read, understood and accepted all the terms and conditions and policies of the organisation.`,
    '',
    'TERMS & CONDITIONS ACCEPTED',
    '---------------------------',
    ...(titles.length
      ? titles.map((t, i) => `${i + 1}. ${t}`)
      : ['All applicable policies.']),
    '',
    'SIGNED FORM (PDF)',
    '-----------------',
    'The signed onboarding form is available at the link below:',
    pdfLink,
    '',
    'SUBMISSION DETAILS',
    '------------------',
    `Reference No.   : ${reference || '-'}`,
    `Submitted On    : ${submittedAt}`,
    `Employee Name   : ${name}`,
    email ? `Employee Email  : ${email}` : null,
    profile?.login_id ? `Login ID        : ${profile.login_id}` : null,
    '',
    'Regards,',
    name,
    email || null,
    '',
    '---',
    "Sent from the employee's own email account via the UCS onboarding form.",
  ].filter((line) => line !== null && line !== undefined);

  const text = lines.join('\n');

  const detailRow = (label, value) =>
    `<tr>
       <td style="padding:7px 12px;color:#6b7280;font-size:13px;white-space:nowrap;border-bottom:1px solid #f1f5f9">${esc(label)}</td>
       <td style="padding:7px 12px;color:#111827;font-size:13px;font-weight:600;border-bottom:1px solid #f1f5f9">${esc(value)}</td>
     </tr>`;

  const html = `
  <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;color:#111827">
    <div style="padding:22px 26px;border-radius:12px 12px 0 0;background:#1e3a8a;color:#fff">
      <div style="font-size:12px;letter-spacing:.1em;text-transform:uppercase;opacity:.75">UCS Onboarding</div>
      <h1 style="margin:7px 0 0;font-size:21px;font-weight:700">Signed Onboarding Form</h1>
    </div>
    <div style="border:1px solid #e5e7eb;border-top:0;border-radius:0 0 12px 12px;padding:24px 26px;background:#fff">
      <p style="margin:0 0 16px;font-size:14px;line-height:1.7;color:#374151">Dear HR Team,</p>
      <p style="margin:0;font-size:14px;line-height:1.7;color:#374151">
        I, <strong>${esc(name)}</strong>${email ? ` (${esc(email)})` : ''}, hereby declare that I have read,
        understood and accepted all the terms and conditions and policies of the organisation.
      </p>

      <div style="margin:22px 0 6px;font-size:11px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:#1e3a8a">
        Terms &amp; Conditions Accepted
      </div>
      ${
        titles.length
          ? `<ol style="margin:8px 0 0;padding-left:20px;color:#374151;font-size:13.5px;line-height:1.8">${titles
              .map((t) => `<li>${esc(t)}</li>`)
              .join('')}</ol>`
          : '<p style="margin:8px 0 0;color:#6b7280;font-size:13px">All applicable policies.</p>'
      }

      <p style="margin:22px 0 12px">
        <a href="${esc(pdfLink)}" style="display:inline-block;background:#1e3a8a;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600;font-size:14px">
          Open Signed Form (PDF)
        </a>
      </p>
      <p style="margin:0;font-size:12px;color:#6b7280">Or copy this link: ${esc(pdfLink)}</p>

      <table style="margin:22px 0 0;border-collapse:collapse;width:100%;background:#f8fafc;border-radius:10px;overflow:hidden">
        <tbody>
          ${detailRow('Reference No.', reference || '-')}
          ${detailRow('Submitted On', submittedAt)}
          ${detailRow('Employee Name', name)}
          ${email ? detailRow('Employee Email', email) : ''}
          ${profile?.login_id ? detailRow('Login ID', profile.login_id) : ''}
        </tbody>
      </table>

      <p style="margin:22px 0 0;font-size:14px;line-height:1.7;color:#374151">
        Regards,<br /><strong>${esc(name)}</strong>${email ? `<br />${esc(email)}` : ''}
      </p>

      <p style="margin:22px 0 0;font-size:11px;color:#9ca3af">
        Sent from the employee's own email account via the UCS onboarding form.
      </p>
    </div>
  </div>`;

  return { subject, text, html };
}

/**
 * Everything the success screen needs after submit: the frozen PDF, a permanent
 * HR-openable link, and the pre-written mail for the employee's own compose
 * window. Never throws for share problems - the form is already saved.
 */
export async function prepareHrFormSubmission({ workerId, submissionId, apiBase }) {
  const consent = await getHrFormSubmission(submissionId, workerId);
  if (!consent) {
    return { error: 'Consent record not found', code: 'submission_not_found' };
  }

  try {
    const [profile, policies] = await Promise.all([
      getFullWorkerProfile(workerId),
      getActivePolicies(),
    ]);

    await ensureSubmissionPdf({ workerId, submissionId, consent });

    const token = signSubmissionId(submissionId);
    const base = String(apiBase || '').replace(/\/+$/, '');
    const pdfLink = `${base}/api/onboarding/form-pdf/${submissionId}?token=${token}`;
    const pdfDownloadLink = `${pdfLink}&download=1`;
    const reference = referenceNumber(consent);
    const mail = buildShareMessage({ profile, policies, consent, pdfLink, reference });
    const hrMailTo = String(process.env.HR_FORMS_MAIL_TO || '').trim();
    const filename = `onboarding-form-${String(profile?.login_id || workerId).replace(
      /[^a-z0-9._-]/gi,
      '_',
    )}.pdf`;

    return {
      pdf_link: pdfLink,
      pdf_download_link: pdfDownloadLink,
      pdf_filename: filename,
      hr_mail_to: hrMailTo,
      mail_subject: mail.subject,
      mail_body: mail.text,
      mail_body_html: mail.html,
      employee_email: profile?.email || null,
      employee_name: profile?.name || null,
      submitted_at: consent.accepted_at,
      reference,
    };
  } catch (e) {
    console.warn('[hr-form share] prepare failed:', e?.message || e);
    return { error: String(e?.message || e), code: 'share_failed' };
  }
}

/** Public endpoint: serve the frozen PDF for a valid HMAC link. */
export async function readSubmissionPdf({ submissionId, token }) {
  const consent = await getHrFormSubmissionById(submissionId);
  if (!consent) return null;
  return ensureSubmissionPdf({
    workerId: consent.worker_id,
    submissionId,
    consent,
  });
}
