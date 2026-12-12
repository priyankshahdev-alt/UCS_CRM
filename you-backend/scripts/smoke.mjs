import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

if (fs.existsSync(path.join(ROOT, '.env')) && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(path.join(ROOT, '.env')); } catch {}
}

const base = String(
  process.env.YOUPI_SMOKE_BASE ||
  `http://127.0.0.1:${process.env.YOUPI_PUBLIC_PORT || 6200}`
).replace(/\/+$/, '');
const merchantId = String(process.env.YOUPI_MERCHANT_ID || '00000000-0000-0000-0000-000000000001');
const merchantKey = String(process.env.YOUPI_WEBHOOK_SECRET || '');

if (!merchantKey) {
  console.error('YOUPI_WEBHOOK_SECRET is required to run the smoke test.');
  process.exit(1);
}

const headers = {
  'Content-Type': 'application/json',
  'X-Merchant-Id': merchantId,
  'X-Merchant-Key': merchantKey,
};

const orderId = `smoke-${Date.now()}`;
const body = {
  orderId,
  amount: '1.00',
  currency: 'INR',
  description: 'you-backend smoke test',
  returnUrl: 'https://sevak-library.vercel.app/#/renew/SMOKE',
  autoActivate: true,
  metadata: { smokeTest: true, libraryRef: 'SMOKE' },
};

console.log(`[smoke] creating ₹1.00 session at ${base} ...`);
const createRes = await fetch(`${base}/api/v1/payments`, {
  method: 'POST',
  headers,
  body: JSON.stringify(body),
});
const created = await createRes.json().catch(() => ({}));
if (!createRes.ok) {
  console.error(`[smoke] create failed (${createRes.status}):`, created);
  process.exit(1);
}
console.log('[smoke] created:', {
  paymentId: created.paymentId,
  orderId: created.orderId,
  amount: created.amount,
  status: created.status,
  checkoutUrl: created.checkoutUrl,
});

const paymentId = created.paymentId;
if (paymentId) {
  const cancelRes = await fetch(`${base}/api/v1/checkout/${encodeURIComponent(paymentId)}/cancel`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  const cancelled = await cancelRes.json().catch(() => ({}));
  console.log(`[smoke] cancel (${cancelRes.status}):`, cancelled);
}

console.log('[smoke] OK — gateway is serving PostgreSQL-backed sessions.');
