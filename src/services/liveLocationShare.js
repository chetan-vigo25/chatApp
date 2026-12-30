/**
 * Step 37 — running live-location shares (APP_HANDOFF_2026-12-23 §6, app work 3).
 *
 * App-wide, not tied to ChatScreen: a share keeps sending while the app is open,
 * whichever screen is showing. One GPS watcher feeds every running share.
 *
 *   send   message:send {location:{kind:'live', durationSec}}   (useChatLogic)
 *   ack    → onLiveShareAcked(tempId, messageId, ack)            (server id + liveUntil)
 *   move   location:live:update {messageId, lat, lng}           ≥ 5 s apart, on ≥ 10 m, else every 60 s
 *   stop   location:live:stop {messageId}
 *   end    liveUntil passed · LIVE_LOCATION_ENDED · MESSAGE_NOT_FOUND → share dropped
 *
 * Shares are kept in the per-account kv (wiped on logout) and picked up again
 * after an app restart. Background location is Step 39: without it the point
 * freezes while the app is in the background, and catches up on return.
 *
 * Every local change to a share's bubble goes through applyLocationPatch (SQLite
 * + a 'talkstry:location-patched' event the open chat listens to); Step 38's
 * incoming location:live:updated uses the same path.
 */
import { AppState, DeviceEventEmitter } from 'react-native';
import * as Location from 'expo-location';
import { kv } from './kvStorage';
import ChatDatabase from './ChatDatabase';
import { emitSocketEvent, getSocket, isSocketConnected, ensureSocketForCall } from '../Redux/Services/Socket/socket';
import { LIVE_LOCATION_TASK, setLiveLocationTaskHandler, isLiveLocationTaskAvailable } from './liveLocationTask';
import { LIVE_DURATIONS_SEC, readLocation, isLiveNow } from '../utils/locationMessage';

const STORE_KEY = 'live_location_shares_v1';
export const LOCATION_PATCHED_EVENT = 'talkstry:location-patched';
const SHARES_CHANGED_EVENT = 'talkstry:live-shares-changed';

const MIN_GAP_MS = 5000;        // never faster than this per share (server floor: 3 s)
const MIN_MOVE_M = 10;          // send on this much movement…
const KEEPALIVE_MS = 60000;     // …or this long after the last send, from the same GPS stream
const ENDED_CODES = ['LIVE_LOCATION_ENDED', 'MESSAGE_NOT_FOUND'];

let ownerId = null;
let shares = new Map(); // tempId → { tempId, messageId, chatId, liveUntil, lastSentAt, lastLat, lastLng }
let watcher = null;
let starting = false;
let expiryTimer = null;
let appStateSub = null;
let lastFix = null;
let watcherStarts = 0;
let initCalls = 0;

const toMs = (v) => {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};

const distanceM = (aLat, aLng, bLat, bLng) => {
  const R = 6371000;
  const r = (d) => (d * Math.PI) / 180;
  const dLat = r(bLat - aLat); const dLng = r(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
};

const ackCode = (res) => {
  const d = (res && typeof res.data === 'object' && res.data) || {};
  return String(d.code || d.errorCode || res?.code || res?.errorCode || '').toUpperCase() || null;
};
const ackOk = (res) => Boolean(res) && res.status !== false && res.success !== false && !res.error;

/** Live-share fields from a send ack (top level, data, or data.location). */
const liveFieldsOfAck = (ack) => {
  const d = (ack && typeof ack.data === 'object' && ack.data) || ack || {};
  const loc = (d.location && typeof d.location === 'object' && d.location)
    || (ack?.location && typeof ack.location === 'object' && ack.location) || {};
  return {
    liveUntil: toMs(loc.liveUntil ?? d.liveUntil ?? ack?.liveUntil),
    stoppedAt: toMs(loc.stoppedAt ?? d.stoppedAt ?? ack?.stoppedAt),
  };
};

const persist = () => {
  const list = [...shares.values()].map(({ tempId, messageId, chatId, liveUntil }) => ({ tempId, messageId, chatId, liveUntil }));
  kv.setItem(STORE_KEY, JSON.stringify(list)).catch(() => {});
  DeviceEventEmitter.emit(SHARES_CHANGED_EVENT);
};

/** Merge into the stored bubble + tell the open chat. Also Step 38's receive path. */
export const applyLocationPatch = async (ids, patch) => {
  const keys = [...new Set((ids || []).filter(Boolean).map(String))];
  if (!keys.length || !patch) return [];
  let rows = [];
  try { rows = await ChatDatabase.patchMessageLocation(keys, patch); } catch (_) { rows = []; }
  DeviceEventEmitter.emit(LOCATION_PATCHED_EVENT, { ids: keys, patch, rows });
  return rows;
};

const dropShare = (tempId, { markEnded = false } = {}) => {
  const s = shares.get(tempId);
  if (!s) return;
  shares.delete(tempId);
  persist();
  if (markEnded) applyLocationPatch([s.tempId, s.messageId], { stoppedAt: new Date().toISOString() });
  syncWatcher();
};

const pruneExpired = () => {
  const now = Date.now();
  for (const s of [...shares.values()]) {
    if (s.liveUntil && s.liveUntil <= now) dropShare(s.tempId);
  }
};

const scheduleExpiry = () => {
  if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
  const next = Math.min(...[...shares.values()].map((s) => s.liveUntil || Infinity));
  if (!Number.isFinite(next)) return;
  expiryTimer = setTimeout(() => { expiryTimer = null; pruneExpired(); scheduleExpiry(); }, Math.max(250, Math.min(next - Date.now() + 250, 2147000000)));
};

const sendUpdate = (s, lat, lng, { force = false, accuracy = null } = {}) => {
  if (!s.messageId) return; // still waiting for the send ack
  const now = Date.now();
  if (s.liveUntil && s.liveUntil <= now) { dropShare(s.tempId); return; }
  if (s.inFlight) return;
  const since = now - (s.lastSentAt || 0);
  if (since < MIN_GAP_MS) return;
  const moved = s.lastLat == null ? Infinity : distanceM(s.lastLat, s.lastLng, lat, lng);
  // Indoor fixes wander by their accuracy radius: a still phone must not look
  // like it is moving. Threshold = the fix's accuracy, kept within 10–50 m.
  const minMove = Math.max(MIN_MOVE_M, Math.min(Number(accuracy) || 0, 50));
  if (!force && moved < minMove && since < KEEPALIVE_MS) return;
  s.inFlight = true;
  s.lastSentAt = now;
  const sent = emitSocketEvent('location:live:update', { messageId: s.messageId, lat, lng }, (res) => {
    s.inFlight = false;
    if (!shares.has(s.tempId)) return;
    if (!ackOk(res)) {
      const code = ackCode(res);
      if (ENDED_CODES.includes(code)) dropShare(s.tempId, { markEnded: code === 'LIVE_LOCATION_ENDED' });
      return;
    }
    if (res?.throttled || res?.data?.throttled) return;
    s.lastLat = lat; s.lastLng = lng;
    const { liveUntil, stoppedAt } = liveFieldsOfAck(res);
    if (stoppedAt) { dropShare(s.tempId, { markEnded: true }); return; }
    if (liveUntil && liveUntil !== s.liveUntil) { s.liveUntil = liveUntil; persist(); scheduleExpiry(); }
    applyLocationPatch([s.tempId, s.messageId], { lat, lng, lastUpdatedAt: new Date().toISOString() });
  }, { queueIfOffline: false });
  if (!sent) { s.inFlight = false; s.lastSentAt = 0; reviveSocketForShare(); } // offline: retry on the next fix
};

const onFix = (pos) => {
  const lat = Number(pos?.coords?.latitude); const lng = Number(pos?.coords?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const accuracy = Number(pos?.coords?.accuracy);
  lastFix = { lat, lng, at: Date.now() };
  for (const s of shares.values()) sendUpdate(s, lat, lng, { accuracy: Number.isFinite(accuracy) ? accuracy : null });
};

setLiveLocationTaskHandler((pos) => onFix(pos));

// In the background nothing else revives a dropped socket (foreground does it
// in setupAppStateListener). At most once per 30 s while a share needs it.
let lastRevive = 0;
const reviveSocketForShare = () => {
  const now = Date.now();
  if (now - lastRevive < 30000) return;
  lastRevive = now;
  ensureSocketForCall().catch(() => {});
};

const stopWatcher = () => {
  if (watcher) { try { watcher.remove(); } catch (_) {} watcher = null; }
};

// Background updates (plugins/withLiveLocationBackground): Android foreground
// service with a notification, iOS background mode + blue pill — both on the
// while-in-use permission, started while the app is in the foreground.
const BG_OPTIONS = {
  accuracy: Location.Accuracy.High,
  timeInterval: MIN_GAP_MS,
  distanceInterval: 0,
  deferredUpdatesInterval: 0,
  pausesUpdatesAutomatically: false,
  showsBackgroundLocationIndicator: true,
  activityType: Location.ActivityType ? Location.ActivityType.Other : undefined,
  foregroundService: {
    notificationTitle: 'Sharing live location',
    notificationBody: 'Tap to open TalksTry',
    notificationColor: '#03574f',
    killServiceOnDestroy: false,
  },
};

let bgMode = false; // diagnostics: the running source is the background task
const startBackgroundUpdates = async () => {
  if (!isLiveLocationTaskAvailable()) return null;
  try {
    await Location.startLocationUpdatesAsync(LIVE_LOCATION_TASK, BG_OPTIONS);
    bgMode = true;
    return {
      remove: () => {
        bgMode = false;
        Location.hasStartedLocationUpdatesAsync(LIVE_LOCATION_TASK)
          .then((on) => (on ? Location.stopLocationUpdatesAsync(LIVE_LOCATION_TASK) : null))
          .catch(() => {});
      },
    };
  } catch (_) {
    return null; // no background mode / service in this binary → foreground watcher
  }
};

/** A task left running by an earlier run with nothing to share: stop it. */
const stopOrphanBackgroundUpdates = () => {
  if (!isLiveLocationTaskAvailable() || shares.size || watcher) return;
  Location.hasStartedLocationUpdatesAsync(LIVE_LOCATION_TASK)
    .then((on) => (on && !shares.size && !watcher ? Location.stopLocationUpdatesAsync(LIVE_LOCATION_TASK) : null))
    .catch(() => {});
};

const startWatcher = async () => {
  if (watcher || starting) return;
  starting = true;
  try {
    // Never prompt from here (resume after restart): the picker asked already.
    const perm = await Location.getForegroundPermissionsAsync();
    if (perm?.status !== 'granted' || !shares.size) return;
    watcherStarts += 1;
    // Background task first (keeps going when the app is minimised); the plain
    // foreground watcher only when that is unavailable.
    watcher = await startBackgroundUpdates();
    if (!watcher) {
      watcher = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.High, distanceInterval: 0, timeInterval: MIN_GAP_MS },
        onFix,
      );
    }
    if (!shares.size) stopWatcher();
  } catch (_) {
    watcher = null;
  } finally {
    starting = false;
  }
};

function syncWatcher() {
  scheduleExpiry();
  if (shares.size) startWatcher();
  else stopWatcher();
}

const onAppState = (st) => {
  if (st !== 'active' || !shares.size) return;
  pruneExpired();
  syncWatcher();
  // Back from the background: the point froze meanwhile — send the newest fix now.
  if (lastFix) for (const s of shares.values()) sendUpdate(s, lastFix.lat, lastFix.lng, { force: true });
};

/** Load this account's running shares (after login / restart). Same user → no-op. */
export const initLiveLocation = async (userId) => {
  const uid = userId ? String(userId) : null;
  initCalls += 1;
  if (uid === ownerId) return;
  resetLiveLocation();
  ownerId = uid;
  if (!uid) return;
  if (!appStateSub) appStateSub = AppState.addEventListener('change', onAppState);
  let list = [];
  try { list = JSON.parse((await kv.getItem(STORE_KEY)) || '[]'); } catch (_) { list = []; }
  if (ownerId !== uid) return;
  const now = Date.now();
  (Array.isArray(list) ? list : []).forEach((s) => {
    if (s && s.tempId && (!s.liveUntil || s.liveUntil > now)) {
      shares.set(String(s.tempId), {
        tempId: String(s.tempId), messageId: s.messageId || null, chatId: s.chatId || null,
        liveUntil: toMs(s.liveUntil), lastSentAt: 0, lastLat: null, lastLng: null,
      });
    }
  });
  persist();
  syncWatcher();
  stopOrphanBackgroundUpdates();
};

/** Logout / account switch: forget everything in memory (the kv copy is per-account). */
export function resetLiveLocation() {
  stopWatcher();
  if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
  shares = new Map();
  lastFix = null;
  ownerId = null;
  DeviceEventEmitter.emit(SHARES_CHANGED_EVENT);
}

/** A live share was just sent (optimistic, before the ack). */
export const registerLiveShare = ({ tempId, chatId, durationSec, lat, lng }) => {
  if (!tempId) return;
  const dur = LIVE_DURATIONS_SEC.includes(Number(durationSec)) ? Number(durationSec) : 900;
  shares.set(String(tempId), {
    tempId: String(tempId), messageId: null, chatId: chatId || null,
    liveUntil: Date.now() + dur * 1000, lastSentAt: Date.now(),
    lastLat: Number(lat), lastLng: Number(lng),
  });
  persist();
  syncWatcher();
};

/** The send ack: the server id the update/stop events need, and the real liveUntil. */
export const onLiveShareAcked = (tempId, messageId, ack) => {
  const s = tempId ? shares.get(String(tempId)) : null;
  if (!s || !messageId) return;
  const { liveUntil, stoppedAt } = liveFieldsOfAck(ack);
  if (stoppedAt) { dropShare(s.tempId); return; }
  const changed = s.messageId !== String(messageId) || (liveUntil && liveUntil !== s.liveUntil);
  s.messageId = String(messageId);
  if (liveUntil) s.liveUntil = liveUntil;
  if (changed) { persist(); scheduleExpiry(); }
};

/** The send failed for good: nothing to keep sharing. */
export const onLiveShareFailed = (tempId) => { if (tempId) dropShare(String(tempId)); };

const findShare = (ids) => {
  const keys = (ids || []).filter(Boolean).map(String);
  for (const s of shares.values()) {
    if (keys.includes(s.tempId) || (s.messageId && keys.includes(s.messageId))) return s;
  }
  return null;
};

/** Is this message (any of its ids) a share running on THIS phone? */
export const isSharingHere = (ids) => Boolean(findShare(ids));

/**
 * "Stop sharing". Works for a share started on another device too (the server
 * knows it by messageId). The bubble shows ended at once.
 */
export const stopLiveShare = async (ids) => {
  const keys = [...new Set((ids || []).filter(Boolean).map(String))];
  const s = findShare(keys);
  const messageId = s?.messageId || keys.find((k) => !/^temp_/.test(k)) || null;
  if (s) { shares.delete(s.tempId); persist(); syncWatcher(); }
  await applyLocationPatch([...keys, s?.tempId, s?.messageId], { stoppedAt: new Date().toISOString() });
  if (!messageId) return { ok: false, code: 'NO_SERVER_ID' };
  return new Promise((resolve) => {
    emitSocketEvent('location:live:stop', { messageId }, (res) => {
      resolve({ ok: ackOk(res), code: ackCode(res) });
    }, { dedupeKey: `live-stop:${messageId}` });
    // Queued while offline: it flushes on reconnect; don't hold the UI.
    setTimeout(() => resolve({ ok: true, queued: true }), 4000);
  });
};

export const subscribeLiveShares = (cb) => {
  const sub = DeviceEventEmitter.addListener(SHARES_CHANGED_EVENT, cb);
  return () => sub.remove();
};

export const getLiveShares = () => [...shares.values()].map(({ tempId, messageId, chatId, liveUntil }) => ({ tempId, messageId, chatId, liveUntil }));

// ── Step 38: receiving ─────────────────────────────────────────────────────

const LIVE_FIELDS = ['lat', 'lng', 'lastUpdatedAt', 'liveUntil', 'stoppedAt', 'kind'];
const pickLive = (loc) => {
  const out = {};
  if (!loc || typeof loc !== 'object') return out;
  LIVE_FIELDS.forEach((k) => { if (loc[k] !== undefined && loc[k] !== null) out[k] = loc[k]; });
  return out;
};

/**
 * location:live:updated {messageId, chatId, chatType, groupId, senderId, mediaUrl, location}
 * — someone's share moved or stopped (also the echo of my own). Patch the row;
 * a stop of a share running on THIS phone (from my other device / web) ends it here too.
 */
export const onRemoteLiveUpdate = (raw) => {
  const p = (raw && typeof raw.data === 'object' && raw.data && raw.data.messageId) ? raw.data : (raw || {});
  const messageId = p.messageId || p._id;
  const loc = pickLive(p.location);
  if (!messageId || !Object.keys(loc).length) return;
  applyLocationPatch([messageId, p._id, p.clientMessageId], loc);
  if (loc.stoppedAt) {
    const s = findShare([messageId, p.clientMessageId]);
    if (s) { shares.delete(s.tempId); persist(); syncWatcher(); }
  }
};

const CATCHUP_GAP_MS = 15000;
const lastCatchUp = new Map(); // chatId → ms

const searchLocations = (chatId) => new Promise((resolve) => {
  const socket = getSocket();
  if (!socket || !isSocketConnected()) { resolve(null); return; }
  let done = false;
  const t = setTimeout(() => { if (!done) { done = true; resolve(null); } }, 10000);
  socket.emit('message:search', { chatId: String(chatId), query: '', type: 'location', limit: 20 }, (ack) => {
    if (done) return;
    done = true; clearTimeout(t);
    resolve(ack && ack.status !== false && Array.isArray(ack?.data?.results) ? ack.data.results : null);
  });
});

/**
 * Catch up a chat's live shares missed while closed/offline: ONE message:search
 * (type location), only when a share there still looks live locally. Not polled:
 * runs on chat open, reconnect and foreground, at most once per 15 s per chat.
 */
export const catchUpLiveLocations = async (chatId, { force = false } = {}) => {
  if (!chatId) return 0;
  const key = String(chatId);
  const now = Date.now();
  if (!force && now - (lastCatchUp.get(key) || 0) < CATCHUP_GAP_MS) return 0;
  let rows = [];
  try { rows = await ChatDatabase.getLocationRows(key, 40); } catch (_) { rows = []; }
  if (!rows.some((r) => isLiveNow(readLocation(r)))) return 0;
  lastCatchUp.set(key, now);
  const results = await searchLocations(key);
  if (!results) { lastCatchUp.delete(key); return 0; }
  let n = 0;
  for (const m of results) {
    const loc = pickLive(m && m.location);
    if (loc.kind !== 'live') continue;
    await applyLocationPatch([m.messageId, m._id, m.clientMessageId], loc);
    n += 1;
  }
  return n;
};

/** Reconnect / foreground: every chat with a share that looks live locally (≤ 5). */
export const catchUpAllLiveLocations = async () => {
  let chats = [];
  try { chats = await ChatDatabase.getChatsWithLiveLocation(Date.now() - 9 * 3600 * 1000); } catch (_) { chats = []; }
  for (const c of chats.slice(0, 5)) {
    try { await catchUpLiveLocations(c); } catch (_) {}
  }
};

// Dev-only probe for device tests: counts and ids, never coordinates.
if (typeof __DEV__ !== 'undefined' && __DEV__) {
  globalThis.__liveLoc = () => ({
    shares: [...shares.values()].map((s) => ({ t: s.tempId.slice(-6), m: String(s.messageId || '').slice(-6), until: s.liveUntil })),
    watching: Boolean(watcher), bg: bgMode, watcherStarts, initCalls, owner: ownerId ? ownerId.slice(-6) : null,
  });
}

export default {
  initLiveLocation, resetLiveLocation, registerLiveShare, onLiveShareAcked, onLiveShareFailed,
  stopLiveShare, isSharingHere, subscribeLiveShares, getLiveShares, applyLocationPatch, LOCATION_PATCHED_EVENT,
  onRemoteLiveUpdate, catchUpLiveLocations, catchUpAllLiveLocations,
};
