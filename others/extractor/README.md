# UCS Extractor (CRM module)

Business-lead capture, integrated into UCS CRM. The Chrome extension captures
publicly visible business listings, the CRM API normalises and stores them in
`ucs_crm`, and the Accounts panel exposes them under **Accounts → Extractor**
(directly below WhatsApp).

This is a native port of the standalone `UcsExtractor` project: capture, leads,
batches, CSV export and Gemini AI tagging. Discovery and the email finder are
not part of this build.

## Layout

```
extractor/
  extension/            vendored MV3 capture extension (TypeScript + esbuild)
    src/                content script, service worker, auto-run, side panel
    release/            built, loadable package (committed)
  tsconfig.base.json    compiler settings shared by the extension
```

Backend counterpart:

```
backend/src/extractor/                 phone engine, row hash, taxonomy, constants
backend/src/extractor/gemini.js         Gemini prompt/parse for lead tagging
backend/src/extractor/aiWorker.js       DB-backed tagging queue
backend/src/extractor/ingest.js         shared lead upsert (extension + OSM)
backend/src/extractor/jobUrls.js        server mirror of the auto-run parser
backend/src/bootstrap/ensureExtractorSchema.js
backend/src/controllers/extractorController.js
backend/src/controllers/extractorRunsController.js
backend/src/controllers/extractorDiscoverController.js
backend/src/routes/extractorRoutes.js
backend/src/migrations/196_extractor.sql
backend/src/migrations/197_extractor_ai.sql
backend/src/migrations/203_extractor_runs.sql
backend/scripts/extractor-import.mjs
```

## Database

All objects live in the existing `ucs_crm` database and are prefixed
`extractor_` so they cannot collide with CRM tables:

| Table | Purpose |
| --- | --- |
| `extractor_leads` | one row per business, keyed by `row_hash` (phone → website → name+address) |
| `extractor_capture_batches` | one row per capture run / auto-run batch |
| `extractor_capture_batch_items` | exact `(batch_id, row_hash)` membership |
| `extractor_ai_keywords` | the only vocabulary AI tags may use |
| `extractor_capture_runs` | searches queued from the CRM, claimed by the extension |
| `extractor_capture_run_jobs` | one row per search inside a run (status, rows, phones, batch ids) |
| `extractor_extension_devices` | installed extension copies; `last_seen_at` powers "connected" |
| `extractor_discover_cache` | cached geocodes / Overpass responses (24h) |

The schema mirrors the standalone extractor column-for-column (plus
`category_label`), so a later clone from Supabase needs no mapping.

Schema is created on every backend boot by `ensureExtractorSchema`. The SQL file
is the same DDL for reviewers or manual application.

## API

Mounted at `/api/accounts/extractor`, guarded with the `accounts` / `super_admin`
role.

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/captures/batch` | validate → normalise → reject non-mobile → upsert |
| POST | `/runs` | queue searches from the panel (max 30 jobs) |
| GET | `/runs`, `/runs/:id` | run list / one run with per-job progress |
| POST | `/runs/:id/cancel` | stop a queued or running run |
| POST | `/runs/poll` | extension: mark device alive, claim the oldest queued run |
| POST | `/runs/:id/progress` | extension: per-job rows/phones/errors (doubles as heartbeat) |
| POST | `/runs/:id/release` | extension: hand a claim back to the queue |
| POST | `/runs/:id/finish` | extension: run finished / stopped / failed |
| GET | `/discover` | free OpenStreetMap search (Overpass → Nominatim fallback) |
| POST | `/discover/save` | save selected OSM rows through the normal ingest |
| GET | `/leads` | filtered, paginated list |
| GET | `/leads/stats` | overview counters |
| PATCH | `/leads/:id` | lead status, owner, tags |
| GET | `/leads/export` | `format=whatsapp` or `format=full` CSV |
| GET | `/batches` | capture batches with counts |
| GET | `/ai/settings` | model, keyword list, queue counts |
| POST | `/ai/keywords`, `/ai/keywords/bulk` | add vocabulary (max 15) |
| DELETE | `/ai/keywords/:id` | remove a keyword |
| POST | `/ai/run` | `scope=pending\|failed\|all`, kicks the worker |
| DELETE | `/leads/:id`, `/batches/:batchId` | cleanup |
| GET | `/status` | table presence + counts (panel, extension test) |
| GET | `/extension.zip` | per-user package with the token injected |

Only **mobile** numbers are stored. Landlines, toll-free and unreadable numbers
are returned in `rejections` with a reason. `verification_status` is never
"verified" — `format_valid` means well-formed for its country.

## Capture runs (start from the CRM)

The extension still does the scraping (real Chrome tab, logged-in session), but
nobody has to open the side panel to start it:

1. Panel → **Extractor → Capture**: paste searches (one per line), a region and
   the settings, press **Start capture**.
2. A run row is stored with one job per resolved search URL.
3. The extension polls `/runs/poll` every 30s (chrome.alarms). It claims the
   oldest queued run, drives the same auto-run engine, and posts per-job
   progress. `/progress` also refreshes the heartbeat.
4. If Chrome is closed, the run stays `queued`. A claim whose heartbeat is older
   than 180s is re-queued automatically.
5. **Cancel** sets `cancel_requested`; the extension sees it on its next poll or
   progress call and stops at the next checkpoint. Already-captured pages stay
   saved.

`extractor_extension_devices.last_seen_at` powers the "extension connected"
banner; it is updated on every poll even when nothing is running.

## Free discovery (OpenStreetMap)

**Extractor → Discover (OSM)** searches public OSM data. No key, no billing:

- Nominatim turns the city into coordinates (cached 7 days, 1 request/second).
- Overpass returns POIs around it. Keyword → tag map covers restaurants, hotels,
  hospitals, clinics, dentists, schools, colleges, gyms, salons, temples,
  factories, NGOs, banquet halls, supermarkets, malls, car dealers/repair shops.
  Anything else falls back to a name search.
- If Overpass mirrors are at capacity (frequent), the search degrades to
  Nominatim's special-phrase search (max 50 rows) and the panel says so.
- Saving goes through `ingestCaptureBatch`, so dedupe, mobile-only and AI
  tagging behave exactly like a capture. Attribution: "© OpenStreetMap
  contributors".

`OVERPASS_URL` (comma separated) can point at a self-hosted instance. Expect low
phone coverage (roughly 10–30% of OSM POIs carry a number), so this is a top-up
next to the extension, not a replacement.

## AI tagging

Leads start with `ai_status = 'pending'`. A DB-backed worker claims 12 at a
time, asks Gemini for tags/score/reason, and writes the verdict back. Rows left
in `running` by a crash are reset on boot, so nothing is lost. A slow model call
never blocks a capture.

```bash
# backend/.env
GEMINI_API_KEY=...
GEMINI_MODEL=gemini-3.1-flash-lite   # optional override
```

Without a key the queue simply stays pending and **Accounts → Extractor → AI &
Settings** says so — it never invents tags. The model may only return keywords
from `extractor_ai_keywords`, so the AI filter always matches real tags. Remove
the key and tagging stops; rows keep whatever verdict they already had.

The panel exposes: keyword add/bulk-add/remove (cap 15), pending/tagged/failed
counts, **Tag pending**, **Retry failed** and **Re-tag all**. Leads can be
filtered by AI keyword, minimum score and AI status, and both export shapes
carry the tags and score.

## Bulk WhatsApp source (global used/unused)

`Accounts > WhatsApp Bulk > Extractor Leads` is a third recipient source next to
Sheet Upload and Station / Donor.

- One row per phone, oldest capture first
- `Extractor total / Used / Available` counts at the top
- Filters: search, category, min AI score, city
- **Kitne bhejne hain** (send limit) + Select top N (default 500)
- Used rows are disabled; **Only unused** is on by default
- Manual **Mark used / Mark unused** for numbers sent outside the CRM
- On send, the campaign carries `extractorLeadId` + `ngoId`; a successful send
  upserts the phone into `extractor_lead_outreach`
- Failed sends are not marked used and can be retried
- Campaign create also skips already-used numbers server-side and reports
  `skippedUsed`

The rule is **global**: once a number has received a bulk message (any NGO), it
is used everywhere. Usage is keyed by phone, not lead id.

### Backfilling old sends

```bash
node backend/scripts/extractor-backfill-outreach.mjs           # dry run
node backend/scripts/extractor-backfill-outreach.mjs --apply   # write
```

Sources: `whatsapp_bulk_recipients` (any status except `failed`) plus
`campaigns.recipients` entries with `status = 'sent'`. Failed-only numbers are
deliberately left unused. The script snapshots the table first and is idempotent.

Endpoints (WhatsApp guard):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/whatsapp/bulk/extractor-leads` | candidates + counts + categories |
| POST | `/api/whatsapp/bulk/extractor-leads/mark` | manual used/unused |

## Extension

Build:

```bash
cd extractor/extension
npm install
npm run build        # writes release/
npm run typecheck    # optional
```

Load locally: `chrome://extensions` → Developer mode → **Load unpacked** →
`others/extractor/extension/release`.

The worker polls the CRM (`chrome.alarms`, every 30s) so the panel can queue
runs. Upgrading from 1.4 requires a fresh install/reload: the new `alarms`
permission is only picked up when Chrome reloads the unpacked extension.

For a per-user package (API base + token pre-filled), download it from
**Accounts → Extractor → Extension Setup**. The zip's `config.js` is injected
and prepended to the built service worker with `importScripts`; source-folder
loads fall back to `http://localhost:5000` and the side panel's token field.

## Importing existing Supabase data

```bash
# backend/.env
SOURCE_DATABASE_URL=postgres://...supabase...:6543/postgres
DATABASE_URL=postgres://...ucs_crm...

# dry run (default) — counts and quality checks only
node backend/scripts/extractor-import.mjs

# write, after snapshotting the target tables
node backend/scripts/extractor-import.mjs --apply
```

Guarantees:

- the source session is `READ ONLY`; Postgres rejects any write or DDL there;
- nothing in the target is deleted or truncated;
- `--apply` creates `extractor_*_backup_<stamp>` snapshots first;
- source and target pointing at the same database aborts the run;
- timestamps are copied as-is, never set to `now()`;
- re-runs are idempotent (`row_hash` / batch keys) and do not overwrite
  `lead_status`, `owner_name` or `tags`.
