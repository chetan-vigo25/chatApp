// In-chat search helpers (Step 25). Pure — no React, no socket — so the query
// building, date ranges and result cleaning are unit-testable.
//
// Server contract (verified live 2026-12-29):
//   message:search  { chatId, query?, type?, from?, to?, limit, before? }
//     → { status, data: { results[], count, hasMore, nextBefore } }
//   message:at-date { chatId, date } → { status, data: { message } }
//
// Groups: chatId = the group id.

import { isFileNameCaption } from './mediaCaption';

export const SEARCH_PAGE_LIMIT = 30;

// Chip order and labels match the web client.
export const SEARCH_TYPES = [
  { key: 'image', label: 'Photos', icon: 'image-outline' },
  { key: 'video', label: 'Videos', icon: 'videocam-outline' },
  { key: 'document', label: 'Documents', icon: 'document-text-outline' },
  { key: 'link', label: 'Links', icon: 'link-outline' },
  { key: 'audio', label: 'Audio', icon: 'musical-notes-outline' },
  { key: 'location', label: 'Location', icon: 'location-outline' },
];

export const DATE_PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'last7', label: 'Last 7 days' },
  { key: 'last30', label: 'Last 30 days' },
];

const DAY_MS = 24 * 60 * 60 * 1000;

export const startOfDay = (d) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
};

export const endOfDay = (d) => {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
};

const validDate = (d) => {
  if (d == null || d === '') return null;
  const x = d instanceof Date ? new Date(d.getTime()) : new Date(d);
  return Number.isNaN(x.getTime()) ? null : x;
};

// A preset → { from, to } (local days). Unknown key → null.
export const presetRange = (key, now = new Date()) => {
  const today = startOfDay(now);
  switch (key) {
    case 'today': return { from: today, to: endOfDay(today) };
    case 'yesterday': {
      const y = new Date(today.getTime() - DAY_MS);
      return { from: startOfDay(y), to: endOfDay(y) };
    }
    case 'last7': return { from: startOfDay(new Date(today.getTime() - 6 * DAY_MS)), to: endOfDay(today) };
    case 'last30': return { from: startOfDay(new Date(today.getTime() - 29 * DAY_MS)), to: endOfDay(today) };
    default: return null;
  }
};

// Normalise a date filter: { preset } or { from, to } → { from, to } (whole
// days, swapped when reversed). Either end may be missing. Nothing → null.
export const resolveDateFilter = (filter, now = new Date()) => {
  if (!filter) return null;
  if (filter.preset) return presetRange(filter.preset, now);
  let from = validDate(filter.from);
  let to = validDate(filter.to);
  if (!from && !to) return null;
  if (from && to && from.getTime() > to.getTime()) { const t = from; from = to; to = t; }
  return { from: from ? startOfDay(from) : null, to: to ? endOfDay(to) : null };
};

const shortDate = (d) => {
  const x = validDate(d);
  if (!x) return '';
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${x.getDate()} ${M[x.getMonth()]}`;
};

// Chip text for the active date filter.
export const dateFilterLabel = (filter) => {
  if (!filter) return 'Date';
  if (filter.preset) return (DATE_PRESETS.find((p) => p.key === filter.preset) || {}).label || 'Date';
  const r = resolveDateFilter(filter);
  if (!r) return 'Date';
  if (r.from && r.to) {
    const a = shortDate(r.from);
    const b = shortDate(r.to);
    return a === b ? a : `${a} – ${b}`;
  }
  return r.from ? `From ${shortDate(r.from)}` : `Until ${shortDate(r.to)}`;
};

// True when there is something to search for (text OR a filter).
export const hasSearchCriteria = ({ query, type, dateFilter } = {}) => (
  Boolean(String(query || '').trim()) || Boolean(type) || Boolean(resolveDateFilter(dateFilter))
);

// The message:search payload. Empty pieces are left out (the server treats a
// missing key as "any"). `clearedAt` (ms) raises `from`: messages before a
// "Clear chat" must never come back through search.
export const buildSearchPayload = ({
  chatId, query, type, dateFilter, before, limit = SEARCH_PAGE_LIMIT, clearedAt, now = new Date(),
} = {}) => {
  if (!chatId) return null;
  const payload = { chatId: String(chatId), limit };
  const q = String(query || '').trim();
  if (q) payload.query = q;
  if (type && SEARCH_TYPES.some((t) => t.key === type)) payload.type = type;
  const r = resolveDateFilter(dateFilter, now);
  let from = r?.from || null;
  const to = r?.to || null;
  const cleared = Number(clearedAt) > 0 ? new Date(Number(clearedAt) + 1) : null;
  if (cleared && (!from || cleared.getTime() > from.getTime())) from = cleared;
  if (from) payload.from = from.toISOString();
  if (to) payload.to = to.toISOString();
  if (before) payload.before = before;
  return payload;
};

// message:search:global payload — same filters, no chatId (server searches
// every chat of the user). Per-chat "Clear chat" is applied client-side.
export const buildGlobalSearchPayload = ({
  query, type, dateFilter, before, limit = SEARCH_PAGE_LIMIT, now = new Date(),
} = {}) => {
  const payload = { limit };
  const q = String(query || '').trim();
  if (q) payload.query = q;
  if (type && SEARCH_TYPES.some((t) => t.key === type)) payload.type = type;
  const r = resolveDateFilter(dateFilter, now);
  if (r?.from) payload.from = r.from.toISOString();
  if (r?.to) payload.to = r.to.toISOString();
  if (before) payload.before = before;
  return payload;
};

// The chat a global result belongs to: the key the chat list uses (groupId
// for groups, the u_a_b id for 1:1) and, for 1:1, the other person's id.
export const resultChatKey = (row, myUserId) => {
  if (!row) return { key: null, isGroup: false, peerUserId: null };
  if (row.isGroup) return { key: row.groupId || row.chatId || null, isGroup: true, peerUserId: null };
  const cid = String(row.chatId || '');
  let peerUserId = null;
  const m = /^u_([0-9a-f]{24})_([0-9a-f]{24})$/i.exec(cid);
  if (m) {
    const me = idOf(myUserId);
    peerUserId = m[1] === me ? m[2] : m[2] === me ? m[1] : null;
    if (!peerUserId && m[1] === m[2]) peerUserId = m[1]; // self chat
  }
  if (!peerUserId && row.senderId && row.senderId !== idOf(myUserId)) peerUserId = row.senderId;
  return { key: cid || null, isGroup: false, peerUserId };
};

const idOf = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') return String(v._id || v.id || v.userId || '');
  return String(v);
};

const toMs = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const n = Date.parse(v);
  return Number.isNaN(n) ? 0 : n;
};

// Gone for this viewer: deleted for everyone, deleted for me, or older than my
// last "Clear chat" (server-side clear-for-everyone too).
export const isResultHidden = (m, { myUserId, clearedAt } = {}) => {
  if (!m || typeof m !== 'object') return true;
  if (m.isDeleted === true || m.deleteForEveryone === true || m.deletedForEveryone === true) return true;
  const me = idOf(myUserId);
  const df = m.deletedFor;
  if (me && df) {
    if (Array.isArray(df) && df.some((x) => idOf(x) === me)) return true;
    if (typeof df === 'string' && (df === me || df.toLowerCase() === 'everyone')) return true;
  }
  const at = toMs(m.createdAt);
  const cleared = Math.max(Number(clearedAt) || 0, toMs(m.chatClearedForEveryoneAt));
  if (cleared && at && at <= cleared) return true;
  // System lines ("X added Y") aren't searchable content.
  if (m.messageType === 'system') return true;
  return false;
};

const URL_RE = /(https?:\/\/[^\s]+)/i;

// One display row for a server result.
export const toSearchRow = (m, { myUserId } = {}) => {
  const id = String(m.messageId || m._id || '');
  const sender = m.senderId && typeof m.senderId === 'object' ? m.senderId : null;
  const senderIdStr = idOf(m.senderId);
  const isMine = Boolean(myUserId) && senderIdStr === idOf(myUserId);
  const type = String(m.messageType || 'text').toLowerCase();
  const meta = m.mediaMeta && typeof m.mediaMeta === 'object' ? m.mediaMeta : {};
  const rawText = String(m.text || '').trim();
  // Media whose text is just the file name ("voice_17912….m4a") has no caption.
  const text = type !== 'text' && isFileNameCaption(rawText, meta) ? '' : rawText;
  let kind = 'text';
  let snippet = text;
  if (m.isViewOnce) {
    kind = type === 'video' ? 'video' : 'image';
    snippet = 'View once';
  } else if (type === 'image' || type === 'gif') { kind = 'image'; snippet = text || 'Photo'; }
  else if (type === 'video') { kind = 'video'; snippet = text || 'Video'; }
  else if (type === 'audio' || type === 'voice') { kind = 'audio'; snippet = text || (type === 'voice' ? 'Voice message' : 'Audio'); }
  else if (type === 'document' || type === 'file') { kind = 'document'; snippet = meta.fileName || meta.originalName || rawText || 'Document'; }
  else if (type === 'location') { kind = 'location'; snippet = text || m.location?.address || 'Location'; }
  else if (type === 'contact') { kind = 'contact'; snippet = m.contact?.fullName || text || 'Contact'; }
  else if (type === 'album') { kind = 'image'; snippet = text || 'Album'; }
  else if (URL_RE.test(text)) kind = 'link';
  const chatType = String(m.chatType || (m.groupId ? 'group' : 'private')).toLowerCase();
  return {
    id,
    messageId: id,
    chatId: m.chatId ? String(m.chatId) : null,
    groupId: m.groupId ? String(idOf(m.groupId)) : null,
    chatType,
    isGroup: chatType === 'group' || Boolean(m.groupId),
    seq: Number(m.seq) > 0 ? Number(m.seq) : null,
    createdAt: toMs(m.createdAt),
    isMine,
    senderId: senderIdStr,
    senderName: sender?.fullName || '',
    senderUserName: sender?.userName || '',
    senderHidesContact: Boolean(sender?.hideContact),
    kind,
    snippet: snippet.replace(/\s+/g, ' ').slice(0, 300),
  };
};

// Clean a server page: drop hidden, map to rows, dedupe against `existing`.
export const cleanSearchResults = (results, { myUserId, clearedAt, existing = [] } = {}) => {
  const seen = new Set(existing.map((r) => r.id));
  const out = [];
  for (const m of Array.isArray(results) ? results : []) {
    if (isResultHidden(m, { myUserId, clearedAt })) continue;
    const row = toSearchRow(m, { myUserId });
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
};

// Clean a global page: like cleanSearchResults, but "Clear chat" is per chat
// (`clearedAtByChat`: chatId → ms).
export const cleanGlobalResults = (results, { myUserId, clearedAtByChat = {}, existing = [] } = {}) => {
  const seen = new Set(existing.map((r) => r.id));
  const out = [];
  for (const m of Array.isArray(results) ? results : []) {
    const cid = String(m?.chatId || '');
    const gid = m?.groupId ? String(idOf(m.groupId)) : '';
    const clearedAt = Number(clearedAtByChat[cid] || clearedAtByChat[gid] || 0);
    if (isResultHidden(m, { myUserId, clearedAt })) continue;
    const row = toSearchRow(m, { myUserId });
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
};

// Split `text` into [{ text, match }] parts for highlighting `query`
// (case-insensitive, regex-safe).
export const highlightParts = (text, query) => {
  const s = String(text || '');
  const q = String(query || '').trim();
  if (!q) return [{ text: s, match: false }];
  const lower = s.toLowerCase();
  const lq = q.toLowerCase();
  const parts = [];
  let i = 0;
  while (i <= s.length) {
    const j = lower.indexOf(lq, i);
    if (j < 0) break;
    if (j > i) parts.push({ text: s.slice(i, j), match: false });
    parts.push({ text: s.slice(j, j + q.length), match: true });
    i = j + q.length;
  }
  if (i < s.length) parts.push({ text: s.slice(i), match: false });
  return parts.length ? parts : [{ text: s, match: false }];
};

// Long snippets: keep the first match in view ("…around the match…").
export const snippetAroundMatch = (text, query, max = 90) => {
  const s = String(text || '');
  if (s.length <= max) return s;
  const q = String(query || '').trim().toLowerCase();
  const j = q ? s.toLowerCase().indexOf(q) : -1;
  if (j < 0 || j < max - q.length - 10) return `${s.slice(0, max).trimEnd()}…`;
  const start = Math.max(0, j - 30);
  const body = s.slice(start, start + max).trim();
  return `${start > 0 ? '…' : ''}${body}${start + max < s.length ? '…' : ''}`;
};

// Local (offline) search over loaded message objects. Same row shape.
export const localSearch = (messages, { query, type, dateFilter, myUserId, clearedAt, now = new Date() } = {}) => {
  const q = String(query || '').trim().toLowerCase();
  const r = resolveDateFilter(dateFilter, now);
  const rows = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.isDeleted || m.deletedForEveryone || m.deleteForEveryone) continue;
    const id = String(m.serverMessageId || m.messageId || m.id || m.tempId || '');
    if (!id) continue;
    const row = toSearchRow({
      ...m,
      messageId: id,
      messageType: m.messageType || m.type,
      senderId: { _id: idOf(m.senderId), fullName: m.senderName || '' },
      createdAt: m.timestamp || m.createdAt,
      mediaMeta: m.mediaMeta || (m.fileName ? { fileName: m.fileName } : m.payload?.fileName ? { fileName: m.payload.fileName } : null),
    }, { myUserId });
    if (Number(clearedAt) > 0 && row.createdAt && row.createdAt <= Number(clearedAt)) continue;
    if (type && row.kind !== type) continue;
    if (r?.from && row.createdAt < r.from.getTime()) continue;
    if (r?.to && row.createdAt > r.to.getTime()) continue;
    if (q && !row.snippet.toLowerCase().includes(q) && !String(m.text || '').toLowerCase().includes(q)) continue;
    if (!q && !type && !r) continue;
    rows.push(row);
  }
  rows.sort((a, b) => b.createdAt - a.createdAt);
  return rows;
};

export default {
  SEARCH_PAGE_LIMIT, SEARCH_TYPES, DATE_PRESETS, startOfDay, endOfDay, presetRange,
  resolveDateFilter, dateFilterLabel, hasSearchCriteria, buildSearchPayload,
  isResultHidden, toSearchRow, cleanSearchResults, highlightParts, snippetAroundMatch, localSearch,
  buildGlobalSearchPayload, resultChatKey, cleanGlobalResults,
};
