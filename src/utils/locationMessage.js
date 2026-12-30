/**
 * Step 35 — the one reading of a location message (APP_HANDOFF_2026-12-23 §6).
 *
 * The server stores `location: { lat, lng, kind, name, address, liveUntil,
 * lastUpdatedAt, stoppedAt }`; older app builds only sent `mediaMeta
 * { latitude, longitude, address }` and every build sends `mediaUrl`
 * ("https://maps.google.com/?q=lat,lng"), which stays the last fallback.
 *
 * "Live" is never stored as a flag: it is worked out at draw time —
 * kind === 'live' && !stoppedAt && liveUntil > now.
 */

export const LOCATION_KINDS = ['current', 'place', 'live'];
export const LIVE_DURATIONS_SEC = [900, 3600, 28800];

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const validPair = (lat, lng) => lat != null && lng != null
  && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 && !(lat === 0 && lng === 0);

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const toMs = (v) => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};

/** lat/lng from a maps link: ?q=lat,lng · @lat,lng · ll=lat,lng. */
export const coordsFromUrl = (url) => {
  const s = typeof url === 'string' ? url : '';
  if (!s) return null;
  const m = s.match(/[?&](?:q|ll|query)=(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/) || s.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]); const lng = Number(m[2]);
  return validPair(lat, lng) ? { lat, lng } : null;
};

/** The server-shaped `location` object found on a message (top level or in its payload). */
export const rawLocationOf = (msg) => {
  if (!msg || typeof msg !== 'object') return null;
  const cands = [msg.location, msg.payload && msg.payload.location];
  for (const c of cands) if (c && typeof c === 'object' && !Array.isArray(c)) return c;
  return null;
};

/**
 * Everything the UI needs, or null when the message has no usable coordinates.
 * { lat, lng, kind, name, address, liveUntil, stoppedAt, lastUpdatedAt, durationSec, source }
 */
export const readLocation = (msg) => {
  if (!msg || typeof msg !== 'object') return null;
  const loc = rawLocationOf(msg) || {};
  const meta = (msg.mediaMeta && typeof msg.mediaMeta === 'object' ? msg.mediaMeta : null)
    || (msg.payload && typeof msg.payload.mediaMeta === 'object' ? msg.payload.mediaMeta : null) || {};

  let lat = num(loc.lat ?? loc.latitude);
  let lng = num(loc.lng ?? loc.longitude);
  let source = 'location';
  if (!validPair(lat, lng)) {
    lat = num(meta.latitude ?? meta.lat ?? (msg.payload && msg.payload.latitude));
    lng = num(meta.longitude ?? meta.lng ?? (msg.payload && msg.payload.longitude));
    source = 'mediaMeta';
  }
  if (!validPair(lat, lng)) {
    const c = coordsFromUrl(msg.mediaUrl) || coordsFromUrl(meta.mapPreviewUrl)
      || coordsFromUrl(msg.previewUrl) || coordsFromUrl(msg.payload && msg.payload.mediaUrl);
    if (!c) return null;
    ({ lat, lng } = c);
    source = 'mediaUrl';
  }

  const kindRaw = String(loc.kind || '').toLowerCase();
  const kind = LOCATION_KINDS.includes(kindRaw) ? kindRaw : 'current';
  const text = str(msg.text);
  // The message text is only an address when it isn't one of the labels the
  // apps put there ("Live location" stays on a forwarded copy of a live share).
  const textAddress = text && !/^(shared location|location|live location|📍.*)$/i.test(text) ? text : null;
  return {
    lat,
    lng,
    kind,
    name: str(loc.name),
    address: str(loc.address) || str(meta.address) || (kind === 'live' ? null : textAddress),
    liveUntil: toMs(loc.liveUntil),
    stoppedAt: toMs(loc.stoppedAt),
    lastUpdatedAt: toMs(loc.lastUpdatedAt),
    durationSec: num(loc.durationSec),
    source,
  };
};

/** Live right now? Only for kind 'live', not stopped, liveUntil in the future. */
export const isLiveNow = (info, now = Date.now()) => Boolean(
  info && info.kind === 'live' && !info.stoppedAt && info.liveUntil && info.liveUntil > now,
);

/** 'live' | 'ended' | null (not a live share). */
export const liveState = (info, now = Date.now()) => {
  if (!info || info.kind !== 'live') return null;
  return isLiveNow(info, now) ? 'live' : 'ended';
};

export const mapsUrl = (lat, lng) => `https://maps.google.com/?q=${lat},${lng}`;

/** Wire `location` for message:send. kind 'place' takes name/address, 'live' takes durationSec. */
export const buildLocationField = ({ lat, lng, kind = 'current', name, address, durationSec } = {}) => {
  const la = num(lat); const ln = num(lng);
  if (!validPair(la, ln)) return null;
  const k = LOCATION_KINDS.includes(kind) ? kind : 'current';
  const out = { lat: la, lng: ln, kind: k };
  if (k === 'place') {
    if (str(name)) out.name = str(name);
    if (str(address)) out.address = str(address);
  }
  if (k === 'live') out.durationSec = LIVE_DURATIONS_SEC.includes(Number(durationSec)) ? Number(durationSec) : 900;
  return out;
};

/** A forwarded location is a fixed place: live fields dropped (the server does the same). */
export const forwardLocationField = (msg) => {
  const info = readLocation(msg);
  if (!info) return null;
  const out = { lat: info.lat, lng: info.lng, kind: 'place' };
  if (info.name) out.name = info.name;
  if (info.address) out.address = info.address;
  return out;
};

/**
 * Two copies of a message's `location` (stored vs incoming) → the one to keep.
 * A stop is sticky (a late history page must not bring a share back to life);
 * otherwise the newer lastUpdatedAt wins, ties go to the incoming copy.
 */
export const mergeLocationField = (stored, incoming) => {
  const a = stored && typeof stored === 'object' ? stored : null;
  const b = incoming && typeof incoming === 'object' ? incoming : null;
  if (!a) return b;
  if (!b) return a;
  const aStop = toMs(a.stoppedAt); const bStop = toMs(b.stoppedAt);
  if (aStop && !bStop) return { ...b, stoppedAt: a.stoppedAt };
  const aT = toMs(a.lastUpdatedAt) || 0; const bT = toMs(b.lastUpdatedAt) || 0;
  return bT >= aT ? { ...a, ...b } : { ...b, ...a };
};

/** The text for a forwarded copy: never the "Live location" label of the source. */
export const forwardLocationText = (msg) => {
  const f = forwardLocationField(msg);
  if (!f) return (msg && msg.text) || 'Shared location';
  return f.address || f.name || 'Shared location';
};

/** "Updated just now" / "Updated 3 min ago" / "Updated 2 h ago" (null when unknown). */
export const updatedAgoText = (lastUpdatedAt, now = Date.now()) => {
  const t = toMs(lastUpdatedAt);
  if (!t) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'Updated just now';
  const m = Math.round(s / 60);
  if (m < 60) return `Updated ${m} min ago`;
  return `Updated ${Math.round(m / 60)} h ago`;
};

/** Chat list / search / push preview text. */
export const locationPreviewText = (msg) => {
  const info = readLocation(msg);
  if (info && info.kind === 'live') return 'Live location';
  return 'Location';
};

export default {
  readLocation, isLiveNow, liveState, coordsFromUrl, rawLocationOf, mapsUrl, buildLocationField,
  forwardLocationField, forwardLocationText, locationPreviewText, mergeLocationField, updatedAgoText, LOCATION_KINDS, LIVE_DURATIONS_SEC,
};
