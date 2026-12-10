import { useMemo, useState } from "react";
import { apiGet, apiPost } from "../../api/auth";

/**
 * Free business discovery from OpenStreetMap (Overpass API).
 *
 * No key and no billing, but OSM phone coverage is patchy — the summary is
 * deliberately blunt about how many rows carry a mobile number. Saving uses the
 * same ingest pipeline as the extension, so mobile-only and dedupe rules match.
 */

const QUICK = [
  "restaurant",
  "hotel",
  "hospital",
  "school",
  "college",
  "gym",
  "salon",
  "temple",
  "factory",
  "ngo",
  "banquet",
  "supermarket",
];

export default function Discover({ onSaved }) {
  const [keyword, setKeyword] = useState("");
  const [city, setCity] = useState("");
  const [stateName, setStateName] = useState("");
  const [radiusKm, setRadiusKm] = useState(10);
  const [limit, setLimit] = useState(120);

  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [result, setResult] = useState(null);
  const [selected, setSelected] = useState(() => new Set());

  const rows = result?.results || [];
  const mobileRows = useMemo(() => rows.filter((row) => row.isMobile), [rows]);
  const selectedRows = useMemo(
    () => rows.filter((row) => selected.has(`${row.osmType}:${row.osmId}`)),
    [rows, selected],
  );
  const selectedMobile = selectedRows.filter((row) => row.isMobile).length;

  const search = async () => {
    setError("");
    setNotice("");
    if (!keyword.trim()) { setError("Enter a keyword or category."); return; }
    if (!city.trim()) { setError("Enter a city."); return; }

    setBusy(true);
    try {
      const params = new URLSearchParams();
      params.set("keyword", keyword.trim());
      params.set("city", city.trim());
      if (stateName.trim()) params.set("state", stateName.trim());
      params.set("radiusKm", String(radiusKm));
      params.set("limit", String(limit));
      const data = await apiGet(`/accounts/extractor/discover?${params.toString()}`);
      setResult(data);
      setSelected(new Set());
      if ((data?.results || []).length === 0) {
        setNotice(
          `OpenStreetMap has no "${keyword}" around ${city}. Try a broader category, a bigger radius, or use the browser capture.`,
        );
      }
    } catch (e) {
      setError(e?.message || "OSM search failed.");
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const toggle = (row) => {
    const key = `${row.osmType}:${row.osmId}`;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAll = (list) => {
    setSelected(new Set(list.map((row) => `${row.osmType}:${row.osmId}`)));
  };

  const save = async () => {
    setError("");
    setNotice("");
    if (selectedRows.length === 0) { setError("Select at least one row."); return; }
    setSaving(true);
    try {
      const data = await apiPost("/accounts/extractor/discover/save", {
        keyword: result?.keyword || keyword,
        city: result?.city || city,
        state: result?.state || stateName,
        rows: selectedRows,
      });
      const accepted = Number(data?.accepted) || 0;
      const updated = Number(data?.updated) || 0;
      const rejected = Number(data?.rejected) || 0;
      setNotice(
        `Saved ${accepted + updated} lead${accepted + updated === 1 ? "" : "s"}` +
          (rejected > 0 ? `, ${rejected} skipped (no mobile number).` : ".") +
          " AI tagging is queued.",
      );
      setSelected(new Set());
      onSaved?.();
    } catch (e) {
      setError(e?.message || "Could not save these rows.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: 8 }}>
      <div style={{ border: "1px solid #e5e7eb", borderRadius: 10, padding: 16 }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>Discover on OpenStreetMap</h3>
        <p style={{ fontSize: 12.5, color: "var(--ink-soft)", marginTop: 4 }}>
          Free and keyless. Coverage is whatever OSM volunteers mapped, so phone numbers are
          thinner than Google Maps. Saved rows follow the same mobile-only rule.
        </p>

        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginTop: 10 }}>
          <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, flex: 1, minWidth: 200 }}>
            Keyword / category
            <input
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void search(); }}
              placeholder="restaurant, hospital, salon…"
              style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
            />
          </label>
          <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, minWidth: 160 }}>
            City
            <input
              value={city}
              onChange={(e) => setCity(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void search(); }}
              placeholder="Mumbai"
              style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
            />
          </label>
          <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, minWidth: 130 }}>
            State (optional)
            <input
              value={stateName}
              onChange={(e) => setStateName(e.target.value)}
              placeholder="Maharashtra"
              style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
            />
          </label>
          <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, width: 100 }}>
            Radius (km)
            <input
              type="number"
              min={1}
              max={25}
              value={radiusKm}
              onChange={(e) => setRadiusKm(e.target.value)}
              style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
            />
          </label>
          <label style={{ fontSize: 12, color: "var(--ink-soft)", display: "grid", gap: 4, width: 100 }}>
            Max rows
            <input
              type="number"
              min={20}
              max={200}
              step={20}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              style={{ padding: 8, borderRadius: 6, border: "1px solid #d1d5db", fontSize: 13 }}
            />
          </label>
        </div>

        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
          {QUICK.map((item) => (
            <button
              key={item}
              className={`btn ${keyword === item ? "btn-primary" : "btn-outline"}`}
              style={{ fontSize: 12, padding: "4px 10px" }}
              onClick={() => setKeyword(item)}
            >
              {item}
            </button>
          ))}
        </div>

        <div style={{ display: "flex", gap: 8, marginTop: 12, alignItems: "center", flexWrap: "wrap" }}>
          <button className="btn btn-primary" onClick={search} disabled={busy}>
            {busy ? "Searching OSM…" : "Search"}
          </button>
          <span style={{ fontSize: 11.5, color: "var(--ink-soft)" }}>
            © OpenStreetMap contributors
          </span>
        </div>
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

      {result && (
        <div style={{ marginTop: 14 }}>
          {result.note && (
            <div style={{ background: "#fef3c7", border: "1px solid #fde68a", color: "#92400e", borderRadius: 8, padding: 10, fontSize: 12.5, marginBottom: 10 }}>
              {result.note}
            </div>
          )}
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", fontSize: 12.5, marginBottom: 8 }}>
            <span><b>{result.counts?.found ?? 0}</b> found</span>
            <span><b>{result.counts?.withPhone ?? 0}</b> with a phone</span>
            <span style={{ color: "#065f46" }}><b>{result.counts?.mobile ?? 0}</b> mobile (savable)</span>
            <span style={{ color: "#b45309" }}><b>{result.counts?.rejected ?? 0}</b> landline / no phone</span>
            {result.cached && <span style={{ color: "var(--ink-soft)" }}>cached result</span>}
          </div>

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
            <button className="btn btn-outline" onClick={() => selectAll(mobileRows)} disabled={mobileRows.length === 0}>
              Select all mobile ({mobileRows.length})
            </button>
            <button className="btn btn-outline" onClick={() => selectAll(rows)} disabled={rows.length === 0}>
              Select all ({rows.length})
            </button>
            <button className="btn btn-outline" onClick={() => setSelected(new Set())} disabled={selected.size === 0}>
              Clear
            </button>
            <button className="btn btn-primary" onClick={save} disabled={saving || selectedRows.length === 0}>
              {saving ? "Saving…" : `Save ${selectedRows.length}${selectedMobile < selectedRows.length ? ` (${selectedMobile} mobile)` : ""}`}
            </button>
          </div>

          <div style={{ overflowX: "auto", border: "1px solid #e5e7eb", borderRadius: 10 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
              <thead>
                <tr style={{ background: "#f9fafb", textAlign: "left" }}>
                  <th style={{ padding: 8, width: 28 }} />
                  <th style={{ padding: 8 }}>Name</th>
                  <th style={{ padding: 8 }}>Phone</th>
                  <th style={{ padding: 8 }}>Type</th>
                  <th style={{ padding: 8 }}>Address</th>
                  <th style={{ padding: 8 }}>Website</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const key = `${row.osmType}:${row.osmId}`;
                  return (
                    <tr key={key} style={{ borderTop: "1px solid #f3f4f6" }}>
                      <td style={{ padding: 8 }}>
                        <input type="checkbox" checked={selected.has(key)} onChange={() => toggle(row)} />
                      </td>
                      <td style={{ padding: 8, fontWeight: 600 }}>{row.name}</td>
                      <td style={{ padding: 8 }}>
                        {row.phone || "—"}
                        {row.phone && (
                          <span style={{ marginLeft: 6, fontSize: 10.5, color: row.isMobile ? "#065f46" : "#b45309" }}>
                            {row.isMobile ? "mobile" : row.lineType || "not mobile"}
                          </span>
                        )}
                      </td>
                      <td style={{ padding: 8, textTransform: "capitalize" }}>{row.categoryLabel}</td>
                      <td style={{ padding: 8, color: "var(--ink-soft)" }}>{row.address || "—"}</td>
                      <td style={{ padding: 8 }}>
                        {row.website ? (
                          <a href={row.website} target="_blank" rel="noreferrer" style={{ color: "#3730a3" }}>
                            site
                          </a>
                        ) : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <p style={{ fontSize: 11.5, color: "var(--ink-soft)", marginTop: 8 }}>
            OSM data can be incomplete or out of date. Phone numbers are normalised and only
            mobile numbers are stored — landlines are skipped on save.
          </p>
        </div>
      )}
    </div>
  );
}
