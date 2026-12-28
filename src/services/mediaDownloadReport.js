// Shared "I downloaded this media" report → the sender's tick turns blue.
//
// This used to live inside useChatLogic, so only an OPEN chat could report a
// download, and the retry queue only flushed while some chat was open. It is
// now one app-wide service so any download path (open chat today; auto-download,
// the gallery screen and closed chats later) reports the same way.
//
// Wire format is unchanged: socket event `message:media:update` with
// { messageId, chatId, deviceId, isMediaDownloaded: true }; success is the
// matching ack OR the matching `message:media:update:response`.
//
// The queue is persisted per user under the SAME AsyncStorage key the hook
// used (`media_status_update_queue_<userId>`), so reports pending from the old
// code still go out. A failed item is retried with exponential backoff on the
// next trigger (enqueue, socket (re)connect, network back) — no polling timer.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSocket, isSocketConnected, isSocketAuthed, subscribeSocketState } from '../Redux/Services/Socket/socket';
import { getCurrentUserId } from './currentUser';

const QUEUE_KEY_PREFIX = 'media_status_update_queue';
const ACK_TIMEOUT_MS = 9000;
const MAX_RETRIES = 5;
const BASE_RETRY_DELAY_MS = 2000;
// After a reconnect the server must bind the user before an emit is accepted.
const AUTH_WAIT_STEP_MS = 500;
const AUTH_WAIT_MAX_STEPS = 10;

const normalizeId = (value) => {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim() || null;
  if (typeof value === 'object') {
    const candidate = value._id || value.id || value.$oid || null;
    return candidate == null ? null : String(candidate);
  }
  return null;
};
const sameId = (a, b) => {
  const l = normalizeId(a);
  const r = normalizeId(b);
  return Boolean(l && r && l === r);
};

// One key per file: an album reports each item separately (with its
// mediaId) and the server turns the tick blue after the last one.
export const buildDownloadEventKey = (chatId, messageId, mediaId = null) => {
  const c = normalizeId(chatId);
  const m = normalizeId(messageId);
  const f = normalizeId(mediaId);
  if (!c || !m) return null;
  return f ? `${c}:${m}:${f}:downloaded` : `${c}:${m}:downloaded`;
};
const keyOfItem = (i) => buildDownloadEventKey(i?.chatId, i?.messageId, i?.mediaId);

let queue = [];
let loadedFor;            // userId whose queue is in memory (undefined = never loaded)
let loadPromise = null;
let inFlight = false;
const processed = new Set(); // event keys already reported (or queued) this session
const dropChecks = new Set(); // (item) => true to drop an item (e.g. message deleted)

const storageKey = (uid) => `${QUEUE_KEY_PREFIX}_${uid || 'anon'}`;
// Reports the server ACKed, kept across restarts so a file already on the
// phone (downloadGate rows, album tiles re-mounting) is not reported again
// every session. Bounded; oldest keys fall off.
const SENT_KEY_PREFIX = 'media_status_reported_keys';
const SENT_MAX = 3000;
const sentKey = (uid) => `${SENT_KEY_PREFIX}_${uid || 'anon'}`;
let sentKeys = [];
const sentSet = new Set();
const rememberSent = (key) => {
  if (!key || sentSet.has(key)) return;
  sentSet.add(key);
  sentKeys.push(key);
  if (sentKeys.length > SENT_MAX) {
    const drop = sentKeys.splice(0, sentKeys.length - SENT_MAX);
    drop.forEach((k) => sentSet.delete(k));
  }
};
const persistSent = async () => {
  try { await AsyncStorage.setItem(sentKey(loadedFor), JSON.stringify(sentKeys)); } catch { /* best-effort */ }
};

const ensureLoaded = async () => {
  const uid = getCurrentUserId() || null;
  if (loadedFor === uid) return;
  if (loadPromise) { await loadPromise; if (loadedFor === uid) return; }
  loadPromise = (async () => {
    let next = [];
    try {
      const raw = await AsyncStorage.getItem(storageKey(uid));
      const parsed = raw ? JSON.parse(raw) : [];
      next = Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error('[mediaDownloadReport] load error', error?.message);
    }
    if (loadedFor !== undefined && loadedFor !== uid) processed.clear(); // account switch
    let sent = [];
    try {
      const rawSent = await AsyncStorage.getItem(sentKey(uid));
      const parsedSent = rawSent ? JSON.parse(rawSent) : [];
      sent = Array.isArray(parsedSent) ? parsedSent.filter((k) => typeof k === 'string') : [];
    } catch { /* fresh list */ }
    sentKeys = [];
    sentSet.clear();
    sent.slice(-SENT_MAX).forEach(rememberSent);
    sentKeys.forEach((k) => processed.add(k));
    queue = next;
    queue.forEach((item) => {
      const key = keyOfItem(item);
      if (key && item?.isMediaDownloaded === true) processed.add(key);
    });
    loadedFor = uid;
  })();
  try { await loadPromise; } finally { loadPromise = null; }
};

const persist = async () => {
  try {
    await AsyncStorage.setItem(storageKey(loadedFor), JSON.stringify(queue || []));
  } catch (error) {
    console.error('[mediaDownloadReport] persist error', error?.message);
  }
};

const readDeviceId = async () => {
  try { return (await AsyncStorage.getItem('deviceId')) || undefined; } catch { return undefined; }
};

const emitOnce = (payload) => new Promise((resolve, reject) => {
  const socket = getSocket();
  if (!socket || !isSocketConnected()) {
    reject(new Error('socket_not_connected'));
    return;
  }
  let timeoutId = null;
  const matches = (source = {}) => (
    sameId(source?.messageId || source?.id || source?._id, payload?.messageId)
    && sameId(source?.chatId || source?.chat || source?.roomId, payload?.chatId)
  );
  const onResponse = (responseData) => {
    const source = responseData?.data || responseData || {};
    if (!matches(source)) return;
    cleanup();
    if (source?.status === false || source?.success === false || responseData?.status === false) {
      reject(new Error(source?.message || responseData?.message || 'media_status_update_failed'));
      return;
    }
    resolve(responseData);
  };
  const cleanup = () => {
    clearTimeout(timeoutId);
    socket.off('message:media:update:response', onResponse);
  };
  timeoutId = setTimeout(() => { cleanup(); reject(new Error('media_status_timeout')); }, ACK_TIMEOUT_MS);
  socket.on('message:media:update:response', onResponse);
  socket.emit('message:media:update', payload, (ack) => {
    if (!ack) return;
    const ackSource = ack?.data || ack;
    if (!matches(ackSource)) return;
    cleanup();
    if (ack?.status === false || ackSource?.status === false || ackSource?.success === false) {
      reject(new Error(ackSource?.message || ack?.message || 'media_status_update_failed'));
      return;
    }
    resolve(ack);
  });
});

const shouldDrop = (item) => {
  for (const check of dropChecks) {
    try { if (check(item)) return true; } catch {}
  }
  return false;
};

/** Send every due queued report. Safe to call any time; no-op when offline. */
export const flushMediaDownloadReports = async () => {
  await ensureLoaded();
  if (inFlight || queue.length === 0) return;
  if (!isSocketConnected()) return;
  inFlight = true;
  try {
    const now = Date.now();
    let sentDirty = false;
    const pending = [...queue];
    const nextQueue = [];
    for (const item of pending) {
      const messageId = normalizeId(item?.messageId);
      const chatId = normalizeId(item?.chatId);
      const mediaId = normalizeId(item?.mediaId);
      const key = buildDownloadEventKey(chatId, messageId, mediaId);
      if (!messageId || !chatId) continue;
      if (shouldDrop({ ...item, messageId, chatId })) {
        if (key) processed.delete(key);
        continue;
      }
      if (Number(item?.nextAttemptAt || 0) > now) {
        nextQueue.push(item);
        continue;
      }
      try {
        await emitOnce({
          messageId, chatId, deviceId: item?.deviceId, isMediaDownloaded: true,
          ...(mediaId ? { mediaId } : {}),
        });
        if (key) { processed.add(key); rememberSent(key); sentDirty = true; }
        console.log('[mediaDownloadReport] reported', messageId, mediaId ? `item ${mediaId}` : '');
      } catch (error) {
        const attempts = Math.min(Number(item?.attempts || 0) + 1, MAX_RETRIES);
        const delay = BASE_RETRY_DELAY_MS * Math.pow(2, Math.max(0, attempts - 1));
        nextQueue.push({
          ...item,
          attempts,
          nextAttemptAt: Date.now() + delay,
          lastError: error?.message || 'media_status_update_failed',
        });
        console.log('[mediaDownloadReport] failed, will retry', messageId, error?.message);
      }
    }
    // Items enqueued while this flush was running are kept.
    const sentOrHandled = new Set(pending.map(keyOfItem));
    const addedMeanwhile = queue.filter((i) => !sentOrHandled.has(keyOfItem(i)));
    queue = [...nextQueue, ...addedMeanwhile];
    await persist();
    if (sentDirty) await persistSent();
  } finally {
    inFlight = false;
  }
};

const upsertItem = (patch) => {
  const k = keyOfItem(patch);
  const idx = queue.findIndex((i) => keyOfItem(i) === k);
  if (idx >= 0) {
    queue[idx] = { ...queue[idx], ...patch };
    return true;
  }
  return false;
};

/**
 * Report one downloaded media message — or, with `mediaId`, one file of an
 * album. Deduped per chat+message(+file) across restarts once the server acked.
 */
export const reportMediaDownloaded = async ({ messageId, chatId, mediaId = null, deviceId, isMediaDownloaded = true } = {}) => {
  const mid = normalizeId(messageId);
  const cid = normalizeId(chatId);
  const fid = normalizeId(mediaId);
  if (!mid || !cid || !isMediaDownloaded) return;
  const key = buildDownloadEventKey(cid, mid, fid);
  await ensureLoaded();
  const item = {
    messageId: mid,
    chatId: cid,
    ...(fid ? { mediaId: fid } : {}),
    deviceId: deviceId || (await readDeviceId()),
    isMediaDownloaded: true,
    attempts: 0,
    nextAttemptAt: Date.now(),
    updatedAt: Date.now(),
  };
  if (!upsertItem(item)) {
    if (processed.has(key)) return; // already reported this session
    queue.push(item);
  }
  processed.add(key);
  await persist();
  await flushMediaDownloadReports();
};

/** Force an immediate retry of one report (resets its backoff). */
export const retryMediaDownloadReport = async ({ messageId, chatId, deviceId } = {}) => {
  const mid = normalizeId(messageId);
  const cid = normalizeId(chatId);
  if (!mid || !cid) return;
  await ensureLoaded();
  const patch = {
    messageId: mid,
    chatId: cid,
    deviceId: deviceId || (await readDeviceId()),
    isMediaDownloaded: true,
    attempts: 0,
    nextAttemptAt: Date.now(),
    lastError: null,
    updatedAt: Date.now(),
  };
  if (!upsertItem(patch)) queue.push(patch);
  await persist();
  await flushMediaDownloadReports();
};

/** Make every queued report due now and flush. */
export const retryAllMediaDownloadReports = async () => {
  await ensureLoaded();
  queue = queue.map((i) => ({ ...i, nextAttemptAt: Date.now(), lastError: null }));
  await persist();
  await flushMediaDownloadReports();
};

export const isMediaDownloadReported = (chatId, messageId, mediaId = null) => {
  const key = buildDownloadEventKey(chatId, messageId, mediaId);
  return Boolean(key && processed.has(key));
};

export const hasPendingMediaDownloadReports = () => queue.length > 0;

/** Register a predicate that drops a queued report (e.g. its message was deleted). */
export const registerMediaDownloadReportDropCheck = (fn) => {
  if (typeof fn !== 'function') return () => {};
  dropChecks.add(fn);
  return () => { dropChecks.delete(fn); };
};

// App-wide trigger: flush when the socket (re)connects, once the server has
// bound the user (bounded wait, then give up until the next trigger).
let wasConnected = false;
let authWaitTimer = null;
const flushWhenAuthed = (step = 0) => {
  clearTimeout(authWaitTimer);
  if (!isSocketConnected()) return;
  if (isSocketAuthed() || step >= AUTH_WAIT_MAX_STEPS) {
    flushMediaDownloadReports().catch(() => {});
    return;
  }
  authWaitTimer = setTimeout(() => flushWhenAuthed(step + 1), AUTH_WAIT_STEP_MS);
};
subscribeSocketState((state) => {
  const connected = Boolean(state?.connected);
  if (connected && !wasConnected) flushWhenAuthed(0);
  wasConnected = connected;
});

export default {
  reportMediaDownloaded,
  flushMediaDownloadReports,
  retryMediaDownloadReport,
  retryAllMediaDownloadReports,
  isMediaDownloadReported,
  hasPendingMediaDownloadReports,
  registerMediaDownloadReportDropCheck,
  buildDownloadEventKey,
};
