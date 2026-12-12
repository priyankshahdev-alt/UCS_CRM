import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import PDFDocument from 'pdfkit';

// Server-side receipt PDF for a donor who asked in WhatsApp. The browser templates in
// client/src/panels/accounts/components are the reference; this reproduces their fields
// and statutory text with the same logo/stamp assets, so the AI can send a document
// without a browser.

const ASSETS = process.env.RECEIPT_ASSETS_DIR
  ? path.resolve(process.env.RECEIPT_ASSETS_DIR)
  : path.resolve(process.cwd(), '..', 'client', 'public', 'receipt-assets');

const NGO = {
  bsct: {
    name: 'Being Sevak Charitable Trust',
    logo: 'beingsevaklogo.jpeg',
    stamp: 'beingsevakstamp.png',
    color: '#0082ad',
    lines: [
      'Charity Commissioner (Reg.) No: E-31948',
      'Income Tax Exempted Under 80G No: AACTB6422FF20214',
      'CSR Registration No: CSR00015528  |  Trust PAN: AACTB6422F',
      "401, 4th Floor, 'A' Wing, New Delite Apartment, Chandavarkar Lane,",
      'Borivali (West), Mumbai - 400092.',
    ],
    note:
      'Your donation to Being Sevak Charitable Trust is eligible for 50% tax rebate under Section 80G of the Income Tax Act, 1961.',
  },
  mann: {
    name: 'Mann Care Foundation',
    logo: 'MAANCareLogo.jpeg',
    stamp: 'stamp.png',
    color: '#d10087',
    lines: [
      'CSR Registration No: CSR00115793',
      'Unique Registration No: AAUCM9048BE20261',
      'CIN: U88900MH2026NPL471199  |  TAN: MUMM75033A',
      'Trust PAN: AAUCM9048B',
    ],
    note: 'Your donation is eligible for exemption under Section 80G of the Income Tax Act, 1961.',
  },
  aflf: {
    name: 'Ashray for Life Foundation',
    logo: 'ahsraylogo.png',
    stamp: 'ashraystamp.PNG',
    color: '#4A6FA5',
    lines: [
      'Charity Commissioner (Reg.) No: E-37237',
      '80G Registration No: AAJTA4535BF2022101',
      'CSR Registration No: CSR00069515  |  PAN: AAJTA4535B',
      'Unit 218, 2nd Floor, Auris Galleria, New Link Road, Malad (West), Mumbai - 400064.',
    ],
    note: 'Your donation to Ashray for Life Foundation is eligible for exemption under Section 80G.',
  },
  other: {
    name: 'UCS CRM',
    logo: null,
    stamp: null,
    color: '#334155',
    lines: [],
    note: 'Keep this acknowledgement for your tax records.',
  },
};

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
  'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

function belowThousand(value) {
  let n = value;
  let result = '';
  if (n >= 100) {
    result += `${ONES[Math.floor(n / 100)]} Hundred `;
    n %= 100;
  }
  if (n >= 20) {
    result += `${TENS[Math.floor(n / 10)]} `;
    n %= 10;
  }
  if (n > 0) result += `${ONES[n]} `;
  return result.trim();
}

export function amountInWords(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return 'Zero Rupees and No. Paise Only';
  const rupees = Math.floor(value);
  const paise = Math.round((value - rupees) * 100);
  let words = '';
  const crore = Math.floor(rupees / 10000000);
  const lakh = Math.floor((rupees % 10000000) / 100000);
  const thousand = Math.floor((rupees % 100000) / 1000);
  const rest = rupees % 1000;
  if (crore) words += `${belowThousand(crore)} Crore `;
  if (lakh) words += `${belowThousand(lakh)} Lakh `;
  if (thousand) words += `${belowThousand(thousand)} Thousand `;
  if (rest) words += belowThousand(rest);
  words += ' Rupees';
  words += paise ? ` and ${belowThousand(paise)} Paise Only` : ' and No. Paise Only';
  return words.trim();
}

export function formatAmount(amount) {
  const value = Number(amount) || 0;
  return value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDate(value) {
  const text = String(value || '').slice(0, 10);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return text || 'NA';
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function asset(name) {
  if (!name) return null;
  const file = path.join(ASSETS, name);
  try {
    return fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

function ngoFor(projectId) {
  const key = String(projectId || '').toLowerCase();
  if (key.includes('bsct') || key.includes('sevak')) return NGO.bsct;
  if (key.includes('mann')) return NGO.mann;
  if (key.includes('aflf') || key.includes('ashray')) return NGO.aflf;
  return NGO.other;
}

/**
 * Build the receipt as a PDF buffer. This uses the real Accounts page template in a
 * headless browser (so the WhatsApp PDF matches the downloaded one), and falls back to
 * the pdfkit layout when Chrome or the client page is unavailable.
 * @param {Record<string, unknown>} receipt A `receipts` row (or the fields used below).
 */
export async function buildReceiptPdf(receipt) {
  let lastError = null;
  // One retry covers a client dev-server hiccup (a rebuild, a slow first compile).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await buildReceiptPdfViaBrowser(receipt);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  // Sending a visibly different layout is worse than asking the donor to retry, so the
  // pdfkit fallback is opt-in only.
  if (process.env.RECEIPT_PDF_ALLOW_FALLBACK === 'true') {
    console.error('[receiptPdf] template render failed, using fallback:', lastError?.message || lastError);
    return buildReceiptPdfKit(receipt);
  }
  throw lastError || new Error('Receipt template render failed');
}

function templateFor(projectId) {
  const key = String(projectId || '').toLowerCase();
  if (key.includes('bsct') || key.includes('sevak')) return 'beingsevak';
  if (key.includes('mann')) return 'manncar';
  if (key.includes('aflf') || key.includes('ashray')) return 'ashray';
  return 'beingsevak';
}

function donorFor(receipt) {
  return {
    'Receipt No.': receipt.receipt_no || '',
    'Receipt Date': receipt.receipt_date || '',
    'Donor Name': receipt.donor_name || '',
    'Address 1': receipt.address || '',
    'Address 2': receipt.address_2 || '',
    'PAN No.': receipt.pan_number || '',
    'Email ID': receipt.email || '',
    Amount: receipt.amount || 0,
    'Mode of Payment (MOP)': receipt.mode || '',
    'Payment ID No.': receipt.payment_id || '',
    'Donor Bank Name': receipt.bank_name || receipt.bank_payer_name || '',
    'Account Of': receipt.account_of || 'Corpus',
    City: receipt.city || '',
    State: receipt.state || '',
    Pincode: receipt.pin_code || '',
  };
}

function findChromeExecutable() {
  const configured = process.env.PUPPETEER_EXECUTABLE_PATH;
  if (configured && fs.existsSync(configured)) return configured;

  const cacheRoot = path.join(os.homedir(), '.cache', 'puppeteer', 'chrome');
  try {
    if (fs.existsSync(cacheRoot)) {
      for (const entry of fs.readdirSync(cacheRoot)) {
        const candidates = [
          path.join(cacheRoot, entry, 'chrome-win64', 'chrome.exe'),
          path.join(cacheRoot, entry, 'chrome-win32', 'chrome.exe'),
          path.join(cacheRoot, entry, 'chrome-linux64', 'chrome'),
          path.join(cacheRoot, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
        ];
        const found = candidates.find((candidate) => fs.existsSync(candidate));
        if (found) return found;
      }
    }
  } catch {
    // fall through to common install paths
  }

  const common = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return common.find((candidate) => fs.existsSync(candidate)) || null;
}

let browserPromise = null;

export async function getBrowser() {
  if (browserPromise) {
    const existing = await browserPromise.catch(() => null);
    if (existing?.isConnected?.()) return existing;
    // A crashed/closed Chrome must not poison every later receipt: drop it and relaunch.
    browserPromise = null;
    await existing?.close?.().catch(() => undefined);
  }
  const executablePath = findChromeExecutable();
  if (!executablePath) throw new Error('No Chrome/Chromium executable found');
  const puppeteer = (await import('puppeteer-core')).default;
  const launched = puppeteer.launch({
    executablePath,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });
  browserPromise = launched;
  launched
    .then((browser) => {
      browser.on('disconnected', () => {
        if (browserPromise === launched) browserPromise = null;
      });
    })
    .catch(() => {
      if (browserPromise === launched) browserPromise = null;
    });
  return launched;
}

let printServerPromise = null;

/**
 * Serve the built client on a tiny internal port so the receipt print page never
 * depends on the dev server being up (a rebuild during a receipt request used to fall
 * back to the wrong layout). The built app is `client/dist`, kept current by the normal
 * client build.
 */
async function receiptPrintBaseUrl() {
  if (process.env.CRM_CLIENT_URL) return String(process.env.CRM_CLIENT_URL).replace(/\/+$/, '');
  if (!printServerPromise) {
    printServerPromise = (async () => {
      const dist = path.resolve(process.cwd(), '..', 'client', 'dist');
      const indexFile = path.join(dist, 'index.html');
      if (!fs.existsSync(indexFile)) return null;
      const app = express();
      app.use(express.static(dist));
      app.use((_req, res) => res.sendFile(indexFile));
      const port = Number(process.env.RECEIPT_PRINT_PORT || 5055);
      await new Promise((resolve, reject) => {
        const server = app.listen(port, '127.0.0.1', () => resolve(null));
        server.on('error', (error) => {
          // Already running (another backend instance): use it as-is.
          if (error?.code === 'EADDRINUSE') resolve(null);
          else reject(error);
        });
      });
      return `http://127.0.0.1:${port}`;
    })().catch(() => null);
  }
  return (await printServerPromise) || 'http://127.0.0.1:5173';
}

export async function buildReceiptPdfViaBrowser(receipt, options = {}) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    const clientUrl = options.clientUrl || (await receiptPrintBaseUrl());
    const payload = Buffer.from(
      JSON.stringify({
        template: templateFor(receipt.project_id),
        project: receipt.project_id || '',
        donor: donorFor(receipt),
      }),
    ).toString('base64url');

    await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 2 });
    const response = await page.goto(`${clientUrl}/receipt-print?data=${payload}`, {
      waitUntil: 'domcontentloaded',
      timeout: 45000,
    });
    if (!response || !response.ok()) {
      throw new Error(`Receipt print page answered ${response ? response.status() : 'no response'}`);
    }
    await page.addStyleTag({ content: 'html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }' });
    await page.waitForFunction('window.__receiptReady === true', { timeout: 30000 });

    // Fit the whole receipt sheet on ONE A4 page: measure it and scale to the smaller
    // of the width/height ratios, then print page 1 only (content already fits).
    const box = await page.evaluate(() => {
      const el = document.querySelector('[data-receipt-sheet]') || document.body;
      const rect = el.getBoundingClientRect();
      return { width: Math.ceil(rect.width), height: Math.ceil(rect.height) };
    });
    const A4_WIDTH_PX = 794;
    const A4_HEIGHT_PX = 1122;
    const fit = Math.min(
      1,
      (A4_WIDTH_PX - 6) / Math.max(box.width, 1),
      (A4_HEIGHT_PX - 6) / Math.max(box.height, 1),
    );
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      scale: Math.max(0.2, fit * 0.99),
      pageRanges: '1',
      margin: { top: '0mm', right: '0mm', bottom: '0mm', left: '0mm' },
    });
    return Buffer.from(pdf);
  } finally {
    await page.close().catch(() => undefined);
  }
}

export function buildReceiptPdfKit(receipt) {
  const org = ngoFor(receipt.project_id);
  const doc = new PDFDocument({ size: 'A4', margin: 42 });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  const finished = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const width = doc.page.width - 84;
  const left = 42;
  let y = 42;

  const logo = asset(org.logo);
  if (logo) {
    try {
      doc.image(logo, left, y, { fit: [95, 62] });
    } catch {
      // A corrupt asset must not stop the receipt.
    }
  }

  const headerX = logo ? left + 108 : left;
  doc.fillColor(org.color).font('Helvetica-Bold').fontSize(16).text(org.name, headerX, y, { width: width - 108 });
  y = doc.y + 2;
  doc.fillColor('#444444').font('Helvetica').fontSize(8.2);
  for (const line of org.lines) {
    doc.text(line, headerX, y, { width: width - 108 });
    y = doc.y + 1;
  }
  y = Math.max(y, 118);

  doc.moveTo(left, y).lineTo(left + width, y).lineWidth(1).strokeColor(org.color).stroke();
  y += 14;

  doc.fillColor('#111111').font('Helvetica-Bold').fontSize(15).text('80G CERTIFICATE OF DONATION', left, y, {
    width,
    align: 'center',
  });
  y = doc.y + 14;

  doc.fontSize(10).font('Helvetica');
  const receiptNo = receipt.receipt_no || 'NA';
  const receiptDate = formatDate(receipt.receipt_date || receipt.created_at);
  doc.font('Helvetica-Bold').text(`Receipt No.: ${receiptNo}`, left, y, { width: width / 2 });
  doc.font('Helvetica-Bold').text(`Date: ${receiptDate}`, left + width / 2, y, { width: width / 2, align: 'right' });
  y = doc.y + 12;

  doc.font('Helvetica').fontSize(10.5).fillColor('#111111');
  doc.text(`Received with thanks from: ${receipt.donor_name || 'Donor'}`, left, y, { width });
  y = doc.y + 3;
  const address = [receipt.address, receipt.address_2].filter(Boolean).join(', ');
  if (address) {
    doc.text(`Address: ${address}`, left, y, { width });
    y = doc.y + 3;
  }
  const identity = [
    receipt.donor_mobile ? `Mobile: ${receipt.donor_mobile}` : null,
    receipt.pan_number ? `PAN: ${receipt.pan_number}` : null,
    receipt.email ? `Email: ${receipt.email}` : null,
  ].filter(Boolean);
  if (identity.length) {
    doc.text(identity.join('   |   '), left, y, { width });
    y = doc.y + 3;
  }
  y += 8;

  const rows = [
    ['Amount (INR)', `Rs. ${formatAmount(receipt.amount)}`],
    ['Mode of Payment', receipt.mode || 'NA'],
    ['Purpose', receipt.purpose || 'General Donation'],
    ['Payment / Reference No.', receipt.payment_id || 'NA'],
    ['Account Of', receipt.account_of || receipt.bank_payer_name || 'NA'],
  ];
  if (receipt.station) rows.push(['Station', receipt.station]);
  if (receipt.agent_name) rows.push(['Collected By', receipt.agent_name]);

  const rowHeight = 22;
  const labelWidth = 190;
  doc.lineWidth(0.8).strokeColor('#b9c2cc');
  for (const [label, value] of rows) {
    doc.rect(left, y, width, rowHeight).stroke();
    doc.moveTo(left + labelWidth, y).lineTo(left + labelWidth, y + rowHeight).stroke();
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor('#333333').text(label, left + 8, y + 6, {
      width: labelWidth - 16,
    });
    doc.font('Helvetica').fontSize(9.5).fillColor('#111111').text(String(value), left + labelWidth + 8, y + 6, {
      width: width - labelWidth - 16,
    });
    y += rowHeight;
  }

  y += 14;
  doc.font('Helvetica-Oblique').fontSize(9.5).fillColor('#333333').text(
    `Amount in words: ${amountInWords(receipt.amount)}`,
    left,
    y,
    { width },
  );
  y = doc.y + 10;

  doc.font('Helvetica').fontSize(9).fillColor('#444444').text(org.note, left, y, { width });
  y = doc.y + 18;

  const stamp = asset(org.stamp);
  if (stamp) {
    try {
      doc.image(stamp, left + width - 130, y, { fit: [100, 60] });
    } catch {
      // ignore a broken stamp
    }
  }
  doc.font('Helvetica').fontSize(9).fillColor('#333333').text('Authorised Signatory', left + width - 150, y + 70, {
    width: 140,
    align: 'center',
  });
  doc.fontSize(8).fillColor('#555555').text(org.name, left + width - 170, y + 84, { width: 180, align: 'center' });

  doc
    .fontSize(8)
    .fillColor('#777777')
    .text('Donation payment is subject to realisation.', left, doc.page.height - 60, { width, align: 'center' });

  doc.end();
  return finished;
}

export function receiptFileName(receipt) {
  const safeName = String(receipt.donor_name || 'Donor').replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'Donor';
  const no = String(receipt.receipt_no || 'receipt').replace(/[^a-zA-Z0-9_-]/g, '');
  return `Receipt_${safeName.replace(/\s+/g, '_')}_${no}.pdf`;
}
