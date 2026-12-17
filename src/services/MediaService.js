import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import { DeviceEventEmitter, Platform } from 'react-native';
import { BACKEND_URL } from '@env';
import { apiCall } from '../Config/Https';
import localStorageService from './LocalStorageService';
import { toSecureMediaUri, mediaResolve, saveAssetToAlbum } from '../utils/mediaService';
import { computeFileSha256 } from '../utils/fileHash';
import { getAccessToken } from './secureTokenStore';
import { makeMediaUnavailableError, unavailableReasonFromBody, normaliseUnavailableReason, redactUrls } from '../utils/mediaRef';

const API_PREFIX = 'user/media';

const normalizeUri = (uri) => {
  if (!uri) return uri;
  if (/^(file|content|https?):\/\//i.test(uri)) return uri;
  return uri.startsWith('/') ? `file://${uri}` : uri;
};

const getFilenameFromUri = (uri, fallback = `media_${Date.now()}`) => {
  if (!uri) return fallback;
  const noQuery = uri.split('?')[0];
  const name = noQuery.split('/').pop();
  return name || fallback;
};

const buildAbsoluteUrl = (pathOrUrl) => {
  if (!pathOrUrl) return null;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  if (!BACKEND_URL) return pathOrUrl;
  return `${BACKEND_URL.replace(/\/$/, '')}/${String(pathOrUrl).replace(/^\//, '')}`;
};

// Resolve a MEDIA file URL (not an API endpoint) for the current env.
// toSecureMediaUri absolutizes relative "/uploads/…" paths against the backend
// ORIGIN (buildAbsoluteUrl would wrongly join them under /api/v2/ → 404) and
// remaps URLs baked with a dev/LAN host (FILE_BASE_URL at upload time) onto the
// current backend, so media sent against a local env still loads on live.
const resolveMediaFileUrl = (pathOrUrl) => {
  if (!pathOrUrl) return null;
  const resolved = toSecureMediaUri(pathOrUrl);
  if (/^https?:\/\//i.test(resolved || '')) return resolved;
  // Not a recognized media path — fall back to the API-base join.
  return buildAbsoluteUrl(pathOrUrl);
};

// Persisted pause snapshots for received-media downloads — a map keyed by
// mediaId of { url, fileUri, resumeData, savedAt } (the DownloadPauseState
// from FileSystem.DownloadResumable.pauseAsync). Kept in AsyncStorage so a
// paused download survives an app kill and resumes from its partial bytes.
const PAUSED_DOWNLOAD_SNAPSHOT_KEY = 'media_download_paused_v1';

export const DOWNLOAD_PAUSED_MESSAGE = 'download paused';
export const DOWNLOAD_CANCELLED_MESSAGE = 'download cancelled';

export const isDownloadPausedError = (err) =>
  /download paused/i.test(String(err?.message || err || ''));
export const isDownloadCancelledError = (err) =>
  /download cancelled/i.test(String(err?.message || err || ''));

// A stalled transfer (no bytes for STALL_TIMEOUT_MS) is a NETWORK failure —
// retryable, never "media unavailable". The message deliberately contains
// "network" so every offline-like classifier (DownloadQueue, chat UI) treats it
// as transient.
export const DOWNLOAD_STALLED_MESSAGE = 'download stalled (network interrupted)';
const STALL_TIMEOUT_MS = 30 * 1000;
const STALL_CHECK_MS = 5 * 1000;
const QUEUE_PROGRESS_WRITE_MS = 1000;

// The server genuinely can't give us this file (deleted / expired / no link,
// still refused after a fresh URL from user/media/resolve). Everything else —
// network drops, timeouts, stalls, 5xx, a bad hash — is transient: the bubble
// keeps its retry icon and the download auto-retries. Only these errors may
// show the "Couldn't download — ask to resend" dialog (WhatsApp behaviour).
export const isMediaUnavailableError = (err) => {
  const msg = String(err?.message || err || '');
  if (/storage full/i.test(msg)) return false;
  if (err?.isMediaUnavailable) return true;
  return /HTTP (400|401|403|404|410)\b|Download URL not available|media unavailable/i.test(msg);
};

// The server said this file can never be served (typed errorCode from
// /download|/blob, or /resolve `unavailable`). Persist it on the message row
// (SQLite V18 media_status) so the bubble shows "File unavailable" + reason
// across restarts, park the download-queue row so nothing auto-retries it,
// and tell any open thread. Returns the typed error to throw.
const markServerUnavailable = async ({ mediaId, messageId, reason }) => {
  const key = normaliseUnavailableReason(reason);
  let rows = [];
  try {
    const ChatDatabase = require('./ChatDatabase').default;
    rows = await ChatDatabase.setMediaAvailability({
      mediaId, messageIds: messageId ? [messageId] : [], status: 'unavailable', reason: key,
    });
  } catch { /* the thrown error still drives the UI */ }
  try {
    await localStorageService.updateDownloadQueue(mediaId, {
      status: 'unavailable', progress: 0, error: `media unavailable (${key || 'unknown'})`,
    });
  } catch { /* best-effort */ }
  try {
    DeviceEventEmitter.emit('chat:media:availability', {
      mediaId: mediaId ? String(mediaId) : null,
      messageId: messageId ? String(messageId) : null,
      rowIds: rows.map((r) => r.id),
      chatIds: [...new Set(rows.map((r) => r.chatId).filter(Boolean))],
      status: 'unavailable',
      reason: key,
    });
    // Open threads re-read SQLite (existing realtime path) → the bubble
    // switches to "File unavailable" without a reopen.
    [...new Set(rows.map((r) => r.chatId).filter(Boolean))].forEach((chatId) => {
      DeviceEventEmitter.emit('chat:thread:update', { chatId });
    });
  } catch { /* best-effort */ }
  console.log('[MEDIA:DOWNLOAD:UNAVAILABLE]', { mediaId, reason: key });
  return makeMediaUnavailableError(key);
};

// iOS: createDownloadResumable defaults to a BACKGROUND URLSession, which never
// fails when the connection drops — it silently waits (up to days), so the ring
// spun forever and every re-tap returned the same stuck promise. A FOREGROUND
// session fails fast on a dead link (request timeout) and is retried by us.
const DOWNLOAD_SESSION_OPTIONS =
  Platform.OS === 'ios' && FileSystem.FileSystemSessionType
    ? { sessionType: FileSystem.FileSystemSessionType.FOREGROUND }
    : {};

class MediaService {
  activeUploads = new Map();
  activeDownloads = new Map();
  // mediaId -> 'pause' | 'cancel' — set by pauseDownload/cancelDownload while a
  // task is in flight so downloadToLocal can tell an intentional stop apart
  // from a network failure.
  downloadStopRequests = new Map();
  // mediaId -> { promise, listeners } — one downloadToLocal per media at a
  // time. The single-media manager and the DownloadQueue (album tiles + boot /
  // reconnect resume) share the same queue rows, so both could start the SAME
  // file concurrently: two native writers into one destination (corrupt file /
  // hash mismatch) and activeDownloads overwritten so pause hit the wrong task.
  // A second caller now joins the in-flight promise and gets its progress too.
  inflightLocal = new Map();

  async _readPausedDownloadMap() {
    try {
      const raw = await AsyncStorage.getItem(PAUSED_DOWNLOAD_SNAPSHOT_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  async _writePausedDownloadMap(map) {
    try {
      await AsyncStorage.setItem(PAUSED_DOWNLOAD_SNAPSHOT_KEY, JSON.stringify(map || {}));
    } catch { /* best-effort */ }
  }

  async _setPausedDownloadSnapshot(mediaId, snapshot) {
    if (!mediaId || !snapshot?.url || !snapshot?.fileUri) return;
    const map = await this._readPausedDownloadMap();
    map[String(mediaId)] = {
      url: snapshot.url,
      fileUri: snapshot.fileUri,
      resumeData: snapshot.resumeData || null,
      savedAt: Date.now(),
    };
    await this._writePausedDownloadMap(map);
  }

  async getPausedDownloadSnapshot(mediaId) {
    if (!mediaId) return null;
    const map = await this._readPausedDownloadMap();
    return map[String(mediaId)] || null;
  }

  async _removePausedDownloadSnapshot(mediaId) {
    if (!mediaId) return;
    const map = await this._readPausedDownloadMap();
    if (map[String(mediaId)]) {
      delete map[String(mediaId)];
      await this._writePausedDownloadMap(map);
    }
  }

  // Delete a paused download's partial file + its snapshot (cancel path).
  async discardPausedDownload(mediaId) {
    const snapshot = await this.getPausedDownloadSnapshot(mediaId);
    if (snapshot?.fileUri) {
      try { await FileSystem.deleteAsync(snapshot.fileUri, { idempotent: true }); } catch { /* best-effort */ }
    }
    await this._removePausedDownloadSnapshot(mediaId);
  }

  isDownloadInFlight(mediaId) {
    return this.activeDownloads.has(String(mediaId)) || this.inflightLocal.has(String(mediaId));
  }

  // Ownership registry: MediaDownloadManager claims a media for its whole run
  // (including backoff and offline waits, when nothing is in flight here), so
  // DownloadQueue's resume paths leave it alone and never write the pre-move
  // private path over the manager's final record.
  ownedDownloads = new Set();

  claimDownload(mediaId) {
    if (mediaId != null) this.ownedDownloads.add(String(mediaId));
  }

  releaseDownload(mediaId) {
    if (mediaId != null) this.ownedDownloads.delete(String(mediaId));
  }

  isDownloadOwned(mediaId) {
    return mediaId != null && this.ownedDownloads.has(String(mediaId));
  }

  /**
   * Pause an in-flight download. pauseAsync() stops the bytes and returns the
   * resumable state ({url, fileUri, resumeData}) which is persisted so the
   * download can resume — even after an app restart. The pending
   * downloadToLocal() promise rejects with 'download paused'.
   */
  async pauseDownload(mediaId) {
    const key = String(mediaId);
    const task = this.activeDownloads.get(key);
    if (!task) return false;

    this.downloadStopRequests.set(key, 'pause');
    try {
      const snapshot = await task.pauseAsync();
      const savable = snapshot || (typeof task.savable === 'function' ? task.savable() : null);
      if (savable?.url && savable?.fileUri) {
        await this._setPausedDownloadSnapshot(key, savable);
      }
      await localStorageService.updateDownloadQueue(key, { status: 'paused' }).catch(() => {});
      return true;
    } catch {
      this.downloadStopRequests.delete(key);
      return false;
    }
  }

  async uploadMedia({ file, chatId, messageType, onProgress }) {
    if (!file?.uri) throw new Error('Invalid file payload');

    const token = await getAccessToken();
    const uploadId = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const endpoint = buildAbsoluteUrl(`${API_PREFIX}/upload`);

    console.log('[MEDIA:UPLOAD:START]', {
      uploadId,
      name: file?.name,
      size: file?.size,
      type: messageType,
      chatId,
    });

    const formData = new FormData();
    formData.append('file', {
      uri: normalizeUri(file.uri),
      name: file.name || getFilenameFromUri(file.uri),
      type: file.type || 'application/octet-stream',
    });
    if (chatId) formData.append('chatId', chatId);
    if (messageType) formData.append('messageType', messageType);

    const xhr = new XMLHttpRequest();
    this.activeUploads.set(uploadId, xhr);

    const response = await new Promise((resolve, reject) => {
      xhr.open('POST', endpoint);
      if (token) {
        xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      }

      xhr.upload.onprogress = (event) => {
        if (!event?.total) return;
        const percent = Math.max(0, Math.min(100, (event.loaded / event.total) * 100));
        console.log('[MEDIA:UPLOAD:PROGRESS]', { uploadId, percent });
        if (typeof onProgress === 'function') onProgress(percent);
      };

      xhr.onerror = () => reject(new Error('Upload request failed'));
      xhr.onabort = () => reject(new Error('Upload aborted'));
      xhr.onreadystatechange = () => {
        if (xhr.readyState !== 4) return;
        try {
          const parsed = xhr.responseText ? JSON.parse(xhr.responseText) : {};
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed?.message || `Upload failed (${xhr.status})`));
          }
        } catch {
          reject(new Error('Invalid upload response'));
        }
      };

      xhr.send(formData);
    });

    this.activeUploads.delete(uploadId);
    console.log('[MEDIA:UPLOAD:COMPLETE]', response?.data || response);
    return response;
  }

  cancelUpload(uploadId) {
    const xhr = this.activeUploads.get(uploadId);
    if (xhr) {
      xhr.abort();
      this.activeUploads.delete(uploadId);
    }
  }

  async fetchAllFiles({ category = null, chatId = null, page = 1, limit = 20, groupByCategory = false } = {}) {
    const payload = { category, chatId, page, limit, groupByCategory };
    console.log('[MEDIA:GALLERY:LOAD]', payload);
    return apiCall('POST', `${API_PREFIX}/all/files`, payload);
  }

  async viewMedia(id) {
    return apiCall('POST', `${API_PREFIX}/view`, { id });
  }

  async deleteMedia(id) {
    return apiCall('POST', `${API_PREFIX}/delete`, { id });
  }

  async getDownloadUrl(mediaId, chatId = null, extra = {}) {
    const payload = { mediaId };
    if (chatId) payload.chatId = chatId;
    if (extra.messageId) payload.messageId = extra.messageId;
    if (extra.groupId) payload.groupId = extra.groupId;
    if (!extra.messageId && mediaId) {
      payload.messageId = payload.messageId || mediaId;
    }
    console.log('=== MEDIA DOWNLOAD REQUEST ===', JSON.stringify(payload));
    // Silent mode — don't show toast on 404, direct URL fallback handles it
    const result = await apiCall('POST', `${API_PREFIX}/download`, payload, { silent: true });
    console.log('=== MEDIA DOWNLOAD RESPONSE ===', redactUrls(result));
    return result;
  }

  /**
   * Silent version — returns null instead of throwing on failure.
   * Used during download to avoid toast flashing when the API fails
   * but a direct URL fallback is available.
   */
  async getDownloadUrlSilent(mediaId, chatId = null, extra = {}) {
    try {
      return await this.getDownloadUrl(mediaId, chatId, extra);
    } catch {
      return null;
    }
  }

  async downloadToLocal(args = {}) {
    if (!args?.mediaId) throw new Error('mediaId is required');
    const key = String(args.mediaId);
    const running = this.inflightLocal.get(key);
    if (running) {
      if (typeof args.onProgress === 'function') running.listeners.add(args.onProgress);
      console.log('[MEDIA:DOWNLOAD:JOIN_INFLIGHT]', key);
      return running.promise;
    }
    const listeners = new Set();
    if (typeof args.onProgress === 'function') listeners.add(args.onProgress);
    const entry = { listeners, promise: null };
    entry.promise = this._downloadToLocalOnce({
      ...args,
      onProgress: (progress) => {
        listeners.forEach((fn) => {
          try {
            const r = fn(progress);
            if (r && typeof r.catch === 'function') r.catch(() => {});
          } catch { /* listener errors never break the transfer */ }
        });
      },
    }).finally(() => {
      if (this.inflightLocal.get(key) === entry) this.inflightLocal.delete(key);
    });
    this.inflightLocal.set(key, entry);
    return entry.promise;
  }

  async _downloadToLocalOnce({ mediaId, chatId, messageType, filename, onProgress, force = false, messageId = null, groupId = null, mediaUrl = null, expectedSize = null, expectedHash = null }) {
    if (!mediaId) throw new Error('mediaId is required');

    const existing = await localStorageService.getMediaFile(mediaId);
    if (!force && existing?.localPath) {
      const exists = await FileSystem.getInfoAsync(existing.localPath);
      if (exists.exists) {
        console.log('[MEDIA:CACHE:HIT]', { mediaId, localPath: existing.localPath });
        return existing.localPath;
      }
    }

    console.log('[MEDIA:CACHE:MISS]', mediaId);

    let downloadUrl = null;

    // Try the download API first — silent (no error toasts) because it fails
    // for some group media where a direct URL fallback exists. Remember WHY it
    // failed: with no fallback URL, an offline failure must surface as a
    // network error (retry icon), not "Download URL not available" (which the
    // UI treats as the server having lost the file).
    let signed = null;
    let signedNetworkError = null;
    try {
      signed = await this.getDownloadUrl(mediaId, chatId, { messageId, groupId });
    } catch (err) {
      // apiCall rejects an HTTP error with the response BODY (plain object) and
      // a transport failure with the axios error itself (code, no response).
      const isTransport = Boolean(err && (err.isAxiosError || err.code) && !err.response);
      if (isTransport) signedNetworkError = err;
      // Typed "file is gone" answer (MEDIA_NOT_UPLOADED / DELETED / LOST /
      // EXPIRED): no URL fallback can succeed — show it, don't spin.
      const goneReason = !isTransport ? unavailableReasonFromBody(err) : null;
      if (goneReason) throw await markServerUnavailable({ mediaId, messageId, reason: goneReason });
    }
    // Resolve for the CURRENT env — the server-returned URL is baked from
    // FILE_BASE_URL at upload time and may be relative or point at a LAN host.
    downloadUrl = resolveMediaFileUrl(signed?.data?.downloadUrl || signed?.downloadUrl || null);

    // Fallback: use the direct media URL from the message (common for group media)
    if (!downloadUrl && mediaUrl) {
      downloadUrl = resolveMediaFileUrl(mediaUrl);
      console.log('[MEDIA:DOWNLOAD:DIRECT_URL]', redactUrls(downloadUrl));
    }

    if (!downloadUrl) {
      if (signedNetworkError) {
        throw new Error(`Network error: ${signedNetworkError?.message || 'download link request failed'}`);
      }
      throw new Error('Download URL not available');
    }

    const safeName = filename || `${mediaId}`;
    const destination = await localStorageService.buildMediaPath({
      mediaId,
      chatId,
      filename: safeName,
      messageType,
    });

    // Persist mediaUrl/messageId/groupId on the queue row so an interrupted
    // download can be resumed after an app restart (DownloadQueue.hydratePending).
    await localStorageService.queueDownload(mediaId, {
      chatId,
      messageType,
      filename: safeName,
      mediaUrl: mediaUrl || null,
      messageId: messageId || null,
      groupId: groupId || null,
    });
    await localStorageService.updateDownloadQueue(mediaId, { status: 'downloading', progress: 0 });

    // Storage gate — refuse to start a download that can't fit (keep 50MB headroom)
    // and surface a clear 'storage full' error instead of a generic failure.
    try {
      if (typeof FileSystem.getFreeDiskStorageAsync === 'function') {
        const freeBytes = Number(await FileSystem.getFreeDiskStorageAsync() || 0);
        const neededBytes = Number(expectedSize || 0) + 50 * 1024 * 1024;
        if (freeBytes > 0 && freeBytes < neededBytes) {
          await localStorageService.updateDownloadQueue(mediaId, {
            status: 'failed',
            progress: 0,
            error: 'storage full',
          }).catch(() => {});
          throw new Error('storage full — free up space to download this media');
        }
      }
    } catch (err) {
      if (/storage full/i.test(String(err?.message || ''))) throw err;
      // Free-space probe unavailable — proceed with the download.
    }

    // Auth token for OUR backend's media URLs (they require a JWT Bearer). It is
    // decided PER-URL: a presigned S3 URL already carries its credentials in the
    // query string (X-Amz-Signature), and adding an Authorization header on top
    // makes S3 reject the request with 400 ("only one auth mechanism allowed") —
    // which is why the same URL downloaded in a browser (no header) but 400'd in
    // the app (Bearer header). Send the header ONLY to non-presigned (own-origin)
    // URLs.
    let authToken = null;
    try { authToken = await getAccessToken(); } catch {}
    const headersForUrl = (url) => {
      const isPresigned = /[?&](X-Amz-Signature|X-Amz-Credential)=/i.test(String(url || ''));
      return authToken && !isPresigned ? { Authorization: `Bearer ${authToken}` } : {};
    };

    const downloadKey = String(mediaId);
    let lastProgress = 0;
    let lastBytesAt = Date.now();
    let lastQueueWriteAt = 0;
    const onTaskProgress = (event) => {
      lastBytesAt = Date.now();
      // Servers/proxies that stream without Content-Length report
      // totalBytesExpectedToWrite as 0 OR -1 (-1 is truthy — never `||` it!),
      // which left the ring stuck at 0% for the whole download ("no progress
      // bar"). Fall back to the known file size from mediaMeta; if even that
      // is missing, show asymptotic movement from written bytes so the ring
      // always advances (jumps to 100 on completion).
      const reported = Number(event?.totalBytesExpectedToWrite || 0);
      const written = Number(event?.totalBytesWritten || 0);
      const total = reported > 0 ? reported : Number(expectedSize || 0);
      let progress = total > 0
        ? Math.min(100, (written / total) * 100)
        : (written > 0 ? (written / (written + 2 * 1024 * 1024)) * 100 : 0);
      // Monotonic — a late chunk with a smaller estimate must never rewind the ring.
      progress = Math.max(lastProgress, progress);
      lastProgress = progress;
      if (typeof onProgress === 'function') onProgress(progress);
      // Throttled: the queue row is one JSON blob rewritten per write — doing
      // it on every native progress tick janked the JS thread.
      const now = Date.now();
      if (now - lastQueueWriteAt >= QUEUE_PROGRESS_WRITE_MS) {
        lastQueueWriteAt = now;
        localStorageService.updateDownloadQueue(mediaId, { status: 'downloading', progress }).catch(() => {});
      }
    };

    // Run a resumable task and translate an intentional pause/cancel into a
    // distinctive error (callers must not treat it as a failure/retry).
    const runTask = async (task, mode) => {
      this.activeDownloads.set(downloadKey, task);
      let result = null;
      let taskError = null;
      // Stall watchdog: no bytes for STALL_TIMEOUT_MS → pause the task (keeps
      // its partial bytes as a resume snapshot) and fail it as a retryable
      // network error, so a dead connection can never leave the ring spinning
      // forever. The next attempt resumes from the snapshot.
      let stalled = false;
      lastBytesAt = Date.now();
      const watchdog = setInterval(() => {
        if (stalled || Date.now() - lastBytesAt < STALL_TIMEOUT_MS) return;
        if (this.downloadStopRequests.has(downloadKey)) return; // user pause/cancel in progress
        stalled = true;
        console.log('[MEDIA:DOWNLOAD:STALLED]', { mediaId: downloadKey });
        (async () => {
          try {
            const snap = await task.pauseAsync();
            const savable = snap || (typeof task.savable === 'function' ? task.savable() : null);
            if (savable?.url && savable?.fileUri) {
              await this._setPausedDownloadSnapshot(downloadKey, savable);
            }
          } catch { /* task may already have settled */ }
        })();
      }, STALL_CHECK_MS);
      try {
        result = mode === 'resume' ? await task.resumeAsync() : await task.downloadAsync();
      } catch (err) {
        taskError = err;
      } finally {
        clearInterval(watchdog);
        this.activeDownloads.delete(downloadKey);
      }

      const stopRequest = this.downloadStopRequests.get(downloadKey);
      this.downloadStopRequests.delete(downloadKey);
      if (stopRequest === 'cancel') throw new Error(DOWNLOAD_CANCELLED_MESSAGE);
      if (stopRequest === 'pause') throw new Error(DOWNLOAD_PAUSED_MESSAGE);
      if (stalled) throw new Error(DOWNLOAD_STALLED_MESSAGE);
      if (taskError) {
        // Android: a dropped connection (Wi-Fi off, network switch) rejects
        // the task but LEAVES the partial file on disk, and its resumeData is
        // just that byte count (Range: bytes=N-). Without a snapshot here the
        // retry restarted from 0 — a 100MB video lost everything on a blip.
        // iOS: NSURLSession's resumeData is an opaque blob that only the native
        // side has. plugins/withFileSystemIosResumeDataFix.js appends it to
        // the rejection as "[resumeData=<base64>]". Save it, and strip it from
        // the message so ~20 KB of base64 never reaches logs, toasts or the
        // error classifiers. An unpatched build has no marker → restart from 0.
        if (Platform.OS === 'ios') {
          const rawMessage = String(taskError?.message || '');
          const marker = rawMessage.match(/\s*\[resumeData=([A-Za-z0-9+/=]+)\]/);
          if (marker) {
            try { taskError.message = rawMessage.replace(marker[0], ''); } catch { /* frozen error */ }
            try {
              const savable = typeof task.savable === 'function' ? task.savable() : null;
              await this._setPausedDownloadSnapshot(downloadKey, {
                ...(savable || {}),
                url: savable?.url,
                fileUri: savable?.fileUri || destination,
                resumeData: marker[1],
              });
              if (savable?.url) {
                try { taskError.resumable = true; } catch { /* frozen error */ }
              }
            } catch { /* no snapshot → the retry starts over, as before */ }
          }
        }
        if (Platform.OS === 'android') {
          try {
            const info = await FileSystem.getInfoAsync(task?.savable?.()?.fileUri || destination, { size: true });
            const partial = Number(info?.size || 0);
            if (info?.exists && partial > 0) {
              const savable = typeof task.savable === 'function' ? task.savable() : null;
              await this._setPausedDownloadSnapshot(downloadKey, {
                ...(savable || {}),
                url: savable?.url,
                fileUri: savable?.fileUri || destination,
                resumeData: String(partial),
              });
              // Tells the resume path below to KEEP this snapshot.
              try { taskError.resumable = true; } catch { /* frozen error */ }
            }
          } catch { /* no snapshot → the retry starts over, as before */ }
        }
        throw taskError;
      }
      // pauseAsync can settle downloadAsync with an empty result on some
      // platforms — never treat that as a completed download.
      if (!result) throw new Error(DOWNLOAD_PAUSED_MESSAGE);
      return { localPath: result?.uri || destination, httpStatus: Number(result?.status || 0) };
    };

    const attemptDownload = async (url) =>
      runTask(
        FileSystem.createDownloadResumable(url, destination, { headers: headersForUrl(url), ...DOWNLOAD_SESSION_OPTIONS }, onTaskProgress),
        'download'
      );

    console.log('[MEDIA:DOWNLOAD:START]', mediaId);
    let localPath;
    let httpStatus;

    // A persisted pause snapshot means this download was paused earlier —
    // resume from its partial bytes instead of starting over. If the resume
    // fails for any reason other than another pause/cancel (expired signed
    // URL, evicted partial file), fall back to a fresh full download.
    const pausedSnapshot = await this.getPausedDownloadSnapshot(mediaId);
    if (pausedSnapshot?.url && pausedSnapshot?.fileUri) {
      try {
        // Android resumes with a plain Range request, so it can (and must) use
        // the link we just fetched: signed links live 300s, and resuming a
        // longer outage on the snapshot's link got a 403 → full restart. iOS
        // resumeData embeds its own request, so its URL is irrelevant there.
        const resumeUrl = Platform.OS === 'android' && downloadUrl ? downloadUrl : pausedSnapshot.url;
        let resumeData = pausedSnapshot.resumeData || undefined;
        if (Platform.OS === 'android') {
          // A Range resume APPENDS to the partial file, so the offset must be
          // the bytes actually on disk (a pause can land a last buffer after
          // the snapshot's count was read). No partial file → start over.
          const info = await FileSystem.getInfoAsync(pausedSnapshot.fileUri, { size: true }).catch(() => null);
          const onDisk = Number(info?.size || 0);
          if (!info?.exists || onDisk <= 0) throw new Error('partial file missing');
          resumeData = String(onDisk);
        }
        const resumeTask = FileSystem.createDownloadResumable(
          resumeUrl,
          pausedSnapshot.fileUri,
          { headers: headersForUrl(resumeUrl), ...DOWNLOAD_SESSION_OPTIONS },
          onTaskProgress,
          resumeData
        );
        ({ localPath, httpStatus } = await runTask(resumeTask, 'resume'));
        await this._removePausedDownloadSnapshot(mediaId);
        // Android appends the resumed body to the partial file. 200 = the
        // server ignored Range and sent the WHOLE file after the partial bytes
        // (corrupt); 416 = nothing left to send / stale offset. Either way the
        // file can't be trusted — start over clean.
        if (Platform.OS === 'android' && (httpStatus === 200 || httpStatus === 416)) {
          console.log('[MEDIA:DOWNLOAD:RESUME_REJECTED]', { mediaId, httpStatus });
          try { await FileSystem.deleteAsync(pausedSnapshot.fileUri, { idempotent: true }); } catch { /* best-effort */ }
          localPath = undefined;
          httpStatus = undefined;
        }
      } catch (err) {
        if (isDownloadPausedError(err) || isDownloadCancelledError(err)) throw err;
        // Stalled again mid-resume: the watchdog saved a newer snapshot — keep
        // it so the next retry continues from there.
        if (/download stalled/i.test(String(err?.message || ''))) throw err;
        // Connection dropped mid-resume: runTask saved the newer offset — keep it.
        if (err?.resumable) throw err;
        await this.discardPausedDownload(mediaId);
        localPath = undefined;
        httpStatus = undefined;
      }
    }

    if (localPath === undefined) {
      ({ localPath, httpStatus } = await attemptDownload(downloadUrl));
    }

    // Stale / malformed signed URL (400/401/403/410) — ask the server for a
    // fresh one via user/media/resolve and retry ONCE before failing. 400 is
    // included because a signed URL whose query (e.g. a bad content-disposition)
    // doesn't match its signature comes back as a 400 Bad Request from S3, and
    // the freshly-resolved inline URL carries no such disposition.
    if (httpStatus === 400 || httpStatus === 401 || httpStatus === 403 || httpStatus === 410) {
      try { await FileSystem.deleteAsync(localPath, { idempotent: true }); } catch { /* best-effort */ }
      // The token may have been refreshed since the download started (a 401
      // on our own-origin URL) — re-read it before the retry.
      try { authToken = (await getAccessToken()) || authToken; } catch { /* keep the old one */ }
      // Ask by the media's OWN id first, then the message id. For an album the
      // message id resolves to the parent entry whose items[] are per-tile —
      // pick the tile whose id matches; items[0] only when it's the sole item
      // (blindly taking items[0] downloaded the FIRST photo into every tile).
      const mediaKey = String(mediaId);
      const msgKey = messageId ? String(messageId) : null;
      const resolved = await mediaResolve(msgKey && msgKey !== mediaKey ? [mediaKey, msgKey] : [mediaKey]);
      const pickFromEntry = (entry) => {
        if (!entry) return null;
        if (entry.mediaUrl || entry.previewUrl) return entry.mediaUrl || entry.previewUrl;
        const items = Array.isArray(entry.items) ? entry.items : [];
        const match = items.find((it) => [it?.mediaId, it?._id, it?.id, it?.itemId]
          .some((v) => v != null && String(v) === mediaKey));
        const item = match || (items.length === 1 ? items[0] : null);
        return item ? (item.mediaUrl || item.previewUrl || null) : null;
      };
      // /resolve answers `unavailable:{code,reason}` when the file can't be
      // had at all — that is final, not a stale link.
      const goneEntry = [resolved?.[mediaKey], msgKey ? resolved?.[msgKey] : null]
        .find((e) => e?.unavailable && !(Array.isArray(e?.items) && e.items.length) && !e?.mediaUrl);
      if (goneEntry) {
        try { await FileSystem.deleteAsync(localPath, { idempotent: true }); } catch { /* best-effort */ }
        throw await markServerUnavailable({
          mediaId, messageId, reason: goneEntry.unavailable.reason || goneEntry.unavailable.code,
        });
      }
      const freshRaw = pickFromEntry(resolved?.[mediaKey]) || (msgKey ? pickFromEntry(resolved?.[msgKey]) : null);
      const freshUrl = freshRaw ? resolveMediaFileUrl(freshRaw) : null;
      if (freshUrl) {
        console.log('[MEDIA:DOWNLOAD:RESOLVE_RETRY]', { mediaId, httpStatus });
        ({ localPath, httpStatus } = await attemptDownload(freshUrl));
      }
    }

    // downloadAsync saves the response body regardless of HTTP status — a
    // 404/403 error page written as ".jpg" renders as a permanent black
    // preview (and the cache-hit path would serve it forever). Treat non-2xx
    // as failure and remove the poisoned file.
    if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) {
      try { await FileSystem.deleteAsync(localPath, { idempotent: true }); } catch { /* best-effort */ }
      // A server refusal (404/410, or 400/401/403 even after a fresh URL) is
      // parked as 'unavailable' — NOT in the pending set, so boot/reconnect
      // resume stops re-hitting it forever. A user tap still retries it.
      const permanent = isMediaUnavailableError(`HTTP ${httpStatus}`);
      await localStorageService.updateDownloadQueue(mediaId, {
        status: permanent ? 'unavailable' : 'failed',
        progress: 0,
        error: `HTTP ${httpStatus}`,
      }).catch(() => {});
      console.log('[MEDIA:DOWNLOAD:HTTP_ERROR]', { mediaId, httpStatus, downloadUrl: redactUrls(downloadUrl) });
      throw new Error(`Download failed (HTTP ${httpStatus})`);
    }

    // A 2xx with an EMPTY body means the object in storage is 0 bytes (seen on
    // a 22 Sep 2026 image: S3 content-length 0, meta size 107675). The size
    // check below only ran for actualSize > 0, so the empty file was kept as
    // "downloaded" and the bubble rendered blank forever. Nothing will ever
    // serve real bytes for it: park it as unavailable ("missing from storage")
    // instead of retrying.
    {
      const emptyInfo = await FileSystem.getInfoAsync(localPath, { size: true }).catch(() => null);
      if (emptyInfo?.exists && Number(emptyInfo?.size || 0) === 0) {
        try { await FileSystem.deleteAsync(localPath, { idempotent: true }); } catch { /* best-effort */ }
        throw await markServerUnavailable({ mediaId, messageId, reason: 'lost' });
      }
    }

    // Integrity checks: content hash is authoritative when we can compute it
    // (≤16MB); byte size is the cheap fallback when no hash is available.
    const failIntegrity = async (reason) => {
      try { await FileSystem.deleteAsync(localPath, { idempotent: true }); } catch { /* best-effort */ }
      await localStorageService.updateDownloadQueue(mediaId, {
        status: 'failed',
        progress: 0,
        error: reason,
      }).catch(() => {});
      console.log('[MEDIA:DOWNLOAD:INTEGRITY_FAIL]', { mediaId, reason });
      throw new Error(`Download failed (${reason})`);
    };

    try {
      const expectedHashHex = expectedHash ? String(expectedHash).toLowerCase() : null;
      let hashVerified = false;
      if (expectedHashHex) {
        // Verify cap stays at 16MB regardless of MAX_HASH_BYTES (which was
        // raised to 64MB for pre-UPLOAD dedup): hashing a 35MB file AFTER the
        // bytes land adds 5-15s to every big download for marginal benefit —
        // big files fall through to the size check below instead.
        const DOWNLOAD_VERIFY_MAX_BYTES = 16 * 1024 * 1024;
        const actualHash = await computeFileSha256(localPath, { maxBytes: DOWNLOAD_VERIFY_MAX_BYTES });
        if (actualHash && actualHash.toLowerCase() !== expectedHashHex) {
          await failIntegrity('content hash mismatch');
        }
        hashVerified = Boolean(actualHash);
      }
      if (!hashVerified && Number(expectedSize || 0) > 0) {
        const info = await FileSystem.getInfoAsync(localPath, { size: true });
        const actualSize = Number(info?.size || 0);
        if (actualSize > 0 && actualSize !== Number(expectedSize)) {
          // mediaMeta.fileSize is the SENDER'S ORIGINAL byte count, but the
          // server re-encodes images (optimization) so the stored blob is
          // legitimately smaller — failing here deleted every optimized image
          // and retry-looped it forever ("kuch media download nahi hoti").
          // Without a hash, size can't distinguish optimization from
          // truncation, so only reject the clearly-bogus case (a tiny file
          // where something big was expected); otherwise keep the bytes —
          // contentHash (when present) remains the authoritative check above.
          if (actualSize < 1024 && Number(expectedSize) > 100 * 1024) {
            await failIntegrity(`size mismatch (${actualSize} != ${expectedSize})`);
          } else {
            console.log('[MEDIA:DOWNLOAD:SIZE_DIFF_OK]', { mediaId, actualSize, expectedSize });
          }
        }
      }
    } catch (err) {
      if (/Download failed/i.test(String(err?.message || ''))) throw err;
      // Verification tooling failed (not the file) — keep the download.
    }

    await localStorageService.updateDownloadQueue(mediaId, {
      status: 'completed',
      progress: 100,
      localPath,
      completedAt: Date.now(),
    });

    console.log('[MEDIA:DOWNLOAD:COMPLETE]', { mediaId, localPath });
    return localPath;
  }

  /**
   * Cancel a download entirely: stop in-flight bytes, delete the partial file
   * (active destination and/or paused snapshot) and reset the queue row so the
   * bubble returns to the not-downloaded state.
   */
  async cancelDownload(mediaId) {
    const key = String(mediaId);
    const task = this.activeDownloads.get(key);
    if (task) {
      this.downloadStopRequests.set(key, 'cancel');
      let partialUri = null;
      try {
        const snapshot = await task.pauseAsync();
        partialUri = snapshot?.fileUri || (typeof task.savable === 'function' ? task.savable()?.fileUri : null);
      } catch { /* task may already be settled */ }
      if (partialUri) {
        try { await FileSystem.deleteAsync(partialUri, { idempotent: true }); } catch { /* best-effort */ }
      }
    }
    await this.discardPausedDownload(key);
    await localStorageService.updateDownloadQueue(key, { status: 'cancelled', progress: 0 }).catch(() => {});
  }

  async persistMediaRecord({
    mediaId,
    chatId,
    localPath,
    previewUrl,
    thumbnailUrl,
    messageType,
    metadata,
  }) {
    const payload = {
      mediaId: String(mediaId),
      id: String(mediaId),
      chatId,
      localPath,
      serverUrl: resolveMediaFileUrl(previewUrl),
      thumbnailUrl: resolveMediaFileUrl(thumbnailUrl),
      messageType,
      metadata: metadata || {},
      createdAtTs: Date.now(),
    };

    console.log('[MEDIA:LOCAL:SAVE]', payload);
    return localStorageService.upsertMediaFile(payload);
  }

  /**
   * After downloading, save a copy to device's visible media folder.
   * This makes the file appear in:
   *   - Android: internal storage/Android/media/com.chat.baatCheet/TalksTry/Media/TalksTry Images/
   *   - Also visible in Gallery app and file manager
   *
   * WhatsApp equivalent:
   *   internal storage/Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/
   */
  async saveToDeviceMedia(localPath, messageType) {
    if (!localPath) return null;
    if (Platform.OS !== 'android') return null; // iOS auto-handles via media library

    try {
      // Check file exists
      const info = await FileSystem.getInfoAsync(localPath);
      if (!info.exists) return null;

      const type = (messageType || '').toLowerCase();
      const isMediaType = type === 'image' || type === 'photo' || type === 'video';

      if (!isMediaType) return null; // only save images/videos to gallery

      // Check existing permission — only proceed if already granted
      // Do NOT prompt during auto-download; user can save to gallery manually
      const { status } = await MediaLibrary.getPermissionsAsync();
      if (status !== 'granted') return null;

      // WhatsApp-style album name, written to WITHOUT the Android
      // "Allow <app> to modify this photo?" dialog. The old create-then-MOVE
      // flow raised that consent prompt on Android 11+ for EVERY download —
      // see saveAssetToAlbum for why the file is created inside the album
      // instead of being moved into it.
      const albumName = type === 'video' ? 'TalksTry Video' : 'TalksTry Images';
      const asset = await saveAssetToAlbum(localPath, albumName);
      if (!asset?.uri) return null;

      console.log('[MEDIA:GALLERY:SAVED]', { albumName, uri: asset.uri });
      return asset.uri;
    } catch (err) {
      // Non-critical — file is still in app storage
      console.warn('[MEDIA:GALLERY:FAIL]', err?.message);
      return null;
    }
  }
}

export default new MediaService();