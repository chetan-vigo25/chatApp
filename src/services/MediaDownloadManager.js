import * as FileSystem from 'expo-file-system/legacy';
import NetInfo from '@react-native-community/netinfo';
import { moveReceivedToWhatsappFolder } from '../utils/whatsappMediaFolders';
import mediaService, {
  isDownloadPausedError,
  isDownloadCancelledError,
  isMediaUnavailableError,
} from './MediaService';
import localStorageService from './LocalStorageService';
import downloadQueue from './DownloadQueue';
import { reportMediaDownloaded } from './mediaDownloadReport';
import { rememberUserCancelled, forgetUserCancelled } from '../utils/autoDownloadGate';

export const MEDIA_DOWNLOAD_STATUS = {
  NOT_DOWNLOADED: 'NOT_DOWNLOADED',
  DOWNLOADING: 'DOWNLOADING',
  PAUSED: 'PAUSED',
  DOWNLOADED: 'DOWNLOADED',
  FAILED: 'FAILED',
};

// WhatsApp-like persistence: a lift / network switch / weak signal must not
// fail a download. 1 try + 4 backoff retries (~15s of retrying), and while the
// device is OFFLINE we wait for the network instead of burning attempts.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];
const OFFLINE_WAIT_MS = 2 * 60 * 1000;
// Weak signal while the phone still reports ONLINE (lift, 1 bar, congested
// Wi-Fi): the quick retries above are spent in ~3 min of stalls, and the
// reconnect auto-retry never fires because connectivity never flipped — the
// bubble sat on a retry icon after the signal came back. Keep trying slowly
// (each attempt resumes from the partial bytes) for this long before giving up.
const SLOW_RETRY_DELAYS_MS = [10000, 20000, 30000];
const TRANSIENT_PERSIST_MS = 10 * 60 * 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isOnlineNow = async () => {
  try {
    const s = await NetInfo.fetch();
    return s?.isConnected !== false && s?.isInternetReachable !== false;
  } catch {
    return true; // unknown → just try
  }
};

// Resolves true as soon as the network is back, false after timeoutMs.
const waitForOnline = (timeoutMs) => new Promise((resolve) => {
  let done = false;
  let unsubscribe = null;
  const finish = (value) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try { if (unsubscribe) unsubscribe(); } catch { /* */ }
    resolve(value);
  };
  const timer = setTimeout(() => finish(false), timeoutMs);
  try {
    unsubscribe = NetInfo.addEventListener((s) => {
      if (s?.isConnected && s?.isInternetReachable !== false) finish(true);
    });
  } catch {
    finish(true);
  }
});

const isIntegrityError = (err) => /hash mismatch|size mismatch/i.test(String(err?.message || ''));

const normalizeId = (value) => {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if (value?._id?.$oid) return String(value._id.$oid);
    const candidate = value?._id || value?.id || value?.mediaId || value?.messageId || value?.$oid || null;
    return candidate == null ? null : String(candidate);
  }
  return null;
};

const normalizeMessageType = (message = {}, mediaMeta = {}) => {
  const rawType = String(
    message?.fileCategory ||
    mediaMeta?.fileCategory ||
    message?.mediaType ||
    message?.type ||
    message?.messageType ||
    'file'
  ).toLowerCase();

  if (rawType === 'media') {
    return String(mediaMeta?.fileCategory || message?.fileCategory || 'file').toLowerCase();
  }

  if (rawType === 'document') return 'file';
  return rawType;
};

const resolveMediaIdentity = (message = {}) => {
  const mediaMeta = message?.mediaMeta || message?.payload?.mediaMeta || {};
  const payloadFile = message?.payload?.file || {};

  // Prefer the real media ID from upload; fall back to message ID only as last resort
  const realMediaId =
    normalizeId(message?.mediaId) ||
    normalizeId(mediaMeta?.mediaId) ||
    normalizeId(message?.payload?.mediaId) ||
    normalizeId(payloadFile?.mediaId);

  const messageId =
    normalizeId(message?.serverMessageId) ||
    normalizeId(message?.id) ||
    normalizeId(message?.messageId) ||
    normalizeId(message?.tempId);

  const mediaId = realMediaId || messageId;

  const mediaUrl =
    message?.mediaUrl ||
    message?.previewUrl ||
    message?.serverMediaUrl ||
    message?.url ||
    message?.payload?.mediaUrl ||
    message?.payload?.previewUrl ||
    payloadFile?.url ||
    payloadFile?.uri ||
    null;

  const mediaThumbnailUrl =
    message?.mediaThumbnailUrl ||
    message?.thumbnailUrl ||
    message?.serverPreviewUrl ||
    message?.previewUrl ||
    message?.payload?.mediaThumbnailUrl ||
    message?.payload?.thumbnailUrl ||
    mediaUrl ||
    null;

  return {
    mediaId,
    messageId,
    chatId: normalizeId(message?.chatId),
    groupId: normalizeId(message?.groupId),
    messageType: normalizeMessageType(message, mediaMeta),
    mediaUrl,
    mediaThumbnailUrl,
    mediaMeta,
  };
};

class MediaDownloadManager {
  listeners = new Set();
  inFlight = new Map();
  stateById = new Map();
  // mediaId → 'pause' | 'cancel' requested while the run was BETWEEN network
  // attempts (backoff / waiting for the network) — no native task to stop then.
  stopBetweenAttempts = new Map();

  // mediaIds whose CURRENT run was started by auto-download, not by a tap
  // (Step 17). A tap on the same file while it runs takes it over (removed
  // here). Used for silent failures and, later, for stopping only automatic
  // downloads when the network changes.
  // mediaId -> { message, options } of the automatic run (Step 19: the network
  // watcher re-checks type + size of each one when the network changes).
  autoRuns = new Map();

  isAutoDownload(mediaId) {
    return this.autoRuns.has(String(mediaId || ''));
  }

  getAutoRuns() {
    return Array.from(this.autoRuns.entries()).map(([mediaId, run]) => ({ mediaId, ...run }));
  }
  initialized = false;
  initPromise = null;

  constructor() {
    // Bridge DownloadQueue → manager state. After an app kill, interrupted
    // single-media downloads are re-run by DownloadQueue.hydratePending /
    // resumeInterrupted, whose events the chat screen never heard — the ring
    // stayed frozen at its old progress forever. Mirror them here (only for
    // items this manager isn't itself running) so the bubble follows along.
    try {
      downloadQueue.subscribe((event = {}) => {
        const key = event?.mediaId ? String(event.mediaId) : null;
        if (!key || this.inFlight.has(key)) return;
        const current = this.stateById.get(key);
        switch (event.type) {
          case 'start':
          case 'progress':
            this.setState(key, {
              status: MEDIA_DOWNLOAD_STATUS.DOWNLOADING,
              progress: Math.max(
                Number(current?.progress || 0),
                Math.max(0, Math.min(100, Number(event.progress || 0)))
              ),
              error: null,
            });
            break;
          case 'complete':
            if (event.localPath) {
              this.setState(key, {
                status: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
                progress: 100,
                localPath: event.localPath,
                error: null,
              });
            }
            break;
          case 'failed':
          case 'unavailable':
            if (current?.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING) {
              this.setState(key, {
                status: MEDIA_DOWNLOAD_STATUS.FAILED,
                error: event.error || 'download failed',
              });
            }
            break;
          default:
            break;
        }
      });
    } catch { /* queue bridge is best-effort */ }
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.warn('MediaDownloadManager listener failed:', error);
      }
    }
  }

  setState(mediaId, patch = {}) {
    if (!mediaId) return;
    const key = String(mediaId);
    const current = this.stateById.get(key) || {
      mediaId: key,
      status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
      progress: 0,
      localPath: null,
      error: null,
      updatedAt: Date.now(),
    };

    const next = {
      ...current,
      ...patch,
      mediaId: key,
      updatedAt: Date.now(),
    };

    this.stateById.set(key, next);
    this.emit({ type: 'state', mediaId: key, state: next });
  }

  getState(mediaId) {
    if (!mediaId) return null;
    return this.stateById.get(String(mediaId)) || null;
  }

  // Live snapshot of every tracked item. Downloads are OWNED by this
  // module-level manager and keep running across navigation — only the
  // screen-scoped React state resets on unmount. A remounting screen overlays
  // this snapshot over the persisted map so bubbles RE-ATTACH to in-flight
  // downloads (ring + real progress) instead of falling back to
  // NOT_DOWNLOADED until the next progress event.
  getAllStates() {
    const map = {};
    this.stateById.forEach((state, mediaId) => {
      map[String(mediaId)] = { ...state };
    });
    return map;
  }

  async rehydrate() {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      await localStorageService.init();

      const [allMedia, pending, paused] = await Promise.all([
        localStorageService.getMediaFilesByChat(),
        localStorageService.getPendingDownloads(),
        typeof localStorageService.getPausedDownloads === 'function'
          ? localStorageService.getPausedDownloads()
          : Promise.resolve([]),
      ]);

      allMedia.forEach((record = {}) => {
        const mediaId = normalizeId(record?.mediaId || record?.id || record?.serverMessageId);
        if (!mediaId) return;

        if (record?.localPath) {
          this.setState(mediaId, {
            status: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
            progress: 100,
            localPath: record.localPath,
            error: null,
          });
          return;
        }

        const status = String(record?.downloadStatus || '').toUpperCase();
        this.setState(mediaId, {
          status: status || MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
          progress: Number(record?.downloadProgress || 0),
          localPath: null,
          error: record?.lastError || null,
        });
      });

      pending.forEach((item = {}) => {
        const mediaId = normalizeId(item?.mediaId);
        if (!mediaId) return;
        const queueStatus = String(item?.status || '').toLowerCase();

        if (queueStatus === 'downloading') {
          this.setState(mediaId, {
            status: MEDIA_DOWNLOAD_STATUS.DOWNLOADING,
            progress: Number(item?.progress || 0),
          });
        } else if (queueStatus === 'paused') {
          // Paused before the app was killed — keep it paused (the persisted
          // pause snapshot in MediaService resumes it when the user taps play).
          this.setState(mediaId, {
            status: MEDIA_DOWNLOAD_STATUS.PAUSED,
            progress: Number(item?.progress || 0),
          });
        } else if (queueStatus === 'failed') {
          this.setState(mediaId, {
            status: MEDIA_DOWNLOAD_STATUS.FAILED,
            progress: Number(item?.progress || 0),
            error: item?.error || 'download failed',
          });
        } else {
          this.setState(mediaId, {
            status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
            progress: 0,
          });
        }
      });

      (paused || []).forEach((item = {}) => {
        const mediaId = normalizeId(item?.mediaId);
        if (!mediaId) return;
        this.setState(mediaId, {
          status: MEDIA_DOWNLOAD_STATUS.PAUSED,
          progress: Number(item?.progress || 0),
        });
      });

      this.initialized = true;
      this.initPromise = null;
    })().catch((error) => {
      this.initPromise = null;
      throw error;
    });

    return this.initPromise;
  }

  async _getCachedLocalPath(mediaId) {
    const record = await localStorageService.getMediaFile(mediaId);
    if (!record?.localPath) return null;
    try {
      const info = await FileSystem.getInfoAsync(record.localPath);
      if (info?.exists) return record.localPath;
      return null;
    } catch {
      return null;
    }
  }

  async download(message = {}, options = {}) {
    await this.rehydrate();

    const identity = resolveMediaIdentity(message);
    const mediaId = identity.mediaId;
    if (!mediaId) {
      throw new Error('Missing mediaId for download');
    }

    const key = String(mediaId);
    const isAuto = options?.auto === true;
    if (!isAuto) {
      // A tap: any earlier cancel no longer applies, and a running automatic
      // download of this file now belongs to the user.
      forgetUserCancelled(key).catch(() => {});
      if (this.autoRuns.delete(key)) this.setState(key, { auto: false });
    }
    if (this.inFlight.has(key)) {
      // Resume tapped while the run is still between attempts: withdraw the
      // pending pause/cancel instead of letting the old run honour it.
      if (this.stopBetweenAttempts.has(key)) {
        this.stopBetweenAttempts.delete(key);
        this.setState(key, { status: MEDIA_DOWNLOAD_STATUS.DOWNLOADING, error: null });
      }
      return this.inFlight.get(key);
    }

    const force = Boolean(options?.force);
    if (!force) {
      const localPath = await this._getCachedLocalPath(key);
      if (localPath) {
        this.setState(key, {
          status: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
          progress: 100,
          localPath,
          error: null,
        });
        return localPath;
      }
    }

    if (isAuto) this.autoRuns.set(key, { message, options });
    const run = (async () => {
      // Claim the media for the WHOLE run (incl. backoff / offline waits) so
      // DownloadQueue's boot/reconnect resume never starts a second copy.
      mediaService.claimDownload(key);
      this.setState(key, {
        status: MEDIA_DOWNLOAD_STATUS.DOWNLOADING,
        progress: Number(this.getState(key)?.progress || 0),
        localPath: null,
        error: null,
        auto: isAuto,
      });

      const chatIdForRecord = options?.chatId || identity.chatId || message?.chatId;
      let finalError = null;
      let localPath = null;

      this.stopBetweenAttempts.delete(key);
      const runStartedAt = Date.now();
      // Backoff that ends early on a pause/cancel tap, so the stop takes
      // effect at once instead of after a 30s slow-retry wait.
      const waitBetweenAttempts = async (ms) => {
        const until = Date.now() + ms;
        while (Date.now() < until && !this.stopBetweenAttempts.has(key)) {
          await wait(Math.min(500, until - Date.now()));
        }
      };
      const throwIfStopped = () => {
        const stop = this.stopBetweenAttempts.get(key);
        if (!stop) return;
        this.stopBetweenAttempts.delete(key);
        throw new Error(stop === 'cancel' ? 'download cancelled' : 'download paused');
      };

      for (let attempt = 0; ; attempt += 1) {
        // Offline: wait for the network (ring keeps spinning, like WhatsApp)
        // instead of failing in milliseconds and burning the retry budget.
        if (!(await isOnlineNow())) {
          const back = await waitForOnline(OFFLINE_WAIT_MS);
          if (!back && !this.stopBetweenAttempts.has(key)) {
            finalError = new Error('Network error: device offline');
            break;
          }
        }
        try {
          throwIfStopped();
          localPath = await mediaService.downloadToLocal({
            mediaId: key,
            chatId: chatIdForRecord,
            messageType: identity.messageType,
            // ORIGINAL upload name first (mediaMeta.fileName is where it lives);
            // the caption-text fallback named cache files after the caption and
            // every share/save then carried that wrong name.
            filename: options?.filename
              || identity.mediaMeta?.fileName
              || message?.mediaMeta?.fileName
              || message?.fileName
              || message?.text
              || key,
            force,
            messageId: identity.messageId || message?.messageId || message?.serverMessageId || message?.id || null,
            groupId: identity.groupId || message?.groupId || null,
            mediaUrl: identity.mediaUrl || message?.mediaUrl || message?.previewUrl || message?.url || null,
            expectedSize: Number(identity.mediaMeta?.fileSize || 0) || null,
            expectedHash: identity.mediaMeta?.contentHash || null,
            onProgress: (progressPct) => {
              const normalized = Math.max(0, Math.min(100, Number(progressPct || 0)));
              this.setState(key, {
                status: MEDIA_DOWNLOAD_STATUS.DOWNLOADING,
                progress: normalized,
              });
              if (typeof options?.onProgress === 'function') {
                options.onProgress(normalized);
              }
            },
          });
          finalError = null;
          break;
        } catch (error) {
          // Intentional stop — NOT a failure. Keep progress for the paused
          // ring, don't retry, don't mark the media row FAILED.
          if (isDownloadPausedError(error)) {
            this.setState(key, {
              status: MEDIA_DOWNLOAD_STATUS.PAUSED,
              progress: Number(this.getState(key)?.progress || 0),
              error: null,
            });
            throw error;
          }
          if (isDownloadCancelledError(error)) {
            this.setState(key, {
              status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
              progress: 0,
              localPath: null,
              error: null,
            });
            throw error;
          }

          finalError = error;
          // Retrying can't help: the server refused even a fresh URL, or the
          // disk is full. A repeated integrity failure means the server serves
          // different bytes — one re-download is enough to rule out a glitch.
          if (isMediaUnavailableError(error) || /storage full/i.test(String(error?.message || ''))) break;
          if (isIntegrityError(error) && attempt >= 1) break;
          let delay;
          if (attempt < RETRY_DELAYS_MS.length) {
            delay = RETRY_DELAYS_MS[attempt];
          } else if (Date.now() - runStartedAt < TRANSIENT_PERSIST_MS) {
            const slow = attempt - RETRY_DELAYS_MS.length;
            delay = SLOW_RETRY_DELAYS_MS[Math.min(slow, SLOW_RETRY_DELAYS_MS.length - 1)];
          } else {
            break;
          }
          await waitBetweenAttempts(delay);
        }
      }

      if (!finalError && localPath) {
        // Bookkeeping is OUTSIDE the network retry: a failure here used to
        // re-download the whole file (and on Android drop another copy in the
        // gallery folder). The bytes are on disk — never throw them away.
        let movedToShared = false;
        try {
          // Android: one shared file in the WhatsApp-style folder
          // (Android/media/<pkg>/TalksTry/Media/TalksTry Images/…) instead of a
          // private copy + a separate gallery copy — so a gallery delete
          // reaches the chat. See utils/whatsappMediaFolders.
          const sharedPath = await moveReceivedToWhatsappFolder(localPath, identity.messageType);
          if (sharedPath && sharedPath !== localPath) {
            localPath = sharedPath;
            movedToShared = true;
          }
        } catch (moveErr) {
          console.warn('[MEDIA:DOWNLOAD] move to shared folder failed (keeping private copy):', moveErr?.message || moveErr);
        }

        try {
          await localStorageService.upsertMediaFile({
            mediaId: key,
            id: key,
            chatId: chatIdForRecord,
            messageType: identity.messageType,
            localPath,
            serverUrl: identity.mediaUrl,
            thumbnailUrl: identity.mediaThumbnailUrl,
            metadata: identity.mediaMeta || {},
            downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
            downloadProgress: 100,
            downloadedAt: Date.now(),
            lastError: null,
            createdAtTs: Number(message?.timestamp || Date.now()),
          });
        } catch (recordErr) {
          console.warn('[MEDIA:DOWNLOAD] record write failed (file kept):', recordErr?.message || recordErr);
        }
        // Keep the queue row pointing at the FINAL path (it held the pre-move
        // private path, which no longer exists after the shared-folder move).
        localStorageService.updateDownloadQueue(key, {
          status: 'completed',
          progress: 100,
          localPath,
        }).catch(() => {});

        this.setState(key, {
          status: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
          progress: 100,
          localPath,
          error: null,
        });

        // Auto-save to device gallery — only when the file did NOT go to the
        // shared folder (that one IS the gallery copy already).
        if (!movedToShared) {
          try {
            mediaService.saveToDeviceMedia(localPath, identity.messageType).catch(() => {});
          } catch {}
        }

        // An automatic download counts like a tap for the sender's blue tick
        // (a tapped download is reported by the chat screen itself).
        if (this.autoRuns.has(key)) {
          const reportMessageId = identity.messageId || message?.messageId || message?.serverMessageId || null;
          const reportChatId = options?.reportChatId || identity.groupId || message?.groupId || chatIdForRecord;
          if (reportMessageId && reportChatId) {
            reportMediaDownloaded({ messageId: String(reportMessageId), chatId: String(reportChatId) }).catch(() => {});
          }
        }

        return localPath;
      }

      const errorMessage = finalError?.message || 'download failed';

      // Automatic download failed: stay silent. No FAILED state (that shows
      // "Download failed"), just the normal tap-to-download button again.
      // A server "unavailable" answer is still stored by MediaService
      // (mediaStatus in SQLite), so a really lost file still says so.
      if (this.autoRuns.has(key)) {
        this.setState(key, {
          status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
          progress: 0,
          localPath: null,
          error: null,
          auto: false,
        });
        throw finalError || new Error(errorMessage);
      }

      try {
        await localStorageService.upsertMediaFile({
          mediaId: key,
          id: key,
          chatId: chatIdForRecord,
          messageType: identity.messageType,
          serverUrl: identity.mediaUrl,
          thumbnailUrl: identity.mediaThumbnailUrl,
          metadata: identity.mediaMeta || {},
          downloadStatus: MEDIA_DOWNLOAD_STATUS.FAILED,
          downloadProgress: Number(this.getState(key)?.progress || 0),
          downloadedAt: null,
          lastError: errorMessage,
          createdAtTs: Number(message?.timestamp || Date.now()),
        });
      } catch { /* state below still flips to FAILED */ }

      this.setState(key, {
        status: MEDIA_DOWNLOAD_STATUS.FAILED,
        error: errorMessage,
      });

      throw finalError || new Error(errorMessage);
    })().finally(() => {
      this.inFlight.delete(key);
      this.autoRuns.delete(key);
      mediaService.releaseDownload(key);
    });

    this.inFlight.set(key, run);
    return run;
  }

  /**
   * Pause an in-flight download. MediaService.pauseDownload persists the
   * resumable state (resumeData + fileUri) so resume() continues from the
   * partial bytes — even after an app restart.
   */
  async pause(mediaId) {
    if (!mediaId) return false;
    const key = String(mediaId);
    let paused = await mediaService.pauseDownload(key);
    if (!paused && this.inFlight.has(key)) {
      // Between attempts (backoff / offline wait): stop before the next one.
      this.stopBetweenAttempts.set(key, 'pause');
      paused = true;
    }
    if (paused) {
      this.setState(key, {
        status: MEDIA_DOWNLOAD_STATUS.PAUSED,
        progress: Number(this.getState(key)?.progress || 0),
        error: null,
      });
    }
    return paused;
  }

  /**
   * Resume a paused download — just re-enter download(); downloadToLocal picks
   * up the persisted pause snapshot and calls resumeAsync() on it.
   */
  async resume(message = {}, options = {}) {
    return this.download(message, options);
  }

  /**
   * Cancel a paused/in-flight download: deletes the partial file + snapshot
   * and resets the item to the not-downloaded state (tap-to-download again).
   */
  async cancel(mediaId) {
    if (!mediaId) return;
    const key = String(mediaId);
    // Only the user cancels: auto-download must never bring this file back.
    rememberUserCancelled(key).catch(() => {});
    if (this.inFlight.has(key) && !mediaService.activeDownloads?.has?.(key)) {
      this.stopBetweenAttempts.set(key, 'cancel');
    }
    await mediaService.cancelDownload(key);
    this.setState(key, {
      status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
      progress: 0,
      localPath: null,
      error: null,
    });
  }

  // message:media:attached repaired this media on the server: a FAILED /
  // parked-unavailable bubble must go back to "Tap to download" (it kept
  // showing "Download failed" from the refusal that has since been fixed).
  // Never touches a download that is running, paused or already done.
  async markRepaired(mediaId) {
    if (!mediaId) return;
    const key = String(mediaId);
    if (this.inFlight.has(key)) return;
    const status = this.stateById.get(key)?.status;
    if (status === MEDIA_DOWNLOAD_STATUS.DOWNLOADED
      || status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING
      || status === MEDIA_DOWNLOAD_STATUS.PAUSED) return;
    await localStorageService.removeFromDownloadQueue(key).catch(() => {});
    if (status) {
      this.setState(key, {
        status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
        progress: 0,
        error: null,
      });
    }
  }

  async getCachedMediaMap() {
    await this.rehydrate();
    const allMedia = await localStorageService.getMediaFilesByChat();
    const map = {};

    allMedia.forEach((record = {}) => {
      const mediaId = normalizeId(record?.mediaId || record?.id || record?.serverMessageId);
      if (!mediaId) return;
      map[String(mediaId)] = {
        mediaId: String(mediaId),
        localPath: record?.localPath || null,
        downloadStatus:
          String(record?.downloadStatus || '').toUpperCase() ||
          (record?.localPath ? MEDIA_DOWNLOAD_STATUS.DOWNLOADED : MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED),
        downloadedAt: record?.downloadedAt || null,
      };
    });

    return map;
  }
}

const mediaDownloadManager = new MediaDownloadManager();

export { resolveMediaIdentity };
export default mediaDownloadManager;