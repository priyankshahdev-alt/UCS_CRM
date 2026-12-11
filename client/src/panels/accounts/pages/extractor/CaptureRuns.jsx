import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiDelete, apiGet, apiPost } from "../../api/auth";

/**
 * Capture runs: queue searches from the CRM and let the installed extension
 * execute them in Chrome. The panel never opens Maps itself, it only shows
 * progress and the leads the run produced.
 */

const SITES = [
  { id: "google_maps", label: "Google Maps" },
  { id: "bing_search", label: "Bing search" },
  { id: "custom", label: "Custom URL" },
];

const STATUS_STYLE = {
  queued: { bg: "#f3f4f6", fg: "#374151", label: "Queued" },
  claimed: { bg: "#e0f2fe", fg: "#075985", label: "Claimed" },
  running: { bg: "#eef2ff", fg: "#3730a3", label: "Running" },
  done: { bg: "#dcfce7", fg: "#166534", label: "Done" },
  stopped: { bg: "#fef3c7", fg: "#92400e", label: "Stopped" },
  failed: { bg: "#fee2e2", fg: "#991b1b", label: "Failed" },
};

const JOB_STATUS_STYLE = {
  pending: { fg: "#6b7280", label: "Waiting" },
  running: { fg: "#3730a3", label: "Reading" },
  done: { fg: "#166534", label: "Saved" },
  failed: { fg: "#b91c1c", label: "Failed" },
};

function fmtDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}, ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtAgo(value) {
  if (!value) return "never";
  const diff = Date.now() - new Date(value).getTime();
  if (!Number.isFinite(diff) || diff < 0) return "just now";
  const seconds = Math.round(diff / 1000);
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return `${hours}h ago`;
}

function StatusPill({ status }) {
  const style = STATUS_STYLE[status] || STATUS_STYLE.queued;
  return (
    <span
      style={{
        background: style.bg,
        color: style.fg,
        borderRadius: 999,
        padding: "2px 9px",
        fontSize: 11,
        fontWeight: 700,
        whiteSpace: "nowrap",
      }}
    >
      {style.label}
    </span>
  );
}

function ProgressBar({ run }) {
  const total = Math.max(0, Number(run.totalJobs) || 0);
  const done = Math.min(total, Number(run.doneJobs) || 0);
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  return (
    <div style={{ marginTop: 6 }}>
      <div style={{ height: 6, background: "#e5e7eb", borderRadius: 999, overflow: "hidden" }}>
        <div
          style={{
            width: `${pct}%`,
            height: "100%",
            background: run.status === "failed" ? "#ef4444" : "#4f46e5",
            transition: "width .3s ease",
          }}
        />
      </div>
      <div style={{ fontSize: 11, color: "var(--ink-soft)", marginTop: 4 }}>
        {done} of {total} searches ({pct}%)
      </div>
    </div>
  );
}

export default function CaptureRuns({ onViewLeads }) {
  const [runs, setRuns] = useState([]);
  const [devices, setDevices] = useState([]);
  const [online, setOnline] = useState(false);
  const [maxJobs, setMaxJobs] = useState(30);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [expanded, setExpanded] = useState({});
  const [jobsByRun, setJobsByRun] = useState({});
  const timer = useRef(null);

  const [site, setSite] = useState("google_maps");
  const [raw, setRaw] = useState("");
  const [region, setRegion] = useState("");
  const [scrollSteps, setScrollSteps] = useState(40);
  const [gapSeconds, setGapSeconds] = useState(8);
  const [deepMaps, setDeepMaps] = useState(true);
  const [activeTab, setActiveTab] = useState(false);
  const [targetPhones, setTargetPhones] = useState(0);

  const activeRun = useMemo(
    () => runs.find((run) => run.status === "claimed" || run.status === "running") || null,
    [runs],
  );
  const queued = useMemo(() => runs.filter((run) => run.status === "queued").length, [runs]);

  const load = useCallback(async () => {
    try {
      const data = await apiGet("/accounts/extractor/runs?limit=25");
      setRuns(Array.isArray(data?.runs) ? data.runs : []);
      setDevices(Array.isArray(data?.devices) ? data.devices : []);
      setOnline(Boolean(data?.online));
      if (data?.maxJobs) setMaxJobs(data.maxJobs);
    } catch (e) {
      setError(e?.message || "Could not load capture runs.");
    }
  }, []);

  useEffect(() => {
    setLoading(true);
    load().finally(() => setLoading(false));
  }, [load]);

  // Poll faster while a run is moving, slowly otherwise.
  useEffect(() => {
    if (timer.current) clearInterval(timer.current);
    const delay = activeRun || queued > 0 ? 3000 : 20000;
    timer.current = setInterval(() => { void load(); }, delay);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [activeRun, queued, load]);

  const toggleExpand = async (runId) => {
    const next = !expanded[runId];
    setExpanded((prev) => ({ ...prev, [runId]: next }));
    if (next && !jobsByRun[runId]) {
      try {
        const data = await apiGet(`/accounts/extractor/runs/${runId}`);
        setJobsByRun((prev) => ({ ...prev, [runId]: data?.jobs || [] }));
      } catch {
        // The next poll will still show the summary counts.
      }
    }
  };

  // Keep the expanded run's job list fresh while it is running.
  useEffect(() => {
    if (!activeRun || !expanded[activeRun.id]) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const data = await apiGet(`/accounts/extractor/runs/${activeRun.id}`);
        if (!cancelled) setJobsByRun((prev) => ({ ...prev, [activeRun.id]: data?.jobs || [] }));
      } catch {
        // ignore
      }
    };
    void tick();
    const id = setInterval(tick, 4000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [activeRun, expanded]);

  const start = async () => {
    setError("");
    setNotice("");
    if (!raw.trim()) {
      setError("Add at least one search, one per line.");
      return;
    }
    setStarting(true);
    try {
      const data = await apiPost("/accounts/extractor/runs", {
        site,
        raw,
        region,
        settings: {
          scrollSteps: Number(scrollSteps) || 40,
          gapMs: Math.max(4000, (Number(gapSeconds) || 8) * 1000),
          deepMaps,
          activeTab,
          targetPhones: Number(targetPhones) || 0,
        },
      });
      const count = data?.run?.totalJobs ?? 0;
      setNotice(
        `Queued ${count} search${count === 1 ? "" : "es"}. ${
          online
            ? "The extension will start within 30 seconds."
            : "Open Chrome with the extension installed so it can start."
        }`,
      );
      if (Array.isArray(data?.errors) && data.errors.length) {
        setError(data.errors.join(" "));
      }
      setRaw("");
      await load();
    } catch (e) {
      setError(e?.message || "Could not queue this run.");
    } finally {
      setStarting(false);
    }
  };

  const cancel = async (run) => {
    if (!window.confirm(`Cancel run "${run.id}"? Pages already captured stay in the lead list.`)) return;
    try {
      await apiPost(`/accounts/extractor/runs/${run.id}/cancel`, {});
      setNotice("Cancellation requested.");
      await load();
    } catch (e) {
      setError(e?.message || "Could not cancel this run.");
    }
  };

  const remove = async (run) => {
    if (!window.confirm("Remove this run from the list? Captured leads are kept.")) return;
    try {
      await apiDelete(`/accounts/extractor/runs/${run.id}`);
      await load();
    } catch (e) {
      setError(e?.message || "Could not remove this run.");
    }
  };

  const viewLeads = async (run) => {
    let jobs = jobsByRun[run.id];
    if (!jobs) {
      try {
        const data = await apiGet(`/accounts/extractor/runs/${run.id}`);
        jobs = data?.jobs || [];
        setJobsByRun((prev) => ({ ...prev, [run.id]: jobs }));
      } catch {
        setError("Could not load this run's searches.");
        return;
      }
    }
    const batchIds = jobs.flatMap((job) => job.batchIds || []).filter(Boolean);
    if (!batchIds.length) {
      setError("No saved batches were reported for this run yet.");
      return;
    }
    onViewLeads?.(batchIds);
  };

  return (
    <div style={{ marginTop: 8 }}>
      <div
        style={{
          display: "flex",
          gap: 8,
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          border: "1px solid #e5e7eb",
          borderRadius: 10,
          padding: "10px 14px",
          background: online ? "#ecfdf5" : "#fef3c7",
        }}
      >
        <div style={{ fontSize: 13 }}>
          {online ? (
            <>
              <b>Extension connected.</b> Queued searches start automatically, even if you close
              this tab.
            </>
          ) : devices.length > 0 ? (
            <>
              <b>Extension not responding.</b> Open Chrome (it was last seen{" "}
              {fmtAgo(devices[0]?.lastSeenAt)}). The run stays queued until then.
            </>
          ) : (
            <>
              <b>No extension installed yet.</b> Install it once from the Extension Setup tab.
            </>
          )}
        </div>
        <button className="btn btn-outline" onClick={() => { void load(); }} disabled={loading}>
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {error && (
        <div style={{ color: "#991b1b", background: "#fee2e2", border: "1px solid #fecaca", borderRadius: 8, padding: 10, marginTop: 10, fontSize: 13 }}>
          {error}
        </div>
      )}
      {notice && !error && (
        <div style={{ color: "#065f46", background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: 8, padding: 10, marginTop: 10, fontSize: 13 }}>
          {notice}
        </div>
      )}

      <div style={{ border: "1px solid #e5e7eb", borderRadius: 10, padding: 16, marginTop: 12 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>New capture</h3>
        <p style={{ fontSize: 12.5, color: "var(--ink-soft)", marginTop: 4 }}>
          One search per line. Add <code>| City</code> on a line to override the city for that
          search. Up to {maxJobs} searches per run.
        </p>

        <div style={{ display: "grid", gap: 10, marginTop: 10 }}>
          <textarea
            value={raw}
            onChange={(e) => setRaw(e.target.value)}
            rows={5}
            placeholder={
              site === "custom"
                ? "https://www.justdial.com/Mumbai/Restaurants\nhttps://example.com/search?q={q}&city={region}"
                : "restaurants\ndentists\ngyms | Pune"
            }
            style={{ width: "100%", padding: 10, fontFamily: "inherit", fontSize: 13, borderRadius: 8, border: "1px solid #d1d5db" }}
          />

          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, minWidth: 150 }}>
              Source
              <select
                value={site}
                onChange={(e) => setSite(e.target.value)}
                style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
              >
                {SITES.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
            </label>

            <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, flex: 1, minWidth: 220 }}>
              City / region {site === "custom" ? "(fills {region} in the URL)" : "(one or more, comma separated)"}
              <input
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="Mumbai, Pune"
                style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
              />
            </label>

            <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, width: 110 }}>
              Scroll steps
              <input
                type="number"
                min={0}
                max={60}
                value={scrollSteps}
                onChange={(e) => setScrollSteps(e.target.value)}
                style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
              />
            </label>

            <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, width: 110 }}>
              Gap (seconds)
              <input
                type="number"
                min={4}
                max={60}
                value={gapSeconds}
                onChange={(e) => setGapSeconds(e.target.value)}
                style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
              />
            </label>

            <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, width: 130 }}>
              Stop at phones (0 = all)
              <input
                type="number"
                min={0}
                max={10000}
                value={targetPhones}
                onChange={(e) => setTargetPhones(e.target.value)}
                style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
              />
            </label>
          </div>

          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 13 }}>
            <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={deepMaps} onChange={(e) => setDeepMaps(e.target.checked)} />
              Open each Maps result to read its phone (slower, essential)
            </label>
            <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={activeTab} onChange={(e) => setActiveTab(e.target.checked)} />
              Focus each tab while it works (more reliable, stops you using Chrome)
            </label>
          </div>

          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-primary" onClick={start} disabled={starting || !raw.trim()}>
              {starting ? "Queuing…" : "Start capture"}
            </button>
            <span style={{ fontSize: 12, color: "var(--ink-soft)", alignSelf: "center" }}>
              Only mobile numbers are stored; landlines come back as rejections.
            </span>
          </div>
        </div>
      </div>

      <h3 style={{ marginTop: 20, fontSize: 15 }}>Recent runs</h3>
      {runs.length === 0 ? (
        <p style={{ fontSize: 13, color: "var(--ink-soft)" }}>No runs yet. Start one above.</p>
      ) : (
        <div style={{ display: "grid", gap: 10, marginTop: 8 }}>
          {runs.map((run) => {
            const jobs = jobsByRun[run.id] || [];
            const isOpen = Boolean(expanded[run.id]);
            return (
              <div key={run.id} style={{ border: "1px solid #e5e7eb", borderRadius: 10, padding: 14 }}>
                <div style={{ display: "flex", gap: 10, justifyContent: "space-between", flexWrap: "wrap" }}>
                  <div style={{ minWidth: 220, flex: 1 }}>
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <StatusPill status={run.status} />
                      <b style={{ fontSize: 13 }}>
                        {run.site === "google_maps" ? "Google Maps" : run.site === "bing_search" ? "Bing" : "Custom URL"}
                        {run.region ? ` · ${run.region}` : ""}
                      </b>
                      <span style={{ fontSize: 11.5, color: "var(--ink-soft)" }}>
                        {fmtDate(run.createdAt)}
                        {run.requestedByName ? ` · ${run.requestedByName}` : ""}
                      </span>
                    </div>
                    {run.message && (
                      <div style={{ fontSize: 12, color: "var(--ink-soft)", marginTop: 4 }}>{run.message}</div>
                    )}
                    <ProgressBar run={run} />
                    <div style={{ fontSize: 12, marginTop: 6 }}>
                      <b>{run.rowsCaptured}</b> rows · <b>{run.phonesCaptured}</b> phones
                      {run.cancelRequested && run.status !== "stopped" && (
                        <span style={{ color: "#b45309" }}> · stopping…</span>
                      )}
                    </div>
                  </div>

                  <div style={{ display: "flex", gap: 6, alignItems: "flex-start", flexWrap: "wrap" }}>
                    <button className="btn btn-outline" onClick={() => toggleExpand(run.id)}>
                      {isOpen ? "Hide searches" : "Searches"}
                    </button>
                    <button
                      className="btn btn-outline"
                      onClick={() => viewLeads(run)}
                      disabled={run.rowsCaptured === 0}
                      title={run.rowsCaptured === 0 ? "No saved rows yet" : "Open the leads this run saved"}
                    >
                      View leads
                    </button>
                    {(run.status === "queued" || run.status === "claimed" || run.status === "running") && (
                      <button className="btn btn-outline" style={{ color: "#b45309" }} onClick={() => cancel(run)}>
                        Cancel
                      </button>
                    )}
                    {(run.status === "done" || run.status === "stopped" || run.status === "failed") && (
                      <button className="btn btn-outline" style={{ color: "#dc2626" }} onClick={() => remove(run)}>
                        Delete
                      </button>
                    )}
                  </div>
                </div>

                {isOpen && (
                  <div style={{ marginTop: 10, borderTop: "1px solid #f3f4f6", paddingTop: 8 }}>
                    {jobs.length === 0 ? (
                      <div style={{ fontSize: 12, color: "var(--ink-soft)" }}>Loading searches…</div>
                    ) : (
                      <div style={{ display: "grid", gap: 6 }}>
                        {jobs.map((job) => {
                          const style = JOB_STATUS_STYLE[job.status] || JOB_STATUS_STYLE.pending;
                          return (
                            <div
                              key={job.position}
                              style={{
                                display: "flex",
                                gap: 10,
                                alignItems: "baseline",
                                justifyContent: "space-between",
                                fontSize: 12.5,
                                borderBottom: "1px solid #f9fafb",
                                paddingBottom: 4,
                              }}
                            >
                              <span>
                                <b style={{ color: style.fg }}>{style.label}</b> · {job.label}
                                {job.error && (
                                  <span style={{ color: "#b91c1c" }}> — {job.error}</span>
                                )}
                              </span>
                              <span style={{ color: "var(--ink-soft)", whiteSpace: "nowrap" }}>
                                {job.rows} rows · {job.phones} phones
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
