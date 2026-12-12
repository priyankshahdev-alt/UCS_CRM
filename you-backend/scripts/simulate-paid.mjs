import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(ROOT, 'vendor', 'youpi-pg', 'package.json'));

if (fs.existsSync(path.join(ROOT, '.env')) && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(path.join(ROOT, '.env')); } catch {}
}

const base = String(process.env.YOUPI_SMOKE_BASE || `http://127.0.0.1:${process.env.YOUPI_PUBLIC_PORT || 6200}`).replace(/\/+$/, '');
const token = String(process.env.ADMIN_API_TOKEN || '');
const merchantId = String(process.env.YOUPI_MERCHANT_ID || '00000000-0000-0000-0000-000000000001');
const argument = String(process.argv[2] || process.env.PAYMENT_ID || '').trim();

if (!token) {
  console.error('ADMIN_API_TOKEN is required in you-backend/.env');
  process.exit(1);
}
if (!argument) {
  console.error('Usage: node scripts/simulate-paid.mjs <paymentId or application-ref>');
  process.exit(1);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let paymentId = argument;

if (!UUID_RE.test(argument)) {
  const connectionString = String(process.env.YOUPI_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!connectionString) {
    console.error('YOUPI_DATABASE_URL is required to resolve an application reference.');
    process.exit(1);
  }
  const pg = require('pg');
  const pool = new pg.Pool({ connectionString });
  try {
    const { rows } = await pool.query(
      `SELECT provider_payment_id
         FROM public.sevak_payments
        WHERE ref = $1 AND provider_payment_id IS NOT NULL
          AND status IN ('created', 'processing', 'verified')
        ORDER BY id DESC
        LIMIT 1`,
      [argument],
    );
    paymentId = rows[0]?.provider_payment_id || '';
  } finally {
    await pool.end().catch(() => {});
  }
  if (!paymentId) {
    console.error(`No open payment found for ref ${argument}. Open the payment page first.`);
    process.exit(1);
  }
}

const adminHeaders = {
  Authorization: `Bearer ${token}`,
  'X-Merchant-Id': merchantId,
  'Content-Type': 'application/json',
};

async function jsonFetch(url, options) {
  const res = await fetch(url, options);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { res, body };
}

console.log('[simulate] enabling developer test mode...');
const enabled = await jsonFetch(`${base}/api/v1/admin/dev/test-mode`, {
  method: 'POST',
  headers: adminHeaders,
  body: JSON.stringify({ enabled: true }),
});
if (!enabled.res.ok) {
  console.error('Could not enable test mode:', enabled.res.status, enabled.body);
  process.exit(1);
}

const state = await jsonFetch(`${base}/api/v1/checkout/${encodeURIComponent(paymentId)}/state`, {
  headers: { 'X-Merchant-Id': merchantId },
});
if (!state.res.ok) {
  console.error('Could not read checkout state:', state.res.status, state.body);
  process.exit(1);
}

const amount = String(state.body?.amount || '').trim();
if (!amount) {
  console.error('Checkout state has no amount');
  process.exit(1);
}

const utr = String(Math.floor(100000000000 + Math.random() * 900000000000));
const message = `Rs.${amount} credited to A/c XX1234 on 12-12-26 from UPI. UTR ${utr}`;
console.log(`[simulate] injecting bank SMS for ${amount} (UTR ${utr})...`);

const injected = await jsonFetch(`${base}/api/v1/admin/dev/test-mode/inject`, {
  method: 'POST',
  headers: adminHeaders,
  body: JSON.stringify({
    message,
    paymentSessionId: paymentId,
    source: 'SMS',
    sender: 'HDFCBK',
    suppressBan: true,
  }),
});

console.log('[simulate] result:', injected.res.status, injected.body);
if (!injected.res.ok) process.exit(1);

console.log('[simulate] done. The page should show "Payment received" within a few seconds.');
