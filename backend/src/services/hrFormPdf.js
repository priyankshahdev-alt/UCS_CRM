import fs from 'fs';
import path from 'path';
import express from 'express';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import db from '../config/db.js';
import { locatePhoto, locateSignature } from './signatureMediaLink.js';
import { isLocalStorage, readObject } from './localMedia.js';
import { getBrowser } from './receiptPdf.js';
import { referenceNumber } from './hrFormReference.js';

// Renders the SAME seven-page volunteer pack that HR prints from the panel
// ("Print All Forms"): Welcome letter + Volunteer Joining Form + Templates 2-6.
//
// Mechanism: the CRM client has a standalone /hr-form-print route. The backend
// serves client/dist on an internal port (exactly like the receipt PDF), opens
// that route in headless Chrome with the worker data injected on the window
// object, waits for window.__hrFormReady, and prints the page to A4 PDF.
//
// The data is injected with evaluateOnNewDocument rather than a URL payload so
// the photo/signature can be inlined as data URLs without hitting HTTP header
// limits.

const PRINT_SERVER_PORT = Number(process.env.HR_FORM_PRINT_PORT || 5056);

let printServerPromise = null;

async function clientPrintBaseUrl() {
  if (process.env.CRM_CLIENT_URL) {
    return String(process.env.CRM_CLIENT_URL).replace(/\/+$/, '');
  }
  if (!printServerPromise) {
    printServerPromise = (async () => {
      const candidates = [
        path.resolve(process.cwd(), 'client', 'dist'),
        path.resolve(process.cwd(), '..', 'client', 'dist'),
      ];
      const dist = candidates.find((dir) => fs.existsSync(path.join(dir, 'index.html')));
      if (!dist) {
        throw new Error('CRM client build not found. Build client/dist or set CRM_CLIENT_URL.');
      }
      const app = express();
      app.use(express.static(dist));
      app.use((_req, res) => res.sendFile(path.join(dist, 'index.html')));
      await new Promise((resolve, reject) => {
        const server = app.listen(PRINT_SERVER_PORT, '127.0.0.1', () => resolve(null));
        server.on('error', (error) => {
          if (error?.code === 'EADDRINUSE') resolve(null);
          else reject(error);
        });
      });
      return `http://127.0.0.1:${PRINT_SERVER_PORT}`;
    })().catch((error) => {
      // A failed first attempt must not poison every later render.
      printServerPromise = null;
      throw error;
    });
  }
  return printServerPromise;
}

async function imageDataUrl(stored, locate) {
  const located = locate(stored);
  if (!located) return '';
  try {
    let buffer;
    if (isLocalStorage()) {
      buffer = await readObject(located.key);
    } else {
      const handle = db.storage.raw(located.account);
      if (!handle) return '';
      const response = await handle.client.send(
        new GetObjectCommand({ Bucket: handle.bucket, Key: located.key }),
      );
      buffer = Buffer.from(await response.Body.transformToByteArray());
    }
    if (!buffer?.length) return '';
    const ext = String(located.key.split('.').pop() || '').toLowerCase();
    const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return `data:${mime};base64,${buffer.toString('base64')}`;
  } catch (error) {
    console.warn('[hr-form pdf] image embed failed:', error?.message || error);
    return '';
  }
}

function withDefaults(value) {
  return value === null || value === undefined ? '' : value;
}

async function buildPrintData(profile, consent) {
  let ngo = null;
  if (profile?.ngo_id) {
    const { data } = await db
      .from('ngos')
      .select('name, code')
      .eq('id', profile.ngo_id)
      .maybeSingle();
    ngo = data || null;
  }

  const [photo, signature] = await Promise.all([
    imageDataUrl(profile?.photo_url, locatePhoto),
    imageDataUrl(profile?.signature_url, locateSignature),
  ]);

  const reference = referenceNumber(consent);
  const acceptedDate = String(consent?.accepted_at || new Date().toISOString()).slice(0, 10);

  return {
    reference,
    personal: {
      fullName: withDefaults(profile?.name),
      email: withDefaults(profile?.email),
      phone: withDefaults(profile?.phone),
      altPhone: withDefaults(profile?.alternate_phone),
      fatherHusband: withDefaults(profile?.father_husband_name),
      gender: withDefaults(profile?.gender),
      dob: withDefaults(profile?.dob).slice(0, 10),
      maritalStatus: withDefaults(profile?.marital_status),
      address: withDefaults(profile?.address),
      city: withDefaults(profile?.city),
      state: withDefaults(profile?.state),
      pincode: withDefaults(profile?.pincode),
      panNumber: withDefaults(profile?.pan_number),
      aadhaarNumber: withDefaults(profile?.aadhar_number),
      permanentAddress: withDefaults(profile?.permanent_address),
      corrAddress: withDefaults(profile?.correspondence?.address),
      corrCity: withDefaults(profile?.correspondence?.city),
      corrState: withDefaults(profile?.correspondence?.state),
      corrPincode: withDefaults(profile?.correspondence?.pincode),
    },
    education: (Array.isArray(profile?.education) ? profile.education : []).map((e) => ({
      degree: withDefaults(e.degree),
      institution: withDefaults(e.institution),
      university: withDefaults(e.university),
      year: (e.year_of_passing || e.year)?.toString() || '',
      percentage: e.percentage?.toString() || '',
    })),
    organizations: (Array.isArray(profile?.previous_organizations)
      ? profile.previous_organizations
      : []
    ).map((o) => ({
      name: o.organization_name || o.name || '',
      role: o.role || o.designation || '',
      fromYear: o.from_year?.toString() || '',
      toYear: o.to_year?.toString() || '',
    })),
    family: (Array.isArray(profile?.family) ? profile.family : []).map((f) => ({
      name: f.name || '',
      relationship: f.relationship || '',
      occupation: f.occupation || '',
      phone: f.phone || '',
      dob: f.dob ? String(f.dob).slice(0, 10) : '',
    })),
    references: (Array.isArray(profile?.references) ? profile.references : []).map((r) => ({
      name: r.name || '',
      designation: r.designation || '',
      organization: r.organization || '',
      phone: r.phone || '',
    })),
    bank: {
      bankName: withDefaults(profile?.bank_name),
      accountHolder: withDefaults(profile?.account_holder_name),
      ifsc: withDefaults(profile?.ifsc_code),
      accountNo: withDefaults(profile?.account_number),
    },
    declarationDate: withDefaults(profile?.declaration_date).slice(0, 10) || acceptedDate,
    place: withDefaults(profile?.declaration_place) || 'Mumbai',
    photo_url: photo,
    signature_url: signature,
    signature_signed_at: profile?.signature_signed_at || null,
    signature_source: profile?.signature_source || null,
    ngoName: ngo?.name || 'Organization',
    ngoCode: ngo?.code || '',
  };
}

/**
 * Build the seven-page PDF for one submission.
 * @param {{ profile: Record<string, unknown>, consent: Record<string, unknown> }} args
 * @returns {Promise<Buffer>}
 */
export async function buildHrFormPdf({ profile, consent }) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    const data = await buildPrintData(profile, consent);
    const clientUrl = await clientPrintBaseUrl();

    await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 2 });
    await page.evaluateOnNewDocument((payload) => {
      window.__HR_FORM_DATA__ = payload;
    }, data);

    const response = await page.goto(`${clientUrl}/hr-form-print`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    if (!response || !response.ok()) {
      throw new Error(`HR form print page answered ${response ? response.status() : 'no response'}`);
    }

    await page.waitForFunction('window.__hrFormReady === true', { timeout: 45000 });

    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
    });

    return pdf;
  } finally {
    await page.close().catch(() => undefined);
  }
}
