/**
 * Server-side mirror of the extension's auto-run queue parser.
 *
 * The CRM creates the run and its job rows up front so the panel can show what
 * will run. The extension receives the same job list with the claim, so it does
 * not re-parse (and cannot drift): positions always line up with what the
 * operator queued.
 *
 * Keep this in sync with `others/extractor/extension/src/autorun.ts`
 * (splitRegions / buildSearchUrl / parseJobLines / AUTO_MAX_JOBS).
 */

export const AUTO_MAX_JOBS = 30;
const MAX_LABEL = 120;
const MAX_REGION = 60;

export const AUTO_SITES = ['google_maps', 'bing_search', 'custom'];

export function isAutoSite(value) {
  return AUTO_SITES.includes(value);
}

export function splitRegions(value) {
  const seen = new Set();
  const regions = [];
  for (const part of String(value || '').split(/[,\n;]+/)) {
    const region = part.trim().replace(/\s+/g, ' ');
    if (!region) continue;
    const key = region.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    regions.push(region.slice(0, MAX_REGION));
  }
  return regions;
}

export function buildSearchUrl(site, query, region) {
  const term = region ? `${query} in ${region}` : query;
  if (site === 'google_maps') {
    return `https://www.google.com/maps/search/${encodeURIComponent(term)}?hl=en`;
  }
  if (site === 'bing_search') {
    return `https://www.bing.com/search?q=${encodeURIComponent(term)}&count=30`;
  }
  return query;
}

export function expandCustomUrl(line, query, region) {
  return String(line)
    .replace(/\{q\}/gi, encodeURIComponent(query))
    .replace(/\{region\}/gi, encodeURIComponent(region));
}

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * @returns {{jobs: Array<{site: string, label: string, url: string}>, errors: string[]}}
 */
export function parseJobLines(raw, site, region) {
  const jobs = [];
  const errors = [];
  const regionList = splitRegions(region);
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  let dropped = 0;
  const pushJob = (label, url) => {
    if (jobs.length >= AUTO_MAX_JOBS) {
      dropped += 1;
      return;
    }
    jobs.push({ site, label: String(label).slice(0, MAX_LABEL), url });
  };

  for (const line of lines) {
    if (site === 'custom') {
      const separator = line.indexOf('|');
      const query = separator >= 0 ? line.slice(0, separator).trim() : '';
      const template = (separator >= 0 ? line.slice(separator + 1) : line).trim();
      const customRegions = regionList.length > 0 ? regionList : [''];
      const seenUrls = new Set();
      let badUrl = false;

      for (const target of customRegions) {
        const url = expandCustomUrl(template, query, target);
        if (!isHttpUrl(url)) {
          badUrl = true;
          break;
        }
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        pushJob(
          query.length > 0
            ? target
              ? `${query} · ${target}`
              : query
            : url.slice(0, 80),
          url,
        );
      }

      if (badUrl) errors.push(`"${line.slice(0, 60)}" is not an http(s) URL.`);
      continue;
    }

    const [rawQuery, ...rawRegionParts] = line.split('|');
    const query = (rawQuery || '').trim();
    if (query.length < 2) {
      errors.push(`"${line.slice(0, 60)}" is too short to search.`);
      continue;
    }

    const override = rawRegionParts.join('|').trim();
    const targets = override.length > 0 ? splitRegions(override) : regionList;
    if (targets.length === 0) {
      pushJob(query, buildSearchUrl(site, query, ''));
      continue;
    }

    for (const target of targets) {
      pushJob(target ? `${query} · ${target}` : query, buildSearchUrl(site, query, target));
    }
  }

  if (dropped > 0) {
    errors.push(
      `Only the first ${AUTO_MAX_JOBS} searches were queued; ${dropped} more did not fit. Run them after this batch.`,
    );
  }

  return { jobs, errors };
}
