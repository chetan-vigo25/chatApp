// utils/autoDownloadGate.js
// ONE rule for "may this incoming media start downloading BY ITSELF?" (Step 17,
// 2026-12-28). Both auto triggers use it: the open-chat path
// (useChatLogic.maybeAutoDownloadIncomingMedia) and the closed-chat path
// (RealtimeChatContext.maybeAutoDownloadIncomingMedia). The settings matrix
// (autoDownloadSettings) decides WHAT the user wants. This file decides what must
// NEVER happen automatically, whatever the settings say:
//   - own messages, deleted messages, view once;
//   - media the server says is unavailable;
//   - media the user deleted from the gallery / device ("Couldn't download" rule);
//   - a download the user paused or cancelled;
//   - media already on the device or already downloading.
// A tap is never gated by this file.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { kv } from '../services/kvStorage';
import localStorageService from '../services/LocalStorageService';

// Same store ChatScreen writes when it finds a gallery-deleted file
// (ChatScreen GONE_MEDIA_KEY). Keys are per message, never per mediaId.
const GONE_MEDIA_KEY = 'media_deleted_from_device_v1';
// mediaIds whose download the user cancelled. Per account (kv): auto-download
// must not bring them back. A tap removes the mark.
const CANCELLED_KEY = 'auto_download_user_cancelled_v1';
const CANCELLED_MAX = 2000;

const sid = (v) => (v == null || v === '' ? '' : String(v));

let cancelled = null; // Map mediaId -> ts
let cancelledLoad = null;

const loadCancelled = async () => {
  if (cancelled) return cancelled;
  if (cancelledLoad) return cancelledLoad;
  cancelledLoad = (async () => {
    try {
      const raw = await kv.getItem(CANCELLED_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      cancelled = new Map(obj && typeof obj === 'object' ? Object.entries(obj) : []);
    } catch {
      cancelled = new Map();
    } finally {
      cancelledLoad = null;
    }
    return cancelled;
  })();
  return cancelledLoad;
};

const saveCancelled = () => {
  if (!cancelled) return;
  while (cancelled.size > CANCELLED_MAX) {
    const oldest = cancelled.keys().next().value;
    cancelled.delete(oldest);
  }
  kv.setItem(CANCELLED_KEY, JSON.stringify(Object.fromEntries(cancelled))).catch(() => {});
};

/** The user cancelled this download: auto-download must leave it alone. */
export const rememberUserCancelled = async (mediaId) => {
  const key = sid(mediaId);
  if (!key) return;
  const map = await loadCancelled();
  map.delete(key);
  map.set(key, Date.now());
  saveCancelled();
};

/** The user tapped download again: the cancel no longer applies. */
export const forgetUserCancelled = async (mediaId) => {
  const key = sid(mediaId);
  if (!key) return;
  const map = await loadCancelled();
  if (map.delete(key)) saveCancelled();
};

export const isUserCancelled = async (mediaId) => {
  const key = sid(mediaId);
  if (!key) return false;
  const map = await loadCancelled();
  return map.has(key);
};

// Every id a gone-mark may have been written under (ChatScreen goneKeysFor uses
// serverMessageId / id / tempId / message key).
const messageKeysOf = (msg) => Array.from(new Set([
  msg?.serverMessageId, msg?.messageId, msg?.id, msg?._id, msg?.tempId, msg?.clientMessageId,
].map(sid).filter(Boolean)));

const isGoneFromDevice = async (msg) => {
  const keys = messageKeysOf(msg);
  if (!keys.length) return false;
  try {
    const raw = await AsyncStorage.getItem(GONE_MEDIA_KEY);
    const gone = raw ? JSON.parse(raw) : null;
    if (!gone || typeof gone !== 'object') return false;
    return keys.some((k) => Boolean(gone[k]));
  } catch {
    return false;
  }
};

// A record with a local path whose file no longer exists: the file was on this
// phone and was removed (gallery delete the scan has not marked yet). Never
// fetch it again by itself.
const hadFileThatIsGone = async (mediaId) => {
  try {
    const rec = await localStorageService.getMediaFile(mediaId);
    if (!rec?.localPath) return false;
    const info = await FileSystem.getInfoAsync(rec.localPath);
    return !info?.exists;
  } catch {
    return false;
  }
};

// Rows from SQLite/REST carry an EMPTY viewOnce block on every message
// ({ mediaType:null, s3Key:null, … }) — that is not view once. Only the flag,
// or a block with real content, counts (same rule the bubble uses).
const hasViewOnceBlock = (vo) => {
  if (!vo) return false;
  if (typeof vo !== 'object') return Boolean(vo);
  return Boolean(
    vo.mediaType || vo.s3Key || vo.byteSize || vo.mediaDeleted || Number(vo.openedCount) > 0
    || Number(vo.totalRecipients) > 0 || (Array.isArray(vo.recipients) && vo.recipients.length > 0),
  );
};

const isViewOnce = (msg) => Boolean(
  msg?.isViewOnce || msg?.payload?.isViewOnce
  || hasViewOnceBlock(msg?.viewOnce) || hasViewOnceBlock(msg?.payload?.viewOnce),
);

const isDeleted = (msg) => Boolean(
  msg?.isDeleted || msg?.deletedForEveryone || sid(msg?.deletedFor) === 'everyone'
  || sid(msg?.type).toLowerCase() === 'system',
);

const isUnavailable = (msg, item) => {
  const s = sid(item?.mediaStatus || msg?.mediaStatus || msg?.payload?.mediaStatus).toLowerCase();
  return s === 'unavailable';
};

// A file the user removed from this phone (gallery delete): the chat's gone
// mark (per message) or a saved record whose file no longer exists. Any
// download path outside the chat (e.g. the info gallery) must show "Couldn't
// download" for these and never fetch them again.
export const isMediaGoneOnDevice = async (msg, mediaId = null) => {
  if (await isGoneFromDevice(msg)) return true;
  const id = sid(mediaId);
  return id ? hadFileThatIsGone(id) : false;
};

/**
 * Synchronous part of the rule (no storage reads): returns a reason string when
 * the message may never auto-download, else null. Pure — unit-tested.
 */
export const autoDownloadBlockReason = (msg, { myUserId = null, item = null, state = null } = {}) => {
  if (!msg) return 'missing';
  const sender = sid(msg?.senderId || msg?.sender?._id || msg?.from);
  if (myUserId && sender && sender === sid(myUserId)) return 'own';
  if (isDeleted(msg)) return 'deleted';
  if (isViewOnce(msg)) return 'view_once';
  if (isUnavailable(msg, item)) return 'unavailable';
  const st = sid(state?.status).toUpperCase();
  if (st === 'DOWNLOADED') return 'downloaded';
  if (st === 'DOWNLOADING') return 'downloading';
  if (st === 'PAUSED') return 'paused';
  return null;
};

/**
 * Full rule. `mediaId` = the file to fetch (an album tile's own id for albums).
 * Resolves to a reason string when blocked, else null.
 */
export const getAutoDownloadBlockReason = async (msg, opts = {}) => {
  const sync = autoDownloadBlockReason(msg, opts);
  if (sync) return sync;
  const mediaId = sid(opts.mediaId);
  if (!mediaId) return 'no_media_id';
  if (opts.queueStatus === 'paused') return 'paused';
  if (await isUserCancelled(mediaId)) return 'cancelled';
  if (await isGoneFromDevice(msg)) return 'gone';
  if (await hadFileThatIsGone(mediaId)) return 'gone';
  return null;
};

export default {
  autoDownloadBlockReason,
  getAutoDownloadBlockReason,
  rememberUserCancelled,
  forgetUserCancelled,
  isUserCancelled,
};
