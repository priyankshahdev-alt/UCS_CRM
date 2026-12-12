import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProxy } from './proxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor', 'youpi-pg');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(file);
      return;
    } catch (err) {
      console.warn(`[you-backend] could not load ${file}: ${err.message}`);
    }
  }
  // Fallback for older runtimes: tiny KEY=value parser.
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function required(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is required. See .env.example.`);
  return value;
}

function numberEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

loadEnvFile(path.join(ROOT, '.env'));

// NOTE: YOUPI_CLIENT_API_BASE is left untouched here. The vendored pairing-QR
// route and the admin/checkout portals all derive their API prefix from it:
// empty means "served at the domain root" (this deployment). Setting it to "/"
// makes the portals build protocol-relative URLs like "//api/..." which the
// browser resolves against a host literally named "api".

const databaseUrl = String(process.env.YOUPI_DATABASE_URL || process.env.DATABASE_URL || '').trim();
if (!/^postgres(ql)?:\/\//i.test(databaseUrl)) {
  throw new Error(
    'you-backend requires PostgreSQL. Set YOUPI_DATABASE_URL (or DATABASE_URL) to a postgres:// connection string. SQLite is intentionally disabled.',
  );
}

const schema = 'youpi';
if (String(process.env.YOUPI_DB_SCHEMA || 'youpi').trim() !== 'youpi') {
  console.warn('[you-backend] YOUPI_DB_SCHEMA is fixed to "youpi" by the bundled schema; ignoring the override.');
}
const publicPort = numberEnv('PORT', numberEnv('YOUPI_PUBLIC_PORT', 6200));
const paymentPort = numberEnv('PAYMENT_API_PORT', 6100);
const checkoutPort = numberEnv('CHECKOUT_PORTAL_PORT', 7000);
const adminPort = numberEnv('MERCHANT_ADMIN_PORT', 6001);
const bindHost = String(process.env.YOUPI_BIND_HOST || '127.0.0.1').trim();
const publicHost = String(process.env.YOUPI_PUBLIC_HOST || '0.0.0.0').trim();
const publicBase = String(
  process.env.YOUPI_PUBLIC_BASE_URL ||
  process.env.RENDER_EXTERNAL_URL ||
  `http://localhost:${publicPort}`,
).replace(/\/+$/, '');
const webhookUrl = required('YOUPI_WEBHOOK_URL');
const webhookSecret = required('YOUPI_WEBHOOK_SECRET');
const adminToken = required('ADMIN_API_TOKEN');
const upiId = String(process.env.YOUPI_UPI_ID || '8879035035@okbizaxis').trim();
const payeeName = String(process.env.YOUPI_PAYEE_NAME || 'Sevak Library').trim();
const businessName = String(process.env.YOUPI_BUSINESS_NAME || 'Sevak Library').trim();
const merchantId = String(process.env.YOUPI_MERCHANT_ID || '00000000-0000-0000-0000-000000000001').trim();

// The vendored apps read these from process.env. Set them before importing.
process.env.DATABASE_URL = databaseUrl;
process.env.YOUPI_DB_SCHEMA = schema;
process.env.PAYMENT_API_PORT = String(paymentPort);
process.env.CHECKOUT_PORTAL_PORT = String(checkoutPort);
process.env.MERCHANT_ADMIN_PORT = String(adminPort);
process.env.YOUPI_BIND_HOST = bindHost;
process.env.BASE_CHECKOUT_URL = publicBase;
process.env.YOUPI_CLIENT_API_BASE = String(process.env.YOUPI_CLIENT_API_BASE ?? '');
process.env.YOUPI_ENABLED = 'true';
process.env.YOUPI_ALLOW_PRIVATE_WEBHOOKS = 'true';
process.env.YOUPI_SEED_DEMO_CUSTOMER = process.env.YOUPI_SEED_DEMO_CUSTOMER || 'false';
// The admin panel and the checkout page read these directly.
process.env.ADMIN_API_TOKEN = adminToken;
if (!process.env.CHECKOUT_FRAME_ANCESTORS) {
  process.env.CHECKOUT_FRAME_ANCESTORS =
    process.env.YOUPI_FRAME_ANCESTORS ||
    'https://sevak-library.vercel.app,https://api.beingsevak.org';
}

const vendorImport = (relative) => import(pathToFileURL(path.join(VENDOR, relative)).href);

const dbModule = await vendorImport('packages/db/src/index.js');
const {
  getDatabase,
  ensureDatabaseInitialized,
  runMigrations,
  MerchantRepository,
  ReceivingAccountRepository,
} = dbModule;

const db = getDatabase();
ensureDatabaseInitialized(db);
const { defaultMerchant } = runMigrations(db);

const merchantRepo = new MerchantRepository(db);
const accountRepo = new ReceivingAccountRepository(db);

let merchant = merchantRepo.findById(merchantId) || defaultMerchant;
merchant = merchantRepo.update(merchant.id, {
  businessName,
  contactEmail: String(process.env.YOUPI_CONTACT_EMAIL || 'library.sevak@gmail.com'),
  contactPhone: String(process.env.YOUPI_CONTACT_PHONE || ''),
  webhookUrl,
  webhookSecret,
  branding: {
    appName: businessName,
    primaryColor: String(process.env.YOUPI_BRAND_COLOR || '#0B6B3A'),
    logoUrl: null,
  },
});

const account = accountRepo.upsertActiveForMerchant(merchant.id, upiId, payeeName);
console.log(`[you-backend] merchant  ${merchant.businessName} (${merchant.id})`);
console.log(`[you-backend] database  postgres schema "${schema}"`);
console.log(`[you-backend] vpa       ${account?.upiId || upiId} (${account?.payeeName || payeeName})`);
console.log(`[you-backend] webhook   ${merchant.webhookUrl}`);

const [{ startServer }, { startAdminServer }, { startCheckoutServer }] = await Promise.all([
  vendorImport('apps/payment-api/src/index.js'),
  vendorImport('apps/merchant-admin/src/index.js'),
  vendorImport('apps/checkout-portal/src/index.js'),
]);

const payment = await startServer(paymentPort);
const admin = await startAdminServer(adminPort);
const checkout = await startCheckoutServer(checkoutPort);

const paymentProxy = createProxy({ target: '127.0.0.1', port: paymentPort });
const checkoutProxy = createProxy({ target: '127.0.0.1', port: checkoutPort });
const adminProxy = createProxy({ target: '127.0.0.1', port: adminPort });

function isAdminPath(pathname) {
  return (
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname.startsWith('/api/admin') ||
    pathname === '/api/services' ||
    pathname.startsWith('/api/services/') ||
    pathname === '/api/logs/stream' ||
    pathname === '/youpi-sms-gateway.apk' ||
    pathname.startsWith('/api/v1/admin/sms-gateway') ||
    pathname.startsWith('/fonts/')
  );
}

function isCheckoutPath(pathname) {
  return (
    pathname === '/youpi.js' ||
    pathname === '/sdk/youpi.js' ||
    pathname === '/sdk/youpi-checkout.js' ||
    pathname.startsWith('/checkout') ||
    pathname.startsWith('/css/') ||
    pathname.startsWith('/icons/') ||
    pathname.startsWith('/js/')
  );
}

const publicServer = http.createServer((req, res) => {
  const pathname = String(req.url || '/').split('?')[0];

  if (pathname === '/') {
    res.writeHead(302, { Location: '/admin' });
    res.end();
    return;
  }

  if (isAdminPath(pathname)) {
    adminProxy(req, res, () => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    return;
  }

  if (isCheckoutPath(pathname)) {
    checkoutProxy(req, res, () => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    return;
  }

  // Payment API: /api/v1/*, /health, /api/v1/health, observer endpoints.
  paymentProxy(req, res, () => {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });
});

await new Promise((resolve, reject) => {
  publicServer.once('error', reject);
  publicServer.listen(publicPort, publicHost, resolve);
});

console.log(`[you-backend] payment api  http://127.0.0.1:${paymentPort}`);
console.log(`[you-backend] admin        http://127.0.0.1:${adminPort}/admin`);
console.log(`[you-backend] checkout     http://127.0.0.1:${checkoutPort}`);
console.log(`[you-backend] public       http://${publicHost}:${publicPort}  (admin: /admin)`);
console.log('[you-backend] ready');

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[you-backend] ${signal} received, shutting down...`);
  try {
    await new Promise((resolve) => publicServer.close(resolve));
  } catch {}
  await Promise.allSettled([
    payment?.close?.(),
    admin?.close?.(),
    checkout?.close?.(),
  ]);
  try {
    db.close?.();
  } catch {}
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
