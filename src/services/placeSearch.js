/**
 * Step 36 — place search through Nominatim (OpenStreetMap), as on the web.
 *
 * Nominatim usage policy: no search-as-you-type (call this only when the user
 * presses Search/Enter), at most 1 request per second, and identify the app.
 * The query is the user's own search text; nothing else about the user is sent.
 */
const ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const MIN_GAP_MS = 1100;
const APP_UA = 'TalksTry-App/1.0 (location search)';

let lastAt = 0;
let current = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "India Gate, Kartavya Path, …, Delhi, India" → { name, address }. */
export const splitDisplayName = (item) => {
  const full = String(item?.display_name || '').trim();
  const name = String(item?.name || item?.namedetails?.name || '').trim() || full.split(',')[0].trim();
  let address = full;
  if (name && full.toLowerCase().startsWith(name.toLowerCase())) address = full.slice(name.length).replace(/^\s*,\s*/, '');
  return { name: name || 'Place', address };
};

/** Nominatim JSON → [{ id, name, address, lat, lng }] (bad rows dropped). */
export const parseResults = (json) => (Array.isArray(json) ? json : [])
  .map((it) => {
    const lat = Number(it?.lat); const lng = Number(it?.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const { name, address } = splitDisplayName(it);
    return { id: String(it.place_id || `${lat},${lng}`), name, address, lat, lng };
  })
  .filter(Boolean);

const fetchOnce = async (q, { viewbox, language }, ctrl) => {
  const wait = lastAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  if (ctrl.signal.aborted) throw { code: 'ABORTED' };
  lastAt = Date.now();
  const params = [`q=${encodeURIComponent(q)}`, 'format=jsonv2', 'limit=8', 'addressdetails=0', `accept-language=${encodeURIComponent(language)}`];
  if (viewbox) params.push(`viewbox=${viewbox}`);
  let res;
  try {
    res = await fetch(`${ENDPOINT}?${params.join('&')}`, {
      headers: { Accept: 'application/json', 'User-Agent': APP_UA },
      signal: ctrl.signal,
    });
  } catch (e) {
    throw { code: ctrl.signal.aborted ? 'ABORTED' : 'NETWORK' };
  }
  if (!res.ok) throw { code: `HTTP_${res.status}` };
  return parseResults(await res.json());
};

/** Near results first, then the rest; same place once; at most `max`. */
export const mergeResults = (near, global, max = 10) => {
  const seen = new Set();
  const out = [];
  [...(near || []), ...(global || [])].forEach((r) => {
    const k = r.id || `${r.lat.toFixed(5)},${r.lng.toFixed(5)}`;
    if (!seen.has(k) && out.length < max) { seen.add(k); out.push(r); }
  });
  return out;
};

/**
 * Search places. A newer call cancels an older one still waiting.
 * near: { lat, lng } — Nominatim's viewbox FILTERS rather than biases, so
 * places around the map come first and a second, worldwide call fills the
 * rest (two calls, still at most one per second).
 * Resolves [] for an empty query; rejects { code: 'NETWORK' | 'HTTP_<n>' | 'ABORTED' }.
 */
export async function searchPlaces(query, { near, language = 'en' } = {}) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  if (current) current.abort();
  const ctrl = new AbortController();
  current = ctrl;
  try {
    let nearList = [];
    if (near && Number.isFinite(near.lat) && Number.isFinite(near.lng)) {
      const d = 0.5;
      const viewbox = `${near.lng - d},${near.lat + d},${near.lng + d},${near.lat - d}`;
      try { nearList = await fetchOnce(q, { viewbox, language }, ctrl); } catch (e) { if (e?.code === 'ABORTED') throw e; nearList = []; }
    }
    const globalList = await fetchOnce(q, { language }, ctrl);
    return mergeResults(nearList.slice(0, 4), globalList);
  } finally {
    if (current === ctrl) current = null;
  }
}

export default { searchPlaces, parseResults, splitDisplayName, mergeResults };
