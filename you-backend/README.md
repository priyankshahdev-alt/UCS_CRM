# you-backend

Separate **YouPI payment gateway backend for Sevak Library**.

- **PostgreSQL only** — SQLite is intentionally disabled.
- All gateway tables live in the dedicated **`youpi` schema**, so the CRM's
  `public` tables are never touched.
- Runs the vendored YouPI payment API, merchant admin and hosted checkout
  portal behind one public proxy port.
- The `apps/sevak-pay` Android observer pairs with this backend and forwards
  the library bank account's credit SMS, which lets YouPI match the exact
  payable amount and confirm a renewal automatically.

## Requirements

- Node.js **24.x**
- PostgreSQL 14+ (the UCS_CRM database is fine)
- DB role with `CREATE SCHEMA` (the gateway creates `youpi` on first boot)

## Setup

```bash
cd you-backend
cp .env.example .env
# fill in YOUPI_DATABASE_URL, ADMIN_API_TOKEN, YOUPI_WEBHOOK_SECRET
npm run install:vendor
npm start
```

First boot:

1. Connects to PostgreSQL.
2. Creates the `youpi` schema and all gateway tables.
3. Seeds the default merchant.
4. Points the merchant at **Sevak Library**, your VPA and the CRM webhook.
5. Starts the payment API, merchant admin and checkout portal.
6. Starts the public proxy.

## Public routes

With `YOUPI_PUBLIC_BASE_URL=https://pay.beingsevak.org`:

| Route | Service |
|---|---|
| `/api/v1/*` | Payment API |
| `/api/v1/observers/*`, `/api/v1/pollers/*` | Observer pairing + SMS ingest |
| `/checkout/*`, `/youpi.js` | Hosted checkout fallback |
| `/admin` | Merchant admin (pairing QR, receiving account, payments) |
| `/api/admin/*` | Admin tickets/API |

The Library public checkout page uses the payment API directly; the hosted
checkout is only a fallback.

## Merchant config

Set in `.env`:

```env
YOUPI_BUSINESS_NAME=Sevak Library
YOUPI_UPI_ID=8879035035@okbizaxis
YOUPI_PAYEE_NAME=Sevak Library
YOUPI_WEBHOOK_URL=https://api.beingsevak.org/api/sevak-library/payments/youpi/webhook
YOUPI_WEBHOOK_SECRET=<strong secret>
```

Boot is idempotent: the merchant, webhook and active receiving VPA are updated
on every start. Change them in `.env`, not in the database.

## Pair the SMS observer

1. Install the `apps/sevak-pay` APK on the library phone (SIM that receives the
   `8879035035@okbizaxis` credit SMS).
2. Open `https://pay.beingsevak.org/admin` and enter `ADMIN_API_TOKEN`.
3. Go to **Services → Android SMS Companion App** and copy the enrollment
   secret / pairing QR.
4. In `Sevak Library Pay`: **Settings → Gateway base URL** =
   `https://pay.beingsevak.org`, then **Pair device**.
5. Enable the observer and grant SMS + notification permissions.
6. Set battery usage to **Unrestricted** (Xiaomi/Oppo/Samsung especially).

### APK download link

The vendored admin links to `youpi-sms-gateway.apk`. After building the
rebranded observer app, copy the release APK to:

```
vendor/youpi-pg/apps/merchant-admin/public/youpi-sms-gateway.apk
vendor/youpi-pg/apps/payment-api/public/youpi-sms-gateway.apk
```

The original Konkani APK is intentionally not copied.


## Library webhook

The library backend exposes:

```
POST /api/sevak-library/payments/youpi/webhook
```

It verifies `X-Gateway-Signature` with `YOUPI_WEBHOOK_SECRET`, matches the
payment row by amount/order, then renews the membership exactly once.

## Security

- Keep `ADMIN_API_TOKEN`, `YOUPI_WEBHOOK_SECRET` and the DB URL out of git.
- The internal services bind to `127.0.0.1`; only the public proxy is exposed.
- Put Nginx/Cloudflare in front of `YOUPI_PUBLIC_PORT` with TLS.
- Back up the Postgres database (the `youpi` schema is part of it).

## Render + Cloudflare workers.dev

Yes, the gateway can run on a Render Node web service and sit behind a
Cloudflare Worker:

1. Deploy this folder to Render using `render.yaml` (build:
   `npm run install:vendor`, start: `npm start`, health: `/api/v1/health`).
2. Deploy `cloudflare-worker/` to Cloudflare Workers. Set its `ORIGIN` to the
   Render URL.
3. Set Render `YOUPI_PUBLIC_BASE_URL` to the Worker URL and restart.
4. Point `apps/sevak-pay` at the Worker URL.

The Worker's Cron Trigger pings `/api/v1/health` every 5 minutes so the free
Render instance stays warm. See `cloudflare-worker/README.md` for the exact
env, limits, and keep-alive caveats.

> Render free plan: ~750 instance-hours/month. A single always-on service fits;
> two free services (CRM + YouPI) will exceed it.

## Windows dashboard / auto-start (server machine)

The CRM dashboard (`others/status`) manages services through
`others/status/service-defs.mjs`. `youpi` is registered there, so:

- **Start All** starts the gateway after the CRM backend on the same machine.
- The card has its own Start/Stop buttons and an in-memory live log
  (log host port `9105`).
- If the process exits, `log-host.mjs` restarts it after 15 seconds so a cold
  boot (Postgres not ready yet) recovers on its own.

Server-side setup:

```powershell
cd you-backend
npm run install:vendor      # node_modules is gitignored
# create .env (see .env.example) with the local DB + webhook secret
```

`others/status/dashboard-server.mjs` is **gitignored** and lives only on the
server. It must include `youpi` in `/details` (port 6200). Copy the updated
file from the repo checkout on the server or apply the same two edits.

The Tailscale card reads `tailscale funnel status` first and falls back to
`serve status`, so it shows the `:8443` URL used by this deployment.
