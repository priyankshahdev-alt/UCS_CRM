import PDFDocument from 'pdfkit';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import db from '../config/db.js';
import { locateSignature } from './signatureMediaLink.js';
import { isLocalStorage, readObject } from './localMedia.js';

// Server-side rendering of the submitted HR form. The PDF is what gets attached
// to the email that leaves from the employee's own Gmail account, so it has to
// be self-contained and readable without the CRM.
//
// Two deliberate choices:
//   - Sensitive identifiers are masked here, not in the client. The full values
//     stay in the workers row and are visible to HR inside the panel; the copy
//     that lands in a mailbox does not carry them.
//   - Rendering never throws on a missing field. A half-filled form is still a
//     valid submission, and losing the whole email because one optional field
//     was absent would be worse than a slightly shorter PDF.

const PAGE_MARGIN = 50;

const clean = (v) => {
  if (v === null || v === undefined) return '';
  return String(v).trim();
};

const dash = (v) => clean(v) || '—';

const maskAadhaar = (v) => {
  const digits = clean(v).replace(/\D/g, '');
  if (!digits) return '—';
  if (digits.length <= 4) return digits;
  return `${'X'.repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
};

const maskPan = (v) => {
  const s = clean(v).toUpperCase();
  if (!s) return '—';
  if (s.length <= 4) return s;
  return `${'X'.repeat(s.length - 4)}${s.slice(-4)}`;
};

const maskAccount = (v) => {
  const digits = clean(v).replace(/\s+/g, '');
  if (!digits) return '—';
  if (digits.length <= 4) return digits;
  return `${'X'.repeat(digits.length - 4)}${digits.slice(-4)}`;
};

const formatDate = (value) => {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return dash(value);
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};

async function readSignatureBytes(stored) {
  const located = locateSignature(stored);
  if (!located) return null;
  try {
    if (isLocalStorage()) return await readObject(located.key);
    const handle = db.storage.raw(located.account);
    if (!handle) return null;
    const res = await handle.client.send(
      new GetObjectCommand({ Bucket: handle.bucket, Key: located.key }),
    );
    return Buffer.from(await res.Body.transformToByteArray());
  } catch (e) {
    console.warn('[hr-form pdf] signature read failed:', e?.message || e);
    return null;
  }
}

function heading(doc, text) {
  if (doc.y > 700) doc.addPage();
  doc.moveDown(0.6);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#1e3a8a').text(text.toUpperCase(), {
    characterSpacing: 0.6,
  });
  doc.moveDown(0.25);
  doc
    .strokeColor('#dbe3ef')
    .lineWidth(0.7)
    .moveTo(PAGE_MARGIN, doc.y)
    .lineTo(doc.page.width - PAGE_MARGIN, doc.y)
    .stroke();
  doc.moveDown(0.35);
  doc.fillColor('#111827');
}

function row(doc, label, value) {
  if (doc.y > 735) doc.addPage();
  const labelWidth = 150;
  const x = PAGE_MARGIN;
  const y = doc.y;
  doc.font('Helvetica').fontSize(9).fillColor('#6b7280').text(label, x, y, { width: labelWidth });
  doc.font('Helvetica').fontSize(9.5).fillColor('#111827').text(dash(value), x + labelWidth + 8, y, {
    width: doc.page.width - PAGE_MARGIN * 2 - labelWidth - 8,
  });
  doc.moveDown(0.15);
}

export async function buildHrFormPdf({ profile, policies, consent }) {
  const doc = new PDFDocument({ size: 'A4', margin: PAGE_MARGIN, bufferPages: true });

  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const name = clean(profile?.name) || 'Volunteer';
  const submittedAt = consent?.accepted_at || new Date().toISOString();

  // ---- Letterhead ----
  doc.font('Helvetica-Bold').fontSize(18).fillColor('#111827').text('Volunteer Onboarding Form', {
    align: 'center',
  });
  doc.moveDown(0.2);
  doc.font('Helvetica').fontSize(9).fillColor('#6b7280').text(
    `Signed submission · ${formatDate(submittedAt)}${consent?.id ? ` · Reference #${consent.id}` : ''}`,
    { align: 'center' },
  );
  doc.moveDown(1);

  doc
    .roundedRect(PAGE_MARGIN, doc.y, doc.page.width - PAGE_MARGIN * 2, 42, 6)
    .fillAndStroke('#f1f5fb', '#dbe3ef');
  const boxY = doc.y + 10;
  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor('#111827')
    .text(name, PAGE_MARGIN + 14, boxY, { width: 300, lineBreak: false });
  doc
    .font('Helvetica')
    .fontSize(9)
    .fillColor('#4b5563')
    .text(
      [clean(profile?.login_id), clean(profile?.email)].filter(Boolean).join(' · '),
      PAGE_MARGIN + 14,
      boxY + 16,
      { width: 300, lineBreak: false },
    );
  doc.moveDown(2.2);

  // ---- Personal ----
  heading(doc, 'Personal details');
  row(doc, 'Full name', profile?.name);
  row(doc, 'Email', profile?.email);
  row(doc, 'Phone', profile?.phone);
  row(doc, 'Alternate phone', profile?.alternate_phone);
  row(doc, 'Date of birth', profile?.dob);
  row(doc, 'Gender', profile?.gender);
  row(doc, 'Father / husband', profile?.father_husband_name);
  row(doc, 'Marital status', profile?.marital_status);
  row(doc, 'PAN (masked)', maskPan(profile?.pan_number));
  row(doc, 'Aadhaar (masked)', maskAadhaar(profile?.aadhar_number));

  // ---- Address ----
  heading(doc, 'Address');
  row(doc, 'Permanent address', profile?.address);
  row(doc, 'City', profile?.city);
  row(doc, 'State', profile?.state);
  row(doc, 'Pincode', profile?.pincode);
  const corr = profile?.correspondence || null;
  if (corr && (corr.address || corr.city)) {
    row(doc, 'Correspondence', [corr.address, corr.city, corr.state, corr.pincode].filter(Boolean).join(', '));
  }

  // ---- Education ----
  const education = Array.isArray(profile?.education) ? profile.education : [];
  if (education.length) {
    heading(doc, 'Education');
    education.forEach((e, i) => {
      row(
        doc,
        i === 0 ? 'Qualification' : `Qualification ${i + 1}`,
        [e.degree, e.institution, e.university, e.year_of_passing || e.to_year, e.percentage]
          .filter(Boolean)
          .join(' · '),
      );
    });
  }

  // ---- Experience ----
  const orgs = Array.isArray(profile?.previous_organizations) ? profile.previous_organizations : [];
  if (orgs.length) {
    heading(doc, 'Previous organisations');
    orgs.forEach((o, i) => {
      row(
        doc,
        i === 0 ? 'Organisation' : `Organisation ${i + 1}`,
        [o.organization_name, o.role, o.from_year && o.to_year ? `${o.from_year}–${o.to_year}` : o.from_year]
          .filter(Boolean)
          .join(' · '),
      );
    });
  }

  // ---- Family ----
  const family = Array.isArray(profile?.family_details) ? profile.family_details : [];
  if (family.length) {
    heading(doc, 'Family details');
    family.forEach((f, i) => {
      row(
        doc,
        `Member ${i + 1}`,
        [f.name, f.relationship, f.occupation, f.phone].filter(Boolean).join(' · '),
      );
    });
  }

  // ---- Bank (account masked) ----
  if (profile?.bank_name || profile?.account_number) {
    heading(doc, 'Bank details');
    row(doc, 'Bank', profile?.bank_name);
    row(doc, 'Account holder', profile?.account_holder_name);
    row(doc, 'IFSC', profile?.ifsc_code);
    row(doc, 'Account number (masked)', maskAccount(profile?.account_number));
  }

  // ---- Policies accepted ----
  const titles = policies.map((p) => clean(p.title)).filter(Boolean);
  if (titles.length || (consent?.policy_titles || []).length) {
    heading(doc, 'Terms & conditions accepted');
    const list = titles.length ? titles : consent.policy_titles;
    list.forEach((t) => {
      if (doc.y > 735) doc.addPage();
      doc.font('Helvetica').fontSize(9.5).fillColor('#111827').text(`•  ${t}`, PAGE_MARGIN, doc.y, {
        width: doc.page.width - PAGE_MARGIN * 2,
      });
      doc.moveDown(0.15);
    });
  }

  // ---- Declaration ----
  heading(doc, 'Declaration');
  doc
    .font('Helvetica')
    .fontSize(9.5)
    .fillColor('#111827')
    .text(
      `I, ${name}, hereby declare that I have read, understood and accepted all the terms and conditions ` +
        `and policies listed in this form. I confirm that the information and documents I have ` +
        `submitted are true, correct and complete to the best of my knowledge.`,
      PAGE_MARGIN,
      doc.y,
      { width: doc.page.width - PAGE_MARGIN * 2, align: 'justify', lineGap: 2 },
    );
  doc.moveDown(1.4);

  // ---- Signature ----
  if (doc.y > 640) doc.addPage();
  const sigY = doc.y;
  doc.font('Helvetica').fontSize(8.5).fillColor('#6b7280').text('Signature', PAGE_MARGIN, sigY);
  const sigBytes = await readSignatureBytes(profile?.signature_url);
  if (sigBytes) {
    try {
      doc.image(sigBytes, PAGE_MARGIN, sigY + 12, { fit: [220, 80] });
    } catch (e) {
      console.warn('[hr-form pdf] signature embed failed:', e?.message || e);
      doc.font('Helvetica').fontSize(9).fillColor('#111827').text('Signature image on file', PAGE_MARGIN, sigY + 20);
    }
  } else {
    doc.font('Helvetica').fontSize(9).fillColor('#4b5563').text('Signature image on file', PAGE_MARGIN, sigY + 20);
  }

  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor('#6b7280')
    .text(
      [
        `Signed on ${formatDate(profile?.signature_signed_at || consent?.accepted_at)}`,
        profile?.signature_source ? `Source: ${profile.signature_source}` : '',
        consent?.ip ? `IP: ${consent.ip}` : '',
      ]
        .filter(Boolean)
        .join('  ·  '),
      PAGE_MARGIN,
      sigY + 100,
      { width: doc.page.width - PAGE_MARGIN * 2 },
    );

  // ---- Footer ----
  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#9ca3af')
    .text(
      'This document was generated from the HR onboarding form. Sensitive identifiers are masked in this emailed copy.',
      PAGE_MARGIN,
      doc.page.height - 45,
      { width: doc.page.width - PAGE_MARGIN * 2, align: 'center' },
    );

  doc.end();
  return finished;
}
