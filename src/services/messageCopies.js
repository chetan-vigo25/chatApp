// Send copies of already-uploaded messages to several chats — the one path both
// Forward and multi-chat Share use. Nothing is uploaded here: a media copy
// carries the server's media reference (24-hex mediaId / mediaItems[]), so every
// recipient points at the SAME stored file (server spec, MEDIA_REF_REQUIRED).
//
// Per copy: an optimistic 'sending' row (ChatCache + SQLite), a durable outbox
// row, then the socket emit. Emits run one at a time per chat (the server stamps
// order on arrival) and chats in parallel. A dropped emit is resent by the
// outbox (server dedupes on (chatId, clientMessageId)); a terminal refusal marks
// the bubble failed and drops its outbox row.
import { DeviceEventEmitter } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSocket, isSocketConnected } from '../Redux/Services/Socket/socket';
import ChatCache from './ChatCache';
import ChatDatabase from './ChatDatabase';
import OutboxWorker from './OutboxWorker';
import { forwardLocationField, forwardLocationText, mapsUrl } from '../utils/locationMessage';
import {
  buildForwardMediaRef,
  getMediaItems,
  isOutboundMediaType,
  normaliseOutboundType,
  readSendRefusal,
} from '../utils/mediaRef';

// Per-copy ack wait; past it the next copy goes and the outbox resends.
const COPY_ACK_TIMEOUT_MS = 3000;

const flatId = (v) => {
  if (v == null) return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  const c = v._id?.$oid || v._id || v.id || v.userId || v.$oid;
  return c == null ? null : String(c);
};

// Where a copy goes. The REST chat list carries `peerUserId` and no `peerUser`
// object, so the peer is read from either shape — reading only peerUser._id
// minted a `u_<me>_unknown` thread id that matches nothing.
export const targetFromChat = (chat, currentUserId) => {
  if (!chat) return null;
  const isGroup = chat.chatType === 'group' || Boolean(chat.isGroup);
  if (isGroup) {
    const groupId = flatId(chat.groupId) || flatId(chat.group?._id) || flatId(chat._id) || flatId(chat.chatId);
    return groupId ? { isGroup: true, groupId, receiverId: null, chatId: groupId } : null;
  }
  const peerId = flatId(chat.peerUser?._id) || flatId(chat.peerUser?.userId) || flatId(chat.peerUserId);
  const me = currentUserId ? String(currentUserId) : '';
  const chatId = peerId && me
    ? `u_${[me, peerId].sort().join('_')}`
    : (flatId(chat.chatId) || flatId(chat._id));
  const receiverId = peerId || flatId(chat._id) || flatId(chat.chatId);
  return receiverId && chatId ? { isGroup: false, groupId: null, receiverId, chatId } : null;
};

export const readCurrentUser = async () => {
  try {
    const raw = await AsyncStorage.getItem('userInfo');
    const u = raw ? JSON.parse(raw) : {};
    return { id: String(u?._id || u?.id || ''), name: u?.fullName || u?.name || '' };
  } catch {
    return { id: '', name: '' };
  }
};

const msgTime = (m) => {
  const t = m?.timestamp ?? m?.createdAt;
  const n = typeof t === 'number' ? t : Date.parse(t);
  return Number.isFinite(n) ? n : 0;
};

/**
 * @param targets   [{ isGroup, groupId, receiverId, chatId }] (see targetFromChat)
 * @param messages  source messages (a chat row, or { type, text, mediaId, mediaUrl, … })
 * @param forwarded true → "Forwarded" copies (Forward); false → plain sends (Share)
 * @returns {{ sentCount, unforwardableCount }}
 */
export async function sendMessageCopies({ targets = [], messages = [], forwarded = true, user = null } = {}) {
  const { id: currentUserId, name: currentUserName } = user || await readCurrentUser();

  // Chronological order (WhatsApp): copies read top-to-bottom like the source.
  const ordered = [...messages].sort((a, b) => msgTime(a) - msgTime(b));
  // Strictly increasing clock per copy: same-millisecond timestamps sorted
  // unstably and looked like twins to the exact-timestamp dedup.
  const baseTs = Date.now();
  let seqOffset = 0;
  const localRows = [];
  const sendQueues = [];
  let sentCount = 0;
  let unforwardableCount = 0;

  for (const target of targets) {
    if (!target?.chatId) continue;
    const { isGroup, groupId, receiverId, chatId } = target;
    const queue = [];
    sendQueues.push(queue);

    for (const msg of ordered) {
      const tempId = `temp_${forwarded ? 'fwd' : 'shr'}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const timestamp = new Date(baseTs + seqOffset++).toISOString();
      const sendEvent = isGroup ? 'group:message:send' : 'message:send';

      // A media copy must carry the server's media reference — the server
      // refuses a media message without one (MEDIA_REF_REQUIRED).
      const isMedia = isOutboundMediaType(msg.type);
      const mediaRef = isMedia ? buildForwardMediaRef(msg) : null;
      if (isMedia && !mediaRef.ok) {
        unforwardableCount++;
        continue;
      }
      const { messageType: refType, ...mediaWire } = mediaRef?.fields || {};
      const wireType = isMedia ? (refType || normaliseOutboundType(msg.type)) : (msg.type || 'text');
      // Step 35: a forwarded / shared location is a fixed place (a live
      // share never continues in the copy — the server does the same).
      const fwdLocation = msg.type === 'location' ? forwardLocationField(msg) : null;
      const copyText = fwdLocation ? forwardLocationText(msg) : (msg.text || '');
      const mediaFields = isMedia
        ? mediaWire
        : {
            mediaUrl: msg.mediaUrl || (fwdLocation ? mapsUrl(fwdLocation.lat, fwdLocation.lng) : ''),
            mediaMeta: msg.mediaMeta || {},
            ...(fwdLocation ? { location: fwdLocation } : {}),
          };

      // Forward only: the ORIGINAL sender (never the forwarder). Only a real
      // Mongo ObjectId may go on the wire — the backend stores it as a ref.
      const rawOriginalSender = forwarded ? (msg?.forwardedFrom || msg?.senderId || null) : null;
      const originalSender = (rawOriginalSender && /^[a-f0-9]{24}$/i.test(String(rawOriginalSender)))
        ? String(rawOriginalSender)
        : null;
      const forwardFields = forwarded
        ? { isForwarded: true, ...(originalSender ? { forwardedFrom: originalSender } : {}) }
        : {};

      // clientMessageId is the explicit idempotency key (tempId is the legacy
      // alias): a retry or outbox replay can never create a duplicate.
      const sendPayload = isGroup
        ? {
            groupId,
            text: copyText,
            messageType: wireType,
            ...mediaFields,
            ...forwardFields,
            tempId,
            clientMessageId: tempId,
            clientId: tempId,
            senderId: currentUserId,
            senderName: currentUserName,
            createdAt: timestamp,
          }
        : {
            receiverId,
            messageType: wireType,
            chatType: 'private',
            text: copyText,
            ...mediaFields,
            ...forwardFields,
            chatId,
            senderId: currentUserId,
            senderName: currentUserName,
            tempId,
            clientMessageId: tempId,
            clientId: tempId,
            createdAt: timestamp,
          };

      const optimisticMessage = {
        id: tempId,
        tempId,
        clientMessageId: tempId,
        text: copyText,
        type: msg.type || 'text',
        mediaUrl: msg.mediaUrl || '',
        mediaMeta: msg.mediaMeta || {},
        ...(fwdLocation ? { location: fwdLocation } : {}),
        ...(msg.mediaThumbnailUrl ? { mediaThumbnailUrl: msg.mediaThumbnailUrl } : {}),
        // The bubble keeps the source's local media for an instant preview;
        // the ids are the server's, so a later reconcile matches them.
        ...(msg.localUri ? { localUri: msg.localUri } : {}),
        ...(mediaWire.mediaId ? { mediaId: mediaWire.mediaId } : {}),
        ...(mediaWire.mediaItems ? {
          mediaItems: getMediaItems(msg),
          mediaGroupId: mediaWire.mediaGroupId,
        } : {}),
        senderId: currentUserId,
        senderName: currentUserName,
        chatId,
        timestamp: new Date(timestamp).getTime(),
        createdAt: timestamp,
        // Honest clock until the server ack.
        status: 'sending',
        isForwarded: Boolean(forwarded),
        ...(forwarded && originalSender ? { forwardedFrom: originalSender } : {}),
        senderType: 'self',
      };
      ChatCache.addMessage(chatId, optimisticMessage);
      localRows.push({ ...optimisticMessage, synced: false });
      queue.push({
        event: sendEvent,
        payload: sendPayload,
        tempId,
        chatId,
        outbox: { clientMessageId: tempId, chatId, payload: sendPayload },
      });
      sentCount++;
    }
  }

  // Persist first (one transaction), then emit — off the caller's path so a
  // picker can close instantly. The destination chat paints from ChatCache.
  (async () => {
    try { await ChatDatabase.upsertMessages(localRows); } catch (_) { /* outbox still sends */ }
    const touched = [...new Set(localRows.map((r) => r.chatId))];
    touched.forEach((chatId) => DeviceEventEmitter.emit('chat:thread:update', { chatId }));
  })();

  const markRefused = (item) => {
    ChatDatabase.outboxRemove(item.tempId, { acked: false }).catch(() => {});
    ChatDatabase.updateMessageStatus(item.tempId, 'failed').catch(() => {});
    try { ChatCache.updateMessage(item.chatId, item.tempId, { status: 'failed' }); } catch (_) { /* */ }
    DeviceEventEmitter.emit('chat:thread:update', { chatId: item.chatId });
  };

  const emitInOrder = async (queue) => {
    for (const item of queue) {
      // Durable copy first, so a refusal that beats the enqueue can't leave a
      // row behind for the outbox to replay.
      const enqueued = ChatDatabase.outboxEnqueue({ ...item.outbox, notBefore: Date.now() + 4000 })
        .then(() => OutboxWorker.wake())
        .catch(() => {});
      const socket = getSocket();
      // Offline: the outbox row sends it on reconnect.
      if (!socket || !isSocketConnected()) continue;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, COPY_ACK_TIMEOUT_MS);
        socket.emit(item.event, item.payload, (ack) => {
          clearTimeout(timer);
          const refusal = readSendRefusal(ack);
          if (refusal) {
            console.warn('[copies] send refused:', {
              code: refusal.code, message: refusal.message, retryable: refusal.retryable,
            });
            if (refusal.terminal) enqueued.then(() => markRefused(item));
          }
          resolve();
        });
      });
    }
  };
  sendQueues.forEach((queue) => { emitInOrder(queue).catch(() => {}); });

  return { sentCount, unforwardableCount };
}

export default sendMessageCopies;
