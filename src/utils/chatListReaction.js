// Chat-list "reaction line" (WhatsApp-style): the row shows
//   You reacted 👍 to: "hello"        (my reaction)
//   Reacted 👍 to: "hello"            (the peer, 1-1)
//   Asha reacted 👍 to: "hello"       (a group member)
// instead of the last message, until a NEWER message lands.
//
// Server contract (REACTIONS handoff, 23 Dec):
//   socket `chat:list:reaction` {chatId, timestamp, lastReaction}
//   and the same `lastReaction` field (object | null) on REST chat-list rows
//   and chat:list:update items.
//   lastReaction = {messageId, emoji, userId, text (≤80, '' for media and
//   view-once), messageType, at}. `null` = the reaction was taken back → show
//   the last message again. It never changes unread or order.
//
// Pure helpers, no imports — unit tested in Node.

const toMs = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const n = Date.parse(String(v));
  return Number.isFinite(n) ? n : 0;
};

const idOf = (v) => {
  if (v == null) return null;
  if (typeof v === 'object') return idOf(v._id || v.id || v.userId || null);
  const s = String(v).trim();
  return s || null;
};

/**
 * Clean a server lastReaction.
 *   undefined → undefined (field absent: keep whatever we had)
 *   null / no emoji → null (clear the line)
 *   otherwise a plain object with `at` as epoch ms.
 */
export const normalizeLastReaction = (raw, fallbackAt = null) => {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object') return null;
  const emoji = typeof raw.emoji === 'string' ? raw.emoji.trim() : '';
  if (!emoji) return null;
  const at = toMs(raw.at) || toMs(raw.createdAt) || toMs(fallbackAt) || Date.now();
  return {
    messageId: idOf(raw.messageId),
    emoji,
    userId: idOf(raw.userId),
    text: typeof raw.text === 'string' ? raw.text : '',
    messageType: String(raw.messageType || raw.type || 'text').toLowerCase(),
    at,
  };
};

const lastMessageMs = (chat) => {
  const lm = chat?.lastMessage && typeof chat.lastMessage === 'object' ? chat.lastMessage : null;
  return Math.max(
    toMs(chat?.lastMessageAt),
    toMs(lm?.createdAt),
    toMs(lm?.timestamp),
  );
};

/** A message newer than the reaction landed → the line is gone. */
export const isReactionStale = (chat, lastReaction = chat?.lastReaction) => {
  if (!lastReaction) return true;
  const at = toMs(lastReaction.at);
  if (!at) return false;
  return lastMessageMs(chat) > at;
};

/** The reaction to show on this row, or null. */
export const activeLastReaction = (chat) => {
  const lr = chat?.lastReaction;
  if (!lr || typeof lr !== 'object' || !lr.emoji) return null;
  return isReactionStale(chat, lr) ? null : lr;
};

const MEDIA_LABELS = {
  image: '📷 Photo',
  photo: '📷 Photo',
  video: '📹 Video',
  album: '🖼️ Media',
  audio: '🎵 Audio',
  voice: '🎤 Voice message',
  file: '📄 Document',
  document: '📄 Document',
  location: '📍 Location',
  contact: '👤 Contact',
  sticker: 'Sticker',
  gif: 'GIF',
  call: '📞 Call',
};

/** What the reaction was on: `"hello"` or a media label. */
export const reactionTargetLabel = (lr) => {
  const text = String(lr?.text || '').replace(/\s+/g, ' ').trim();
  if (text) return `"${text}"`;
  const type = String(lr?.messageType || 'text').toLowerCase();
  return MEDIA_LABELS[type] || 'a message';
};

/**
 * The row's sentence.
 * @param nameOf (userId) => display name, used only for group members.
 */
export const reactionLineText = ({ lastReaction, isGroup, currentUserId, nameOf }) => {
  const lr = lastReaction;
  if (!lr || !lr.emoji) return '';
  const target = reactionTargetLabel(lr);
  const sep = target === 'a message' ? ' to ' : ' to: ';
  const mine = Boolean(currentUserId && lr.userId && String(currentUserId) === String(lr.userId));
  if (mine) return `You reacted ${lr.emoji}${sep}${target}`;
  if (!isGroup) return `Reacted ${lr.emoji}${sep}${target}`;
  const name = (typeof nameOf === 'function' ? nameOf(lr.userId) : '') || 'Someone';
  return `${name} reacted ${lr.emoji}${sep}${target}`;
};
