// services/autoDownloadNetworkWatch.js
// Step 19 (2026-12-28): when the network or the auto-download settings change,
// re-check every AUTOMATIC download that is running or queued:
//   - no longer allowed (Wi-Fi → mobile data, size above the new limit, type
//     switched off) → PAUSE it (partial bytes kept) and remember it as
//     "paused by the network";
//   - allowed again → resume exactly those, from where they stopped.
// Downloads the user tapped are never touched. A download the user paused
// himself is not in the list, so it stays paused. Event-driven only: a NetInfo
// listener plus the settings listener — no polling.
import NetInfo from '@react-native-community/netinfo';
import { kv } from './kvStorage';
import mediaDownloadManager, { MEDIA_DOWNLOAD_STATUS, resolveMediaIdentity } from './MediaDownloadManager';
import DownloadQueue from './DownloadQueue';
import localStorageService from './LocalStorageService';
import {
  getAutoDownloadSettings,
  decideAutoDownload,
  subscribeAutoDownloadSettings,
  normalizeNetworkKind,
} from './autoDownloadSettings';
import { getChatAutoDownloadRule, subscribeChatAutoDownloadRules } from './chatAutoDownloadRules';
import { isUserCancelled } from '../utils/autoDownloadGate';
import { getCurrentUserId } from './currentUser';

// Per account: the files this phone paused because of the network.
const NET_PAUSED_KEY = 'auto_download_net_paused_v1';
const NET_PAUSED_MAX = 300;
const DEBOUNCE_MS = 800;

const sid = (v) => (v == null || v === '' ? '' : String(v));

/**
 * Pure planning step (unit-tested).
 *  runs:   [{ mediaId, messageType, fileSize }]  automatic single downloads running now
 *  tiles:  [{ mediaId, messageType, fileSize }]  automatic album tiles queued/running
 *  paused: [{ mediaId, messageType, fileSize }]  paused earlier by the network
 *  allowed(type, size, ruleChatId) → boolean on the CURRENT network/settings
 *  and that chat's own rule (Step 20; ruleChatId = group id for a group)
 * Returns { pauseRuns, pauseTiles, resume } (lists of mediaIds).
 */
export const planNetworkChange = ({ runs = [], tiles = [], paused = [], allowed }) => ({
  pauseRuns: runs.filter((r) => !allowed(r.messageType, r.fileSize, r.ruleChatId)).map((r) => r.mediaId),
  pauseTiles: tiles.filter((t) => !allowed(t.messageType, t.fileSize, t.ruleChatId)).map((t) => t.mediaId),
  resume: paused.filter((p) => allowed(p.messageType, p.fileSize, p.ruleChatId)).map((p) => p.mediaId),
});

let netPaused = null; // Map mediaId -> entry
let loadedFor = null; // account the map belongs to
let loading = null;
let started = false;
let timer = null;
let lastSig = null;
let running = false;
let again = false;

const load = async () => {
  // Another account signed in: its list lives in its own kv store.
  const owner = sid(getCurrentUserId());
  if (netPaused && loadedFor !== owner) netPaused = null;
  if (netPaused) return netPaused;
  loadedFor = owner;
  if (loading) return loading;
  loading = (async () => {
    try {
      const raw = await kv.getItem(NET_PAUSED_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      netPaused = new Map(obj && typeof obj === 'object' ? Object.entries(obj) : []);
    } catch {
      netPaused = new Map();
    } finally {
      loading = null;
    }
    return netPaused;
  })();
  return loading;
};

const save = () => {
  if (!netPaused) return;
  while (netPaused.size > NET_PAUSED_MAX) netPaused.delete(netPaused.keys().next().value);
  kv.setItem(NET_PAUSED_KEY, JSON.stringify(Object.fromEntries(netPaused))).catch(() => {});
};

// What is kept to resume a single download later. No signed URL is stored: a
// fresh link is resolved when the download starts again.
const slimMessage = (message, identity) => ({
  mediaId: identity.mediaId,
  messageId: sid(message?.messageId || identity.messageId) || null,
  serverMessageId: sid(message?.serverMessageId) || null,
  chatId: sid(message?.chatId) || null,
  groupId: sid(message?.groupId) || null,
  type: sid(message?.type || message?.messageType || identity.messageType) || null,
  mediaMeta: {
    fileName: identity.mediaMeta?.fileName || null,
    fileSize: identity.mediaMeta?.fileSize || null,
    contentHash: identity.mediaMeta?.contentHash || null,
  },
});

const evaluate = async () => {
  if (running) { again = true; return; }
  running = true;
  try {
    const state = await NetInfo.fetch();
    // Offline: running downloads wait for the network by themselves.
    if (!state?.isConnected) return;
    const settings = await getAutoDownloadSettings();
    const chatRules = new Map(); // ruleChatId -> rule, loaded below
    const allowed = (messageType, fileSize, ruleChatId) => decideAutoDownload(settings, {
      networkType: state?.type,
      isExpensive: Boolean(state?.details?.isConnectionExpensive),
      messageType,
      fileSize,
      chatRule: (ruleChatId && chatRules.get(ruleChatId)) || null,
    });
    const map = await load();

    const runs = mediaDownloadManager.getAutoRuns().map((r) => {
      const identity = resolveMediaIdentity(r.message || {});
      return {
        mediaId: r.mediaId,
        messageType: sid(r.message?.type || r.message?.messageType || identity.messageType),
        fileSize: Number(identity.mediaMeta?.fileSize || 0) || null,
        message: r.message,
        options: r.options,
        identity,
        ruleChatId: sid(r.options?.reportChatId || r.message?.groupId || r.options?.chatId || r.message?.chatId) || null,
      };
    });
    const tiles = DownloadQueue.getAutoItems().map((t) => ({
      mediaId: sid(t.mediaId), messageType: sid(t.messageType), fileSize: Number(t.fileSize || 0) || null, item: t,
      ruleChatId: sid(t.groupId || t.chatId) || null,
    }));
    const paused = Array.from(map.entries()).map(([mediaId, e]) => ({
      mediaId,
      ...e,
      ruleChatId: e.ruleChatId || (e.kind === 'tile'
        ? sid(e.item?.groupId || e.item?.chatId)
        : sid(e.reportChatId || e.message?.groupId || e.chatId || e.message?.chatId)) || null,
    }));
    const ruleIds = new Set([...runs, ...tiles, ...paused].map((x) => x.ruleChatId).filter(Boolean));
    for (const id of ruleIds) {
      const rule = await getChatAutoDownloadRule(id).catch(() => null);
      if (rule) chatRules.set(id, rule);
    }
    const plan = planNetworkChange({ runs, tiles, paused, allowed });
    let changed = false;

    for (const id of plan.pauseRuns) {
      const r = runs.find((x) => x.mediaId === id);
      map.set(id, {
        kind: 'single', messageType: r.messageType, fileSize: r.fileSize,
        message: slimMessage(r.message, r.identity),
        chatId: sid(r.options?.chatId) || null,
        reportChatId: sid(r.options?.reportChatId) || null,
        at: Date.now(),
      });
      changed = true;
      mediaDownloadManager.pause(id).catch(() => {});
    }
    for (const id of plan.pauseTiles) {
      const t = tiles.find((x) => x.mediaId === id);
      const { mediaUrl, ...item } = t.item; // never keep a signed link
      map.set(id, { kind: 'tile', messageType: t.messageType, fileSize: t.fileSize, item, at: Date.now() });
      changed = true;
      DownloadQueue.pause(id).catch(() => {});
    }
    for (const id of plan.resume) {
      const e = map.get(id);
      map.delete(id);
      changed = true;
      if (!e) continue;
      // The user took it over meanwhile (cancelled, tapped, finished): leave it.
      if (await isUserCancelled(id)) continue;
      const st = mediaDownloadManager.getState(id)?.status;
      if (st === MEDIA_DOWNLOAD_STATUS.DOWNLOADED || st === MEDIA_DOWNLOAD_STATUS.DOWNLOADING) continue;
      if (e.kind === 'tile') {
        const row = await localStorageService.getDownloadQueueItem(id).catch(() => null);
        if (row?.status === 'completed' || row?.status === 'cancelled') continue;
        DownloadQueue.resume({ ...e.item, mediaId: id, auto: true }).catch(() => {});
      } else {
        mediaDownloadManager.download(e.message, {
          chatId: e.chatId || e.message?.chatId || null,
          auto: true,
          reportChatId: e.reportChatId || null,
        }).catch(() => {});
      }
    }
    if (changed) save();
  } catch {
    /* silent: automatic downloads never raise errors */
  } finally {
    running = false;
    if (again) { again = false; schedule(); }
  }
};

const schedule = () => {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; evaluate(); }, DEBOUNCE_MS);
};

/** Start once per app process (called from RealtimeChatProvider). */
export const startAutoDownloadNetworkWatch = () => {
  if (started) return () => {};
  started = true;
  const offNet = NetInfo.addEventListener((state) => {
    const sig = `${state?.isConnected ? 1 : 0}:${normalizeNetworkKind(state?.type, Boolean(state?.details?.isConnectionExpensive))}`;
    if (sig === lastSig) return;
    lastSig = sig;
    schedule();
  });
  const offSettings = subscribeAutoDownloadSettings(() => schedule());
  const offRules = subscribeChatAutoDownloadRules(() => schedule());
  schedule(); // resume what the network paused before a restart
  return () => {
    started = false;
    try { offNet(); } catch { /* ignore */ }
    offSettings();
    offRules();
  };
};

/** For a new account (logout/login): forget the in-memory list. */
export const resetAutoDownloadNetworkWatch = () => { netPaused = null; };

export default { startAutoDownloadNetworkWatch, planNetworkChange, resetAutoDownloadNetworkWatch };
