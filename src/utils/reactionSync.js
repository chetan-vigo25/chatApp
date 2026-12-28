// utils/reactionSync.js
// Shared reaction rules for the open chat (useChatLogic) and the app-wide
// listener (RealtimeChatContext).
//
// 1. Own reaction from ANOTHER device (server handoff 23-Dec §3): an event whose
//    userId is me must still be applied — it may come from my web browser.
//    It is skipped only while THIS phone is waiting for the answer to its own
//    tap (the optimistic state is already on screen; applying the echo of an
//    older tap would flicker the bubble back). The pending registry below is
//    module-level so both listeners see the same taps.
// 2. Missing vs empty (Step 6 rule): an event that carries `reactions: []` (or
//    `{}`) means "nobody reacts any more" → clear. A missing field means
//    "unknown" → fall back to the incremental emoji/userId fields.
// 3. A reaction that arrives while its chat is NOT open is written to SQLite
//    here, so opening the chat later shows it.
import ChatDatabase from '../services/ChatDatabase';
import ChatCache from '../services/ChatCache';
import { sanitizeReactions, isExplicitEmptyReactions } from './reactionShape';

const sameId = (a, b) => a != null && b != null && String(a) === String(b);

// Shape helpers live in reactionShape (no imports) so ChatDatabase can use
// them without a circular import.
export { sanitizeReactions, isExplicitEmptyReactions, normalizeStoredReactions } from './reactionShape';
// One-reaction-per-user incremental change on a MAP copy.
export const applyIncrementalReaction = (reactions, { userId, emoji, action }) => {
  const out = {};
  for (const [k, v] of Object.entries(reactions || {})) {
    if (/^\d+$/.test(k) || !k || k === 'undefined' || k === 'null') continue;
    if (v && Array.isArray(v.users)) out[k] = { count: v.users.length, users: [...v.users] };
  }
  const uid = String(userId);
  if (action === 'remove') {
    if (out[emoji]) {
      out[emoji].users = out[emoji].users.filter((u) => String(u) !== uid);
      out[emoji].count = out[emoji].users.length;
      if (out[emoji].count === 0) delete out[emoji];
    }
    return out;
  }
  for (const k of Object.keys(out)) {
    out[k].users = out[k].users.filter((u) => String(u) !== uid);
    out[k].count = out[k].users.length;
    if (out[k].count === 0) delete out[k];
  }
  const entry = out[emoji] || { count: 0, users: [] };
  entry.users.push(uid);
  entry.count = entry.users.length;
  out[emoji] = entry;
  return out;
};

// ── Pending own taps ───────────────────────────────────────────────────────
// id → { seq, until }. Every id a message is known by is registered (local
// id, server UUID, temp id) because events carry the UUID while the tap may
// have used another id.
const pending = new Map();
let tapSeq = 0;
const PENDING_MAX_MS = 10000; // no answer within 10s → stop skipping
const SETTLE_GRACE_MS = 1500; // the broadcast may land just after the ack

const idsOf = (ids) => (Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String);

// Returns the tap's sequence number (pass it back to settleReactionTap).
export const markReactionTap = (ids) => {
  tapSeq += 1;
  const seq = tapSeq;
  const until = Date.now() + PENDING_MAX_MS;
  for (const id of idsOf(ids)) pending.set(id, { seq, until });
  return seq;
};

// The ack for tap `seq` arrived: stop skipping shortly after — unless a newer
// tap on the same message is still in flight.
export const settleReactionTap = (ids, seq) => {
  const until = Date.now() + SETTLE_GRACE_MS;
  for (const id of idsOf(ids)) {
    const p = pending.get(id);
    if (p && p.seq === seq) pending.set(id, { seq, until: Math.min(p.until, until) });
  }
};

// True while this phone waits for its own tap on any of these ids.
export const isReactionTapPending = (ids) => {
  const now = Date.now();
  for (const id of idsOf(ids)) {
    const p = pending.get(id);
    if (!p) continue;
    if (p.until > now) return true;
    pending.delete(id);
  }
  return false;
};

// Is `seq` still the newest tap on these ids? (An older tap's ack must not
// overwrite a newer optimistic state.)
export const isLatestReactionTap = (ids, seq) => {
  for (const id of idsOf(ids)) {
    const p = pending.get(id);
    if (p && p.seq > seq) return false;
  }
  return true;
};

// ── Event parsing ──────────────────────────────────────────────────────────
// Every reaction event shape (group + 1:1, nested or flat).
//   fullMap: normalized map, {} for an explicit empty list, null if absent.
export const parseReactionEvent = (data, forcedAction = null) => {
  const s = data?.data || data || {};
  const ids = [s.messageId, s.message, s._id, s.id, s.clientMessageId, data?.messageId]
    .filter((x) => typeof x === 'string' || typeof x === 'number')
    .map(String);
  const raw = s.reactions !== undefined ? s.reactions : data?.reactions;
  let fullMap = null;
  if (isExplicitEmptyReactions(raw)) fullMap = {};
  else if (raw && typeof raw === 'object') fullMap = sanitizeReactions(raw);
  const emoji = s.emoji || data?.emoji || null;
  return {
    ids: [...new Set(ids)],
    chatId: s.chatId || s.chat || null,
    groupId: s.groupId || data?.groupId || null,
    userId: s.userId || data?.userId || s.user || s.reactedBy || data?.senderId || null,
    emoji,
    action: forcedAction || s.action || data?.action || (emoji ? 'add' : null),
    fullMap,
  };
};

// Decide what an event means for this phone. Returns
//   { skip: true } | { reactions } (full replace) | { incremental: {userId, emoji, action} }
export const resolveReactionEvent = (evt, currentUserId) => {
  if (!evt || !evt.ids.length) return { skip: true };
  const isMine = evt.userId && sameId(evt.userId, currentUserId);
  // My own tap still in flight on this phone: the screen already shows it.
  if (isMine && isReactionTapPending(evt.ids)) return { skip: true };
  // A full map from the server is authoritative for everyone (also when it
  // carries no userId). An explicit empty list clears.
  if (evt.fullMap) return { reactions: evt.fullMap };
  // A pending tap whose event has no userId (bare success echo) — skip.
  if (!evt.userId) return { skip: true };
  if (!evt.emoji) return { skip: true };
  return { incremental: { userId: evt.userId, emoji: evt.emoji, action: evt.action === 'remove' ? 'remove' : 'add' } };
};

// ── Closed chat → SQLite ───────────────────────────────────────────────────
// For a chat that is not open. `isChatOpen(chatId)` lets the caller skip the
// chat the open screen already handles. Returns true when a row was written.
export const applyReactionEventToStore = async (data, { currentUserId, isChatOpen, forcedAction } = {}) => {
  const evt = parseReactionEvent(data, forcedAction);
  const decision = resolveReactionEvent(evt, currentUserId);
  if (decision.skip) return false;
  let row = null;
  let rowId = null;
  for (const id of evt.ids) {
    // eslint-disable-next-line no-await-in-loop
    row = await ChatDatabase.getMessage(id).catch(() => null);
    if (row) { rowId = id; break; }
  }
  if (!row) return false; // never stored on this phone — history sync brings it
  if (typeof isChatOpen === 'function' && isChatOpen(row.chatId)) return false;
  let next;
  if (decision.reactions) {
    next = decision.reactions;
  } else {
    const current = (row.reactions && typeof row.reactions === 'object' && !Array.isArray(row.reactions))
      ? row.reactions
      : (sanitizeReactions(row.reactions) || {});
    next = applyIncrementalReaction(current, decision.incremental);
  }
  const hasAny = Object.keys(next).length > 0;
  await ChatDatabase.updateReactions(rowId, hasAny ? next : {});
  // The in-memory chat cache would otherwise win over SQLite when the chat
  // is opened next (refresh merges the cached copy).
  try { ChatCache.updateMessage(row.chatId, rowId, { reactions: hasAny ? next : undefined }); } catch { /* best-effort */ }
  return true;
};
