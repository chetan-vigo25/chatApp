// Step 27: which gallery files are on this phone, and downloading one from
// the gallery exactly like a tap in the chat:
//   • same store (LocalStorageService media record, keyed by mediaId), so the
//     chat bubble shows it downloaded too;
//   • the sender's blue tick: a single file is reported here (the manager only
//     reports automatic runs itself), an album file by DownloadQueue (with its
//     mediaId);
//   • a file the user deleted from the phone is never fetched again — the same
//     "Couldn't download" dialog as the chat.
// Opening the gallery never downloads anything by itself.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import mediaDownloadManager, { MEDIA_DOWNLOAD_STATUS } from '../services/MediaDownloadManager';
import DownloadQueue from '../services/DownloadQueue';
import localStorageService from '../services/LocalStorageService';
import { reportMediaDownloaded } from '../services/mediaDownloadReport';
import { isMediaGoneOnDevice } from '../utils/autoDownloadGate';
import { isServerMediaId } from '../utils/mediaRef';

const fileExists = async (path) => {
  if (!path) return false;
  try {
    const info = await FileSystem.getInfoAsync(path);
    return Boolean(info?.exists);
  } catch {
    return false;
  }
};

const showCouldNotDownload = () => {
  Alert.alert("Couldn't download", "Can't download. Please ask that it be resent to you.", [{ text: 'OK' }]);
};

const normProgress = (p) => {
  const n = Number(p);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n > 1 ? n / 100 : n));
};

export default function useGalleryDownloads(items) {
  const [localPaths, setLocalPaths] = useState({}); // mediaId → local path
  const [progress, setProgress] = useState({}); // mediaId → 0..1 while running
  const mountedRef = useRef(false);
  const checkedRef = useRef(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const markLocal = useCallback((mediaId, path) => {
    if (!mountedRef.current || !mediaId) return;
    setLocalPaths((prev) => (prev[mediaId] === path ? prev : { ...prev, [mediaId]: path }));
    setProgress((prev) => {
      if (!(mediaId in prev)) return prev;
      const copy = { ...prev };
      delete copy[mediaId];
      return copy;
    });
  }, []);

  const clearProgress = useCallback((mediaId) => {
    if (!mountedRef.current) return;
    setProgress((prev) => {
      if (!(mediaId in prev)) return prev;
      const copy = { ...prev };
      delete copy[mediaId];
      return copy;
    });
  }, []);

  // Look up the saved copy of every new file once (file must still exist).
  useEffect(() => {
    const ids = (items || []).map((it) => it?.mediaId).filter((id) => id && !checkedRef.current.has(id));
    if (!ids.length) return;
    ids.forEach((id) => checkedRef.current.add(id));
    (async () => {
      for (const id of ids) {
        let path = null;
        const st = mediaDownloadManager.getState(id);
        if (st?.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING) {
          if (mountedRef.current) setProgress((prev) => ({ ...prev, [id]: normProgress(st.progress) }));
        }
        try {
          const rec = await localStorageService.getMediaFile(id);
          if (rec?.localPath && await fileExists(rec.localPath)) path = rec.localPath;
        } catch { /* not saved */ }
        if (!path && st?.localPath && await fileExists(st.localPath)) path = st.localPath;
        if (path) markLocal(id, path);
      }
    })();
  }, [items, markLocal]);

  // Live progress / completion from both download paths.
  useEffect(() => {
    const offManager = mediaDownloadManager.subscribe((ev) => {
      if (ev?.type !== 'state' || !ev.mediaId) return;
      const st = ev.state || {};
      if (st.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADED && st.localPath) markLocal(ev.mediaId, st.localPath);
      else if (st.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING) {
        if (mountedRef.current) setProgress((prev) => ({ ...prev, [ev.mediaId]: normProgress(st.progress) }));
      } else if (st.status === MEDIA_DOWNLOAD_STATUS.FAILED || st.status === MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED
        || st.status === MEDIA_DOWNLOAD_STATUS.PAUSED) {
        clearProgress(ev.mediaId);
      }
    });
    const offQueue = DownloadQueue.subscribe((ev) => {
      const id = ev?.mediaId ? String(ev.mediaId) : null;
      if (!id) return;
      if (ev.type === 'start' || ev.type === 'queued') {
        if (mountedRef.current) setProgress((prev) => (id in prev ? prev : { ...prev, [id]: 0 }));
      } else if (ev.type === 'progress') {
        if (mountedRef.current) setProgress((prev) => ({ ...prev, [id]: normProgress(ev.progress) }));
      } else if (ev.type === 'complete') {
        // Re-read the record: the file may have moved to the shared folder.
        localStorageService.getMediaFile(id)
          .then((rec) => markLocal(id, rec?.localPath || ev.localPath))
          .catch(() => markLocal(id, ev.localPath));
      } else {
        clearProgress(id);
      }
    });
    return () => { offManager?.(); offQueue?.(); };
  }, [markLocal, clearProgress]);

  const isLocal = useCallback((item) => Boolean(item?.mediaId && localPaths[item.mediaId]), [localPaths]);
  const localPathOf = useCallback((item) => (item?.mediaId ? localPaths[item.mediaId] || null : null), [localPaths]);

  // Download one file. Resolves to the local path, or null.
  const download = useCallback(async (item) => {
    const mediaId = item?.mediaId;
    if (!mediaId || !isServerMediaId(mediaId)) return null;
    if (localPaths[mediaId]) return localPaths[mediaId];
    const msg = item.message || {};
    if (String(msg.mediaStatus || '') === 'unavailable') { showCouldNotDownload(); return null; }
    if (!item.isMine && await isMediaGoneOnDevice(msg, mediaId)) { showCouldNotDownload(); return null; }
    const chatKey = item.groupId || item.chatId;
    const filename = item.meta?.fileName || mediaId;
    const category = item.kind === 'document' ? 'file' : item.kind;
    if (mountedRef.current) setProgress((prev) => ({ ...prev, [mediaId]: prev[mediaId] || 0 }));
    try {
      if (item.inAlbum) {
        await DownloadQueue.add({
          mediaId,
          chatId: chatKey,
          messageType: category,
          filename,
          mediaUrl: item.url || null,
          messageId: item.messageId,
          groupId: item.groupId || null,
          fileSize: Number(item.meta?.fileSize || 0) || null,
          contentHash: item.meta?.contentHash || null,
        });
        return null; // completion arrives through the queue's 'complete' event
      }
      const localPath = await mediaDownloadManager.download({
        ...msg,
        mediaId,
        messageId: item.messageId,
        mediaUrl: item.url || msg.mediaUrl || null,
        mediaThumbnailUrl: item.thumbUrl || msg.mediaThumbnailUrl || null,
        mediaMeta: item.meta || msg.mediaMeta || {},
        messageType: category,
        fileCategory: category,
        chatId: chatKey,
        groupId: item.groupId || null,
      }, {
        chatId: chatKey,
        filename,
        onProgress: (pct) => {
          if (mountedRef.current) setProgress((prev) => ({ ...prev, [mediaId]: normProgress(pct) }));
        },
      });
      if (!localPath) throw new Error('download failed');
      markLocal(mediaId, localPath);
      // A tapped download is reported by its caller (the chat does the same).
      if (!item.isMine && chatKey) {
        reportMediaDownloaded({ messageId: item.messageId, chatId: chatKey }).catch(() => {});
      }
      return localPath;
    } catch {
      clearProgress(mediaId);
      Alert.alert('Download failed', 'Check your connection and try again.');
      return null;
    }
  }, [localPaths, markLocal, clearProgress]);

  return { isLocal, localPathOf, progress, download };
}
