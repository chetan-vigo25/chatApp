// App-wide persistence of 1:1 "delete for everyone".
//
// The chat screen (useChatLogic) only listens to delete events while that chat
// is OPEN. When the peer deleted a message while the receiver was on the chat
// list (or another chat), nothing wrote the delete to SQLite: the chat list
// preview showed "This message was deleted" (it comes from chat:list:update)
// but opening the chat rendered the original message from SQLite, and the
// on-open delta sync (often skipped as "synced recently") never re-fetched it.
// Groups already had this app-wide path (group:message:deleted in
// RealtimeChatContext); this is the 1:1 equivalent.
//
// markMessageDeleted is an absolute UPDATE (idempotent) and the upsert merge
// can only RAISE is_deleted, so a later sync can't resurrect the row.
import ChatDatabase from '../services/ChatDatabase';

const MAX_REMEMBERED = 500;
const applied = new Set();

const idOf = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') return idOf(v._id || v.id || v.$oid);
  return String(v).trim();
};

export const isEveryoneDeletePayload = (source) => Boolean(
  source && (
    source.deleteForEveryone === true
    || source.isDeletedForEveryone === true
    || source.deleteFor === 'everyone'
    || source.delete_type === 'everyone'
  )
);

const placeholderFor = (deletedBy, currentUserId) => (
  deletedBy && currentUserId && deletedBy === currentUserId
    ? 'You deleted this message'
    : 'This message was deleted'
);

export function applyEveryoneDeleteToStore({ messageId, chatId, deletedBy, currentUserId }) {
  const mid = idOf(messageId);
  if (!mid || applied.has(mid)) return false;
  applied.add(mid);
  if (applied.size > MAX_REMEMBERED) applied.delete(applied.values().next().value);

  const by = idOf(deletedBy) || null;
  const placeholderText = placeholderFor(by, idOf(currentUserId));
  try { require('../firebase/fcmService').dismissDeletedMessageNotification(idOf(chatId), mid); } catch (_) { /* best-effort */ }
  ChatDatabase.markMessageDeleted(mid, by, placeholderText).catch(() => {});
  const cid = idOf(chatId);
  // Guarded inside: only rewrites the chats row when mid IS its last message.
  if (cid) ChatDatabase.markChatLastMessageDeleted(cid, mid, placeholderText).catch(() => {});
  return true;
}

// Socket payload (message:delete / message:delete:everyone / message:deleted).
// Group deletes are left to the existing group:message:deleted handler.
export function applyEveryoneDeleteEvent(payload, currentUserId) {
  const source = payload?.data || payload;
  if (!source || source.status === false || source.success === false) return false;
  if (source.groupId || source.group) return false;
  if (!isEveryoneDeletePayload(source)) return false;
  return applyEveryoneDeleteToStore({
    messageId: source.messageId || source._id || source.id,
    chatId: source.chatId || source.chat || source.roomId,
    deletedBy: source.deletedBy || source.senderId || source.userId,
    currentUserId,
  });
}

// Chat-list rows whose last message the server reports as deleted. Heals rows
// that missed the live event (app was on another screen before this fix, or
// was killed/offline when the delete happened).
export function healDeletedLastMessages(chats, currentUserId) {
  if (!Array.isArray(chats)) return;
  for (const chat of chats) {
    const lm = chat?.lastMessage;
    if (!lm || typeof lm !== 'object' || lm.isDeleted !== true) continue;
    if (lm.deletedFor && lm.deletedFor !== 'everyone') continue;
    if (chat.chatType === 'group' || chat.isGroup) continue;
    applyEveryoneDeleteToStore({
      messageId: lm.messageId || lm.serverMessageId || lm._id || lm.id,
      chatId: chat.chatId || chat._id,
      deletedBy: lm.deletedBy || lm.senderId,
      currentUserId,
    });
  }
}
