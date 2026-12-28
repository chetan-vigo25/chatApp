// utils/reactionShape.js
// Pure reaction-shape helpers (no imports — ChatDatabase uses them too).
// Server rows carry reactions as an ARRAY [{ userId, emoji, skinTone, createdAt }];
// the app stores and renders a MAP { emoji: { count, users: [userId] } }.

// ── Normalisation ──────────────────────────────────────────────────────────
// Server rows use an ARRAY [{ userId, emoji, ... }]; the app stores a MAP
// { emoji: { count, users: [userId] } }. Returns null when nothing valid.
export const sanitizeReactions = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  if (Array.isArray(raw)) {
    const result = {};
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const emoji = item.emoji || item.key || item.type;
      if (!emoji || typeof emoji !== 'string') continue;
      if (!result[emoji]) result[emoji] = { count: 0, users: [] };
      const uid = item.userId || item.user || item.reactedBy;
      if (uid && !result[emoji].users.includes(String(uid))) result[emoji].users.push(String(uid));
      if (Array.isArray(item.users)) {
        for (const u of item.users) { const s = String(u); if (!result[emoji].users.includes(s)) result[emoji].users.push(s); }
      }
      result[emoji].count = result[emoji].users.length;
    }
    return Object.keys(result).length > 0 ? result : null;
  }
  const result = {};
  for (const [k, v] of Object.entries(raw)) {
    if (/^\d+$/.test(k) || !k || k === 'undefined' || k === 'null') continue;
    if (v && typeof v === 'object' && Array.isArray(v.users) && v.users.length > 0) {
      result[k] = { count: v.users.length, users: [...v.users] };
    }
  }
  return Object.keys(result).length > 0 ? result : null;
};

// `reactions` present but empty ([] or {}) → the server says "none".
export const isExplicitEmptyReactions = (raw) => (
  raw != null && typeof raw === 'object'
  && (Array.isArray(raw) ? raw.length === 0 : Object.keys(raw).length === 0)
);

// Any stored/ingested value → the MAP the UI renders. Arrays (raw server
// rows that slipped through an ingest path) are converted; an explicit empty
// value stays {} (= "none"); garbage/missing → null.
export const normalizeStoredReactions = (raw) => {
  if (raw == null) return null;
  if (typeof raw !== 'object') return null;
  if (isExplicitEmptyReactions(raw)) return {};
  return sanitizeReactions(raw) || {};
};
