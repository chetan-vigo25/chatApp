/**
 * Chat lock (a password per chat) — the ONE place that knows which chats are
 * locked and which of them this session has opened.
 *
 * Server contract (APP_HANDOFF_2026-12-23 §3):
 *   GET  user/chat-lock         → data: { chatIds, recovery }
 *   POST user/chat-lock/verify  { chatId, password } → 200 = open it
 *   POST user/chat-lock/lock | change-password | remove | forgot/send-otp | forgot/reset (Step 31)
 *   socket chat:lock:updated    { chatId, isLocked, updatedAt } (all my devices)
 *   chat list rows carry `isLocked`.
 *
 * Sources, all event-driven (no polling): boot / user change, app foreground,
 * socket (re)connect, every chat-list row that carries `isLocked`, and
 * chat:lock:updated.
 *
 * The LOCKED id list is cached per account (kv), so a cold start from a push
 * while offline still asks for the password. "Opened" (unlocked) lives in
 * memory only and is dropped when the user leaves the chat or the app goes to
 * the background. The password is never stored and never logged.
 */
import { AppState } from 'react-native';
// Lazy: this module is also imported by the headless push handler.
const apiCall = (...args) => require('../Config/Https').apiCall(...args);
import { kv } from './kvStorage';
import { getCurrentUserId, subscribeCurrentUser } from './currentUser';

const CACHE_KEY = 'chat_lock_ids_v1';
// A list row older than a lock event must not undo it (a snapshot taken just
// before the lock arrives after it).
const EVENT_WINS_MS = 15000;

const sid = (v) => (v == null ? '' : String(v?._id || v?.id || v).trim());

let locked = new Set();
let known = false; // true once a server answer or the cache was read
let serverAnswered = false; // a GET succeeded for this account this session
let ownerId = null;
let unlocked = new Set();
const eventAt = new Map(); // chatId → ms of the last chat:lock:updated / local change
const listeners = new Set();
let inflight = null;
let recovery = null; // GET data.recovery: { accountPassword, otp, otpTo }

const notify = () => {
  listeners.forEach((cb) => { try { cb(); } catch (_) { /* listener error */ } });
};

const persist = () => {
  const ids = [...locked];
  kv.setItem(CACHE_KEY, JSON.stringify(ids)).catch(() => {});
};

const setLockedState = (chatId, isLocked) => {
  const id = sid(chatId);
  if (!id) return false;
  const had = locked.has(id);
  if (isLocked && !had) locked.add(id);
  else if (!isLocked && had) locked.delete(id);
  else return false;
  if (isLocked) unlocked.delete(id);
  else {
    // Lock removed: its saved fingerprint password is useless now.
    try { require('./chatLockVault').forgetChatPassword(id); } catch (_) { /* */ }
  }
  return true;
};

const loadCache = async () => {
  const me = sid(getCurrentUserId());
  try {
    const raw = await kv.getItem(CACHE_KEY);
    if (sid(getCurrentUserId()) !== me) return; // account switched meanwhile
    if (known) return; // the server already answered
    const ids = raw ? JSON.parse(raw) : null;
    if (Array.isArray(ids)) {
      locked = new Set(ids.map(sid).filter(Boolean));
      known = true;
      notify();
    }
  } catch (_) { /* no cache */ }
};

const resetForUser = (userId) => {
  const next = sid(userId) || null;
  if (next === ownerId) return; // same user re-announced: keep state
  ownerId = next;
  locked = new Set();
  unlocked = new Set();
  eventAt.clear();
  recovery = null;
  known = false;
  serverAnswered = false;
  notify();
  if (next) {
    loadCache();
    refreshChatLocks();
  }
};

/** GET the lock list. Single-flight; failures keep the last known list. */
export const refreshChatLocks = () => {
  if (!sid(getCurrentUserId())) return Promise.resolve(false);
  if (inflight) return inflight;
  const me = sid(getCurrentUserId());
  const startedAt = Date.now();
  inflight = (async () => {
    try {
      const res = await apiCall('GET', 'user/chat-lock', {}, { silent: true });
      if (sid(getCurrentUserId()) !== me) return false;
      const ids = Array.isArray(res?.data?.chatIds) ? res.data.chatIds.map(sid).filter(Boolean) : null;
      if (!ids) return false;
      const rec = res?.data?.recovery;
      if (rec && typeof rec === 'object') {
        recovery = { accountPassword: rec.accountPassword === true, otp: rec.otp === true, otpTo: rec.otpTo || null };
      }
      const next = new Set(ids);
      // A lock event that landed while this request was in flight is newer.
      eventAt.forEach((at, id) => {
        if (at >= startedAt) {
          if (locked.has(id)) next.add(id); else next.delete(id);
        }
      });
      let changed = !known || next.size !== locked.size;
      if (!changed) next.forEach((id) => { if (!locked.has(id)) changed = true; });
      locked.forEach((id) => { if (!next.has(id)) unlocked.delete(id); });
      next.forEach((id) => { if (!locked.has(id)) unlocked.delete(id); });
      locked = next;
      known = true;
      serverAnswered = true;
      if (changed) { persist(); notify(); }
      return true;
    } catch (_) {
      return false;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
};

/**
 * Chat-list rows (socket chat:list or REST). A row can only ADD a lock: list
 * snapshots (the Redux REST list above all) are re-applied long after they
 * were fetched, and a stale `isLocked: false` silently unlocked a chat that
 * had been locked since. Removals come from GET and chat:lock:updated only.
 * Once GET has answered this session, rows are ignored altogether (a stale
 * `true` would re-lock a chat whose lock was removed); they only matter on a
 * cold start before the network answers. A stale `true` also heals itself:
 * verify answers NOT_LOCKED. The same array object is never applied twice.
 */
const seenRowArrays = new WeakSet();
export const applyChatLockRows = (rows) => {
  if (serverAnswered || !Array.isArray(rows) || !rows.length) return;
  if (seenRowArrays.has(rows)) return;
  seenRowArrays.add(rows);
  const now = Date.now();
  let changed = false;
  rows.forEach((row) => {
    if (!row || typeof row !== 'object' || row.isLocked !== true) return;
    const id = sid(row.chatId || row._id || row.groupId);
    if (!id) return;
    if (now - (eventAt.get(id) || 0) < EVENT_WINS_MS) return;
    if (setLockedState(id, true)) changed = true;
  });
  if (changed) { persist(); notify(); }
};

/** socket chat:lock:updated (or a local lock/unlock call that succeeded). */
export const applyChatLockUpdate = (payload) => {
  const src = payload?.data && typeof payload.data === 'object' ? payload.data : payload;
  const id = sid(src?.chatId);
  if (!id || typeof src?.isLocked !== 'boolean') return;
  eventAt.set(id, Date.now());
  if (setLockedState(id, src.isLocked)) { persist(); notify(); }
};

export const isChatLocked = (chatId) => {
  const id = sid(chatId);
  return Boolean(id && locked.has(id));
};
export const isChatLockKnown = () => known;
/** Mark a chat opened for this session (after a successful verify). */
export const markChatUnlocked = (chatId) => {
  const id = sid(chatId);
  if (!id || unlocked.has(id)) return;
  unlocked.add(id);
  notify();
};
/**
 * For code that may run headless (a killed app's notification handler), where
 * the store was never started: falls back to the per-account cached list.
 */
export const isChatLockedCached = async (chatId) => {
  const id = sid(chatId);
  if (!id) return false;
  if (known) return locked.has(id);
  try {
    const raw = await kv.getItem(CACHE_KEY);
    const ids = raw ? JSON.parse(raw) : [];
    return Array.isArray(ids) && ids.map(sid).includes(id);
  } catch (_) {
    return false;
  }
};
export const isChatUnlocked = (chatId) => unlocked.has(sid(chatId));
/** Forget "opened" for one chat (left it) or every chat (background). */
export const relockChat = (chatId) => {
  if (unlocked.delete(sid(chatId))) notify();
};
export const relockAllChats = () => {
  if (!unlocked.size) return;
  unlocked = new Set();
  notify();
};

export const subscribeChatLocks = (cb) => {
  if (typeof cb !== 'function') return () => {};
  listeners.add(cb);
  return () => listeners.delete(cb);
};

// Rejections from apiCall carry the server envelope (or a network error).
const lockError = (err) => {
  const body = err && typeof err === 'object' ? err : {};
  const data = body.data && typeof body.data === 'object' ? body.data : {};
  const errorCode = body.errorCode || data.errorCode || null;
  const num = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    ok: false,
    errorCode,
    attemptsLeft: num(body.attemptsLeft ?? data.attemptsLeft),
    retryAfterSeconds: num(body.retryAfterSeconds ?? data.retryAfterSeconds),
    network: !errorCode && !body.statusCode,
  };
};

const post = (path, body) => apiCall('POST', `user/chat-lock/${path}`, body, { silent: true });

/**
 * POST verify. Resolves { ok: true } or { ok: false, errorCode, attemptsLeft,
 * retryAfterSeconds, network }. Never logs or keeps the password.
 */
export const verifyChatLock = async (chatId, password, { open = true } = {}) => {
  const id = sid(chatId);
  if (!id || !password) return { ok: false, errorCode: 'INVALID_PASSWORD' };
  try {
    await post('verify', { chatId: id, password: String(password) });
    if (open) markChatUnlocked(id);
    return { ok: true };
  } catch (err) {
    const res = lockError(err);
    if (res.errorCode === 'NOT_LOCKED') {
      // Unlocked elsewhere: nothing to ask for any more.
      applyChatLockUpdate({ chatId: id, isLocked: false });
      return { ok: true };
    }
    return res;
  }
};

// ── Step 31: lock / change / remove / forgot ────────────────────────────────
export const CHAT_LOCK_MIN = 4;
export const CHAT_LOCK_MAX = 64;
const validPw = (pw) => typeof pw === 'string' && pw.length >= CHAT_LOCK_MIN && pw.length <= CHAT_LOCK_MAX;

/**
 * Lock a chat. If the user is inside it (its gate is mounted, e.g. info opened
 * from the chat) it stays OPEN until they leave it or the app goes to the
 * background; otherwise (chat-list long-press, info from contacts) it is
 * locked at once. Our own chat:lock:updated echo then changes nothing.
 */
// Chats whose ChatLockGate is mounted right now (the user is inside them).
const openGates = new Map(); // chatId → count
/** ChatLockGate calls this while mounted; returns the cleanup. */
export const registerOpenChatGate = (ids) => {
  const list = (Array.isArray(ids) ? ids : []).map(sid).filter(Boolean);
  list.forEach((id) => openGates.set(id, (openGates.get(id) || 0) + 1));
  return () => list.forEach((id) => {
    const n = (openGates.get(id) || 0) - 1;
    if (n > 0) openGates.set(id, n); else openGates.delete(id);
  });
};

export const lockChat = async (chatId, password) => {
  const id = sid(chatId);
  if (!id || !validPw(password)) return { ok: false, errorCode: 'INVALID_PASSWORD' };
  try {
    await post('lock', { chatId: id, password });
  } catch (err) {
    const res = lockError(err);
    if (res.errorCode !== 'ALREADY_LOCKED') return res;
    refreshChatLocks();
    return res;
  }
  eventAt.set(id, Date.now());
  setLockedState(id, true);
  if (openGates.has(id)) unlocked.add(id);
  persist();
  notify();
  return { ok: true };
};

export const changeChatLockPassword = async (chatId, password, newPassword) => {
  const id = sid(chatId);
  if (!id || !password) return { ok: false, errorCode: 'INVALID_PASSWORD' };
  if (!validPw(newPassword)) return { ok: false, errorCode: 'INVALID_NEW_PASSWORD' };
  try {
    await post('change-password', { chatId: id, password, newPassword });
    return { ok: true };
  } catch (err) {
    const res = lockError(err);
    if (res.errorCode === 'NOT_LOCKED') applyChatLockUpdate({ chatId: id, isLocked: false });
    return res;
  }
};

export const removeChatLock = async (chatId, password) => {
  const id = sid(chatId);
  if (!id || !password) return { ok: false, errorCode: 'INVALID_PASSWORD' };
  try {
    await post('remove', { chatId: id, password });
  } catch (err) {
    const res = lockError(err);
    if (res.errorCode !== 'NOT_LOCKED') return res;
  }
  applyChatLockUpdate({ chatId: id, isLocked: false });
  return { ok: true };
};

/** SMS a reset code to the account's own number. */
export const sendChatLockOtp = async (chatId) => {
  const id = sid(chatId);
  if (!id) return { ok: false, errorCode: 'CHAT_NOT_FOUND' };
  try {
    const res = await post('forgot/send-otp', { chatId: id });
    const d = res?.data && typeof res.data === 'object' ? res.data : {};
    return { ok: true, otpTo: d.otpTo || recovery?.otpTo || null };
  } catch (err) {
    return lockError(err);
  }
};

/** Remove the lock with an SMS code ({ otp }) or the account password ({ accountPassword }). */
export const resetChatLock = async (chatId, { otp, accountPassword } = {}) => {
  const id = sid(chatId);
  if (!id) return { ok: false, errorCode: 'CHAT_NOT_FOUND' };
  const body = otp ? { chatId: id, otp: String(otp) } : { chatId: id, accountPassword: String(accountPassword || '') };
  try {
    await post('forgot/reset', body);
  } catch (err) {
    const res = lockError(err);
    if (res.errorCode !== 'NOT_LOCKED') return res;
  }
  applyChatLockUpdate({ chatId: id, isLocked: false });
  return { ok: true };
};

/** { accountPassword, otp, otpTo } from the last GET, or null. */
export const getChatLockRecovery = () => recovery;

// ── wiring ───────────────────────────────────────────────────────────────────
let started = false;
/** Idempotent; called once from RealtimeChatContext. */
export const startChatLockStore = () => {
  if (started) return;
  started = true;
  subscribeCurrentUser((userId) => resetForUser(userId));
  resetForUser(getCurrentUserId());
  let prev = AppState.currentState;
  AppState.addEventListener('change', (next) => {
    if (next === 'background') {
      // A system picker (photo/camera/document) also backgrounds the app on
      // Android: the App Lock suspend guard says when that is happening.
      let suspended = false;
      try { suspended = require('./appLockGuard').isAppLockSuspended(); } catch (_) { /* */ }
      if (!suspended) {
        relockAllChats();
        try { require('./chatLockVault').lockChatVault(); } catch (_) { /* */ }
      }
    }
    if (next === 'active' && prev !== 'active') refreshChatLocks();
    prev = next;
  });
};

export default {
  startChatLockStore, refreshChatLocks, applyChatLockRows, applyChatLockUpdate,
  isChatLocked, isChatLockKnown, isChatUnlocked, relockChat, relockAllChats,
  subscribeChatLocks, verifyChatLock, markChatUnlocked, isChatLockedCached,
  lockChat, registerOpenChatGate, changeChatLockPassword, removeChatLock, sendChatLockOtp, resetChatLock, getChatLockRecovery,
};
