// services/autoDownloadRunner.js
// The ONE place that starts an automatic download for a message (Step 19,
// 2026-12-28). Used by:
//   - the open-chat live trigger (useChatLogic.maybeAutoDownloadIncomingMedia),
//   - the closed-chat live triggers (RealtimeChatContext: message:new and
//     group:message:new),
//   - the on-screen catch-up (ChatScreen: bubbles that become visible), which
//     picks up media that arrived while the phone was offline.
// Single media goes through MediaDownloadManager; album tiles through
// DownloadQueue — both marked auto. The settings decide WHAT may come by itself
// (autoDownloadSettings), the gate decides what NEVER may (autoDownloadGate).
// Fire-and-forget: every failure is silent.
import mediaDownloadManager, { resolveMediaIdentity } from './MediaDownloadManager';
import DownloadQueue from './DownloadQueue';
import localStorageService from './LocalStorageService';
import { shouldAutoDownloadNow, AUTO_DOWNLOAD_ENABLED, normalizeMediaType } from './autoDownloadSettings';
import { autoDownloadBlockReason, getAutoDownloadBlockReason } from '../utils/autoDownloadGate';
import { getMediaItems, isServerMediaId } from '../utils/mediaRef';

const sid = (v) => (v == null || v === '' ? '' : String(v));

const messageTypeOf = (m) => sid(m?.type || m?.messageType || m?.mediaType).toLowerCase();

export const isAutoDownloadCandidate = (message) => {
  const t = messageTypeOf(message);
  if (t === 'album') return getMediaItems(message).length > 0;
  return Boolean(normalizeMediaType(t));
};

const sizeOf = (meta, fallback) => Number(meta?.fileSize || fallback || 0) || null;

/**
 * Start automatic downloads for one message if settings allow and nothing
 * forbids it. opts: { myUserId, chatId }. Resolves to the number of files
 * started (for tests); never throws.
 */
export const autoDownloadMessage = async (message, opts = {}) => {
  try {
    if (!AUTO_DOWNLOAD_ENABLED || !message) return 0;
    if (!isAutoDownloadCandidate(message)) return 0;
    const myUserId = opts.myUserId || null;
    // Own / deleted / view once / server-unavailable: never, for any file.
    if (autoDownloadBlockReason(message, { myUserId })) return 0;

    const chatId = sid(opts.chatId || message?.chatId || message?.groupId) || null;
    const groupId = sid(message?.groupId) || null;
    const parentMessageId = sid(message?.serverMessageId || message?.messageId || message?.id || message?._id) || null;
    // Per-chat rule key (Step 20): the group id for a group.
    const ruleChatId = groupId || chatId;
    const items = getMediaItems(message);

    if (messageTypeOf(message) === 'album' || (items.length > 0 && !isServerMediaId(message?.mediaId))) {
      let started = 0;
      for (const item of items) {
        const mediaId = sid(item?.mediaId);
        if (!isServerMediaId(mediaId)) continue;
        const category = sid(item?.fileCategory || item?.type || 'file').toLowerCase();
        const fileSize = sizeOf(item?.mediaMeta, item?.fileSize);
        if (!(await shouldAutoDownloadNow(category, { fileSize, chatId: ruleChatId }))) continue;
        const queueRow = await localStorageService.getDownloadQueueItem(mediaId).catch(() => null);
        const blocked = await getAutoDownloadBlockReason(message, {
          myUserId,
          item,
          mediaId,
          queueStatus: queueRow?.status || null,
          state: mediaDownloadManager.getState(mediaId),
        });
        if (blocked) continue;
        await DownloadQueue.add({
          auto: true,
          mediaId,
          chatId,
          messageType: category,
          filename: item?.mediaMeta?.fileName || mediaId,
          mediaUrl: null, // a fresh link is resolved at download time
          messageId: parentMessageId,
          groupId,
          fileSize,
          contentHash: item?.mediaMeta?.contentHash || null,
        });
        started += 1;
      }
      return started;
    }

    const identity = resolveMediaIdentity(message);
    const mediaId = sid(identity?.mediaId);
    if (!isServerMediaId(mediaId)) return 0;
    const fileSize = sizeOf(identity?.mediaMeta, message?.fileSize);
    if (!(await shouldAutoDownloadNow(messageTypeOf(message), { fileSize, chatId: ruleChatId }))) return 0;
    const blocked = await getAutoDownloadBlockReason(message, {
      myUserId,
      mediaId,
      state: mediaDownloadManager.getState(mediaId),
    });
    if (blocked) return 0;
    mediaDownloadManager.download(message, {
      chatId,
      auto: true,
      reportChatId: groupId || chatId,
    }).catch(() => {});
    return 1;
  } catch {
    return 0;
  }
};

export default { autoDownloadMessage, isAutoDownloadCandidate };
