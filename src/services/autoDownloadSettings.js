// services/autoDownloadSettings.js
// WhatsApp-style media auto-download matrix, persisted per DEVICE (deviceKv):
//   network (wifi | cellular) × media type (image | video | audio | document)
//   + the largest file each network may fetch by itself (maxMB).
//
// Everything is OFF by default (same as web). The user turns types on in
// Settings → Storage and data (screens/profiles/StorageDataSettings.jsx).
// Anything not allowed keeps the normal tap-to-download button. What may NEVER
// auto-download whatever these settings say (own, deleted, view once,
// gallery-deleted, paused, cancelled…) lives in utils/autoDownloadGate.
// The setting is never sent to the server.
import { deviceKv } from './kvStorage';
import NetInfo from '@react-native-community/netinfo';
import { getChatAutoDownloadRule, normalizeChatRule } from './chatAutoDownloadRules';

const STORAGE_KEY = 'auto_download_settings_v1';

// MASTER SWITCH (Step 18, 2026-12-28: on). Every auto path checks it, so
// flipping it to false here turns every automatic download off in ONE place.
export const AUTO_DOWNLOAD_ENABLED = true;

export const AUTO_DOWNLOAD_MEDIA_TYPES = ['image', 'video', 'audio', 'document'];

// Choices offered for "Largest file", in MB.
export const AUTO_DOWNLOAD_MAX_MB_CHOICES = [5, 10, 25, 50, 100];

// All types off. Size limits: 50 MB on Wi-Fi, 10 MB on mobile data.
export const DEFAULT_AUTO_DOWNLOAD_SETTINGS = {
  wifi: { image: false, video: false, audio: false, document: false, maxMB: 50 },
  cellular: { image: false, video: false, audio: false, document: false, maxMB: 10 },
};

let cached = null;
let loadPromise = null;
const listeners = new Set();

const validMaxMB = (v, fallback) => {
  const n = Number(v);
  return AUTO_DOWNLOAD_MAX_MB_CHOICES.includes(n) ? n : fallback;
};

const mergeWithDefaults = (raw = {}) => {
  const out = {};
  ['wifi', 'cellular'].forEach((net) => {
    const def = DEFAULT_AUTO_DOWNLOAD_SETTINGS[net];
    const src = raw?.[net] || {};
    out[net] = { ...def };
    AUTO_DOWNLOAD_MEDIA_TYPES.forEach((t) => {
      if (typeof src[t] === 'boolean') out[net][t] = src[t];
    });
    out[net].maxMB = validMaxMB(src.maxMB, def.maxMB);
  });
  return out;
};

const persist = async () => {
  try {
    await deviceKv.setItem(STORAGE_KEY, JSON.stringify(cached));
  } catch { /* keep in-memory value */ }
  listeners.forEach((fn) => { try { fn(cached); } catch { /* ignore */ } });
};

/** Called with the new settings after every change (no polling needed). */
export const subscribeAutoDownloadSettings = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const getAutoDownloadSettings = async () => {
  if (cached) return cached;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const raw = await deviceKv.getItem(STORAGE_KEY);
      cached = mergeWithDefaults(raw ? JSON.parse(raw) : {});
    } catch {
      cached = mergeWithDefaults({});
    } finally {
      loadPromise = null;
    }
    return cached;
  })();
  return loadPromise;
};

export const setAutoDownloadSetting = async (networkKind, mediaType, enabled) => {
  const settings = await getAutoDownloadSettings();
  const network = networkKind === 'wifi' ? 'wifi' : 'cellular';
  if (!AUTO_DOWNLOAD_MEDIA_TYPES.includes(mediaType)) return settings;
  cached = {
    ...settings,
    [network]: { ...settings[network], [mediaType]: Boolean(enabled) },
  };
  await persist();
  return cached;
};

export const setAutoDownloadMaxMB = async (networkKind, maxMB) => {
  const settings = await getAutoDownloadSettings();
  const network = networkKind === 'wifi' ? 'wifi' : 'cellular';
  const value = validMaxMB(maxMB, null);
  if (value == null) return settings;
  cached = { ...settings, [network]: { ...settings[network], maxMB: value } };
  await persist();
  return cached;
};

// Map the app's message types onto the 4 settings buckets.
export const normalizeMediaType = (messageType) => {
  const type = String(messageType || '').toLowerCase();
  if (type === 'image' || type === 'photo') return 'image';
  if (type === 'video') return 'video';
  if (type === 'audio' || type === 'voice' || type === 'ptt') return 'audio';
  if (type === 'document' || type === 'file') return 'document';
  return null;
};

// Wi-Fi / ethernet count as free UNLESS the OS says the connection is metered
// (phone hotspot: NetInfo details.isConnectionExpensive) — then the mobile
// data rules apply. Every other type is mobile data.
export const normalizeNetworkKind = (networkType, isExpensive = false) => {
  const net = String(networkType || '').toLowerCase();
  if ((net === 'wifi' || net === 'ethernet') && !isExpensive) return 'wifi';
  return 'cellular';
};

/**
 * Pure decision on loaded settings — unit-tested.
 * chatRule (Step 20, services/chatAutoDownloadRules): null = these Settings;
 * 'off' = never in this chat; 'on' = the chat's own types + networks
 * ('wifi' = never on mobile data / metered Wi-Fi). The current network's size
 * limit (maxMB) still applies to an 'on' chat.
 */
export const decideAutoDownload = (settings, { networkType, isExpensive = false, messageType, fileSize, chatRule = null } = {}) => {
  if (!AUTO_DOWNLOAD_ENABLED) return false;
  const mediaType = normalizeMediaType(messageType);
  if (!mediaType) return false;
  const network = normalizeNetworkKind(networkType, isExpensive);
  const rule = normalizeChatRule(chatRule);
  if (rule?.mode === 'off') return false;
  const rules = settings?.[network];
  if (rule?.mode === 'on') {
    if (!rule.types[mediaType]) return false;
    if (rule.networks === 'wifi' && network !== 'wifi') return false;
  } else if (!rules?.[mediaType]) {
    return false;
  }
  // Unknown size → never by itself (it could be a 2 GB video).
  const size = Number(fileSize);
  if (!Number.isFinite(size) || size <= 0) return false;
  const maxBytes = validMaxMB(rules?.maxMB, DEFAULT_AUTO_DOWNLOAD_SETTINGS[network].maxMB) * 1024 * 1024;
  return size <= maxBytes;
};

const loadChatRule = async (chatId) => {
  if (!chatId) return null;
  try { return await getChatAutoDownloadRule(chatId); } catch { return null; }
};

/**
 * Should this incoming media auto-download on the given network?
 * opts: { fileSize, isExpensive, chatId } — chatId = the GROUP id for a group.
 */
export const shouldAutoDownload = async (networkType, messageType, opts = {}) => {
  if (!AUTO_DOWNLOAD_ENABLED) return false;
  const [settings, chatRule] = await Promise.all([getAutoDownloadSettings(), loadChatRule(opts?.chatId)]);
  return decideAutoDownload(settings, {
    networkType,
    isExpensive: Boolean(opts?.isExpensive),
    messageType,
    fileSize: opts?.fileSize,
    chatRule,
  });
};

/**
 * Same check, resolving the CURRENT network itself (type + metered flag).
 * opts: { fileSize, chatId }
 */
export const shouldAutoDownloadNow = async (messageType, opts = {}) => {
  if (!AUTO_DOWNLOAD_ENABLED) return false;
  try {
    const state = await NetInfo.fetch();
    if (!state?.isConnected) return false;
    return shouldAutoDownload(state?.type, messageType, {
      fileSize: opts?.fileSize,
      isExpensive: Boolean(state?.details?.isConnectionExpensive),
      chatId: opts?.chatId,
    });
  } catch {
    return false;
  }
};

export default {
  getAutoDownloadSettings,
  setAutoDownloadSetting,
  setAutoDownloadMaxMB,
  subscribeAutoDownloadSettings,
  shouldAutoDownload,
  shouldAutoDownloadNow,
  decideAutoDownload,
  AUTO_DOWNLOAD_ENABLED,
  DEFAULT_AUTO_DOWNLOAD_SETTINGS,
  AUTO_DOWNLOAD_MEDIA_TYPES,
  AUTO_DOWNLOAD_MAX_MB_CHOICES,
};
