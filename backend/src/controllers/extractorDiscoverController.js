import db from '../config/db.js';
import { normalizePhone, DEFAULT_COUNTRY } from '../extractor/phone.js';
import { ingestCaptureBatch, newBatchId, text, MAX_ROWS_PER_BATCH } from '../extractor/ingest.js';

/**
 * Free business discovery via OpenStreetMap.
 *
 * No key, no billing: Nominatim turns the city into coordinates and Overpass
 * returns POIs around it. Coverage and phone numbers are whatever OSM has
 * (patchy in India), so this is a top-up next to the extension capture, not a
 * replacement. Attribution is required: "© OpenStreetMap contributors".
 */

const USER_AGENT = 'UCS-CRM-Extractor/1.0 (admin@beingsevak.org)';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
/**
 * Public Overpass instances, tried in order until one answers with JSON.
 * The official host is fastest when healthy but periodically returns "at
 * capacity"; maps.mail.ru is a long-running public mirror. Override with
 * OVERPASS_URL (comma separated) to point at a self-hosted instance.
 */
const OVERPASS_ENDPOINTS = (process.env.OVERPASS_URL
  ? process.env.OVERPASS_URL.split(',').map((value) => value.trim()).filter(Boolean)
  : [
      'https://overpass-api.de/api/interpreter',
      'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
      'https://overpass.kumi.systems/api/interpreter',
    ]);
const GEO_TTL_HOURS = 24 * 7;
const OSM_TTL_HOURS = 24;
const DEFAULT_RADIUS_KM = 10;

/**
 * Keyword -> OSM tag. Everything here maps to a real tag, so the query returns
 * businesses rather than anything whose name happens to contain the word.
 * Free text that is not in this table falls back to a name search.
 */
const TAG_MAP = {
  restaurant: { key: 'amenity', value: 'restaurant', label: 'Restaurant' },
  restaurants: { key: 'amenity', value: 'restaurant', label: 'Restaurant' },
  cafe: { key: 'amenity', value: 'cafe', label: 'Cafe' },
  coffee: { key: 'amenity', value: 'cafe', label: 'Cafe' },
  bakery: { key: 'shop', value: 'bakery', label: 'Bakery' },
  bar: { key: 'amenity', value: 'bar', label: 'Bar' },
  pub: { key: 'amenity', value: 'pub', label: 'Pub' },
  hotel: { key: 'tourism', value: 'hotel', label: 'Hotel' },
  guesthouse: { key: 'tourism', value: 'guest_house', label: 'Guest house' },
  hospital: { key: 'amenity', value: 'hospital', label: 'Hospital' },
  clinic: { key: 'amenity', value: 'clinic', label: 'Clinic' },
  doctor: { key: 'amenity', value: 'doctors', label: 'Doctor' },
  dentist: { key: 'amenity', value: 'dentist', label: 'Dentist' },
  pharmacy: { key: 'amenity', value: 'pharmacy', label: 'Pharmacy' },
  school: { key: 'amenity', value: 'school', label: 'School' },
  college: { key: 'amenity', value: 'college', label: 'College' },
  university: { key: 'amenity', value: 'university', label: 'University' },
  gym: { key: 'leisure', value: 'fitness_centre', label: 'Gym' },
  fitness: { key: 'leisure', value: 'fitness_centre', label: 'Gym' },
  salon: { key: 'shop', value: 'beauty', label: 'Salon' },
  beauty: { key: 'shop', value: 'beauty', label: 'Salon' },
  spa: { key: 'leisure', value: 'spa', label: 'Spa' },
  temple: { key: 'amenity', value: 'place_of_worship', label: 'Place of worship' },
  factory: { key: 'man_made', value: 'works', label: 'Factory' },
  industry: { key: 'man_made', value: 'works', label: 'Factory' },
  ngo: { key: 'office', value: 'ngo', label: 'NGO' },
  charity: { key: 'office', value: 'charity', label: 'Charity' },
  banquet: { key: 'amenity', value: 'events_venue', label: 'Banquet hall' },
  events: { key: 'amenity', value: 'events_venue', label: 'Event venue' },
  supermarket: { key: 'shop', value: 'supermarket', label: 'Supermarket' },
  mall: { key: 'shop', value: 'mall', label: 'Mall' },
  car: { key: 'shop', value: 'car', label: 'Car dealer' },
  garage: { key: 'shop', value: 'car_repair', label: 'Car repair' },
  electronics: { key: 'shop', value: 'electronics', label: 'Electronics' },
  furniture: { key: 'shop', value: 'furniture', label: 'Furniture' },
  clothing: { key: 'shop', value: 'clothes', label: 'Clothing' },
  jeweller: { key: 'shop', value: 'jewelry', label: 'Jewellery' },
  jewellers: { key: 'shop', value: 'jewelry', label: 'Jewellery' },
  hostels: { key: 'tourism', value: 'hostel', label: 'Hostel' },
  cafeterias: { key: 'amenity', value: 'cafe', label: 'Cafe' },
  hospitals: { key: 'amenity', value: 'hospital', label: 'Hospital' },
  clinics: { key: 'amenity', value: 'clinic', label: 'Clinic' },
  schools: { key: 'amenity', value: 'school', label: 'School' },
  colleges: { key: 'amenity', value: 'college', label: 'College' },
  gyms: { key: 'leisure', value: 'fitness_centre', label: 'Gym' },
  salons: { key: 'shop', value: 'beauty', label: 'Salon' },
  temples: { key: 'amenity', value: 'place_of_worship', label: 'Place of worship' },
  factories: { key: 'man_made', value: 'works', label: 'Factory' },
  manufacturers: { key: 'man_made', value: 'works', label: 'Factory' },
  banquets: { key: 'amenity', value: 'events_venue', label: 'Banquet hall' },
  supermarkets: { key: 'shop', value: 'supermarket', label: 'Supermarket' },
  malls: { key: 'shop', value: 'mall', label: 'Mall' },
  garages: { key: 'shop', value: 'car_repair', label: 'Car repair' },
};

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/["\\]/g, '\\$&');
}

async function cacheGet(key, ttlHours) {
  try {
    const found = await db._pool.query(
      `SELECT payload FROM extractor_discover_cache
        WHERE cache_key = $1 AND created_at > NOW() - ($2 || ' hours')::interval`,
      [key, String(ttlHours)],
    );
    return found.rows[0]?.payload ?? null;
  } catch {
    return null;
  }
}

async function cacheSet(key, payload) {
  try {
    await db._pool.query(
      `INSERT INTO extractor_discover_cache (cache_key, payload, created_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (cache_key) DO UPDATE SET payload = EXCLUDED.payload, created_at = NOW()`,
      [key, JSON.stringify(payload)],
    );
  } catch {
    // A cache miss is never fatal.
  }
}

async function fetchJson(url, { method = 'GET', body, timeoutMs = 25_000 } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`OSM request failed (${response.status}): ${raw.slice(0, 160)}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('OSM returned a non-JSON response.');
  }
}

/** Nominatim policy: one request per second. Serialise lookups. */
let geoQueue = Promise.resolve();
function geocodeCity(query) {
  const run = geoQueue.then(async () => {
    const url = `${NOMINATIM_URL}?q=${encodeURIComponent(query)}&format=json&limit=1&addressdetails=1&countrycodes=in`;
    const data = await fetchJson(url);
    if (!Array.isArray(data) || data.length === 0) return null;
    const first = data[0];
    const lat = Number(first.lat);
    const lon = Number(first.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return {
      lat,
      lon,
      displayName: first.display_name || query,
      city:
        first.address?.city ||
        first.address?.town ||
        first.address?.village ||
        first.address?.suburb ||
        '',
      state: first.address?.state || '',
    };
  });
  geoQueue = run.catch(() => null);
  return run;
}

async function overpass(query) {
  let lastError = null;
  for (let index = 0; index < OVERPASS_ENDPOINTS.length; index += 1) {
    const endpoint = OVERPASS_ENDPOINTS[index];
    try {
      // The official host is either fast or answering "at capacity"; do not
      // make the operator wait 25s before the first mirror is tried.
      return await fetchJson(endpoint, {
        method: 'POST',
        body: new URLSearchParams({ data: query }).toString(),
        timeoutMs: index === 0 ? 8_000 : 15_000,
      });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Overpass is unreachable.');
}

function buildOverpassQuery(tag, keyword, geo, radiusM, limit) {
  const around = `(around:${radiusM},${geo.lat},${geo.lon})`;
  if (tag) {
    return `[out:json][timeout:25];nwr["${tag.key}"="${tag.value}"]${around};out center tags ${limit};`;
  }
  return `[out:json][timeout:25];nwr["name"~"${escapeRegex(keyword)}",i]${around};out center tags ${limit};`;
}

function composeAddress(tags) {
  if (tags['addr:full']) return tags['addr:full'];
  const parts = [
    [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' '),
    tags['addr:suburb'],
    tags['addr:city'] || tags['addr:town'] || tags['addr:village'],
    tags['addr:postcode'],
    tags['addr:state'],
  ].filter(Boolean);
  return parts.join(', ');
}

function pickCategory(tags) {
  if (tags.amenity) return tags.amenity.replace(/_/g, ' ');
  if (tags.shop) return tags.shop.replace(/_/g, ' ');
  if (tags.tourism) return tags.tourism.replace(/_/g, ' ');
  if (tags.leisure) return tags.leisure.replace(/_/g, ' ');
  if (tags.office) return tags.office.replace(/_/g, ' ');
  if (tags.man_made) return tags.man_made.replace(/_/g, ' ');
  return 'business';
}

function toPreviewRow(element, { city, state }) {
  const tags = element.tags || {};
  const name = text(tags.name || tags['name:en'], 400);
  if (!name) return null;

  const phoneRaw = text(
    tags.phone || tags['contact:phone'] || tags.mobile || tags['contact:mobile'],
    60,
  );
  const website = text(tags.website || tags['contact:website'], 500);

  const phone = normalizePhone(phoneRaw, {
    defaultCountry: DEFAULT_COUNTRY,
    addressHint: { city, state },
  });

  return {
    name,
    phone: phoneRaw,
    phoneE164: phone.e164,
    lineType: phone.lineType,
    isMobile: phone.lineType === 'mobile',
    website,
    address: text(composeAddress(tags), 1000),
    categoryLabel: pickCategory(tags),
    city,
    state,
    osmType: element.type,
    osmId: element.id,
    lat: element.lat ?? element.center?.lat ?? null,
    lon: element.lon ?? element.center?.lon ?? null,
  };
}

/**
 * Nominatim's "special phrases" turn `restaurant in Mumbai` into a category
 * search. It caps at 50 rows and is slower than Overpass, but it is the same
 * OSM data and works when the Overpass mirrors are at capacity.
 */
async function searchNominatim(keyword, city, state, limit) {
  const q = `${keyword} in ${city}${state ? `, ${state}` : ''}`;
  const url =
    `${NOMINATIM_URL}?q=${encodeURIComponent(q)}&format=json&limit=${Math.min(limit, 50)}` +
    '&addressdetails=1&extratags=1&countrycodes=in';
  const data = await fetchJson(url);
  if (!Array.isArray(data)) throw new Error('Nominatim returned an unexpected response.');

  return {
    elements: data
      .filter((item) => item && (item.name || item.display_name))
      .map((item) => ({
        type: item.osm_type || 'node',
        id: item.osm_id,
        lat: Number(item.lat),
        lon: Number(item.lon),
        tags: {
          name: item.name || String(item.display_name || '').split(',')[0],
          ...(item.extratags || {}),
        },
      })),
  };
}

const discoverImpl = async (req, res) => {
  let keyword = text(req.query.keyword || req.query.q, 120);
  let city = text(req.query.city, 120);
  const state = text(req.query.state, 120) || '';
  const radiusKm = clampInt(req.query.radiusKm, DEFAULT_RADIUS_KM, 1, 25);
  const limit = clampInt(req.query.limit, 120, 20, 200);

  if (!keyword) return res.status(400).json({ message: 'Enter a keyword or category.' });

  // "restaurants in Mumbai" is a common way to type it; split it for them.
  const inMatch = /^(.+?)\s+in\s+(.+)$/i.exec(keyword);
  if (inMatch && !city) {
    keyword = inMatch[1].trim();
    city = inMatch[2].trim();
  }
  if (!city) {
    return res.status(400).json({ message: 'Enter a city. OSM data is searched around a place.' });
  }

  const geoKey = `geo:${city.toLowerCase()}:${state.toLowerCase()}`;
  let geo = await cacheGet(geoKey, GEO_TTL_HOURS);
  if (!geo) {
    geo = await geocodeCity(`${city}${state ? `, ${state}` : ''}, India`);
    if (!geo) {
      return res.status(404).json({
        message: `Could not find "${city}" on OpenStreetMap. Check the spelling or add the state.`,
      });
    }
    await cacheSet(geoKey, geo);
  }

  const tag = TAG_MAP[String(keyword).toLowerCase()] || null;
  const resolvedCity = city || geo.city;
  const resolvedState = state || geo.state;
  const queryKey = `osm:v2:${tag ? `${tag.key}=${tag.value}` : `name:${keyword.toLowerCase()}`}:${geo.lat.toFixed(2)}:${geo.lon.toFixed(2)}:${radiusKm}:${limit}`;

  let cached = await cacheGet(queryKey, OSM_TTL_HOURS);
  let provider = 'overpass';
  let degraded = false;
  let payload;

  if (cached?.payload) {
    payload = cached.payload;
    provider = cached.provider || 'overpass';
  } else {
    const query = buildOverpassQuery(tag, keyword, geo, radiusKm * 1000, limit);
    try {
      payload = await overpass(query);
    } catch (err) {
      // Public Overpass mirrors are regularly "at capacity". Nominatim's
      // special-phrase search returns the same OSM data (max 50 rows), so the
      // tab degrades instead of failing outright.
      console.warn('extractor discover: overpass unavailable, using nominatim:', err?.message || err);
      payload = await searchNominatim(keyword, resolvedCity, resolvedState, limit);
      provider = 'nominatim';
      degraded = true;
    }
    await cacheSet(queryKey, { provider, payload });
  }

  const seen = new Set();
  const rows = [];
  for (const element of payload.elements || []) {
    const row = toPreviewRow(element, { city: resolvedCity, state: resolvedState });
    if (!row) continue;
    const key = `${row.name.toLowerCase()}|${row.phoneE164 || (row.address || '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }

  const withPhone = rows.filter((row) => row.phoneE164).length;
  const mobile = rows.filter((row) => row.isMobile).length;

  return res.json({
    provider,
    degraded,
    note: degraded
      ? 'Overpass was busy, so a smaller Nominatim preview (max 50) is shown. Try again in a minute for the full list.'
      : null,
    keyword,
    city: resolvedCity,
    state: resolvedState,
    matchedTag: tag ? `${tag.key}=${tag.value}` : null,
    attribution: '© OpenStreetMap contributors',
    counts: {
      found: rows.length,
      withPhone,
      mobile,
      rejected: rows.length - mobile,
    },
    cached: Boolean(cached),
    results: rows,
  });
};

export const discover = async (req, res) => {
  try {
    return await discoverImpl(req, res);
  } catch (err) {
    console.error('extractor discover:', err?.message || err);
    return res.status(502).json({
      message: `OpenStreetMap is unreachable right now (${err?.message || 'network error'}). Try again in a minute.`,
    });
  }
};

export const saveDiscovered = async (req, res) => {
  const keyword = text(req.body?.keyword, 120) || 'OpenStreetMap';
  const city = text(req.body?.city, 120) || '';
  const state = text(req.body?.state, 120) || '';
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];

  if (rows.length === 0) return res.status(400).json({ message: 'Select at least one row to save.' });
  if (rows.length > MAX_ROWS_PER_BATCH) {
    return res.status(400).json({ message: `Save at most ${MAX_ROWS_PER_BATCH} rows at a time.` });
  }

  const batchId = newBatchId('osm');
  const result = await ingestCaptureBatch({
    batch: {
      batchId,
      sessionId: 'osm-discover',
      sourceUrl: `https://www.openstreetmap.org/search?query=${encodeURIComponent(`${keyword} ${city}`.trim())}`,
      sourceName: `OpenStreetMap · ${keyword}${city ? ` · ${city}` : ''}`.slice(0, 200),
      capturedAt: new Date().toISOString(),
      country: DEFAULT_COUNTRY,
      rows: rows.map((row) => ({
        name: row?.name,
        phone: row?.phone || row?.phoneE164,
        website: row?.website,
        address: row?.address,
        city: row?.city || city,
        state: row?.state || state,
        categoryLabel: row?.categoryLabel,
      })),
    },
    userId: req.user?.id ?? null,
  });

  return res.json({ ...result, keyword, city, state });
};
