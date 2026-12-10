import db from '../config/db.js';
import { parseJobLines, isAutoSite, AUTO_MAX_JOBS } from '../extractor/jobUrls.js';
import { text, WORKSPACE } from '../extractor/ingest.js';

/**
 * CRM-side capture runs.
 *
 * The operator queues searches here; the installed Chrome extension claims the
 * run, drives Map/Bing tabs, and posts per-job progress back. The capture still
 * happens in a real browser (the sites block server-side scraping), but nobody
 * has to leave the CRM to start or watch it.
 */

const STALE_AFTER_SECONDS = 180;
const ONLINE_WINDOW_SECONDS = 120;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function newRunId() {
  return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normaliseSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    scrollSteps: clampInt(source.scrollSteps, 40, 0, 60),
    settleMs: clampInt(source.settleMs, 2500, 500, 15000),
    gapMs: clampInt(source.gapMs, 8000, 4000, 60000),
    deepMaps: source.deepMaps !== false,
    activeTab: source.activeTab === true,
    targetPhones: clampInt(source.targetPhones, 0, 0, 10000),
    aiGenerate: source.aiGenerate === true,
    aiBatchSize: clampInt(source.aiBatchSize, 5, 1, 10),
    autoResume: source.autoResume !== false,
  };
}

function mapRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    raw: row.raw,
    site: row.site,
    region: row.region,
    settings: row.settings || {},
    requestedBy: row.requested_by,
    requestedByName: row.requested_by_name,
    deviceId: row.device_id,
    cancelRequested: Boolean(row.cancel_requested),
    totalJobs: row.total_jobs,
    doneJobs: row.done_jobs,
    rowsCaptured: row.rows_captured,
    phonesCaptured: row.phones_captured,
    message: row.message,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    claimedAt: row.claimed_at,
    heartbeatAt: row.heartbeat_at,
  };
}

function mapJob(row) {
  return {
    position: row.position,
    site: row.site,
    label: row.label,
    url: row.url,
    status: row.status,
    rows: row.rows,
    phones: row.phones,
    duplicates: row.duplicates,
    batchIds: row.batch_ids || [],
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

async function loadRun(runId) {
  const run = await db._pool.query('SELECT * FROM extractor_capture_runs WHERE id = $1', [runId]);
  if (!run.rows[0]) return null;
  const jobs = await db._pool.query(
    'SELECT * FROM extractor_capture_run_jobs WHERE run_id = $1 ORDER BY position ASC',
    [runId],
  );
  return { run: run.rows[0], jobs: jobs.rows.map(mapJob) };
}

async function touchDevice(deviceId, userId, userAgent) {
  if (!deviceId) return;
  await db._pool.query(
    `INSERT INTO extractor_extension_devices (device_id, user_id, user_agent, last_seen_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (device_id) DO UPDATE SET
       user_id = COALESCE(EXCLUDED.user_id, extractor_extension_devices.user_id),
       user_agent = COALESCE(EXCLUDED.user_agent, extractor_extension_devices.user_agent),
       last_seen_at = NOW()`,
    [deviceId, userId ? String(userId) : null, userAgent ? String(userAgent).slice(0, 300) : null],
  );
}

/** A claim whose heartbeat went quiet (Chrome closed/crashed) becomes runnable again. */
async function requeueStale(client) {
  await client.query(
    `UPDATE extractor_capture_runs
        SET status = 'queued', device_id = NULL, claimed_at = NULL, heartbeat_at = NULL,
            message = 'The extension stopped reporting; the run was queued again.'
      WHERE status IN ('claimed', 'running')
        AND COALESCE(heartbeat_at, claimed_at) < NOW() - ($1 || ' seconds')::interval`,
    [String(STALE_AFTER_SECONDS)],
  );
}

// ---------------------------------------------------------------------------
// Panel endpoints
// ---------------------------------------------------------------------------

export const createRun = async (req, res) => {
  const site = text(req.body?.site, 20) || 'google_maps';
  if (!isAutoSite(site)) {
    return res.status(400).json({ message: 'Pick a source: google_maps, bing_search or custom.' });
  }

  const raw = String(req.body?.raw ?? '').trim();
  if (!raw) return res.status(400).json({ message: 'Add at least one search (one per line).' });

  const region = text(req.body?.region, 500) || '';
  const settings = normaliseSettings(req.body?.settings);
  const parsed = parseJobLines(raw, site, region);

  if (parsed.jobs.length === 0) {
    return res.status(400).json({
      message: parsed.errors[0] || 'No usable searches were found in that list.',
      errors: parsed.errors,
    });
  }

  const id = newRunId();
  const client = await db._pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO extractor_capture_runs
         (id, workspace_id, requested_by, requested_by_name, status, raw, site, region,
          settings, total_jobs, message)
       VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7, $8::jsonb, $9, $10)`,
      [
        id,
        WORKSPACE,
        req.user?.id ? String(req.user.id) : null,
        text(req.user?.name || req.user?.email || req.user?.username, 120),
        raw.slice(0, 8000),
        site,
        region,
        JSON.stringify(settings),
        parsed.jobs.length,
        'Waiting for the extension to pick this up.',
      ],
    );

    const values = [];
    const placeholders = [];
    let i = 1;
    parsed.jobs.forEach((job, position) => {
      placeholders.push(`($${i++}, $${i++}, $${i++}, $${i++}, $${i++}, 'pending')`);
      values.push(id, position, job.site, job.label, job.url);
    });
    await client.query(
      `INSERT INTO extractor_capture_run_jobs (run_id, position, site, label, url, status)
       VALUES ${placeholders.join(', ')}`,
      values,
    );
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* dead connection */ }
    throw err;
  } finally {
    client.release();
  }

  const fresh = await loadRun(id);
  return res.status(201).json({
    run: mapRun(fresh.run),
    jobs: fresh.jobs,
    errors: parsed.errors,
  });
};

export const listRuns = async (req, res) => {
  const limit = clampInt(req.query.limit, 30, 1, 100);
  const runs = await db._pool.query(
    'SELECT * FROM extractor_capture_runs ORDER BY created_at DESC LIMIT $1',
    [limit],
  );
  const devices = await db._pool.query(
    `SELECT device_id, user_id, user_agent, last_seen_at,
            (last_seen_at > NOW() - ($1 || ' seconds')::interval) AS online
       FROM extractor_extension_devices
      ORDER BY last_seen_at DESC
      LIMIT 20`,
    [String(ONLINE_WINDOW_SECONDS)],
  );

  return res.json({
    runs: runs.rows.map(mapRun),
    devices: devices.rows.map((row) => ({
      deviceId: row.device_id,
      userId: row.user_id,
      userAgent: row.user_agent,
      lastSeenAt: row.last_seen_at,
      online: Boolean(row.online),
    })),
    online: devices.rows.some((row) => row.online),
    maxJobs: AUTO_MAX_JOBS,
  });
};

export const getRun = async (req, res) => {
  const found = await loadRun(req.params.id);
  if (!found) return res.status(404).json({ message: 'Run not found.' });
  return res.json({ run: mapRun(found.run), jobs: found.jobs });
};

export const cancelRun = async (req, res) => {
  const found = await loadRun(req.params.id);
  if (!found) return res.status(404).json({ message: 'Run not found.' });

  if (found.run.status === 'queued') {
    await db._pool.query(
      `UPDATE extractor_capture_runs
          SET status = 'stopped', cancel_requested = TRUE, finished_at = NOW(),
              message = 'Cancelled before the extension picked it up.'
        WHERE id = $1`,
      [req.params.id],
    );
  } else if (['claimed', 'running'].includes(found.run.status)) {
    await db._pool.query(
      `UPDATE extractor_capture_runs
          SET cancel_requested = TRUE, message = 'Stopping at the next checkpoint…'
        WHERE id = $1`,
      [req.params.id],
    );
  }

  const fresh = await loadRun(req.params.id);
  return res.json({ run: mapRun(fresh.run), jobs: fresh.jobs });
};

export const deleteRun = async (req, res) => {
  const removed = await db._pool.query(
    'DELETE FROM extractor_capture_runs WHERE id = $1 RETURNING id',
    [req.params.id],
  );
  if (!removed.rows[0]) return res.status(404).json({ message: 'Run not found.' });
  return res.json({ ok: true, id: removed.rows[0].id });
};

// ---------------------------------------------------------------------------
// Extension endpoints
// ---------------------------------------------------------------------------

/**
 * One call does three things: mark the device alive, hand back the run this
 * device is already executing, or claim the oldest queued run.
 */
export const pollRun = async (req, res) => {
  const deviceId = text(req.body?.deviceId, 120);
  if (!deviceId) return res.status(400).json({ message: 'deviceId is required.' });

  const busy = req.body?.busy === true;
  await touchDevice(deviceId, req.user?.id, req.body?.userAgent);

  const client = await db._pool.connect();
  let claimed = null;
  try {
    await client.query('BEGIN');
    await requeueStale(client);

    const active = await client.query(
      `SELECT * FROM extractor_capture_runs
        WHERE device_id = $1 AND status IN ('claimed', 'running')
        ORDER BY claimed_at ASC
        LIMIT 1`,
      [deviceId],
    );

    if (active.rows[0]) {
      claimed = active.rows[0];
    } else if (!busy) {
      const claim = await client.query(
        `WITH candidate AS (
           SELECT id FROM extractor_capture_runs
            WHERE status = 'queued'
            ORDER BY created_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1
         )
         UPDATE extractor_capture_runs r
            SET status = 'claimed',
                device_id = $1,
                claimed_at = NOW(),
                heartbeat_at = NOW(),
                started_at = COALESCE(r.started_at, NOW()),
                message = 'The extension picked this run up.'
           FROM candidate c
          WHERE r.id = c.id
          RETURNING r.*`,
        [deviceId],
      );
      claimed = claim.rows[0] || null;
    }

    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* dead connection */ }
    throw err;
  } finally {
    client.release();
  }

  if (!claimed) return res.json({ run: null, busy });

  const jobs = await db._pool.query(
    'SELECT * FROM extractor_capture_run_jobs WHERE run_id = $1 ORDER BY position ASC',
    [claimed.id],
  );

  return res.json({
    run: mapRun(claimed),
    jobs: jobs.rows.map(mapJob),
    cancel: Boolean(claimed.cancel_requested),
  });
};

/**
 * Hand a claim back to the queue (the extension could not start it). This is
 * different from finishing: the work still needs to happen, just elsewhere.
 */
export const releaseRun = async (req, res) => {
  const deviceId = text(req.body?.deviceId, 120);
  const updated = await db._pool.query(
    `UPDATE extractor_capture_runs
        SET status = 'queued', device_id = NULL, claimed_at = NULL, heartbeat_at = NULL,
            message = 'The extension released this run; waiting for a browser.'
      WHERE id = $1
        AND status IN ('claimed', 'running')
        AND ($2::text IS NULL OR device_id = $2)
      RETURNING id, status`,
    [req.params.id, deviceId || null],
  );
  if (!updated.rows[0]) {
    const found = await db._pool.query('SELECT status FROM extractor_capture_runs WHERE id = $1', [req.params.id]);
    if (!found.rows[0]) return res.status(404).json({ message: 'Run not found.' });
    return res.json({ ok: false, status: found.rows[0].status });
  }
  return res.json({ ok: true, status: 'queued' });
};

export const heartbeatRun = async (req, res) => {
  const deviceId = text(req.body?.deviceId, 120);
  const run = await db._pool.query(
    `UPDATE extractor_capture_runs
        SET heartbeat_at = NOW()
      WHERE id = $1 AND ($2::text IS NULL OR device_id = $2)
      RETURNING status, cancel_requested, device_id`,
    [req.params.id, deviceId || null],
  );
  if (!run.rows[0]) return res.status(404).json({ message: 'Run not found.' });

  return res.json({
    status: run.rows[0].status,
    cancel: Boolean(run.rows[0].cancel_requested),
    claimedByThisDevice: run.rows[0].device_id === deviceId,
  });
};

export const updateProgress = async (req, res) => {
  const runId = text(req.params.id, 80);
  const deviceId = text(req.body?.deviceId, 120);
  const found = await db._pool.query('SELECT * FROM extractor_capture_runs WHERE id = $1', [runId]);
  if (!found.rows[0]) return res.status(404).json({ message: 'Run not found.' });

  const run = found.rows[0];
  if (deviceId && run.device_id && run.device_id !== deviceId) {
    return res.status(409).json({ message: 'This run is claimed by another browser.', cancel: true });
  }
  if (!['claimed', 'running'].includes(run.status)) {
    return res.json({ cancel: true, status: run.status });
  }

  const rawJobs = Array.isArray(req.body?.jobs) ? req.body.jobs.slice(0, 80) : [];
  const jobs = rawJobs.map((job) => ({
    position: clampInt(job?.position, -1, 0, 79),
    status: ['pending', 'running', 'done', 'failed'].includes(job?.status) ? job.status : 'pending',
    rows: clampInt(job?.rows, 0, 0, 1_000_000),
    phones: clampInt(job?.phones, 0, 0, 1_000_000),
    duplicates: clampInt(job?.duplicates, 0, 0, 1_000_000),
    error: job?.error ? String(job.error).slice(0, 600) : null,
    batch_ids: Array.isArray(job?.batchIds)
      ? job.batchIds.filter((id) => typeof id === 'string' && id.length > 0).slice(0, 30)
      : [],
  }));

  const client = await db._pool.connect();
  try {
    await client.query('BEGIN');
    if (jobs.length) {
      await client.query(
        `UPDATE extractor_capture_run_jobs j
            SET status = v.status,
                rows = v.rows,
                phones = v.phones,
                duplicates = v.duplicates,
                batch_ids = v.batch_ids,
                error = v.error,
                started_at = COALESCE(j.started_at, CASE WHEN v.status = 'running' THEN NOW() END),
                finished_at = CASE WHEN v.status IN ('done', 'failed')
                                   THEN COALESCE(j.finished_at, NOW())
                                   ELSE j.finished_at END
           FROM jsonb_to_recordset($2::jsonb) AS v(
             position int, status text, rows int, phones int, duplicates int,
             error text, batch_ids text[]
           )
          WHERE j.run_id = $1 AND j.position = v.position`,
        [runId, JSON.stringify(jobs)],
      );
    }

    const totals = await client.query(
      `UPDATE extractor_capture_runs r
          SET status = CASE WHEN r.status = 'claimed' THEN 'running' ELSE r.status END,
              heartbeat_at = NOW(),
              done_jobs = (
                SELECT COUNT(*) FROM extractor_capture_run_jobs
                 WHERE run_id = r.id AND status IN ('done', 'failed')
              ),
              rows_captured = (
                SELECT COALESCE(SUM(rows), 0) FROM extractor_capture_run_jobs WHERE run_id = r.id
              ),
              phones_captured = (
                SELECT COALESCE(SUM(phones), 0) FROM extractor_capture_run_jobs WHERE run_id = r.id
              ),
              message = COALESCE($2, r.message)
        WHERE r.id = $1
        RETURNING status, cancel_requested`,
      [runId, text(req.body?.message, 500)],
    );

    await client.query('COMMIT');
    return res.json({
      cancel: Boolean(totals.rows[0]?.cancel_requested),
      status: totals.rows[0]?.status || run.status,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* dead connection */ }
    throw err;
  } finally {
    client.release();
  }
};

export const finishRun = async (req, res) => {
  const runId = text(req.params.id, 80);
  const requested = text(req.body?.status, 20);
  const status = ['done', 'stopped', 'failed'].includes(requested) ? requested : 'done';
  const message = text(req.body?.message, 500);
  const error = text(req.body?.error, 1000);

  const existing = await db._pool.query(
    'SELECT status FROM extractor_capture_runs WHERE id = $1',
    [runId],
  );
  if (!existing.rows[0]) return res.status(404).json({ message: 'Run not found.' });
  if (existing.rows[0].status === 'queued') {
    return res.status(409).json({ message: 'This run has not been claimed yet.' });
  }

  await db._pool.query(
    `UPDATE extractor_capture_run_jobs
        SET status = 'failed',
            error = COALESCE(error, 'Stopped before this page finished.'),
            finished_at = COALESCE(finished_at, NOW())
      WHERE run_id = $1 AND status = 'running'`,
    [runId],
  );

  const updated = await db._pool.query(
    `UPDATE extractor_capture_runs r
        SET status = $2,
            finished_at = NOW(),
            heartbeat_at = NOW(),
            message = COALESCE($3, r.message),
            error = $4,
            done_jobs = (
              SELECT COUNT(*) FROM extractor_capture_run_jobs
               WHERE run_id = r.id AND status IN ('done', 'failed')
            ),
            rows_captured = (
              SELECT COALESCE(SUM(rows), 0) FROM extractor_capture_run_jobs WHERE run_id = r.id
            ),
            phones_captured = (
              SELECT COALESCE(SUM(phones), 0) FROM extractor_capture_run_jobs WHERE run_id = r.id
            )
      WHERE r.id = $1
      RETURNING *`,
    [runId, status, message, error],
  );

  if (!updated.rows[0]) return res.status(404).json({ message: 'Run not found.' });
  return res.json({ run: mapRun(updated.rows[0]) });
};
