import * as FileSystem from 'expo-file-system/legacy';
import NetInfo from '@react-native-community/netinfo';
import mediaService, { isDownloadPausedError, isDownloadCancelledError, isMediaUnavailableError } from './MediaService';
import localStorageService from './LocalStorageService';
import { reportMediaDownloaded } from './mediaDownloadReport';
import { rememberUserCancelled, forgetUserCancelled } from '../utils/autoDownloadGate';

// True when the file a 'completed' row points at is still on disk (checks the
// queue row's path and the media record's path, re-based for the iOS
// container change). A 'completed' row whose file is gone must NOT block a new
// download — that left album tiles ignoring every tap forever.
const completedFileStillExists = async (mediaId, queueItem) => {
  const paths = [queueItem?.localPath];
  try {
    const record = await localStorageService.getMediaFile(mediaId);
    if (record?.localPath) paths.push(record.localPath);
  } catch { /* */ }
  for (const p of paths) {
    if (!p) continue;
    try {
      if (typeof localStorageService.resolveExistingPath === 'function') {
        if (await localStorageService.resolveExistingPath(p)) return true;
      } else {
        const info = await FileSystem.getInfoAsync(p);
        if (info?.exists) return true;
      }
    } catch { /* try next */ }
  }
  return false;
};

// Owned by MediaDownloadManager (single-media bubble) or already in flight —
// the queue must not start a second copy of the same file.
const isHandledElsewhere = (mediaId) =>
  (typeof mediaService.isDownloadOwned === 'function' && mediaService.isDownloadOwned(mediaId))
  || (typeof mediaService.isDownloadInFlight === 'function' && mediaService.isDownloadInFlight(mediaId));

const MAX_CONCURRENT = 3;
const MAX_RETRIES = 2;
// Rows parked on a network error used to wait for a connectivity FLIP
// (reconnect hook) or the next boot. On a weak signal the phone never reports
// offline, so album tiles stayed failed after the signal came back. Re-try
// parked rows on this schedule while the phone says it is online (~12 min).
const PARKED_RETRY_DELAYS_MS = [15000, 30000, 60000, 120000, 120000, 120000, 120000, 120000];

class DownloadQueue {
  queue = [];
  running = new Map();
  listeners = new Set();
  _parkedTimer = null;
  _parkedRound = 0;

  _scheduleParkedRetry() {
    if (this._parkedTimer || this._parkedRound >= PARKED_RETRY_DELAYS_MS.length) return;
    const delay = PARKED_RETRY_DELAYS_MS[this._parkedRound];
    this._parkedRound += 1;
    this._parkedTimer = setTimeout(async () => {
      this._parkedTimer = null;
      try {
        const net = await NetInfo.fetch();
        // Really offline: the reconnect hook re-arms these when it's back.
        if (net?.isConnected === false) return;
      } catch { /* unknown → try */ }
      this.resumeInterrupted().catch(() => {});
    }, delay);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (_) {}
    }
  }

  async add(item) {
    if (!item?.mediaId) return;
    const mediaId = String(item.mediaId);
    // auto: true = queued by auto-download (Step 17). Anything else is a tap:
    // an earlier cancel no longer applies, and a queued automatic copy of this
    // file now belongs to the user.
    const isAuto = item.auto === true;
    if (!isAuto) {
      forgetUserCancelled(mediaId).catch(() => {});
      this.queue.forEach((entry) => {
        if (String(entry?.mediaId) === mediaId && entry.auto) entry.auto = false;
      });
      const runningItem = this.running.get(mediaId);
      if (runningItem && typeof runningItem === 'object') runningItem.auto = false;
      localStorageService.getDownloadQueueItem(mediaId)
        .then((row) => (row?.auto ? localStorageService.updateDownloadQueue(mediaId, { auto: false }) : null))
        .catch(() => {});
    }

    const alreadyQueued = this.queue.some((entry) => String(entry?.mediaId) === mediaId);
    const running = this.running.has(mediaId);
    const queueItem = await localStorageService.getDownloadQueueItem(mediaId);
    const completed = queueItem?.status === 'completed'
      && await completedFileStillExists(mediaId, queueItem);
    // User-paused items stay paused — only an explicit resume() re-adds them
    // (auto-download / boot hydration must never silently restart them).
    const paused = queueItem?.status === 'paused';

    if (alreadyQueued || running || completed || (paused && !item.resume)) {
      return;
    }

    await localStorageService.queueDownload(mediaId, {
      chatId: item.chatId,
      messageType: item.messageType,
      filename: item.filename,
      mediaUrl: item.mediaUrl || null,
      messageId: item.messageId || null,
      groupId: item.groupId || null,
      fileSize: Number(item.fileSize || 0) || null,
      contentHash: item.contentHash || null,
      auto: isAuto,
    });

    this.queue.push({ ...item, mediaId, auto: isAuto });
    this._emit({ type: 'queued', mediaId });
    this._drain();
  }

  async hydratePending({ freshRetries = false } = {}) {
    const pending = await localStorageService.getPendingDownloads();
    const normalized = pending.map((item) => ({
      mediaId: String(item.mediaId),
      chatId: item.chatId,
      messageType: item.messageType,
      filename: item.filename,
      mediaUrl: item.mediaUrl || null,
      messageId: item.messageId || null,
      groupId: item.groupId || null,
      fileSize: Number(item.fileSize || 0) || null,
      contentHash: item.contentHash || null,
      auto: item.auto === true,
      retries: freshRetries ? 0 : Number(item.retries || 0),
    }));

    for (const item of normalized) {
      if (isHandledElsewhere(item.mediaId)) continue;
      if (!this.queue.some((entry) => String(entry.mediaId) === String(item.mediaId)) && !this.running.has(String(item.mediaId))) {
        this.queue.push(item);
      }
    }
    this._drain();
  }

  // Reconnect hook — re-enqueue interrupted/failed rows with a FRESH retry
  // budget (their previous attempts died with the old connection, like the
  // upload queue's reconnect re-arm). Paused/cancelled rows stay parked —
  // hydratePending already excludes them.
  async resumeInterrupted() {
    return this.hydratePending({ freshRetries: true });
  }

  _drain() {
    while (this.running.size < MAX_CONCURRENT && this.queue.length > 0) {
      const next = this.queue.shift();
      this._run(next);
    }
  }

  async _run(item) {
    const mediaId = String(item.mediaId);
    // Re-check at start: the manager may have claimed it since hydration.
    if (typeof mediaService.isDownloadOwned === 'function' && mediaService.isDownloadOwned(mediaId)) {
      this._drain();
      return;
    }
    this.running.set(mediaId, item); // the item, so the network watcher can re-check auto tiles
    this._emit({ type: 'start', mediaId });

    try {
      const localPath = await mediaService.downloadToLocal({
        mediaId,
        chatId: item.chatId,
        messageType: item.messageType,
        filename: item.filename,
        mediaUrl: item.mediaUrl || null,
        messageId: item.messageId || null,
        groupId: item.groupId || null,
        // Content-Length fallback — without it a chunked/gzipped response
        // reports total 0 and the tile/album ring never moves.
        expectedSize: Number(item.fileSize || 0) || null,
        // Authoritative integrity check: sha256 of the STORED bytes (survives
        // server-side image optimization, unlike the sender's fileSize).
        expectedHash: item.contentHash || null,
        onProgress: async (progress) => {
          this._emit({ type: 'progress', mediaId, progress });
          await localStorageService.updateDownloadQueue(mediaId, { progress, status: 'downloading' });
        },
      });

      // The single-media manager took this item over meanwhile (we joined its
      // in-flight transfer): it moves the file to the shared folder and writes
      // the record — writing our pre-move private path would point the record
      // at a file that no longer exists.
      if (typeof mediaService.isDownloadOwned === 'function' && mediaService.isDownloadOwned(mediaId)) {
        return; // finally: running cleanup + drain
      }

      await localStorageService.upsertMediaFile({
        mediaId,
        chatId: item.chatId,
        localPath,
        messageType: item.messageType,
      });

      await localStorageService.updateDownloadQueue(mediaId, { status: 'completed', progress: 100, localPath });
      this._parkedRound = 0; // the link works again — a later blip gets the full schedule
      this._emit({ type: 'complete', mediaId, localPath });
      // Album files are the only thing this queue downloads. The sender's tick
      // turns blue only after EVERY file was reported, one by one with its
      // mediaId (APP_HANDOFF_MEDIA_DOWNLOAD_TICKS §1). Before this, an album
      // download reported nothing at all.
      const reportChatId = item.groupId || item.chatId;
      if (item.messageId && reportChatId && String(item.messageId) !== mediaId) {
        reportMediaDownloaded({ messageId: item.messageId, chatId: reportChatId, mediaId }).catch(() => {});
      }
    } catch (error) {
      // Intentional pause/cancel — the queue row is already in its terminal
      // 'paused'/'cancelled' state (MediaService wrote it); never retry.
      if (isDownloadPausedError(error)) {
        this._emit({ type: 'paused', mediaId });
        return; // finally still runs (running cleanup + drain)
      }
      if (isDownloadCancelledError(error)) {
        this._emit({ type: 'cancelled', mediaId });
        return;
      }

      const current = await localStorageService.getDownloadQueueItem(mediaId);
      const retries = Number(current?.retries || item?.retries || 0);

      // Automatic download that failed for any reason other than being
      // offline or the server refusing for good: stay silent, no retry loop,
      // no "failed" tile. The row is dropped so the tile shows its normal
      // tap-to-download button. (Offline parks as 'pending' below and resumes
      // by itself; 'unavailable' is server truth and still shown.)
      const autoItem = item?.auto === true || current?.auto === true;
      const offlineLikeAuto = /network|internet|host|unreachable|conn(ect|ection)|timed? ?out|ENOTFOUND|ECONNREFUSED|ERR_NETWORK/i
        .test(String(error?.message || ''));
      if (autoItem && !offlineLikeAuto && !isMediaUnavailableError(error)) {
        await localStorageService.removeFromDownloadQueue(mediaId).catch(() => {});
        this._emit({ type: 'cancelled', mediaId, auto: true });
        return; // finally still runs (running cleanup + drain)
      }

      // Connectivity failure: don't burn the retry budget on immediate
      // re-attempts while the device is offline (they fail in ms). Park the
      // row as 'pending' — the reconnect hook (resumeInterrupted) and boot
      // hydration both pick 'pending' rows back up automatically.
      const offlineLike = /network|internet|host|unreachable|conn(ect|ection)|timed? ?out|ENOTFOUND|ECONNREFUSED|ERR_NETWORK/i
        .test(String(error?.message || ''));
      if (offlineLike) {
        await localStorageService.updateDownloadQueue(mediaId, {
          status: 'pending',
          retries,
          error: error?.message || 'network interrupted',
        });
        this._emit({ type: 'failed', mediaId, error: error?.message || 'network interrupted' });
        this._scheduleParkedRetry();
        return; // finally still runs (running cleanup + drain)
      }

      // The server refused for good (typed errorCode, /resolve unavailable,
      // 404/410 after a fresh link). MediaService parked the row as
      // 'unavailable' — this used to overwrite it with 'failed' and re-queue,
      // so the bubble spun, reset and retried forever. Leave it parked.
      if (isMediaUnavailableError(error)) {
        await localStorageService.updateDownloadQueue(mediaId, {
          status: 'unavailable',
          retries,
          error: error?.message || 'media unavailable',
        });
        this._emit({ type: 'unavailable', mediaId, error: error?.message || 'media unavailable', reason: error?.mediaUnavailableReason || null });
        return; // finally still runs (running cleanup + drain)
      }

      if (retries < MAX_RETRIES) {
        await localStorageService.updateDownloadQueue(mediaId, {
          status: 'failed',
          retries: retries + 1,
          error: error?.message || 'download failed',
        });
        this.queue.push({ ...item, retries: retries + 1 });
      } else {
        await localStorageService.updateDownloadQueue(mediaId, {
          status: 'failed',
          retries,
          error: error?.message || 'download failed',
        });
      }

      this._emit({ type: 'failed', mediaId, error: error?.message || 'download failed' });
    } finally {
      this.running.delete(mediaId);
      this._drain();
    }
  }

  // Automatic tiles that are queued or downloading now (Step 19 network watcher).
  getAutoItems() {
    const out = [];
    const seen = new Set();
    this.running.forEach((item, mediaId) => {
      if (item && typeof item === 'object' && item.auto === true) { out.push({ ...item, mediaId }); seen.add(mediaId); }
    });
    this.queue.forEach((item) => {
      const id = String(item?.mediaId || '');
      if (item?.auto === true && id && !seen.has(id)) out.push({ ...item, mediaId: id });
    });
    return out;
  }

  // Pause a queued or in-flight download. In-flight tasks persist resumeData
  // (MediaService) so resume() continues from the partial bytes.
  async pause(mediaId) {
    const key = String(mediaId);
    const wasQueued = this.queue.some((item) => String(item.mediaId) === key);
    this.queue = this.queue.filter((item) => String(item.mediaId) !== key);

    if (this.running.has(key)) {
      await mediaService.pauseDownload(key).catch(() => {});
      // _run's catch emits 'paused' when the task settles.
    } else if (wasQueued) {
      await localStorageService.updateDownloadQueue(key, { status: 'paused' }).catch(() => {});
      this._emit({ type: 'paused', mediaId: key });
    }
    this._drain();
  }

  // Resume a paused item — re-enqueue it; downloadToLocal picks up the
  // persisted pause snapshot and resumeAsync()s from the saved offset.
  async resume(item) {
    if (!item?.mediaId) return;
    await this.add({ ...item, resume: true });
  }

  cancel(mediaId) {
    const key = String(mediaId);
    // Only the user cancels: auto-download must never bring this file back.
    rememberUserCancelled(key).catch(() => {});
    this.queue = this.queue.filter((item) => String(item.mediaId) !== key);
    // Deletes partial bytes + paused snapshot and marks the row 'cancelled'.
    Promise.resolve(mediaService.cancelDownload(key)).catch(() => {});
    this._emit({ type: 'cancelled', mediaId: key });
    this._drain();
  }
}

export default new DownloadQueue();
