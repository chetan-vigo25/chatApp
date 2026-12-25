// "Delete for me" done on ANOTHER device of this user (server event
// `message:hidden { messageId, chatId, deletedBy, timestamp }`, sent to the
// user's own devices only).
//
// The chat screen (useChatLogic) handles the event while that chat is open;
// this module is the app-wide path (RealtimeChatContext) so the row also leaves
// SQLite and the chat-list preview when the chat is closed.
//
// deleteMessageForMe both hard-deletes the row AND registers the id in the
// deleted-for-me set, which upserts/history pages consult — so a later sync
// can't bring the message back, and a message that isn't stored yet is never
// stored.
import ChatDatabase from '../services/ChatDatabase';

const idOf = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') return idOf(v._id || v.id || v.$oid);
  return String(v).trim();
};

export function parseHiddenPayload(payload) {
  const source = payload?.data || payload;
  if (!source || source.status === false || source.success === false) return null;
  const messageId = idOf(source.messageId || source._id || source.id);
  if (!messageId) return null;
  return {
    messageId,
    chatId: idOf(source.chatId || source.groupId || source.chat || source.roomId),
    deletedBy: idOf(source.deletedBy || source.userId) || null,
  };
}

// The event belongs to this user (server sends it to own devices only; guard
// anyway so a mis-routed event can never remove someone else's message).
export const isOwnHide = (hidden, currentUserId) => Boolean(
  hidden && (!hidden.deletedBy || !currentUserId || hidden.deletedBy === idOf(currentUserId))
);

const lmIds = (lm) => (lm && typeof lm === 'object'
  ? [lm.messageId, lm.serverMessageId, lm.id, lm._id, lm.tempId, lm.clientMessageId].map(idOf).filter(Boolean)
  : []);

// After a message left a chat: if it was the chat's last message, point the
// preview at the newest remaining stored message (or clear it). `listLastMessage`
// is the in-memory chat-list row's lastMessage (its ids can differ from the
// stored last_message_id: temp vs server id). Returns the new preview message,
// null when cleared, or undefined when the removed message wasn't the last one.
//
// The server follows a hide with chat:list:update (message_deleted) carrying
// the authoritative new last message; whichever lands first, the later one must
// not be undone. So: the list row is only re-pointed while it STILL shows a
// removed id (`getListLastMessage` is read again right before dispatching), and
// the SQLite row only while its last_message_id is still a removed id (atomic
// WHERE guard in setChatPreviewFromMessage).
export async function refreshChatPreviewAfterRemoval({ chatId, removedIds = [], getListLastMessage, dispatchPreview }) {
  const cid = idOf(chatId);
  if (!cid) return undefined;
  const removed = new Set(removedIds.map(idOf).filter(Boolean));
  if (!removed.size) return undefined;
  const listShowsRemoved = () => lmIds(typeof getListLastMessage === 'function' ? getListLastMessage(cid) : null)
    .some((x) => removed.has(x));
  const storedLastId = await ChatDatabase.getChatLastMessageId(cid);
  const storedIsRemoved = Boolean(storedLastId && removed.has(storedLastId));
  if (!storedIsRemoved && !listShowsRemoved()) return undefined;

  const latest = await ChatDatabase.getLatestMessage(cid).catch(() => null);
  if (storedIsRemoved) {
    await ChatDatabase.setChatPreviewFromMessage(cid, latest || null, [...removed]).catch(() => {});
  }
  if (typeof dispatchPreview === 'function' && listShowsRemoved()) {
    const isDeleted = Boolean(latest?.isDeleted);
    dispatchPreview({
      chatId: cid,
      // Keep the row's place in the list: the reducer falls back to the
      // existing lastMessageAt when this is undefined.
      lastMessageAt: undefined,
      lastMessage: latest ? {
        text: isDeleted ? (latest.placeholderText || 'This message was deleted') : (latest.text || ''),
        type: latest.type || 'text',
        senderId: latest.senderId || null,
        status: latest.status || null,
        createdAt: latest.createdAt || new Date(latest.timestamp || Date.now()).toISOString(),
        serverMessageId: latest.serverMessageId || latest.id,
        messageId: latest.serverMessageId || latest.id,
        isEdited: Boolean(latest.isEdited),
        isDeleted,
        deletedFor: latest.deletedFor || null,
        placeholderText: latest.placeholderText || null,
        mediaMeta: latest.mediaMeta || undefined,
      } : { text: '', type: 'text', status: null, messageId: null },
      lastMessageType: latest?.type || 'text',
      lastMessageSender: latest?.senderId || null,
      lastMessageEdited: Boolean(latest?.isEdited),
    });
  }
  return latest || null;
}

// App-wide apply: SQLite row + deleted-for-me registry + tray notification +
// chat-list preview. Idempotent (the device that did the delete may get it too).
export async function applyHiddenToStore(hidden, { currentUserId, listLastMessageFor, dispatchPreview } = {}) {
  if (!hidden || !isOwnHide(hidden, currentUserId)) return false;
  const { messageId, chatId } = hidden;
  if (chatId) {
    try { require('../firebase/fcmService').dismissDeletedMessageNotification(chatId, messageId); } catch (_) { /* best-effort */ }
  }
  await ChatDatabase.deleteMessageForMe(messageId).catch(() => {});
  if (chatId) {
    await refreshChatPreviewAfterRemoval({
      chatId,
      removedIds: [messageId],
      getListLastMessage: listLastMessageFor,
      dispatchPreview,
    }).catch(() => {});
  }
  return true;
}
