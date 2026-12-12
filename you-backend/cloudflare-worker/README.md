# YouPI proxy Worker (Render + workers.dev)

This Worker gives the Render-hosted `you-backend` a **workers.dev** URL and
keeps the free Render instance awake.

```
Sevak Pay app / browser
        |
        v
https://youpi-gateway.<account>.workers.dev   (this Worker)
        |
        v
https://youpi-gateway.onrender.com            (you-backend)
        |
        v
PostgreSQL `youpi` schema
```

## 1. Deploy `you-backend` to Render

Use `../render.yaml` (Render Blueprint) or create a Node web service:

- Root directory: `you-backend`
- Build: `npm run install:vendor`
- Start: `npm start`
- Health check: `/api/v1/health`
- Node version: 24

Environment:

```env
YOUPI_DATABASE_URL=postgresql://...   # existing Postgres, youpi schema
YOUPI_WEBHOOK_SECRET=<strong secret>
YOUPI_WEBHOOK_URL=https://api.beingsevak.org/api/sevak-library/payments/youpi/webhook
ADMIN_API_TOKEN=<strong token>
YOUPI_UPI_ID=8879035035@okbizaxis
YOUPI_PAYEE_NAME=Sevak Library
```

After the first deploy, note the Render URL (e.g.
`https://youpi-gateway.onrender.com`). Set `YOUPI_PUBLIC_BASE_URL` to the
Worker URL after step 2.

## 2. Deploy this Worker

Edit `wrangler.toml`:

```toml
[vars]
ORIGIN = "https://youpi-gateway.onrender.com"
```

Then:

```bash
cd you-backend/cloudflare-worker
npx wrangler login
npx wrangler deploy
```

Wrangler prints the URL:

```
https://youpi-gateway.<account>.workers.dev
```

## 3. Point everything at the Worker URL

- Render env `YOUPI_PUBLIC_BASE_URL` = `https://youpi-gateway.<account>.workers.dev`
- Restart the Render service.
- `apps/sevak-pay` → Settings → Gateway base URL = the same Worker URL.
- CRM backend can call the Render URL directly for server-to-server calls:
  `YOUPI_GATEWAY_URL=https://youpi-gateway.onrender.com` (or the Worker URL).
- `YOUPI_WEBHOOK_URL` must stay pointed at the CRM public webhook, **not** the
  Worker/Render URL.

## Keep-alive

`wrangler.toml` includes:

```toml
[triggers]
crons = ["*/5 * * * *"]
```

Every 5 minutes the Worker calls `{ORIGIN}/api/v1/health`, keeping the Render
free service warm. Render free web services sleep after 15 minutes.

**Render free plan limit:** ~750 instance-hours/month. One always-on service is
~744 hours, so one free service fits. If the UCS CRM backend is also on Render
free, two always-on services exceed the limit — upgrade one or host them
separately.

## Notes

- The Worker forwards all paths (`/api/v1/*`, `/admin`, `/checkout/*`,
  `/youpi.js`, assets) and supports WebSocket/SSE upgrades.
- If realtime WebSocket proxying is unavailable, the Sevak Pay app already
  falls back to 30-second polling.
- Do not put `ADMIN_API_TOKEN` or `YOUPI_WEBHOOK_SECRET` in `wrangler.toml`.
- The Worker itself is public; the gateway's admin token and merchant key still
  protect the admin/payment endpoints.
