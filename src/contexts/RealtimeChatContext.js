import React, { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react';
import { AppState, DeviceEventEmitter } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { getSocket, isSocketConnected, isSocketAuthed, subscribeSocketState, emitSocketEvent } from '../Redux/Services/Socket/socket';
import { subscribeSessionReset, subscribeUserChanged } from '../services/sessionEvents';
import { claimDeliveryReceipt } from '../utils/deliveryReceiptGuard';
import {
  CATCHUP_CHUNK_SIZE, orderChatIdsByActivity, chunk, continuationEntries, effectiveLocalMax, followUpEntries,
  deriveMutationSeed, committedIdSet, deliveredWatermarkToSend, forwardOnlyStatus,
} from '../utils/catchupChunks';
import ChatDatabase from '../services/ChatDatabase';
import ChatCache from '../services/ChatCache';
import { getChatActivityValue, compareChatsByActivity } from '../utils/chatOrder';
import { performDurableChatClear, performChatRestoreLocal, CHAT_RESTORED_EVENT } from '../utils/chatClearStorage';
import { setInactiveGroupIds } from '../utils/inactiveGroups';
import { shouldEmitReadAll } from '../utils/readAllThrottle';
import { mergeBusinessFlag, businessPeerIdSet, setKnownBusinessPeers } from '../utils/businessChat';
import { watermarkTickDecision, canSendReadReceipt, readAllUpToSeq } from '../utils/receiptStatus';
import { isFileNameCaption } from '../utils/mediaCaption';
// Firebase/notifee message notifications disabled in Expo Go / dev builds.
// import { clearMessageNotification } from '../firebase/messageNotification';
import OutboxWorker from '../services/OutboxWorker';
import { useLocationTracking } from '../hooks/useLocationTracking';
import { locationPreviewText } from '../utils/locationMessage';
import { initCallLocationConsent } from '../utils/callLocationConsent';
import { initLiveLocation, onLiveShareAcked, onRemoteLiveUpdate, catchUpAllLiveLocations } from '../services/liveLocationShare';
import { useAppUsageTracking } from '../hooks/useAppUsageTracking';
import mediaDownloadManager from '../services/MediaDownloadManager';
import { autoDownloadMessage } from '../services/autoDownloadRunner';
import { startAutoDownloadNetworkWatch } from '../services/autoDownloadNetworkWatch';
import { startShareFanout } from '../services/shareFanout';
import { setPeerIdentity, seedPeerIdentities } from '../services/contactNameStore';
import { renderSystemMessage } from '../utils/systemMessage';
import {
  getCurrentUserId, setCurrentUserId as publishCurrentUserId, primeCurrentUser,
} from '../services/currentUser';
import { computeSenderType } from '../utils/messageDirection';
import { normalizeMentions } from '../utils/mentions';
import { extractReplyFields } from '../utils/replyFields';
import { pickMediaAvailability } from '../utils/mediaRef';
import { applyEveryoneDeleteEvent, healDeletedLastMessages } from '../utils/privateDeleteSync';
import { parseHiddenPayload, applyHiddenToStore, refreshChatPreviewAfterRemoval } from '../utils/hiddenMessageSync';
import { syncPendingScheduled } from '../utils/scheduledListSync';
import { applyReactionEventToStore } from '../utils/reactionSync';
import { normalizeLastReaction } from '../utils/chatListReaction';
import {
  startChatLockStore, applyChatLockRows, applyChatLockUpdate, refreshChatLocks,
  isChatLocked, subscribeChatLocks,
} from '../services/chatLockStore';

// How long a pin / archive / mute toggled on this device wins over a chat-list
// row that does not show it yet (the server's answer is normally < 2 s).
const OPTIMISTIC_FLAGS_WINDOW_MS = 15000;
const TYPING_TTL = 10000;
const CHAT_HIGHLIGHT_TTL = 2000;
const CHAT_UPDATE_BATCH_WINDOW = 90;
const CHAT_LIST_CACHE_KEY = 'CHAT_LIST_CACHE';
const CHAT_LIST_SAVE_DEBOUNCE_MS = 300;
// AUTO-DOWNLOAD (background chats): when an incoming media message lands in a
// chat that is NOT open, fetch it per the user's per-network auto-download
// matrix. The open-chat path (useChatLogic.handleReceivedMessage) has its own
// trigger; MediaDownloadManager dedupes by mediaId (in-flight map + local
// cache) so the two paths never download twice. Fire-and-forget.
const maybeAutoDownloadIncomingMedia = (rawSource) => {
  const src = (rawSource?.data && typeof rawSource.data === 'object' &&
    (rawSource.data.mediaUrl || rawSource.data.mediaId || rawSource.data.messageId))
    ? rawSource.data
    : rawSource;
  if (!src) return;
  // One shared path for single media AND album tiles (services/autoDownloadRunner);
  // before Step 19 an album in a closed chat was skipped here.
  autoDownloadMessage(src, { myUserId: getCurrentUserId(), chatId: src?.chatId || src?.groupId || null });
};

// Mutation cursor lives in SQLite sync_meta (A-04); ChatDatabase migrate-reads
// the old AsyncStorage value on first use.
const _getMutationCursor = (chatId) => ChatDatabase.getMutationCursor(chatId);
const _setMutationCursor = (chatId, at) => ChatDatabase.setMutationCursor(chatId, at);

// Apply a single server mutation doc to SQLite idempotently (absolute values).
// Returns 'delete' | 'edit' | null so the caller can skip re-dispatching a row
// into the chat map for deletes (which would resurrect it in the list).
const _applyMutatedDoc = async (doc, myUserId) => {
  // UUID messageId first — local rows are keyed by it, not the Mongo _id.
  const mid = doc?.messageId || doc?._id || doc?.id;
  if (!mid) return null;
  if (doc?.isDeleted === true) {
    // Same placeholder the live delete writes — the generic text here used to
    // overwrite "You deleted this message" on every reconnect catch-up.
    // Already a tombstone locally (the live event got there first): keep it.
    try {
      const stored = await ChatDatabase.getMessage(String(mid));
      if (stored?.isDeleted) return 'delete';
    } catch (_) { /* fall through to the write */ }
    const delBy = doc?.deletedBy ? String(doc.deletedBy) : null;
    const byMe = Boolean(delBy && myUserId && delBy === String(myUserId));
    await ChatDatabase.markMessageDeleted(String(mid), delBy, byMe ? 'You deleted this message' : (doc?.placeholderText || 'This message was deleted'));
    return 'delete';
  }
  const deletedForArr = doc?.deletedFor;
  const isForMe = Array.isArray(deletedForArr)
    ? deletedForArr.some((u) => myUserId && String(u) === String(myUserId))
    : false;
  if (isForMe) {
    await ChatDatabase.deleteMessageForMe(String(mid));
    return 'hide';
  }
  if (doc?.isEdited === true && (doc?.text || doc?.content)) {
    await ChatDatabase.updateMessageEdit(String(mid), doc.text || doc.content, doc?.editedAt || doc?.updatedAt || new Date().toISOString(), { editVersion: doc?.editVersion });
    return 'edit';
  }
  return null;
};

// Debug switch for the incoming-message → SQLite-store pipeline. Flip to false
// (or remove the logs) once the storage path is verified. Kept here so all the
// message-store debugging can be toggled from one place.
const DEBUG_MSG_STORE = typeof __DEV__ !== 'undefined' && __DEV__ === true;
const dlog = (...args) => { if (DEBUG_MSG_STORE) console.log('[MSG-STORE]', ...args); };

const REASON_TYPE_MAP = {
  'kafka.message.created': 'new_message',
  'kafka.message.read': 'message_read',
  'kafka.message.delivered': 'message_delivered',
  'message.created': 'new_message',
  'message.new': 'new_message',
  'kafka.message.edited': 'message_edited',
  'message.edited': 'message_edited',
  'kafka.message.deleted': 'message_deleted',
  'message.deleted': 'message_deleted',
  'message.read': 'message_read',
  'message.read.all': 'message_read',
  'message.seen': 'message_read',
  'message.delivered': 'message_delivered',
  'group.message.read': 'message_read',
  'group.message.read.all': 'message_read',
  'group.message.seen': 'message_read',
  'group.message.delivered': 'message_delivered',
  'group.message.deleted': 'message_deleted',
  'chat.created': 'chat_created',
  'chat.archived': 'chat_archived',
  'chat.unarchived': 'chat_unarchived',
  'chat.pinned': 'chat_pinned',
  'chat.unpinned': 'chat_unpinned',
  'chat.muted': 'chat_muted',
  'chat.unmuted': 'chat_unmuted',
  'typing.started': 'typing_start',
  'typing.start': 'typing_start',
  'typing.stopped': 'typing_stop',
  'typing.stop': 'typing_stop',
  'presence.changed': 'presence_update',
  'presence.update': 'presence_update',
};

// Far-future sentinel for an "Always" mute (mirrors shared/muteContract.ts
// ALWAYS_MUTED_MS). The lazy `mutedUntil > now` check treats it as never-expiring.
const ALWAYS_MUTED_MS = 253370764800000;

const MESSAGE_TYPE_ICON_MAP = {
  text: null,
  image: '📷',
  video: '📹',
  audio: '🎵',
  file: '📎',
  location: '📍',
  contact: '👤',
  sticker: '✨',
  gif: '🎞️',
  album: '🖼️',
};

// Mirror unreadByChat onto each row's unreadCount, cloning ONLY rows whose
// count actually differs. Re-spreading every row made all chat objects new on
// each message event, which defeated the per-row cache in buildChatRow and
// re-rendered the whole (hidden) chat list on every send.
// chatId → time the user read it here. A server chat list fetched right after
// (its read not processed yet) must not re-badge the chat.
const LOCAL_READ_GRACE_MS = 15000;
const localReadAt = new Map();
const noteLocalRead = (chatId) => {
  const id = normalizeId(chatId);
  if (id) localReadAt.set(id, Date.now());
};
const wasReadLocallyRecently = (chatId) => {
  const t = localReadAt.get(normalizeId(chatId));
  return !!t && Date.now() - t < LOCAL_READ_GRACE_MS;
};
const isChatOpenNow = (stateRefLike, chatId) => {
  const active = stateRefLike?.current?.activeChatId;
  return !!active && normalizeId(active) === normalizeId(chatId);
};

const syncRowUnreadCounts = (nextMap, unreadByChat) => {
  Object.keys(nextMap).forEach((id) => {
    const unreadCount = Number(unreadByChat[id] || 0);
    if (nextMap[id]?.unreadCount !== unreadCount) {
      nextMap[id] = { ...nextMap[id], unreadCount };
    }
  });
};

const initialState = {
  currentUserId: null,
  activeChatId: null,
  chatMap: {},
  sortedChatIds: [],
  pinnedChatIds: [],
  regularChatIds: [],
  archivedChatIds: [],
  typingStates: {},
  presenceByUser: {},
  unreadByChat: {},
  highlightByChat: {},
  totalUnread: 0,
  hasHydratedCache: false,
  // True once a SERVER chat list (HYDRATE_CHATS) has been applied this session.
  hasServerHydrate: false,
  removedChatIds: {}, // Track removed chats to prevent re-hydration
  inactiveGroupIds: {}, // Groups the current user has left or been removed from — gates sending/receiving
};

const normalizeId = (value) => {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    if (value?._id && value._id.$oid) return String(value._id.$oid);
    const candidate = value?._id || value?.id || value?.userId || value?.$oid || null;
    return candidate == null ? null : String(candidate);
  }
  return null;
};

const getPeerUserId = (chatLike = {}) => {
  // Group chats have no peer user — skip userId field to avoid matching self
  if (chatLike?.chatType === 'group' || chatLike?.isGroup) return null;
  return normalizeId(
    chatLike?.peerUser?._id ||
    chatLike?.peerUser?.userId ||
    chatLike?.peerUser?.id ||
    chatLike?.participantId ||
    chatLike?.peerUserId ||
    null
  );
};

const findChatIdByPeer = (chatMap = {}, peerUserId, excludeChatId = null) => {
  if (!peerUserId) return null;

  const excluded = normalizeId(excludeChatId);
  const allIds = Object.keys(chatMap || {});
  for (const id of allIds) {
    if (excluded && id === excluded) continue;
    const candidatePeer = getPeerUserId(chatMap[id]);
    if (candidatePeer && candidatePeer === peerUserId) {
      return id;
    }
  }

  return null;
};

const findChatIdByGroupId = (chatMap = {}, groupId) => {
  if (!groupId) return null;
  const gid = String(groupId);
  // Direct key match first
  if (chatMap[gid]) return gid;
  // Search entries whose groupId or group._id matches
  const allIds = Object.keys(chatMap || {});
  for (const id of allIds) {
    const entry = chatMap[id];
    const entryGroupId = normalizeId(entry?.groupId || entry?.group?._id);
    if (entryGroupId && entryGroupId === gid) return id;
  }
  return null;
};

const toTimestamp = (value) => {
  if (!value) return 0;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? 0 : t;
};

// ── Chat-list realtime instrumentation (debug-only) ──────────────────────────
// Flip to true (or wire to an env/config flag) to trace which events mutated the
// list, the sort-key transition per chat, and whether the visible order changed.
// Used to diagnose intermittent "row didn't move / summary stale" reports.
const REALTIME_DEBUG = false;
const rtlog = (...args) => {
  if (REALTIME_DEBUG) {
    // eslint-disable-next-line no-console
    console.log('[chatlist]', ...args);
  }
};

const formatRelativeTime = (value) => {
  const ts = toTimestamp(value);
  if (!ts) return '';

  const diffMs = Date.now() - ts;
  if (diffMs < 60000) return 'Just now';

  const diffMin = Math.floor(diffMs / 60000);
  if (diffMin < 60) return `${diffMin}m`;

  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;

  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) {
    return new Date(ts).toLocaleDateString(undefined, { weekday: 'short' });
  }

  const date = new Date(ts);
  const day = `${date.getDate()}`.padStart(2, '0');
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const year = `${date.getFullYear()}`.slice(-2);
  return `${day}/${month}/${year}`;
};

const formatLastSeen = (value) => {
  const ts = toTimestamp(value);
  if (!ts) return 'Last seen unavailable';

  const now = Date.now();
  const diffMs = now - ts;
  if (diffMs < 5 * 60000) return 'Last seen just now';
  if (diffMs < 60 * 60000) return `Last seen ${Math.max(1, Math.floor(diffMs / 60000))} min ago`;

  const date = new Date(ts);
  const nowDate = new Date(now);
  const isToday = date.toDateString() === nowDate.toDateString();
  if (isToday) {
    const hour = `${date.getHours()}`.padStart(2, '0');
    const min = `${date.getMinutes()}`.padStart(2, '0');
    return `Last seen at ${hour}:${min}`;
  }

  const yesterday = new Date(nowDate);
  yesterday.setDate(nowDate.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) {
    return 'Last seen yesterday';
  }

  const day = `${date.getDate()}`.padStart(2, '0');
  const month = `${date.getMonth() + 1}`.padStart(2, '0');
  const year = `${date.getFullYear()}`.slice(-2);
  return `Last seen on ${day}/${month}/${year}`;
};

// The row's label for one message. A media row NEVER shows the upload's file
// name: the whole point of the preview is "Photo" / "Video" / "Media" next to
// the type's icon (see MESSAGE_TYPE_ICON_MAP), the way the thread shows the
// media itself rather than its name. A real caption, though, is what the user
// wrote and wins over the label.
const getMessageTypeDisplayText = (messageType, text, metadata = {}) => {
  const type = (messageType || 'text').toString().toLowerCase();
  const raw = (text || '').toString().trim();
  // A "caption" that is only the file name counts as no caption at all.
  const normalizedText = isFileNameCaption(raw, metadata) ? '' : raw;

  if (type === 'text') return normalizedText || 'No messages yet';
  // Visual media: the caption if there is one, else the label.
  if (type === 'image') return normalizedText || 'Photo';
  if (type === 'video') return normalizedText || 'Video';
  // Bulk send (several files in one bubble) → "Media", not the first file name.
  if (type === 'album') return normalizedText || 'Media';
  if (type === 'audio') return 'Audio';
  // A document IS named by its file name — that is the row's content, not a
  // caption, so mediaMeta wins and the legacy text is the last resort.
  if (type === 'file') return metadata?.fileName || metadata?.name || raw || 'File';
  if (type === 'location') return (/^live location$/i.test(raw) || metadata?.kind === 'live' || metadata?.location?.kind === 'live') ? 'Live location' : 'Location';
  if (type === 'contact') return 'Contact';
  if (type === 'sticker') return 'Sticker';
  if (type === 'gif') return 'GIF';

  return normalizedText || 'No messages yet';
};

// A group's stored `lastMessage.text` is "Name: <text>" (see the group
// incoming-message reducer), so the label rule above cannot be applied to it
// directly — it would treat the whole "Name: …" string as the caption. Split the
// name off, re-label just the message part, and put the name back. Text
// messages are returned untouched.
const relabelGroupPreview = (storedText, messageType, metadata = {}) => {
  const raw = String(storedText || '').trim();
  if (!raw) return '';
  const type = String(messageType || 'text').toLowerCase();
  if (type === 'text') return raw;

  // Same "first ': ' only" split the body/name separation below uses, so a
  // message that itself contains a colon survives intact.
  const match = /^([^:]{1,60}): ([\s\S]+)$/.exec(raw);
  const namePrefix = match ? `${match[1]}: ` : '';
  const rest = match ? match[2] : raw;
  return `${namePrefix}${getMessageTypeDisplayText(type, rest, metadata)}`;
};

const buildLastMessageDisplay = ({ chat, currentUserId, isTyping, typingUserName }) => {
  if (isTyping) {
    const isGroup = chat?.chatType === 'group' || chat?.isGroup;
    const typingText = isGroup && typingUserName
      ? `${typingUserName} is typing...`
      : 'Typing...';
    return {
      text: typingText,
      icon: null,
      prefix: '',
      isEdited: false,
      fullText: typingText,
    };
  }

  const rawLastMessage = chat?.lastMessage;

  // Handle deleted messages — show WhatsApp-style placeholder
  const isMsgDeleted = rawLastMessage?.isDeleted || rawLastMessage?.deletedFor === 'everyone';
  if (isMsgDeleted) {
    const deletedText = rawLastMessage?.placeholderText || rawLastMessage?.deletedText || 'This message was deleted';
    return {
      text: deletedText,
      icon: null,
      prefix: '',
      isEdited: false,
      isDeleted: true,
      fullText: deletedText,
    };
  }

  const messageText = typeof rawLastMessage === 'string' ? rawLastMessage : (rawLastMessage?.text || '');
  const messageType = (chat?.lastMessageType || rawLastMessage?.type || rawLastMessage?.messageType || 'text').toString().toLowerCase();
  const messageSender = chat?.lastMessageSender || rawLastMessage?.senderId || null;
  const isEdited = Boolean(rawLastMessage?.isEdited || chat?.lastMessageEdited || rawLastMessage?.editedAt);
  const icon = MESSAGE_TYPE_ICON_MAP[messageType] || null;
  const isGroupChat = chat?.chatType === 'group' || chat?.isGroup;

  // WhatsApp-style call summary. Render details ride in lastMessage.call
  // (realtime chat:list:update) or lastMessage.payload (incoming-message reducer).
  // Direction is derived per-viewer (sender === me ⇒ outgoing), so one canonical
  // message reads correctly in both parties' lists.
  if (messageType === 'call') {
    const callInfo = rawLastMessage?.call || rawLastMessage?.payload || {};
    const media = callInfo?.media === 'video' ? 'video' : 'audio';
    const outcome = callInfo?.outcome || 'completed';
    const isOutgoing = Boolean(currentUserId && messageSender && String(currentUserId) === String(messageSender));
    const kind = media === 'video' ? 'video' : 'voice';
    const callIcon = media === 'video' ? '📹' : '📞';
    const missedLike = (outcome === 'missed' || outcome === 'cancelled' || outcome === 'no_answer') && !isOutgoing;
    let label;
    if (outcome === 'completed') label = media === 'video' ? 'Video call' : 'Voice call';
    else if (outcome === 'rejected') label = isOutgoing ? 'Call declined' : 'Declined call';
    else if (missedLike) label = `Missed ${kind} call`;
    else label = media === 'video' ? 'Video call' : 'Voice call';
    return {
      text: label,
      icon: callIcon,
      prefix: '',
      isEdited: false,
      isDeleted: false,
      isMissedCall: missedLike,
      fullText: `${callIcon} ${label}`,
    };
  }

  // ── Group system notice ("X added Y", "… changed the group name") ────────
  // Rendered from the STRUCTURED event so the row names people by THIS viewer's
  // display rule (saved contact → number → @handle → account name), exactly
  // like the thread. `text` is frozen at write time from the actor's account
  // name, so without this the list and the thread name the same person
  // differently — and the list keeps naming a member who has since turned
  // `hideContact` on. Falls back to `text` for rows written before the event.
  if (messageType === 'system') {
    const evt = rawLastMessage?.systemEvent || chat?.lastMessageSystemEvent || null;
    const sysText = (evt?.type
      ? renderSystemMessage({ systemEvent: evt, text: messageText }, currentUserId)
      : '') || messageText || '';
    return {
      text: sysText,
      icon: null,
      prefix: '',
      isEdited: false,
      isDeleted: false,
      fullText: sysText,
      prefixText: '',
      body: sysText,
      suffixText: '',
      // Never translate it: the sentence is OUR copy wrapped around real names,
      // and a translator mangles the names.
      translatable: false,
    };
  }

  // For group chats, the lastMessage.text already contains the sender prefix (e.g. "John: Hello")
  // so we should not add another "You:" prefix. For private chats, add "You:" if the sender is current user.
  const lastMeta = rawLastMessage?.mediaMeta || rawLastMessage?.metadata || {};
  // A group's stored preview is "Name: <text>", and for media that <text> used
  // to be the upload's file name — so the row read
  // "@ravina: Screenshot_20260910-101828.jpg" while the 1-1 row for the same
  // message read "📷 Photo". Re-label the part AFTER the name through the same
  // rule, so both agree.
  const baseText = isGroupChat
    ? (relabelGroupPreview(messageText, messageType, lastMeta)
        || getMessageTypeDisplayText(messageType, '', lastMeta))
    : getMessageTypeDisplayText(messageType, messageText, lastMeta);
  const isOwn = Boolean(currentUserId && messageSender && String(currentUserId) === String(messageSender));
  const prefix = (!isGroupChat && isOwn) ? 'You: ' : '';
  const editedSuffix = isEdited ? ' (edited)' : '';
  // The type icon (📷 / 📹 / 🖼️ …) rides with the label in BOTH chat kinds; in a
  // group it sits after the sender's name ("@ravina: 📷 Photo"), which is why it
  // is applied where prefixText is assembled rather than here.
  const iconPart = icon ? `${icon} ` : '';

  // ── Split the sender's NAME off the body ──────────────────────────────────
  //
  // A group's lastMessage.text is stored as "John: Hello" (see the group
  // incoming-message reducer). The chat list translates this preview, and a
  // name must never go through a translator — it gets mangled, and the row
  // then shows a person who does not exist. So the name is separated here,
  // once, instead of every consumer re-deriving it.
  //
  // Split on the FIRST ": " only, and only for groups: a message that itself
  // contains a colon ("John: Note: buy milk") keeps everything after the name
  // intact. A group message with no prefix (a system notice) simply has no
  // match and is left whole.
  let namePrefix = '';
  let body = baseText;
  if (isGroupChat) {
    const match = /^([^:]{1,60}): ([\s\S]+)$/.exec(baseText);
    if (match) {
      namePrefix = `${match[1]}: `;
      body = match[2];
    }
  }

  // Group: "<name>: <icon> <label>". 1-1: "You: <icon> <label>".
  const prefixText = isGroupChat
    ? `${namePrefix}${iconPart}`
    : `${prefix}${iconPart}${namePrefix}`;

  return {
    text: baseText,
    icon,
    prefix,
    isEdited,
    isDeleted: false,
    isOwn,
    // Everything the chat list needs to swap a TRANSLATED body back in without
    // re-deriving any of this. `prefixText + body + suffixText` reproduces
    // fullText exactly.
    prefixText,
    body,
    suffixText: editedSuffix,
    // Only real text carries meaning worth translating. "Photo", "Voice call"
    // and friends are OUR labels, not the sender's words.
    translatable: messageType === 'text' && Boolean(body),
    fullText: `${prefixText}${body}${editedSuffix}`.trim(),
  };
};

const sortByActivity = (chatMap, ids) => {
  // Comparator lives in utils/chatOrder so the cache and the render fallback
  // sort exactly the same way — see that file for why the key is a max and why
  // the tie-break is mandatory on Hermes.
  return [...ids].sort((a, b) => {
    const cmp = compareChatsByActivity(chatMap[a] || {}, chatMap[b] || {});
    if (cmp !== 0) return cmp;
    return String(a).localeCompare(String(b));
  });
};

const buildOrderedSections = (chatMap) => {
  const allIds = Object.keys(chatMap || {});
  const pinned = [];
  const regular = [];
  const archived = [];

  allIds.forEach((chatId) => {
    const chat = chatMap[chatId] || {};
    if (chat?.isArchived) {
      archived.push(chatId);
      return;
    }

    if (chat?.isPinned) {
      pinned.push(chatId);
      return;
    }

    regular.push(chatId);
  });

  const pinnedChatIds = sortByActivity(chatMap, pinned);
  const regularChatIds = sortByActivity(chatMap, regular);
  const archivedChatIds = sortByActivity(chatMap, archived);

  return {
    pinnedChatIds,
    regularChatIds,
    archivedChatIds,
    sortedChatIds: [...pinnedChatIds, ...regularChatIds],
  };
};

const normalizeChatListUpdate = (payload = {}) => {
  const source = unwrapPayload(payload);
  const item = source?.item || {};
  const reason = (source?.reason || '').toString().toLowerCase();
  const type = (source?.type || REASON_TYPE_MAP[reason] || reason || 'unknown').toString().toLowerCase();
  const chatId = normalizeId(source?.chatId || item?.chatId || item?._id || source?.groupId || item?.groupId || null);

  if (!chatId) return null;

  // Who triggered a read/seen update. Read from the top-level payload, NOT from
  // `item` (whose senderId is the last-message author). Used to stop our own
  // "open the chat" reads from falsely turning our OUTGOING ticks blue.
  const readerId = normalizeId(
    source?.readerId || source?.readBy || source?.reader || source?.senderId || source?.userId || null
  );

  return {
    chatId,
    type,
    reason,
    item,
    readerId,
    timestamp: Number(source?.timestamp || item?.lastMessageAt || Date.now()),
  };
};

const normalizeMessageDeliveryStatus = (status) => {
  const value = String(status || '').toLowerCase();
  if (value === 'seen' || value === 'read') return 'read';
  if (value === 'delivered') return 'delivered';
  if (value === 'sent' || value === 'sending' || value === 'pending') return 'sent';
  return null;
};

const MESSAGE_STATUS_PRIORITY = {
  sent: 1,
  delivered: 2,
  read: 3,
};

const getMessageStatusPriority = (status) => {
  const normalized = normalizeMessageDeliveryStatus(status);
  return normalized ? (MESSAGE_STATUS_PRIORITY[normalized] || 0) : 0;
};

const pickHighestMessageStatus = (currentStatus, incomingStatus) => {
  const currentNormalized = normalizeMessageDeliveryStatus(currentStatus);
  const incomingNormalized = normalizeMessageDeliveryStatus(incomingStatus);
  if (!incomingNormalized) return currentNormalized;
  if (!currentNormalized) return incomingNormalized;
  return getMessageStatusPriority(incomingNormalized) >= getMessageStatusPriority(currentNormalized)
    ? incomingNormalized
    : currentNormalized;
};

// Per-message flags reset whenever a row's lastMessage becomes a DIFFERENT
// message (the reducers build it by spreading the previous lastMessage).
const FRESH_LAST_MESSAGE_FLAGS = Object.freeze({
  isDeleted: false,
  deletedFor: null,
  deletedBy: null,
  placeholderText: null,
  isEdited: false,
  editedAt: null,
  call: null,
});

const getMessageIdentifier = (message = {}) => {
  return normalizeId(
    message?.serverMessageId ||
    message?.messageId ||
    message?.id ||
    message?.tempId ||
    message?._id ||
    null
  );
};

// EVERY id a message can be known by (server uuid, mongo _id, optimistic temp id,
// client id). The chat list and the thread build a row's preview from different
// sources, so they hold different aliases of the same message — matching on one
// preferred alias made the same message look like two, which reset a delivered
// tick back to 'sent' and kept a read receipt from ever reaching the list.
const collectMessageIds = (message = {}) => {
  const out = new Set();
  [
    message?.serverMessageId, message?.messageId, message?.id,
    message?.tempId, message?._id, message?.clientMessageId,
  ].forEach((v) => {
    const n = normalizeId(v);
    if (n) out.add(String(n));
  });
  return out;
};
const sharesMessageId = (a, b) => {
  for (const id of a) if (b.has(id)) return true;
  return false;
};

const buildLastMessageFromItem = (existingChat, item, fallbackTimestamp) => {
  const baseLastMessage = existingChat?.lastMessage || {};
  const incomingText =
    item?.lastMessage?.text ||
    (typeof item?.lastMessage === 'string' ? item.lastMessage : null) ||
    item?.text ||
    '';

  const incomingMsgId = normalizeId(
    item?.lastMessage?.serverMessageId || item?.lastMessage?.messageId || item?.messageId || item?.lastMessage?.id || item?.id
  );
  const existingMsgId = getMessageIdentifier(baseLastMessage);

  // If the existing lastMessage was edited locally and the incoming update refers to the same message,
  // preserve the edited text (server may not have caught up yet)
  const incomingIds = collectMessageIds({
    ...(item?.lastMessage || {}),
    messageId: item?.lastMessage?.messageId || item?.messageId,
    id: item?.lastMessage?.id || item?.id,
  });
  const isSameMessage = Boolean(
    (incomingMsgId && existingMsgId && String(incomingMsgId) === String(existingMsgId))
    || sharesMessageId(incomingIds, collectMessageIds(baseLastMessage))
  );
  const keepLocalEdit = isSameMessage && baseLastMessage?.isEdited && !item?.lastMessage?.isEdited && !item?.isEdited;

  // If the existing lastMessage was deleted locally, preserve the deleted state unless
  // the incoming is a genuinely different (new) message or acknowledges the delete
  const existingIsDeleted = baseLastMessage?.isDeleted === true || baseLastMessage?.deletedFor === 'everyone';
  const incomingAcksDelete = item?.lastMessage?.isDeleted === true || item?.lastMessage?.deletedFor === 'everyone';
  const isNewDifferentMessage = incomingMsgId && existingMsgId && String(incomingMsgId) !== String(existingMsgId);
  const keepLocalDelete = existingIsDeleted && !incomingAcksDelete && !isNewDifferentMessage;

  const messageText = keepLocalDelete
    ? (baseLastMessage.placeholderText || baseLastMessage.text)
    : (keepLocalEdit ? baseLastMessage.text : (incomingText || baseLastMessage?.text || ''));

  // Same message? Preserve highest status. Different message? Reset to incoming status only.
  const incomingStatusRaw = item?.lastMessageStatus || item?.status || item?.lastMessage?.status || null;
  const status = isSameMessage
    ? pickHighestMessageStatus(baseLastMessage?.status, incomingStatusRaw)
    : (normalizeMessageDeliveryStatus(incomingStatusRaw) || 'sent');

  // Per-message flags must never leak from the PREVIOUS last message onto a
  // new one. `incoming.isDeleted || base.isDeleted` turned a fresh message
  // (isDeleted:false) into "This message was deleted" whenever the message
  // before it had been deleted for everyone. Only inherit when the update is
  // about the same message (or carries no id at all).
  const inherit = (isNewDifferentMessage && !isSameMessage) ? null : baseLastMessage;

  return {
    ...(inherit || {}),
    seq: item?.lastMessage?.seq ?? item?.lastMessageSeq ?? baseLastMessage?.seq ?? null,
    // Ids fall back to the stored row ONLY for the same message (`inherit`):
    // a new message keeping the old id made deletes of the old one hit it.
    serverMessageId: item?.lastMessage?.serverMessageId || item?.lastMessage?.messageId || item?.messageId || inherit?.serverMessageId || null,
    messageId: item?.lastMessage?.messageId || item?.messageId || inherit?.messageId || null,
    tempId: item?.lastMessage?.tempId || item?.tempId || inherit?.tempId || null,
    id: item?.lastMessage?.id || item?.lastMessage?.messageId || item?.messageId || item?.id || inherit?.id || null,
    text: messageText,
    isEdited: keepLocalEdit ? true : (item?.lastMessage?.isEdited || item?.isEdited || inherit?.isEdited || false),
    editedAt: keepLocalEdit ? baseLastMessage.editedAt : (item?.lastMessage?.editedAt || item?.editedAt || inherit?.editedAt || null),
    isDeleted: keepLocalDelete ? true : (item?.lastMessage?.isDeleted || inherit?.isDeleted || false),
    deletedFor: keepLocalDelete ? 'everyone' : (item?.lastMessage?.deletedFor || inherit?.deletedFor || null),
    placeholderText: keepLocalDelete ? baseLastMessage.placeholderText : (item?.lastMessage?.placeholderText || inherit?.placeholderText || null),
    type: item?.lastMessageType || item?.lastMessage?.type || item?.lastMessage?.messageType || baseLastMessage?.type || 'text',
    createdAt: item?.lastMessageAt || item?.lastMessage?.createdAt || fallbackTimestamp || baseLastMessage?.createdAt || Date.now(),
    senderId: item?.lastMessageSender || item?.lastMessage?.senderId || baseLastMessage?.senderId || null,
    status,
    // Carry call render details (media/outcome) so the chat-list preview stays
    // perspective/outcome-aware on the chat:list:update path too.
    call: item?.lastMessage?.call || item?.lastMessage?.callDetails || inherit?.call || null,
  };
};

const normalizeStatus = (status) => {
  const value = (status || '').toString().toLowerCase();
  if (value === 'online' || value === 'away' || value === 'busy') return value;
  return 'offline';
};

// Single definition, shared with ChatCache and the ChatList render fallback.
const getChatTimestampValue = getChatActivityValue;

const getChatTimestampIso = (chat = {}) => {
  return (
    chat?.timestamp ||
    chat?.lastMessageAt ||
    chat?.lastMessage?.createdAt ||
    chat?.updatedAt ||
    new Date().toISOString()
  );
};

const normalizeCachedEntry = (entry = {}) => {
  const chatId = normalizeId(entry?.chatId || entry?._id);
  if (!chatId) return null;

  return {
    ...entry,
    _id: normalizeId(entry?._id) || chatId,
    chatId,
    otherUser: entry?.otherUser || entry?.peerUser || {},
    peerUser: entry?.peerUser || entry?.otherUser || {},
    participants: Array.isArray(entry?.participants) ? entry.participants : [],
    lastMessage: entry?.lastMessage || {},
    unreadCount: Number(entry?.unreadCount || 0),
    isPinned: Boolean(entry?.isPinned),
    isMuted: Boolean(entry?.isMuted),
    isArchived: Boolean(entry?.isArchived),
    pinnedAt: entry?.pinnedAt || null,
    muteUntil: entry?.muteUntil || null,
    timestamp: getChatTimestampIso(entry),
    lastMessageAt: entry?.lastMessageAt || getChatTimestampIso(entry),
  };
};

const buildStorageChatList = (state) => {
  return Object.keys(state?.chatMap || {}).map((chatId) => {
    const chat = state.chatMap[chatId] || {};
    const isGroup = chat?.chatType === 'group' || chat?.isGroup;
    return {
      chatId,
      _id: chat?._id || chatId,
      chatType: chat?.chatType || (isGroup ? 'group' : 'private'),
      isGroup: Boolean(isGroup),
      participants: Array.isArray(chat?.participants) ? chat.participants : [],
      otherUser: chat?.otherUser || chat?.peerUser || {},
      peerUser: chat?.peerUser || chat?.otherUser || {},
      // Business-API sender flag (read-only chat) must survive a cold start.
      ...(!isGroup && typeof chat?.isBusinessSender === 'boolean' ? { isBusinessSender: chat.isBusinessSender } : {}),
      lastMessage: chat?.lastMessage || {},
      // Chat-list reaction line (utils/chatListReaction) — rides in raw_data,
      // so it survives a cold start without a schema change.
      lastReaction: chat?.lastReaction || null,
      unreadCount: Number(state?.unreadByChat?.[chatId] || chat?.unreadCount || 0),
      isPinned: Boolean(chat?.isPinned),
      isMuted: Boolean(chat?.isMuted),
      isArchived: Boolean(chat?.isArchived),
      timestamp: getChatTimestampIso(chat),
      lastMessageAt: chat?.lastMessageAt || getChatTimestampIso(chat),
      pinnedAt: chat?.pinnedAt || null,
      muteUntil: chat?.muteUntil || null,
      // Group-specific fields
      ...(isGroup ? {
        groupId: chat?.groupId || chat?.group?._id || null,
        chatName: chat?.chatName || chat?.group?.name || chat?.groupName || null,
        chatAvatar: chat?.chatAvatar || chat?.group?.avatar || chat?.groupAvatar || null,
        groupName: chat?.chatName || chat?.group?.name || chat?.groupName || null,
        groupAvatar: chat?.chatAvatar || chat?.group?.avatar || chat?.groupAvatar || null,
        group: chat?.group || null,
        members: Array.isArray(chat?.members) ? chat.members : [],
        memberCount: chat?.memberCount || chat?.members?.length || 0,
      } : {}),
    };
  });
};

// Locked chats (Step 30) are left out of the Chats-tab badge: their unread
// shows only on the "Locked chats" row, so the badge reveals nothing.
const recomputeTotalUnread = (unreadByChat) => {
  return Object.entries(unreadByChat || {}).reduce(
    (sum, [chatId, count]) => (isChatLocked(chatId) ? sum : sum + Number(count || 0)),
    0,
  );
};

const unwrapPayload = (payload = {}) => {
  return payload?.data || payload;
};

const normalizeMessagePayload = (payload = {}) => {
  const source = unwrapPayload(payload);
  const message = source?.message || source?.data || source;

  return {
    ...message,
    chatId: normalizeId(message?.chatId || message?.roomId || message?.chat || source?.chatId || source?.roomId || source?.chat),
    createdAt: message?.createdAt || message?.timestamp || source?.createdAt || new Date().toISOString(),
    senderId: normalizeId(message?.senderId || source?.senderId || source?.from || null),
    receiverId: normalizeId(message?.receiverId || source?.receiverId || source?.to || null),
    text: message?.text || message?.content || source?.text || source?.content || '',
    status: normalizeMessageDeliveryStatus(message?.status || source?.status || null),
    messageId: normalizeId(message?.messageId || message?._id || source?.messageId || source?._id || null),
    serverMessageId: normalizeId(message?.serverMessageId || message?.messageId || message?._id || source?.serverMessageId || source?.messageId || source?._id || null),
    tempId: normalizeId(message?.tempId || source?.tempId || null),
    id: normalizeId(message?.id || message?.messageId || message?._id || source?.id || source?.messageId || source?._id || null),
  };
};

const normalizePresencePayload = (payload = {}) => {
  const source = unwrapPayload(payload);
  const candidate = source?.presence || source?.userPresence || source?.presenceData || source?.user || source;
  const userId = normalizeId(source?.userId || candidate?.userId || candidate?.id || null);
  return { userId, presence: candidate };
};

const normalizeTypingPayload = (payload = {}) => {
  const source = unwrapPayload(payload);
  return {
    chatId: normalizeId(source?.chatId || source?.roomId || source?.chat || source?.groupId || null),
    userId: normalizeId(source?.senderId || source?.userId || source?.from || null),
    messageType: source?.messageType || null,
  };
};

const reducer = (state, action) => {
  switch (action.type) {
    // Step 30: the lock list changed — re-derive the lists (lockVersion is in
    // their memo deps) and the badge total.
    case 'CHAT_LOCKS_CHANGED':
      return {
        ...state,
        lockVersion: (state.lockVersion || 0) + 1,
        totalUnread: recomputeTotalUnread(state.unreadByChat),
      };
    case 'RESET_STATE': {
      return {
        ...initialState,
        currentUserId: action.payload?.currentUserId || null,
      };
    }

    case 'SET_CURRENT_USER': {
      return { ...state, currentUserId: action.payload || null };
    }

    case 'HYDRATE_CHATS': {
      const incoming = Array.isArray(action.payload) ? action.payload : [];
      const nextMap = { ...state.chatMap };
      const migratedUnreadPairs = [];

      incoming.forEach((rawChat) => {
        // Normalize flat API response into the shape the app expects
        const isGroupChat = rawChat?.chatType === 'group' || rawChat?.isGroup;
        const chat = { ...rawChat };

        // SOCKET chat:list rows (buildChatListItem) ship `lastMessage` as a
        // plain STRING and `lastMessageAt` as epoch MS — the chat:list:update
        // path already coerces this (see the string-coerce there), but this
        // HYDRATE path didn't. The string slipped into chatMap, the SQLite
        // persist read `lm.text` off a string (undefined) and wiped
        // last_message_text to NULL — "No messages yet" + broken timestamp on
        // EVERY app reload (the boot socket chat:list refresh runs each open).
        if (typeof chat.lastMessage === 'string') {
          const txt = chat.lastMessage;
          chat.lastMessage = (txt || chat.lastMessageAt)
            ? {
                text: txt,
                type: chat.lastMessageType || 'text',
                messageType: chat.lastMessageType || 'text',
                senderId: chat.lastMessageSender || null,
                // A socket row carries the group notice's structured event as a
                // FLAT field; fold it in so buildLastMessageDisplay finds it in
                // the same place as on a REST row.
                systemEvent: chat.lastMessageSystemEvent || null,
                createdAt: chat.lastMessageAt
                  ? new Date(Number(chat.lastMessageAt) || chat.lastMessageAt).toISOString()
                  : null,
              }
            : null;
        }
        if (typeof chat.lastMessageAt === 'number' && Number.isFinite(chat.lastMessageAt) && chat.lastMessageAt > 0) {
          // Keep the column/sort format consistent (ISO strings everywhere).
          chat.lastMessageAt = new Date(chat.lastMessageAt).toISOString();
        }

        // Build peerUser object from flat fields if not already present (new API format)
        if (!isGroupChat && !chat.peerUser && chat.peerUserId) {
          chat.peerUser = {
            _id: chat.peerUserId,
            fullName: chat.chatName || '',
            profileImage: chat.chatAvatar || null,
          };
        }
        // The REST row ships the peer's handle and privacy flag FLAT, beside
        // peerUserId. Every name resolver reads them off peerUser, so leaving
        // them behind made a hidden peer resolve to the saved phonebook name
        // (or their number) instead of their "@handle".
        if (!isGroupChat && chat.peerUser) {
          const peer = { ...chat.peerUser };
          if (peer.userName == null && chat.userName) peer.userName = chat.userName;
          if (peer.hideContact == null && chat.hideContact != null) peer.hideContact = Boolean(chat.hideContact);
          if (peer.mobileNumber == null && chat.mobileNumber != null) peer.mobileNumber = chat.mobileNumber;
          chat.peerUser = peer;
        }

        // Build group object from flat fields if not already present (new API format)
        if (isGroupChat && !chat.group && (chat.groupId || chat.chatId)) {
          chat.isGroup = true;
          chat.groupId = chat.groupId || chat.chatId;
          chat.group = {
            _id: chat.groupId || chat.chatId,
            name: chat.chatName || '',
            avatar: chat.chatAvatar || null,
          };
          chat.groupName = chat.chatName || '';
          chat.groupAvatar = chat.chatAvatar || null;
          chat.memberCount = chat.groupMembersCount || chat.memberCount || 0;
        }

        // Reaction line: object/null from the server wins, absent keeps prev
        // (the `...prev, ...chat` merge below). Normalized to one shape.
        if (Object.prototype.hasOwnProperty.call(chat, 'lastReaction')) {
          chat.lastReaction = normalizeLastReaction(chat.lastReaction) ?? null;
        }

        // Map archived field
        if (chat.archived !== undefined && chat.isArchived === undefined) {
          chat.isArchived = Boolean(chat.archived);
        }

        const normalizedChatId = normalizeId(chat?.chatId || chat?._id);
        const normalizedGroupId = normalizeId(chat?.groupId || chat?.group?._id);
        const peerUserId = getPeerUserId(chat);
        const aliasChatId = findChatIdByPeer(nextMap, peerUserId, normalizedChatId);
        const chatId = normalizedChatId || aliasChatId;
        if (!chatId) return;

        // Skip chats that were removed in this session (prevents re-adding deleted groups)
        if (state.removedChatIds[chatId] || (normalizedGroupId && state.removedChatIds[normalizedGroupId])) return;

        const aliasExisting = aliasChatId && aliasChatId !== chatId ? nextMap[aliasChatId] : null;
        const prev = {
          ...(aliasExisting || {}),
          ...(nextMap[chatId] || {}),
        };

        if (aliasChatId && aliasChatId !== chatId) {
          delete nextMap[aliasChatId];
          migratedUnreadPairs.push([aliasChatId, chatId]);
        }

        // HYDRATE_CHATS carries the SERVER chat list (REST or socket chat:list;
        // the SQLite cache comes in via HYDRATE_CHAT_CACHE) — its unreadCount
        // is authoritative. Preferring the in-memory number made a stale local
        // count stick forever: SQLite said 327, the server said 0, and the
        // badge ("99+") came back on every cold start. hydrateChats already
        // zeroes the open / just-read chats before dispatching. Only a row
        // with no count at all keeps the previous value.
        const prevUnread = state.unreadByChat[chatId];
        const serverUnread = chat?.unreadCount;
        const unreadCount = (serverUnread !== undefined && serverUnread !== null && Number.isFinite(Number(serverUnread)))
          ? Number(serverUnread)
          : (typeof prevUnread === 'number' ? prevUnread : 0);
        const normalizedPeerUser = isGroupChat
          ? null
          : {
              ...(prev?.peerUser || {}),
              ...(chat?.peerUser || {}),
              _id: normalizeId(chat?.peerUser?._id || chat?.peerUser?.userId || chat?.peerUser?.id || prev?.peerUser?._id || prev?.peerUser?.userId || prev?.peerUser?.id || peerUserId),
              // Non-destructive: a REST row that comes back with an empty/stale
              // name (brand-new peer not fully indexed yet) must not blank out a
              // name already resolved via realtime updates.
              fullName: String(chat?.peerUser?.fullName || '').trim()
                || String(prev?.peerUser?.fullName || '').trim()
                || '',
              // The server list is authoritative for the photo too: a peer who
              // REMOVED their DP comes back as profileImage null/"" — keeping
              // prev's URL showed the removed DP until reinstall. Only a row
              // that carries no profileImage at all keeps the previous one.
              profileImage: (chat?.peerUser && Object.prototype.hasOwnProperty.call(chat.peerUser, 'profileImage'))
                ? (chat.peerUser.profileImage || null)
                : (prev?.peerUser?.profileImage || null),
            };

        // Preserve locally edited lastMessage if server hasn't caught up
        const prevLastMsg = prev?.lastMessage;
        const incomingLastMsg = chat?.lastMessage;
        const prevMsgId = getMessageIdentifier(prevLastMsg || {});
        const incomingMsgId = normalizeId(
          incomingLastMsg?.serverMessageId || incomingLastMsg?.messageId || incomingLastMsg?.id ||
          chat?.lastMessage?.serverMessageId || chat?.lastMessage?.messageId
        );
        const sameMsg = prevMsgId && incomingMsgId && String(prevMsgId) === String(incomingMsgId);
        // Preserve local edit if server hasn't acknowledged the edit yet
        const preserveEdit = (prevLastMsg?.isEdited || prev?.lastMessageEdited) && !incomingLastMsg?.isEdited && !chat?.lastMessageEdited;

        // Preserve local lastMessage if it's newer than what the API returned
        // This prevents pull-to-refresh from reverting socket-updated messages
        const prevLastMsgTs = toTimestamp(prev?.lastMessageAt || prevLastMsg?.createdAt);
        const incomingLastMsgTs = toTimestamp(chat?.lastMessageAt || incomingLastMsg?.createdAt);
        const localIsNewer = prevLastMsgTs > 0 && incomingLastMsgTs > 0 && prevLastMsgTs > incomingLastMsgTs;
        const preserveLocal = preserveEdit || localIsNewer;

        // Preserve local isArchived/isPinned/isMuted if set optimistically but API hasn't caught up.
        // ONLY for a short window after this device toggled them: before, a
        // local `true` beat the server's `false` forever, so one stale `true`
        // (e.g. a list snapshot taken between an archive and an unpin) pinned
        // or muted the chat for good — the info screen showed it on after the
        // user had turned it off.
        const flagsFresh = (Date.now() - Number(prev?._flagsTouchedAt || 0)) < OPTIMISTIC_FLAGS_WINDOW_MS;
        const preserveArchived = flagsFresh && Boolean(prev?.isArchived) && !Boolean(chat?.isArchived);
        const preservePinned = flagsFresh && Boolean(prev?.isPinned) && !Boolean(chat?.isPinned);
        const preserveMuted = flagsFresh && Boolean(prev?.isMuted) && !Boolean(chat?.isMuted);
        // chat:list sends no `isPinned` for an unpinned chat — only
        // `pinnedAt: null`. A missing key must not keep an old local `true`.
        const hasKey = (k) => Object.prototype.hasOwnProperty.call(chat || {}, k);
        const serverPinned = hasKey('isPinned') ? Boolean(chat.isPinned)
          : (hasKey('pinnedAt') ? Boolean(chat.pinnedAt) : undefined);

        // Business sender flag is sticky: a row without it never clears it.
        const bizFlag = isGroupChat ? undefined : mergeBusinessFlag(chat, prev);
        nextMap[chatId] = {
          ...prev,
          ...chat,
          _id: normalizeId(chat?._id) || chatId,
          chatId,
          peerUser: (normalizedPeerUser && bizFlag !== undefined)
            ? { ...normalizedPeerUser, isBusinessSender: bizFlag }
            : normalizedPeerUser,
          ...(bizFlag !== undefined ? { isBusinessSender: bizFlag } : {}),
          chatName: String(chat?.chatName || '').trim() || prev?.chatName || null,
          // 1-1: a server row that ships chatAvatar ("" / null = no photo) is
          // authoritative, like peerUser.profileImage above — `|| prev` kept a
          // removed DP. Groups keep the fill-if-missing merge.
          chatAvatar: (!isGroupChat && Object.prototype.hasOwnProperty.call(chat || {}, 'chatAvatar'))
            ? (chat.chatAvatar || normalizedPeerUser?.profileImage || null)
            : (chat?.chatAvatar || prev?.chatAvatar || null),
          unreadCount,
          lastMessage: preserveLocal ? prevLastMsg : (incomingLastMsg || prevLastMsg),
          lastMessageEdited: preserveEdit ? true : (chat?.lastMessageEdited || prev?.lastMessageEdited || false),
          // Keep type/sender IN LOCKSTEP with whichever lastMessage won.
          // buildLastMessageDisplay reads `lastMessageType` with priority, so
          // the bare `...chat` spread mixing the server's (older) type with a
          // preserved local message — or a stale local type with a fresh server
          // message — rendered the wrong/blank recent-summary on the row.
          lastMessageType: preserveLocal
            ? (prev?.lastMessageType || prevLastMsg?.type || prevLastMsg?.messageType || 'text')
            : (chat?.lastMessageType || incomingLastMsg?.type || incomingLastMsg?.messageType
                || (incomingLastMsg ? 'text' : (prev?.lastMessageType || 'text'))),
          lastMessageSender: preserveLocal
            ? (prev?.lastMessageSender || prevLastMsg?.senderId || null)
            : (chat?.lastMessageSender || incomingLastMsg?.senderId || prev?.lastMessageSender || null),
          lastMessageAt: preserveLocal
            ? (prev?.lastMessageAt || prevLastMsg?.createdAt || chat?.lastMessageAt)
            : (chat?.lastMessageAt || prev?.lastMessageAt || chat?.lastMessage?.createdAt || prev?.lastMessage?.createdAt),
          ...(serverPinned !== undefined ? { isPinned: serverPinned } : {}),
          ...(preserveArchived ? { isArchived: true } : {}),
          ...(preservePinned ? { isPinned: true, pinnedAt: prev?.pinnedAt } : {}),
          ...(preserveMuted ? { isMuted: true, mutedUntil: prev?.mutedUntil } : {}),
        };
      });

      const sections = buildOrderedSections(nextMap);
      const unreadByChat = { ...state.unreadByChat };
      migratedUnreadPairs.forEach(([fromId, toId]) => {
        if (typeof unreadByChat[toId] !== 'number' && typeof unreadByChat[fromId] === 'number') {
          unreadByChat[toId] = unreadByChat[fromId];
        }
        delete unreadByChat[fromId];
      });

      // Chats present in this SERVER list take its count (computed per row
      // above). Only chats it doesn't mention keep their in-memory number.
      const serverListedIds = new Set(
        (Array.isArray(action.payload) ? action.payload : [])
          .filter((c) => c && c.unreadCount !== undefined && c.unreadCount !== null)
          .map((c) => normalizeId(c?.chatId || c?._id))
          .filter(Boolean),
      );
      Object.keys(nextMap).forEach((id) => {
        if (serverListedIds.has(id) || typeof unreadByChat[id] !== 'number') {
          unreadByChat[id] = Number(nextMap[id]?.unreadCount || 0);
        }
      });

      Object.keys(unreadByChat).forEach((id) => {
        if (!nextMap[id]) {
          delete unreadByChat[id];
        }
      });

      syncRowUnreadCounts(nextMap, unreadByChat);

      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        unreadByChat,
        totalUnread: recomputeTotalUnread(unreadByChat),
        hasHydratedCache: true,
        hasServerHydrate: true,
      };
    }

    case 'HYDRATE_CHAT_CACHE': {
      const incoming = Array.isArray(action.payload) ? action.payload : [];
      if (incoming.length === 0) {
        return {
          ...state,
          hasHydratedCache: true,
        };
      }

      const nextMap = { ...state.chatMap };
      const unreadByChat = { ...state.unreadByChat };

      incoming.forEach((rawChat) => {
        const chat = normalizeCachedEntry(rawChat);
        if (!chat) return;
        const existing = nextMap[chat.chatId] || {};

        // The SQLite read is slow at boot (it queues behind the boot writes)
        // and can land AFTER the server chat list. It then overwrote the fresh
        // server rows with the stale on-disk snapshot (unread 9, a Monday last
        // message), the debounced save wrote that back to SQLite, and the
        // phantom badge returned on every cold start. Once the server list is
        // in, the cache only fills rows the server didn't send.
        if (state.hasServerHydrate && nextMap[chat.chatId]) return;

        const cachePreserveEdit = (existing?.lastMessage?.isEdited || existing?.lastMessageEdited) && !chat?.lastMessage?.isEdited && !chat?.lastMessageEdited;

        nextMap[chat.chatId] = {
          ...chat,
          ...existing,
          ...chat,
          chatId: chat.chatId,
          _id: normalizeId(chat?._id) || chat.chatId,
          peerUser: {
            ...(existing?.peerUser || {}),
            ...(chat?.peerUser || {}),
          },
          otherUser: {
            ...(existing?.otherUser || {}),
            ...(chat?.otherUser || chat?.peerUser || {}),
          },
          ...(cachePreserveEdit ? { lastMessage: existing.lastMessage, lastMessageEdited: true } : {}),
          unreadCount: Number(chat?.unreadCount || 0),
          timestamp: chat?.timestamp || getChatTimestampIso(chat),
          lastMessageAt: chat?.lastMessageAt || chat?.timestamp || getChatTimestampIso(chat),
        };

        unreadByChat[chat.chatId] = Number(chat?.unreadCount || 0);
      });

      const sections = buildOrderedSections(nextMap);
      return {
        ...state,
        chatMap: nextMap,
        unreadByChat,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        totalUnread: recomputeTotalUnread(unreadByChat),
        hasHydratedCache: true,
      };
    }

    case 'APPLY_OPTIMISTIC_CHAT_ACTION': {
      const payload = action.payload || {};
      const chatId = normalizeId(payload.chatId);
      if (!chatId) return state;

      const existing = state.chatMap[chatId] || { _id: chatId, chatId };
      const unreadByChat = { ...state.unreadByChat };
      const nextMap = {
        ...state.chatMap,
        [chatId]: {
          ...existing,
          ...payload.patch,
          // When this device last toggled pin/archive/mute (HYDRATE_CHATS keeps
          // the local value against an older server row only shortly after).
          _flagsTouchedAt: Date.now(),
          chatId,
          _id: normalizeId(existing._id) || chatId,
          timestamp: payload.patch?.timestamp || existing?.timestamp || getChatTimestampIso(existing),
          lastMessageAt: payload.patch?.lastMessageAt || existing?.lastMessageAt || getChatTimestampIso(existing),
          unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
        },
      };

      const sections = buildOrderedSections(nextMap);

      return {
        ...state,
        chatMap: nextMap,
        unreadByChat,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
      };
    }

    case 'SET_ACTIVE_CHAT': {
      const chatId = action.payload || null;
      const unreadByChat = { ...state.unreadByChat };
      if (chatId && unreadByChat[chatId] > 0) {
        unreadByChat[chatId] = 0;
      }

      const chatMap = { ...state.chatMap };
      if (chatId && chatMap[chatId]) {
        chatMap[chatId] = {
          ...chatMap[chatId],
          unreadCount: 0,
        };
      }

      const sections = buildOrderedSections(chatMap);

      return {
        ...state,
        activeChatId: chatId,
        unreadByChat,
        chatMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        totalUnread: recomputeTotalUnread(unreadByChat),
      };
    }

    // A contact updated their own profile (name / photo / about). Patch every
    // 1-1 chat row whose peer matches so avatars + names refresh in realtime.
    // The display name only updates the server-side fallback — a locally-saved
    // contact name still wins via the contact directory's resolveName().
    case 'PATCH_PEER_PROFILE': {
      const {
        userId, profileImage, about, name, isVerified,
        userName, hideContact, mobileNumber,
      } = action.payload || {};
      const uid = normalizeId(userId);
      if (!uid) return state;

      let changed = false;
      const chatMap = { ...state.chatMap };
      for (const cid of Object.keys(chatMap)) {
        const chat = chatMap[cid];
        if (!chat || chat.isGroup || chat.chatType === 'group') continue;
        const peer = chat.peerUser || chat.otherUser || {};
        const peerId = normalizeId(peer?._id || peer?.userId || peer?.id || chat.peerUserId);
        if (!peerId || peerId !== uid) continue;

        const nextPeer = { ...peer };
        if (profileImage !== undefined) nextPeer.profileImage = profileImage;
        if (about !== undefined) nextPeer.about = about;
        if (name) nextPeer.fullName = name;
        if (isVerified !== undefined) nextPeer.isVerified = !!isVerified;
        // Contact privacy: the resolver needs BOTH the handle and the flag, and
        // the cached number must be cleared when it is withheld — a stale
        // mobileNumber left in the row would keep rendering after the peer hid
        // it, and it would still be sitting in SQLite for anyone to read.
        if (userName !== undefined) nextPeer.userName = userName;
        if (hideContact !== undefined) nextPeer.hideContact = !!hideContact;
        if (mobileNumber !== undefined) {
          nextPeer.mobileNumber = mobileNumber;
          if (!mobileNumber) nextPeer.mobile = null;
        }

        chatMap[cid] = {
          ...chat,
          peerUser: nextPeer,
          otherUser: nextPeer,
          ...(mobileNumber !== undefined ? { mobileNumber } : {}),
          ...(profileImage !== undefined ? { chatAvatar: profileImage } : {}),
          // ChatCard reads `item.isVerified || item.peerUser.isVerified` — a stale
          // top-level true would keep the badge visible after an admin removes it.
          ...(isVerified !== undefined ? { isVerified: !!isVerified } : {}),
        };
        changed = true;
      }
      return changed ? { ...state, chatMap } : state;
    }

    // Merge realtime metadata updates (group name/avatar/description/settings,
    // mute, pin) into existing chat rows. Without this case the dispatches were
    // silently dropped by `default`, so group profile changes never reached the
    // chat list in realtime. Aliases (name/groupName, avatar/avatarUrl/
    // profileImage) are normalized to the chatName/chatAvatar/group fields the
    // UI actually reads.
    case 'UPDATE_CHATS_BATCH': {
      const updates = Array.isArray(action.payload) ? action.payload : [action.payload];
      if (updates.length === 0) return state;

      let changed = false;
      let needsResort = false;
      const chatMap = { ...state.chatMap };

      for (const upd of updates) {
        if (!upd) continue;
        const cid = normalizeId(upd.chatId || upd.groupId || upd._id);
        const existing = cid ? chatMap[cid] : null;
        if (!cid || !existing) continue; // only patch known chats

        const nameVal = upd.chatName ?? upd.groupName ?? upd.name;
        const avatarVal = upd.chatAvatar ?? upd.groupAvatar ?? upd.avatar ?? upd.avatarUrl ?? upd.profileImage;
        const descVal = upd.description;

        const next = { ...existing };
        if (nameVal !== undefined && nameVal !== null) {
          next.chatName = nameVal; next.groupName = nameVal;
        }
        if (avatarVal !== undefined && avatarVal !== null) {
          next.chatAvatar = avatarVal; next.groupAvatar = avatarVal;
        }
        if (nameVal != null || avatarVal != null || descVal !== undefined) {
          next.group = {
            ...(existing.group || {}),
            ...(existing.group?._id || cid ? { _id: existing.group?._id || cid } : {}),
            ...(nameVal != null ? { name: nameVal } : {}),
            ...(avatarVal != null ? { avatar: avatarVal } : {}),
            ...(descVal !== undefined ? { description: descVal } : {}),
          };
        }
        // Pass-through scalar metadata (settings, mute, pin, etc.)
        ['isMuted', 'mutedTill', 'mutedUntil', 'isPinned', 'pinnedAt', 'isArchived', 'settings', 'memberCount'].forEach((k) => {
          if (upd[k] !== undefined) next[k] = upd[k];
        });
        if (upd.isPinned !== undefined || upd.isArchived !== undefined) needsResort = true;

        chatMap[cid] = next;
        changed = true;
      }

      if (!changed) return state;
      if (needsResort) {
        const sections = buildOrderedSections(chatMap);
        return {
          ...state,
          chatMap,
          sortedChatIds: sections.sortedChatIds,
          pinnedChatIds: sections.pinnedChatIds,
          regularChatIds: sections.regularChatIds,
          archivedChatIds: sections.archivedChatIds,
        };
      }
      return { ...state, chatMap };
    }

    case 'INCOMING_MESSAGE': {
      const message = action.payload || {};
      // Block cancelled/failed messages from updating chat list
      if (message.status === 'cancelled' || message.status === 'failed') return state;
      // Block scheduled/processing ONLY if scheduleTime is still in the future
      if (message.status === 'scheduled' || message.status === 'processing') {
        const st = message.scheduleTime || message.schedule_time;
        const stMs = st ? new Date(st).getTime() : 0;
        const isDeliveryNow = message.isScheduled === false || !st || !Number.isFinite(stMs) || stMs <= Date.now() + 5000;
        if (!isDeliveryNow) return state;
      }
      // Block isScheduled on receiver side only if scheduleTime is still in the future
      const isSelf = message.senderId && state.currentUserId && String(message.senderId) === String(state.currentUserId);
      if (!isSelf && message.isScheduled) {
        const st = message.scheduleTime || message.schedule_time;
        const stMs = st ? new Date(st).getTime() : 0;
        if (Number.isFinite(stMs) && stMs > Date.now() + 5000) return state;
      }
      const chatId = normalizeId(message.chatId || message.roomId || message.chat);
      if (!chatId) return state;

      const senderId = normalizeId(message.senderId);
      const receiverId = normalizeId(message.receiverId);
      const peerUserId = senderId && state.currentUserId && senderId === String(state.currentUserId)
        ? receiverId
        : senderId;

      const aliasChatId = findChatIdByPeer(state.chatMap, peerUserId, chatId);

      const existing = state.chatMap[chatId] || (aliasChatId ? state.chatMap[aliasChatId] : null) || {
        _id: chatId,
        chatId,
      };

      const lastMessageAt = message.createdAt || new Date().toISOString();

      // Protect deleted lastMessage from being overwritten by stale server echo
      const existingLastMsg = existing.lastMessage || {};
      const existingIsDeleted = existingLastMsg?.isDeleted === true || existingLastMsg?.deletedFor === 'everyone';
      const incomingMsgId = normalizeId(message.messageId || message.id || message.serverMessageId);
      const existingMsgId = normalizeId(existingLastMsg?.serverMessageId || existingLastMsg?.messageId || existingLastMsg?.id);
      const isNewDifferentMsg = incomingMsgId && existingMsgId && String(incomingMsgId) !== String(existingMsgId);
      const preserveDelete = existingIsDeleted && !isNewDifferentMsg;

      const incomingType = message.type || message.messageType || existingLastMsg?.type || 'text';

      // Same message? Preserve highest status. Different message? Use the incoming status only —
      // a fresh message must not inherit the previous message's 'delivered'/'read' state.
      const isSameLastMessage = incomingMsgId && existingMsgId && String(incomingMsgId) === String(existingMsgId);

      // Backfill guard. Catch-up, seq-hole fills and edit replays push OLDER
      // messages through this reducer. Without this check every one of them
      // bumped the unread badge (+1 each, so read chats re-badged on every app
      // open) and dragged the row's last message/time back to the old message
      // (rows jumped down, or — with no createdAt — to the top). A message older
      // than the row's current last message is history: the thread/SQLite keep
      // it, the list row does not move. seq decides when both have it; else the
      // timestamp with a 5s allowance for client/server clock skew.
      if (!isSameLastMessage && existingMsgId) {
        const exSeq = Number(existingLastMsg?.seq);
        const inSeq = Number(message.seq ?? message.chatSeq);
        let isOlder = false;
        if (exSeq > 0 && inSeq > 0) {
          isOlder = inSeq < exSeq;
        } else {
          const exTs = toTimestamp(existingLastMsg?.createdAt || existing?.lastMessageAt);
          const inTs = message.createdAt ? toTimestamp(message.createdAt) : 0;
          isOlder = exTs > 0 && inTs > 0 && inTs + 5000 < exTs;
        }
        if (isOlder) return state;
      }
      const resolvedStatus = isSameLastMessage
        ? pickHighestMessageStatus(existingLastMsg?.status, message.status)
        : (normalizeMessageDeliveryStatus(message.status) || 'sent');

      const lastMessage = preserveDelete
        ? {
            ...existingLastMsg,
            status: resolvedStatus,
          }
        : {
            ...existingLastMsg,
            // A NEW message must not inherit the previous one's delete/edit
            // flags — the spread above made a fresh message render as
            // "This message was deleted" after the peer deleted the one before.
            ...(isSameLastMessage ? {} : FRESH_LAST_MESSAGE_FLAGS),
            id: message.id || message.messageId || existingLastMsg?.id || null,
            messageId: message.messageId || message.id || existingLastMsg?.messageId || null,
            serverMessageId: message.serverMessageId || message.messageId || message.id || existingLastMsg?.serverMessageId || null,
            tempId: message.tempId || existingLastMsg?.tempId || null,
            text: message.text || message.content || existingLastMsg?.text || '',
            type: incomingType,
            createdAt: lastMessageAt,
            senderId: message.senderId,
            status: resolvedStatus,
            seq: (Number(message.seq ?? message.chatSeq) > 0) ? Number(message.seq ?? message.chatSeq) : (isSameLastMessage ? (existingLastMsg?.seq ?? null) : null),
            // Carry call render details so the chat-list preview can show a
            // perspective/outcome-aware line (e.g. "Missed video call").
            ...(incomingType === 'call'
              ? { call: message.callDetails || message.payload || existingLastMsg?.call || null }
              : {}),
          };

      const isIncoming = Boolean(
        senderId &&
        (state.currentUserId || null) &&
        String(senderId) !== String(state.currentUserId)
      );

      // A call entry only badges the chat when it was actually missed
      // (unanswered/cancelled) — answered/declined calls don't mark it unread.
      const incomingCallOutcome = message.callDetails?.outcome || message.payload?.outcome || null;
      const isNonBadgingCall = incomingType === 'call' && !['missed', 'cancelled'].includes(incomingCallOutcome);

      const unreadByChat = { ...state.unreadByChat };
      // Count each message once. When the server's chat:list:update for this
      // message lands FIRST it already set the authoritative unread (and made
      // this message the row's lastMessage) — bumping again here double-counts.
      if (isIncoming && state.activeChatId !== chatId && !isNonBadgingCall && !isSameLastMessage) {
        unreadByChat[chatId] = Number(unreadByChat[chatId] || existing.unreadCount || 0) + 1;
      }

      // Seed peer identity on a brand-new private row so it can alias-dedup with
      // a later chat:list:update / HYDRATE and isn't stranded as "Unknown User".
      // Opportunistically take any name/avatar the realtime payload carried; the
      // follow-up chat:list:update (now resolved server-side) fills the rest.
      const existingPeerUser = existing?.peerUser || null;
      // sender* fields describe the PEER only when the peer is the sender —
      // for own echoes from another device they'd be the current user's
      // identity, which must never be seeded onto the peer row.
      const senderIsPeer = senderId && peerUserId && String(senderId) === String(peerUserId);
      const seededPeerUser = (!chatId.startsWith('grp_') && peerUserId)
        ? {
            ...(existingPeerUser || {}),
            _id: normalizeId(existingPeerUser?._id || peerUserId),
            fullName: existingPeerUser?.fullName
              || message.peerName
              || (senderIsPeer ? message.senderName : '')
              || '',
            profileImage: existingPeerUser?.profileImage
              || message.peerAvatar
              || (senderIsPeer ? (message.senderProfileImage || message.senderAvatar) : null)
              || null,
            mobileNumber: existingPeerUser?.mobileNumber
              || (senderIsPeer ? (message.senderMobile || null) : null)
              || null,
          }
        : existingPeerUser;

      const nextMap = {
        ...state.chatMap,
        [chatId]: {
          ...existing,
          chatId,
          _id: normalizeId(existing._id) || chatId,
          ...(seededPeerUser ? { peerUser: seededPeerUser } : {}),
          lastMessage,
          lastMessageAt,
          // Keep the sort key (`timestamp`) in lockstep with the new activity so
          // the row reorders on `message:new` alone — without depending on a
          // follow-up chat:list:update. (The group path already does this.)
          timestamp: preserveDelete ? (existing.timestamp || existing.lastMessageAt || lastMessageAt) : lastMessageAt,
          lastMessageType: preserveDelete ? (existing.lastMessageType || existingLastMsg?.type || 'text') : incomingType,
          lastMessageSender: preserveDelete ? existing.lastMessageSender : (message.senderId || existing.lastMessageSender || null),
          unreadCount: Number(unreadByChat[chatId] ?? existing.unreadCount ?? 0),
        },
      };

      if (aliasChatId && aliasChatId !== chatId) {
        delete nextMap[aliasChatId];
        delete unreadByChat[aliasChatId];
      }

      const sections = buildOrderedSections(nextMap);

      if (REALTIME_DEBUG) {
        const prevIdx = state.sortedChatIds.indexOf(chatId);
        const nextIdx = sections.sortedChatIds.indexOf(chatId);
        rtlog('INCOMING_MESSAGE', {
          chatId,
          sortKey: getChatTimestampValue(nextMap[chatId]),
          lastMessageAt,
          posBefore: prevIdx,
          posAfter: nextIdx,
          reordered: prevIdx !== nextIdx,
          unread: Number(unreadByChat[chatId] || 0),
        });
      }

      syncRowUnreadCounts(nextMap, unreadByChat);

      // If this chat was previously removed (user "deleted chat for me"), a fresh
      // incoming message is the explicit "the chat is back" signal — clear the
      // tombstone so the next chat:list:update / HYDRATE_CHATS can fully hydrate
      // it (peer name, avatar, etc.) instead of skipping it.
      const nextRemovedChatIds = { ...state.removedChatIds };
      if (nextRemovedChatIds[chatId]) delete nextRemovedChatIds[chatId];
      if (aliasChatId && nextRemovedChatIds[aliasChatId]) delete nextRemovedChatIds[aliasChatId];

      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        unreadByChat,
        removedChatIds: nextRemovedChatIds,
        highlightByChat: {
          ...state.highlightByChat,
          ...(existing?.isMuted ? {} : { [chatId]: Date.now() }),
        },
        totalUnread: recomputeTotalUnread(unreadByChat),
      };
    }

    case 'OUTGOING_MESSAGE': {
      const message = action.payload || {};
      const rawChatId = normalizeId(message.chatId);
      const rawGroupId = normalizeId(message.groupId);
      const isGroupMsg = Boolean(rawGroupId || message.chatType === 'group');

      // Resolve chatId: for groups, the chatMap key may differ from chatId
      const chatId = rawChatId && state.chatMap[rawChatId]
        ? rawChatId
        : (rawGroupId && state.chatMap[rawGroupId])
          ? rawGroupId
          : (isGroupMsg ? findChatIdByGroupId(state.chatMap, rawGroupId || rawChatId) : null)
            || rawChatId;

      if (!chatId) return state;

      const existing = state.chatMap[chatId] || { _id: chatId, chatId };
      const lastMessageAt = message.createdAt || new Date().toISOString();

      // For group chats, format text as "You: <text>" to match the preview format
      const outgoingText = isGroupMsg
        ? `You: ${message.text || ''}`
        : (message.text || existing?.lastMessage?.text || '');

      // A new outgoing message must NOT inherit the previous last-message's status.
      // Only preserve highest when we're updating the same message id (status progression).
      const outgoingMsgId = normalizeId(message.messageId || message.id || message.serverMessageId || message.tempId);
      const existingLastMsgId = getMessageIdentifier(existing?.lastMessage);
      const isSameOutgoing = outgoingMsgId && existingLastMsgId && String(outgoingMsgId) === String(existingLastMsgId);
      const outgoingStatus = isSameOutgoing
        ? pickHighestMessageStatus(existing?.lastMessage?.status, message.status || 'sent')
        : (normalizeMessageDeliveryStatus(message.status) || 'sent');

      const lastMessage = {
        ...(existing.lastMessage || {}),
        ...(isSameOutgoing ? {} : FRESH_LAST_MESSAGE_FLAGS),
        id: message.id || message.messageId || existing?.lastMessage?.id || null,
        messageId: message.messageId || message.id || existing?.lastMessage?.messageId || null,
        serverMessageId: message.serverMessageId || message.messageId || message.id || existing?.lastMessage?.serverMessageId || null,
        tempId: message.tempId || existing?.lastMessage?.tempId || null,
        text: outgoingText,
        createdAt: lastMessageAt,
        senderId: message.senderId,
        status: outgoingStatus,
      };

      const nextMap = {
        ...state.chatMap,
        [chatId]: {
          ...existing,
          chatId,
          _id: normalizeId(existing._id) || chatId,
          peerUser: message?.peerUser ? { ...(existing?.peerUser || {}), ...message.peerUser } : existing?.peerUser,
          lastMessage,
          lastMessageAt,
          lastMessageSender: message.senderId || existing?.lastMessageSender || null,
          // CRITICAL: buildLastMessageDisplay reads `chat.lastMessageType` with
          // PRIORITY over lastMessage.type. Leaving the previous message's type
          // here made the list keep rendering the SECOND-LAST message's preview
          // ("📞 Voice call" / "📷 Photo") after sending a new text — the
          // "chat list shows old message after send" bug.
          lastMessageType: message.messageType || message.type || 'text',
          // Same for the edited flag — a fresh outgoing message must not
          // inherit " (edited)" from the previous last message.
          lastMessageEdited: false,
          // Keep the sort key in lockstep with the new activity (mirrors the
          // INCOMING_MESSAGE path) so the row reorders on the send itself.
          timestamp: lastMessageAt,
        },
      };

      const sections = buildOrderedSections(nextMap);
      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
      };
    }

    case 'LOCAL_LAST_MESSAGE_OVERRIDE': {
      const payload = action.payload || {};
      const rawChatId = normalizeId(payload.chatId);
      if (!rawChatId) return state;

      // Find the chat entry — key might differ from the chatId we have
      let chatId = rawChatId;
      if (!state.chatMap[chatId]) {
        // Extract user IDs from u_xxx_yyy format for reverse match
        const parts = String(rawChatId).startsWith('u_') ? String(rawChatId).split('_').slice(1) : [];
        const reversedChatId = parts.length === 2 ? `u_${parts[1]}_${parts[0]}` : null;

        const found = Object.keys(state.chatMap).find(key => {
          const entry = state.chatMap[key];
          return String(entry?.chatId) === String(rawChatId) ||
                 String(entry?._id) === String(rawChatId) ||
                 String(key) === String(rawChatId) ||
                 (reversedChatId && (String(key) === reversedChatId || String(entry?.chatId) === reversedChatId));
        });
        if (found) chatId = found;
      }

      const existing = state.chatMap[chatId] || { _id: chatId, chatId };
      const incomingLastMsg = payload.lastMessage || existing.lastMessage || { text: 'No messages yet', type: 'text' };

      // The row renders its tick from the FLAT `lastMessageStatus` before it ever
      // looks at lastMessage.status, and this override used to replace only the
      // latter — so the thread (double tick) kept telling the list (stuck on the
      // old flat 'sent'). Carry the status onto both, and never lower it when the
      // override describes the SAME message the row already shows.
      const exLm = existing.lastMessage || null;
      const exStatus = normalizeMessageDeliveryStatus(existing.lastMessageStatus || exLm?.status);
      const inStatus = normalizeMessageDeliveryStatus(incomingLastMsg?.status);
      const tsOf = (m) => {
        const v = m?.createdAt;
        const n = typeof v === 'number' ? v : Date.parse(v);
        return Number.isFinite(n) ? n : 0;
      };
      const inIds = collectMessageIds(incomingLastMsg);
      const exIds = collectMessageIds(exLm || {});
      const sameLastMessage = !payload.lastMessage
        || (inIds.size && exIds.size
          ? sharesMessageId(inIds, exIds)
          : (tsOf(incomingLastMsg) > 0 && Math.abs(tsOf(incomingLastMsg) - tsOf(exLm)) < 2000));
      const resolvedStatus = sameLastMessage
        ? (pickHighestMessageStatus(exStatus, inStatus) || inStatus || exStatus || null)
        : (inStatus || null);
      const lastMsg = resolvedStatus && incomingLastMsg && typeof incomingLastMsg === 'object'
        ? { ...incomingLastMsg, status: resolvedStatus }
        : incomingLastMsg;
      // Broadcast-channel branding: when the live payload carries it (fan-out
      // emits name/avatar/verified), persist it so a FIRST broadcast row created
      // off this event renders the channel — not an "Unknown" placeholder —
      // without waiting for the next chat-list refetch.
      const isBroadcast = payload.chatType === 'broadcast' || payload.isBroadcast || existing.chatType === 'broadcast' || existing.isBroadcast;
      const nextMap = {
        ...state.chatMap,
        [chatId]: {
          ...existing,
          chatId,
          _id: normalizeId(existing._id) || chatId,
          ...(payload.chatType ? { chatType: payload.chatType } : {}),
          ...(isBroadcast ? {
            chatType: 'broadcast',
            isBroadcast: true,
            readOnly: true,
            chatName: payload.chatName || existing.chatName || null,
            chatAvatar: payload.chatAvatar ?? existing.chatAvatar ?? null,
            isVerified: payload.isVerified ?? existing.isVerified ?? false,
            broadcastChannelId: payload.broadcastChannelId || existing.broadcastChannelId || null,
          } : {}),
          lastMessage: lastMsg,
          lastMessageStatus: resolvedStatus ?? existing.lastMessageStatus ?? null,
          lastMessageType: payload.lastMessageType || lastMsg?.type || existing.lastMessageType || 'text',
          lastMessageSender: payload.lastMessageSender ?? lastMsg?.senderId ?? existing.lastMessageSender ?? null,
          lastMessageAt: payload.lastMessageAt || lastMsg?.createdAt || existing.lastMessageAt || null,
          lastMessageEdited: typeof payload.lastMessageEdited === 'boolean'
            ? payload.lastMessageEdited
            : (lastMsg?.isEdited ? true : (existing.lastMessageEdited || false)),
        },
      };

      const sections = buildOrderedSections(nextMap);
      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
      };
    }

    case 'MARK_READ': {
      const chatId = normalizeId(action.payload);
      if (!chatId) return state;

      const unreadByChat = { ...state.unreadByChat, [chatId]: 0 };
      const chatMap = { ...state.chatMap };
      if (chatMap[chatId]) {
        chatMap[chatId] = { ...chatMap[chatId], unreadCount: 0 };
      }

      const sections = buildOrderedSections(chatMap);

      return {
        ...state,
        unreadByChat,
        chatMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        totalUnread: recomputeTotalUnread(unreadByChat),
      };
    }

    case 'REMOVE_CANCELLED_SCHEDULED': {
      // When a scheduled message is cancelled, remove it from chat list if it was the last message
      const cancelledMsgId = normalizeId(action.payload?.messageId);
      if (!cancelledMsgId) return state;
      const chatMap = { ...state.chatMap };
      let changed = false;
      for (const cid of Object.keys(chatMap)) {
        const chat = chatMap[cid];
        const lm = chat?.lastMessage;
        const lmId = normalizeId(lm?.messageId || lm?.serverMessageId || lm?.id || lm?.tempId);
        if (lmId === cancelledMsgId) {
          // Clear last message so cancelled message doesn't show in chat list
          chatMap[cid] = { ...chat, lastMessage: { ...lm, text: '', status: null }, lastMessageStatus: null };
          changed = true;
        }
      }
      if (!changed) return state;
      const sections = buildOrderedSections(chatMap);
      return { ...state, chatMap, sortedChatIds: sections.sortedChatIds, pinnedChatIds: sections.pinnedChatIds, regularChatIds: sections.regularChatIds, archivedChatIds: sections.archivedChatIds };
    }

    case 'UPDATE_LAST_MESSAGE_STATUS': {
      const { chatId: rawChatId, status, messageId: rawMessageId, messageIds: rawMessageIds, upToSeq: rawUpToSeq } = action.payload || {};
      const chatId = normalizeId(rawChatId);
      const messageId = normalizeId(rawMessageId);
      const normalizedIncomingStatus = normalizeMessageDeliveryStatus(status);
      if (!chatId || !normalizedIncomingStatus || !state.chatMap[chatId]) return state;

      const chatMap = { ...state.chatMap };
      const existing = chatMap[chatId];

      const existingLastMessage = existing?.lastMessage || null;
      // The receipt may name ONE message or a batch (a read-all arrives as
      // {messageId: <oldest>, messageIds: [...]}). It applies when ANY id it
      // names is ANY alias of the row's last message — not only when one
      // preferred alias equals the first id of the batch.
      const namedIds = new Set();
      if (messageId) namedIds.add(String(messageId));
      if (Array.isArray(rawMessageIds)) {
        rawMessageIds.forEach((m) => { const n = normalizeId(m); if (n) namedIds.add(String(n)); });
      }
      const lastIds = collectMessageIds(existingLastMessage || {});
      if (namedIds.size && lastIds.size && !sharesMessageId(namedIds, lastIds)) {
        return state;
      }
      // A READ/SEEN tick needs proof it covers THIS last message: either the
      // receipt names it (above), or it carries the reader's synced seq and the
      // last message is at/below it. A bare chat-wide "read all" (no ids, no seq)
      // used to blue whatever the last message was — including one sent after, or
      // never received by, the reader.
      if (!namedIds.size && getMessageStatusPriority(normalizedIncomingStatus) >= getMessageStatusPriority('seen')) {
        const upTo = Number(rawUpToSeq);
        const lastSeq = Number(existingLastMessage?.seq ?? existing?.lastMessageSeq);
        if (!(Number.isFinite(upTo) && upTo > 0 && Number.isFinite(lastSeq) && lastSeq > 0 && lastSeq <= upTo)) {
          return state;
        }
      }

      const currentStatus = normalizeMessageDeliveryStatus(existing?.lastMessageStatus || existingLastMessage?.status);
      const nextStatus = pickHighestMessageStatus(currentStatus, normalizedIncomingStatus);
      if (!nextStatus || nextStatus === currentStatus) {
        rtlog('UPDATE_LAST_MESSAGE_STATUS noop', { chatId, currentStatus, incoming: normalizedIncomingStatus });
        return state;
      }
      rtlog('UPDATE_LAST_MESSAGE_STATUS', { chatId, from: currentStatus, to: nextStatus });

      if (existingLastMessage) {
        chatMap[chatId] = {
          ...existing,
          lastMessageStatus: nextStatus,
          lastMessage: { ...existingLastMessage, status: nextStatus },
        };
      } else {
        chatMap[chatId] = { ...existing, lastMessageStatus: nextStatus };
      }
      return { ...state, chatMap };
    }

    case 'UPDATE_LAST_MESSAGE_DELETED': {
      const { chatId: rawDelChatId, messageId: rawDelMsgId, placeholderText } = action.payload || {};
      const delChatId = normalizeId(rawDelChatId);
      const delMsgId = normalizeId(rawDelMsgId);
      if (!delChatId || !state.chatMap[delChatId]) return state;

      const chatMap = { ...state.chatMap };
      const existing = chatMap[delChatId];
      const lastMsg = existing?.lastMessage;
      const lastMsgId = getMessageIdentifier(lastMsg);

      // Only update if the deleted message is the last message in the chat list.
      // Alias-aware: the row may hold the temp/client id of the same message.
      const isLast = lastMsg && delMsgId && (
        lastMsgId === delMsgId || collectMessageIds(lastMsg).has(delMsgId)
      );
      if (isLast) {
        chatMap[delChatId] = {
          ...existing,
          lastMessage: {
            ...lastMsg,
            text: placeholderText || 'This message was deleted',
            placeholderText: placeholderText || 'This message was deleted',
            isDeleted: true,
            deletedFor: 'everyone',
          },
        };
        return { ...state, chatMap };
      }
      return state;
    }

    case 'SET_CHAT_LAST_REACTION': {
      // `chat:list:reaction`. ONLY the reaction line changes — never unread,
      // order (lastMessageAt/updatedAt) or the last message itself.
      const { chatId: rawId, groupId: rawGroupId, lastReaction, timestamp } = action.payload || {};
      const cid = normalizeId(rawId);
      const gid = normalizeId(rawGroupId);
      const key = (cid && state.chatMap[cid])
        ? cid
        : (gid && state.chatMap[gid]) ? gid : findChatIdByGroupId(state.chatMap, gid || cid);
      if (!key || !state.chatMap[key]) return state;
      const existing = state.chatMap[key];
      const next = normalizeLastReaction(lastReaction, timestamp) ?? null;
      // An out-of-order older event must not replace a newer line.
      if (next && existing.lastReaction?.at && next.at < existing.lastReaction.at) return state;
      if (!next && !existing.lastReaction) return state;
      return {
        ...state,
        chatMap: { ...state.chatMap, [key]: { ...existing, lastReaction: next } },
      };
    }

    case 'CLEAR_CHAT_HIGHLIGHT': {
      const chatId = action.payload;
      if (!chatId || !state.highlightByChat[chatId]) return state;
      const nextHighlight = { ...state.highlightByChat };
      delete nextHighlight[chatId];
      return {
        ...state,
        highlightByChat: nextHighlight,
      };
    }

    case 'APPLY_CHAT_LIST_UPDATES': {
      const updates = Array.isArray(action.payload) ? action.payload : [];
      if (updates.length === 0) return state;

      const nextMap = { ...state.chatMap };
      const unreadByChat = { ...state.unreadByChat };
      const typingStates = { ...state.typingStates };
      const presenceByUser = { ...state.presenceByUser };
      const highlightByChat = { ...state.highlightByChat };

      updates.forEach((rawUpdate) => {
        const update = normalizeChatListUpdate(rawUpdate);
        if (!update) return;

        const { chatId: rawUpdateChatId, type, item, timestamp, readerId, reason } = update;
        const itemPeerUserId = getPeerUserId(item);
        const aliasChatId = findChatIdByPeer(nextMap, itemPeerUserId, rawUpdateChatId);
        // For group chats, resolve the chatId if it doesn't directly match a key in chatMap
        const itemGroupId = normalizeId(item?.groupId || item?.group?._id);
        const chatId = nextMap[rawUpdateChatId]
          ? rawUpdateChatId
          : (aliasChatId || (itemGroupId ? findChatIdByGroupId(nextMap, itemGroupId) : null) || rawUpdateChatId);
        let existing = nextMap[chatId] || { _id: chatId, chatId };

        if (aliasChatId && aliasChatId !== chatId && nextMap[aliasChatId]) {
          existing = { ...nextMap[aliasChatId], ...existing };
          delete nextMap[aliasChatId];
          if (typeof unreadByChat[chatId] !== 'number' && typeof unreadByChat[aliasChatId] === 'number') {
            unreadByChat[chatId] = unreadByChat[aliasChatId];
          }
          delete unreadByChat[aliasChatId];
          delete typingStates[aliasChatId];
          delete highlightByChat[aliasChatId];
        }

        const mergedPeerUser = {
          ...(existing?.peerUser || {}),
          ...(item?.peerUser || {}),
          _id: normalizeId(item?.peerUser?._id || item?.peerUser?.userId || item?.peerUser?.id || existing?.peerUser?._id || existing?.peerUser?.userId || existing?.peerUser?.id || itemPeerUserId),
          // Name/avatar merges are non-destructive: an update that ships an
          // empty/missing fullName (degraded buildChatListItem, half-hydrated
          // fanout) must never blank out a name we already resolved.
          fullName: String(item?.peerUser?.fullName || '').trim()
            || String(existing?.peerUser?.fullName || '').trim()
            || '',
          profileImage: item?.peerUser?.profileImage || existing?.peerUser?.profileImage || null,
        };

        // Check if existing lastMessage was edited locally and server hasn't caught up
        const existingLastMsg = existing?.lastMessage;
        const incomingLastMsg = item?.lastMessage;
        const existingWasEdited = existingLastMsg?.isEdited === true || existing?.lastMessageEdited === true;
        const incomingAcksEdit = incomingLastMsg?.isEdited === true || item?.isEdited === true;
        const shouldPreserveEdit = existingWasEdited && !incomingAcksEdit && type !== 'message_edited';

        // Check if existing lastMessage was deleted locally and server hasn't caught up
        const existingWasDeleted = existingLastMsg?.isDeleted === true || existingLastMsg?.deletedFor === 'everyone';
        const incomingAcksDelete = incomingLastMsg?.isDeleted === true || incomingLastMsg?.deletedFor === 'everyone';
        const shouldPreserveDelete = existingWasDeleted && !incomingAcksDelete && type !== 'message_deleted';

        // Backend's buildChatListItem emits `lastMessage` as a plain STRING (the
        // preview text), but the local chatMap stores it as an OBJECT
        // {text, status, senderId, messageId, ...}. If we let a string override
        // the object, the chat row loses senderId (→ ticks vanish) and `.text`
        // (→ "No messages yet"). Coerce to an object that preserves the existing
        // structure and only updates the text.
        const incomingLm = item?.lastMessage;
        const existingLm = existing?.lastMessage;
        if (typeof incomingLm === 'string') {
          item.lastMessage = {
            ...(existingLm && typeof existingLm === 'object' ? existingLm : {}),
            text: incomingLm,
            // Backend ships these as siblings on the item, not inside lastMessage
            senderId: item?.lastMessageSender || existingLm?.senderId || null,
            messageType: item?.lastMessageType || existingLm?.messageType || 'text',
          };
        } else if (incomingLm && typeof incomingLm === 'object') {
          // Object form: still merge with existing so missing fields don't drop.
          // But never carry the PREVIOUS message's ids onto a different one:
          // the server ships only `messageId`, so the old serverMessageId/id
          // survived the spread and (read first everywhere) made the row point
          // at the old message — deleting that old message then painted the
          // NEW one "You deleted this message", and SQLite stored the old id.
          const exObj = existingLm && typeof existingLm === 'object' ? existingLm : {};
          const inIdSet = collectMessageIds(incomingLm);
          const differentMsg = inIdSet.size > 0 && !sharesMessageId(inIdSet, collectMessageIds(exObj));
          // Different message: nothing of the old one carries over (ids,
          // delete/edit flags, placeholder, status). Missing text still falls
          // back inside buildLastMessageFromItem.
          const base = differentMsg ? {} : exObj;
          item.lastMessage = {
            ...base,
            ...incomingLm,
          };
        }

        // Never let a STALE server summary replace a NEWER local lastMessage.
        // The server emits ~4 chat:list:update per message and its summary can
        // lag its own write — one of those carried the PREVIOUS message with
        // the NEW unread count, so the row showed "1 unread" under the old
        // preview until the chat was opened (verified on device). Compare by
        // seq when both have it (authoritative), else by timestamp; the unread
        // count is still taken from the server.
        const lmSeq = (lm) => Number(lm?.seq);
        const lmTs = (lm, fallback) => {
          const v = lm?.createdAt || lm?.timestamp || fallback;
          const n = typeof v === 'number' ? v : Date.parse(v || '');
          return Number.isFinite(n) ? n : 0;
        };
        const existingLmObj = existingLastMsg && typeof existingLastMsg === 'object' ? existingLastMsg : null;
        const incomingLmObj = item?.lastMessage && typeof item.lastMessage === 'object' ? item.lastMessage : null;
        let keepNewerLocal = false;
        if (existingLmObj && incomingLmObj) {
          const exId = normalizeId(existingLmObj.serverMessageId || existingLmObj.messageId || existingLmObj.id);
          const inId = normalizeId(incomingLmObj.serverMessageId || incomingLmObj.messageId || incomingLmObj._id || incomingLmObj.id);
          if (!(exId && inId && String(exId) === String(inId))) {
            if (lmSeq(existingLmObj) > 0 && lmSeq(incomingLmObj) > 0) {
              keepNewerLocal = lmSeq(existingLmObj) > lmSeq(incomingLmObj);
            } else {
              const exTs = lmTs(existingLmObj, existing?.lastMessageAt);
              const inTs = lmTs(incomingLmObj, item?.lastMessageAt || item?.updatedAt);
              keepNewerLocal = exTs > 0 && inTs > 0 && exTs > inTs;
            }
          }
        }

        // Reaction line: same rule as HYDRATE_CHATS (object/null wins, absent
        // keeps the current one).
        if (item && Object.prototype.hasOwnProperty.call(item, 'lastReaction')) {
          item.lastReaction = normalizeLastReaction(item.lastReaction, timestamp) ?? null;
        }

        const mergedBase = {
          ...existing,
          ...item,
          ...(keepNewerLocal ? {
            lastMessage: existingLastMsg,
            lastMessageAt: existing?.lastMessageAt,
            timestamp: existing?.timestamp || existing?.lastMessageAt,
            lastMessageType: existing?.lastMessageType,
          } : {}),
          _id: normalizeId(item?._id) || normalizeId(existing?._id) || chatId,
          chatId,
          // A lean `chat:list:update` has no peer identity — never let it clear
          // the business-sender flag.
          ...(() => {
            const biz = mergeBusinessFlag(item, existing);
            return biz === undefined
              ? { peerUser: mergedPeerUser }
              : { peerUser: { ...mergedPeerUser, isBusinessSender: biz }, isBusinessSender: biz };
          })(),
          // Same non-destructive rule for the flat aliases the row can render from.
          chatName: String(item?.chatName || '').trim() || existing?.chatName || null,
          chatAvatar: item?.chatAvatar || existing?.chatAvatar || null,
          // Preserve edited lastMessage over server's old data
          ...(shouldPreserveEdit ? {
            lastMessage: existingLastMsg,
            lastMessageEdited: true,
          } : {}),
          // Preserve deleted lastMessage over server's stale data
          ...(shouldPreserveDelete ? {
            lastMessage: existingLastMsg,
          } : {}),
        };

        if (typeof item?.unreadCount === 'number') {
          unreadByChat[chatId] = Number(item.unreadCount);
        }

        switch (type) {
          case 'new_message': {
            // Block pending scheduled/processing/cancelled/failed messages from updating chat list
            const lm = item?.lastMessage;
            const itemStatus = lm?.status || item?.status;
            if (itemStatus === 'scheduled' || itemStatus === 'processing' || itemStatus === 'cancelled' || itemStatus === 'failed') {
              break; // Skip — not a real delivered message
            }
            // Also block if scheduleTime is in the future (safety net)
            const schedTime = lm?.scheduleTime || item?.scheduleTime;
            if (schedTime && new Date(schedTime).getTime() > Date.now() + 5000) {
              break;
            }
            // A stale server summary must not replace a newer local preview (see keepNewerLocal).
            const lastMessage = keepNewerLocal ? existingLastMsg : buildLastMessageFromItem(existing, item, timestamp);
            const isActiveChat = state.activeChatId && String(state.activeChatId) === String(chatId);
            // Use the higher of local count and server count as base, then increment by 1
            const localUnread = Number(unreadByChat[chatId] || existing?.unreadCount || 0);
            const serverUnread = typeof item?.unreadCount === 'number' ? Number(item.unreadCount) : 0;
            const baseUnread = Math.max(localUnread, serverUnread);
            // Answered/declined call entries don't badge the chat (only missed do).
            const nmCallOutcome = lastMessage?.call?.outcome || lastMessage?.call?.callDetails?.outcome || null;
            const nmNonBadgingCall = lastMessage?.type === 'call' && !['missed', 'cancelled'].includes(nmCallOutcome);
            // The server's unreadCount is AUTHORITATIVE and already includes this
            // message (the backend builds chat:list:update after persisting it).
            // Adding +1 on top double-counted every message: the realtime
            // message:new had already bumped the local count to 1, then this
            // update took max(1, 1) + 1 = 2 for a single message (verified on
            // device once the backend stopped sending message:received). Only
            // when the server sends no number do we fall back to local + 1.
            // Group updates carry NO unreadCount, and group:message:new has
            // already counted the message — so a local +1 here showed 2 for one
            // group message (verified on device). Skip it when the local row
            // already holds this message, or a newer one.
            const hasServerUnread = typeof item?.unreadCount === 'number';
            const nmInId = normalizeId(incomingLmObj?.serverMessageId || incomingLmObj?.messageId
              || incomingLmObj?._id || item?.lastMessageId);
            const nmExId = normalizeId(existingLmObj?.serverMessageId || existingLmObj?.messageId || existingLmObj?.id);
            const nmAlreadyCounted = keepNewerLocal || Boolean(nmInId && nmExId && String(nmInId) === String(nmExId));
            unreadByChat[chatId] = isActiveChat
              ? 0
              : (hasServerUnread
                ? serverUnread
                : ((nmNonBadgingCall || nmAlreadyCounted) ? baseUnread : baseUnread + 1));

            const nextLastMessageAt = isActiveChat
              ? (existing?.lastMessageAt || item?.lastMessageAt || lastMessage?.createdAt || timestamp)
              : (item?.lastMessageAt || lastMessage?.createdAt || timestamp);

            nextMap[chatId] = {
              ...mergedBase,
              isArchived: Boolean(mergedBase?.isArchived),
              lastMessage,
              lastMessageAt: nextLastMessageAt,
              timestamp: nextLastMessageAt,
              // For a brand-new message, use the incoming status directly — don't carry the
              // previous lastMessageStatus (e.g. 'read') forward onto a fresh send.
              lastMessageStatus: normalizeMessageDeliveryStatus(lastMessage?.status) || 'sent',
              unreadCount: unreadByChat[chatId],
            };

            if (!Boolean(mergedBase?.isMuted)) {
              highlightByChat[chatId] = Date.now();
            }
            break;
          }

          case 'message_read': {
            // A 'message.read' chat:list:update is fanned out to ALL chat
            // participants (sender so the tick goes blue, reader so their own
            // unread clears). Previously this case always zeroed unreadCount —
            // which incorrectly wiped the OTHER participant's badge whenever
            // the local user wasn't the reader.
            //
            // The backend's per-user `item.unreadCount` is authoritative when
            // present. If it's missing (e.g. group status emits use a minimal
            // patch), keep the existing unread count — never blindly zero.
            // Only a CONFIRMED peer read may turn our outgoing tick blue. The
            // backend fans this 'message.read' update to the reader too, and that
            // self-ack frequently arrives WITHOUT a readerId — so treat both
            // "no readerId" and "readerId === us" the same: keep the existing
            // tick (just clear unread below). This stops a blue/seen double-tick
            // from showing before the peer has actually opened the message.
            const isPeerRead = readerId && state.currentUserId
              && String(readerId) !== String(state.currentUserId);
            const existingStatus = normalizeMessageDeliveryStatus(existing?.lastMessage?.status)
              || normalizeMessageDeliveryStatus(existing?.lastMessageStatus)
              || null;
            // GROUP aggregate patches (reason 'group.message.*') carry the
            // server-computed all-recipients status in item.lastMessage.status
            // and NO readerId — the readerId gate above (built for 1:1
            // self-read acks) silently dropped them, so a group row's tick
            // never turned blue in the list. Trust the aggregate when it
            // targets the row's current last message (the backend only bumps
            // the summary on a messageId match, mirrored here).
            const aggStatusRaw = item?.lastMessage?.status || item?.lastMessageStatus || null;
            const aggMsgId = normalizeId(item?.lastMessage?.messageId || item?.messageId);
            const existingLmId = getMessageIdentifier(existing?.lastMessage || {});
            const isGroupAggregate = String(reason || '').startsWith('group.')
              && aggStatusRaw
              && (!aggMsgId || !existingLmId || String(aggMsgId) === String(existingLmId));
            const nextStatus = isPeerRead
              ? (pickHighestMessageStatus(existing?.lastMessage?.status, 'read') || 'read')
              : (isGroupAggregate
                ? (pickHighestMessageStatus(existing?.lastMessage?.status, aggStatusRaw) || existingStatus)
                : existingStatus);
            const lastMessage = {
              ...(existing?.lastMessage || {}),
              status: nextStatus,
            };

            const backendUnread = typeof item?.unreadCount === 'number'
              ? Number(item.unreadCount)
              : null;
            const preservedUnread = Number(unreadByChat[chatId] ?? existing?.unreadCount ?? 0);
            const resolvedUnread = backendUnread !== null ? backendUnread : preservedUnread;
            unreadByChat[chatId] = resolvedUnread;

            nextMap[chatId] = {
              ...mergedBase,
              lastMessage,
              lastMessageStatus: nextStatus,
              unreadCount: resolvedUnread,
            };

            // Only drop the new-message highlight if our unread actually went to 0
            // (i.e. we're the reader). Otherwise keep it for the other side.
            if (resolvedUnread === 0) {
              delete highlightByChat[chatId];
            }
            break;
          }

          case 'message_delivered': {
            const nextStatus = pickHighestMessageStatus(existing?.lastMessage?.status, 'delivered') || 'delivered';
            const lastMessage = {
              ...(existing?.lastMessage || {}),
              status: nextStatus,
            };

            nextMap[chatId] = {
              ...mergedBase,
              lastMessage,
              lastMessageStatus: nextStatus,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'message_edited': {
            const editedText = item?.lastMessage?.text
              || (typeof item?.lastMessage === 'string' ? item.lastMessage : null)
              || item?.text
              || existing?.lastMessage?.text
              || '';
            const lastMessage = {
              ...(existing?.lastMessage || {}),
              text: editedText,
              type: item?.lastMessageType || existing?.lastMessage?.type || 'text',
              senderId: item?.lastMessageSender || item?.lastMessage?.senderId || existing?.lastMessage?.senderId || existing?.lastMessageSender || null,
              createdAt: item?.lastMessageAt || existing?.lastMessage?.createdAt || existing?.lastMessageAt || timestamp,
              isEdited: true,
              editedAt: item?.editedAt || item?.lastMessage?.editedAt || timestamp,
            };

            nextMap[chatId] = {
              ...mergedBase,
              lastMessage,
              lastMessageType: lastMessage.type,
              lastMessageSender: lastMessage.senderId,
              lastMessageAt: item?.lastMessageAt || existing?.lastMessageAt || timestamp,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
              lastMessageEdited: true,
            };
            break;
          }

          case 'message_deleted': {
            // The server re-sends the chat's CURRENT last message here. When it
            // isn't deleted, the delete hit another message: a "delete for me"
            // (message:hidden) of the last message → the previous one is now
            // last, or a delete of an older message → the preview is unchanged.
            // Painting "Message deleted" then was wrong in both cases.
            const srvLm = item?.lastMessage && typeof item.lastMessage === 'object' ? item.lastMessage : null;
            if (srvLm && srvLm.isDeleted === false && srvLm.deletedFor !== 'everyone'
              && (srvLm.messageId || srvLm.serverMessageId || srvLm.id)) {
              const lastMessage = buildLastMessageFromItem(existing, item, timestamp);
              nextMap[chatId] = {
                ...mergedBase,
                lastMessage,
                lastMessageStatus: lastMessage.status || null,
                lastMessageType: lastMessage.type,
                lastMessageSender: lastMessage.senderId,
                lastMessageAt: item?.lastMessageAt || existing?.lastMessageAt || timestamp,
                unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
                lastMessageEdited: Boolean(lastMessage.isEdited),
              };
              break;
            }
            // The last message itself was deleted for everyone. Use the SAME
            // placeholder SQLite stores (markMessageDeleted /
            // markChatLastMessageDeleted), so the row reads the same before and
            // after a restart: "You deleted this message" for the deleter,
            // "This message was deleted" for everyone else. A placeholder the
            // group/1:1 delete event already wrote for this message is kept.
            const exLm = existing?.lastMessage || {};
            const delSenderId = normalizeId(item?.lastMessageSender || srvLm?.senderId || exLm?.senderId || existing?.lastMessageSender);
            const me = normalizeId(state.currentUserId);
            const sameAsExisting = srvLm
              ? sharesMessageId(collectMessageIds(srvLm), collectMessageIds(exLm))
              : true;
            const keptPlaceholder = sameAsExisting && exLm?.isDeleted && exLm?.placeholderText
              ? exLm.placeholderText
              : null;
            const placeholder = keptPlaceholder
              || (me && delSenderId && delSenderId === me ? 'You deleted this message' : 'This message was deleted');
            const lastMessage = {
              ...(sameAsExisting ? exLm : {}),
              ...(srvLm?.messageId ? { messageId: srvLm.messageId, serverMessageId: srvLm.messageId } : {}),
              text: placeholder,
              placeholderText: placeholder,
              type: 'text',
              senderId: delSenderId || null,
              createdAt: item?.lastMessageAt || exLm?.createdAt || existing?.lastMessageAt || timestamp,
              status: sameAsExisting ? (exLm?.status || null) : null,
              isDeleted: true,
              deletedFor: 'everyone',
            };

            nextMap[chatId] = {
              ...mergedBase,
              lastMessage,
              lastMessageType: 'text',
              lastMessageSender: lastMessage.senderId,
              lastMessageAt: item?.lastMessageAt || existing?.lastMessageAt || timestamp,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_created': {
            // A stale server summary must not replace a newer local preview (see keepNewerLocal).
            const lastMessage = keepNewerLocal ? existingLastMsg : buildLastMessageFromItem(existing, item, timestamp);
            nextMap[chatId] = {
              ...mergedBase,
              chatType: mergedBase?.chatType || 'private',
              unreadCount: Number(unreadByChat[chatId] || 0),
              lastMessage: {
                ...lastMessage,
                text: lastMessage?.text || 'Start conversation',
              },
              lastMessageAt: item?.lastMessageAt || timestamp,
            };
            break;
          }

          case 'chat_archived': {
            nextMap[chatId] = {
              ...mergedBase,
              isArchived: true,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_unarchived': {
            nextMap[chatId] = {
              ...mergedBase,
              isArchived: false,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_pinned': {
            nextMap[chatId] = {
              ...mergedBase,
              isPinned: true,
              pinnedAt: item?.pinnedAt || timestamp,
              timestamp: item?.lastMessageAt || existing?.lastMessageAt || existing?.timestamp || timestamp,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_unpinned': {
            nextMap[chatId] = {
              ...mergedBase,
              isPinned: false,
              pinnedAt: null,
              timestamp: item?.lastMessageAt || existing?.lastMessageAt || existing?.timestamp || timestamp,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_muted': {
            nextMap[chatId] = {
              ...mergedBase,
              isMuted: true,
              muteUntil: item?.muteUntil || existing?.muteUntil || null,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_unmuted': {
            nextMap[chatId] = {
              ...mergedBase,
              isMuted: false,
              muteUntil: null,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'chat_cleared': {
            unreadByChat[chatId] = 0;
            nextMap[chatId] = {
              ...mergedBase,
              lastMessage: {
                text: item?.lastMessage?.text || 'No messages yet',
                type: 'text',
                senderId: null,
                status: null,
                createdAt: null,
                isDeleted: false,
              },
              lastMessageAt: null,
              lastMessageType: 'text',
              lastMessageSender: null,
              unreadCount: 0,
            };
            delete highlightByChat[chatId];
            break;
          }

          case 'typing_start': {
            typingStates[chatId] = {
              isTyping: true,
              userId: item?.senderId || item?.userId || existing?.peerUser?._id || typingStates[chatId]?.userId || null,
              messageType: item?.messageType || null,
              typingText: item?.typingText || 'Typing...',
              startedAt: Date.now(),
            };
            nextMap[chatId] = {
              ...mergedBase,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'typing_stop': {
            delete typingStates[chatId];
            nextMap[chatId] = {
              ...mergedBase,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'presence_update': {
            const peerUserId =
              item?.participantId ||
              item?.userId ||
              existing?.peerUser?._id ||
              mergedBase?.peerUser?._id ||
              null;

            if (peerUserId) {
              presenceByUser[peerUserId] = {
                ...(presenceByUser[peerUserId] || {}),
                status: normalizeStatus(item?.participantPresence || item?.status || item?.presenceStatus),
                lastSeen: item?.participantLastSeen || item?.lastSeen || null,
                lastSeenDisplay: formatLastSeen(item?.participantLastSeen || item?.lastSeen || null),
                updatedAt: Date.now(),
              };
            }

            nextMap[chatId] = {
              ...mergedBase,
              participantPresence: item?.participantPresence || mergedBase?.participantPresence || existing?.participantPresence || 'offline',
              participantLastSeen: item?.participantLastSeen || mergedBase?.participantLastSeen || existing?.participantLastSeen || null,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          case 'peer_read_watermark': {
            // T-A-02: the peer's read/delivered WATERMARK can cover our last
            // message without any per-message event (offline recovery, bulk
            // read). Lift the list tick forward-only; the row keeps the new
            // watermark seqs (merged from `item`) either way.
            if (!existing) break;
            const wmLast = existing?.lastMessage || null;
            const wmMine = Boolean(wmLast && state.currentUserId
              && String(wmLast.senderId || existing?.lastMessageSender || '') === String(state.currentUserId));
            const wmNext = watermarkTickDecision({
              currentStatus: normalizeMessageDeliveryStatus(existing?.lastMessageStatus || wmLast?.status) || 'sent',
              lastSeq: wmLast?.seq ?? existing?.lastMessageSeq,
              lastIsMine: wmMine,
              readUpToSeq: item?.peerReadUpToSeq,
              deliveredUpToSeq: item?.peerDeliveredUpToSeq,
            });
            const wmStatus = wmNext ? normalizeMessageDeliveryStatus(wmNext) : null;
            nextMap[chatId] = {
              ...mergedBase,
              ...(wmStatus && wmLast ? { lastMessageStatus: wmStatus, lastMessage: { ...wmLast, status: wmStatus } } : {}),
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }

          default: {
            nextMap[chatId] = {
              ...mergedBase,
              unreadCount: Number(unreadByChat[chatId] || existing?.unreadCount || 0),
            };
            break;
          }
        }
      });

      Object.keys(nextMap).forEach((id) => {
        if (typeof unreadByChat[id] !== 'number') {
          unreadByChat[id] = Number(nextMap[id]?.unreadCount || 0);
        }
      });
      syncRowUnreadCounts(nextMap, unreadByChat);

      const sections = buildOrderedSections(nextMap);

      return {
        ...state,
        chatMap: nextMap,
        unreadByChat,
        typingStates,
        presenceByUser,
        highlightByChat,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        totalUnread: recomputeTotalUnread(unreadByChat),
      };
    }

    case 'PRESENCE_UPDATE': {
      const { userId, presence } = action.payload || {};
      if (!userId) return state;

      // A status-only update (no lastSeen in payload) must not wipe a
      // previously known lastSeen — keep the stored one so the header can
      // still show "last seen …" while offline.
      const prevLastSeen = state.presenceByUser[userId]?.lastSeen || null;
      const nextPresence = {
        status: normalizeStatus(
          presence?.status ||
          presence?.presenceStatus ||
          presence?.effectiveStatus ||
          presence?.manualStatus
        ),
        lastSeen: presence?.lastSeen || presence?.last_seen || prevLastSeen,
        customStatus: presence?.customStatus || presence?.manualCustomStatus || null,
        updatedAt: presence?.updatedAt || presence?.lastUpdated || Date.now(),
      };

      return {
        ...state,
        presenceByUser: {
          ...state.presenceByUser,
          [userId]: {
            ...(state.presenceByUser[userId] || {}),
            ...nextPresence,
          },
        },
      };
    }

    case 'TYPING_START': {
      const { chatId, userId, messageType } = action.payload || {};
      if (!chatId || !userId) return state;
      // Skip own typing
      if (state.currentUserId && String(userId) === String(state.currentUserId)) return state;

      // Look up sender name from group members for group typing display
      const chatEntry = state.chatMap[chatId];
      let typingUserName = null;
      if (chatEntry?.chatType === 'group' || chatEntry?.isGroup) {
        const members = Array.isArray(chatEntry?.members) ? chatEntry.members : (Array.isArray(chatEntry?.participants) ? chatEntry.participants : []);
        const member = members.find((m) => {
          const mId = normalizeId(m?.userId || m?._id || m?.id);
          return mId && String(mId) === String(userId);
        });
        typingUserName = member?.fullName || member?.username || member?.name || null;
      }

      return {
        ...state,
        typingStates: {
          ...state.typingStates,
          [chatId]: {
            isTyping: true,
            userId,
            userName: typingUserName,
            messageType: messageType || null,
            startedAt: Date.now(),
          },
        },
      };
    }

    case 'TYPING_STOP': {
      const chatId = action.payload?.chatId;
      if (!chatId || !state.typingStates[chatId]) return state;
      const next = { ...state.typingStates };
      delete next[chatId];
      return {
        ...state,
        typingStates: next,
      };
    }

    // ─── GROUP: Incoming group message — update chat list preview ───
    case 'INCOMING_GROUP_MESSAGE': {
      const { chatId: rawChatId, groupId: rawGroupId, senderId, senderName, text, messageType, createdAt, messageId, groupName, groupAvatar, groupDescription, systemEvent } = action.payload || {};
      const normalizedChatId = normalizeId(rawChatId);
      const normalizedGroupId = normalizeId(rawGroupId);

      // Ignore messages for groups the current user has left or been removed from.
      // Without this, an incoming message re-creates the chat entry (REMOVE_CHAT only
      // blocks re-hydration, not live messages) and the group reappears in the list —
      // letting an ex-member keep "receiving" and re-open the chat.
      if ((normalizedGroupId && state.inactiveGroupIds[normalizedGroupId])
        || (normalizedChatId && state.inactiveGroupIds[normalizedChatId])) {
        return state;
      }

      // Resolve the actual key in chatMap: try chatId, then groupId, then search by groupId
      const resolvedId = (normalizedChatId && state.chatMap[normalizedChatId])
        ? normalizedChatId
        : (normalizedGroupId && state.chatMap[normalizedGroupId])
          ? normalizedGroupId
          : findChatIdByGroupId(state.chatMap, normalizedGroupId || normalizedChatId)
            || normalizedChatId
            || normalizedGroupId;

      if (!resolvedId) return state;

      const nextMap = { ...state.chatMap };
      const existing = nextMap[resolvedId] || {};
      const lastMessageAt = createdAt || new Date().toISOString();

      // Protect deleted lastMessage from being overwritten by stale echo
      const existingGrpLastMsg = existing.lastMessage || {};
      const existingGrpDeleted = existingGrpLastMsg?.isDeleted === true || existingGrpLastMsg?.deletedFor === 'everyone';
      const incomingGrpMsgId = normalizeId(messageId);
      const existingGrpMsgId = normalizeId(existingGrpLastMsg?.serverMessageId || existingGrpLastMsg?.messageId || existingGrpLastMsg?.id);
      const isNewDiffGrpMsg = incomingGrpMsgId && existingGrpMsgId && String(incomingGrpMsgId) !== String(existingGrpMsgId);
      const preserveGrpDelete = existingGrpDeleted && !isNewDiffGrpMsg;

      // Backfill guard (same rule as INCOMING_MESSAGE): an OLDER group message
      // replayed by catch-up must not bump unread or pull the row back in time.
      if (isNewDiffGrpMsg && createdAt) {
        const exTs = toTimestamp(existingGrpLastMsg?.createdAt || existing?.lastMessageAt);
        const inTs = toTimestamp(createdAt);
        if (exTs > 0 && inTs > 0 && inTs + 5000 < exTs) return state;
      }

      // Restore group metadata when the chat was deleted locally (existing is
      // empty) so it reappears with its real name/image — never "Unknown Group".
      // Prefer existing values; fall back to the metadata carried by the message.
      const restoredName = existing.chatName || existing.groupName || existing.group?.name || groupName || null;
      const restoredAvatar = existing.chatAvatar || existing.groupAvatar || existing.group?.avatar || groupAvatar || null;
      const restoredGroup = existing.group
        || (normalizedGroupId || normalizedChatId
          ? { _id: normalizedGroupId || normalizedChatId, name: restoredName, avatar: restoredAvatar, description: existing.group?.description || groupDescription || null }
          : null);

      nextMap[resolvedId] = {
        ...existing,
        chatId: resolvedId,
        _id: existing._id || resolvedId,
        chatType: existing.chatType || 'group',
        isGroup: existing.isGroup !== undefined ? existing.isGroup : true,
        chatName: restoredName,
        chatAvatar: restoredAvatar,
        groupName: restoredName,
        groupAvatar: restoredAvatar,
        group: restoredGroup,
        lastMessage: preserveGrpDelete
          ? existingGrpLastMsg
          : {
          ...(existing.lastMessage || {}),
          // A NEW group message must not keep the previous one's id/tempId or
          // its delete/edit flags (same rule as INCOMING_MESSAGE): the stale
          // `id` made a later delete of the OLD message mark this one deleted.
          ...((incomingGrpMsgId && String(incomingGrpMsgId) !== String(existingGrpMsgId || '')) ? { ...FRESH_LAST_MESSAGE_FLAGS, id: messageId, tempId: null, _id: undefined, clientMessageId: undefined } : {}),
          text: text || '',
          type: messageType || 'text',
          senderId,
          senderName,
          messageId,
          serverMessageId: messageId,
          createdAt: lastMessageAt,
          // Structured group notice — buildLastMessageDisplay renders the names
          // from it. Explicitly nulled for a non-system message so the previous
          // notice's event (kept by the spread above) can't relabel a normal
          // message that followed it.
          systemEvent: systemEvent || null,
          // A NEW message starts its own tick clock. The spread above kept the
          // PREVIOUS last message's status (often 'read'), so a fresh outgoing
          // group message rendered an instant blue tick in the list and the row
          // never showed the real sent→delivered→read progression.
          status: 'sent',
          isDeleted: false,
        },
        lastMessageAt: preserveGrpDelete ? (existing.lastMessageAt || lastMessageAt) : lastMessageAt,
        timestamp: preserveGrpDelete ? (existing.timestamp || existing.lastMessageAt || lastMessageAt) : lastMessageAt,
        lastMessageType: preserveGrpDelete ? existing.lastMessageType : (messageType || 'text'),
        lastMessageSender: preserveGrpDelete ? existing.lastMessageSender : (senderId || null),
        // Same staleness: the row-level alias is what ChatList reads FIRST
        // (item.lastMessageStatus || item.lastMessage.status) — left over from
        // the previous message it kept the old tick on the new preview.
        lastMessageStatus: preserveGrpDelete ? existing.lastMessageStatus : 'sent',
      };

      // Increment unread if not the active chat — skip if preserving a delete
      const unreadByChat = { ...state.unreadByChat };
      const isOwnMessage = senderId && state.currentUserId && String(senderId) === String(state.currentUserId);
      // Already the row's last message = a chat:list:update for it landed first
      // and counted it; a second +1 double-counts.
      const grpAlreadyCounted = Boolean(incomingGrpMsgId && existingGrpMsgId
        && String(incomingGrpMsgId) === String(existingGrpMsgId));
      if (!preserveGrpDelete && !grpAlreadyCounted && senderId && state.currentUserId && !isOwnMessage && state.activeChatId !== resolvedId) {
        unreadByChat[resolvedId] = Number(unreadByChat[resolvedId] || existing?.unreadCount || 0) + 1;
        nextMap[resolvedId].unreadCount = unreadByChat[resolvedId];
      }

      const sections = buildOrderedSections(nextMap);
      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        unreadByChat,
        totalUnread: recomputeTotalUnread(unreadByChat),
      };
    }

    // ─── GROUP: Remove chat from list (after leave/delete) ───
    case 'REMOVE_CHAT': {
      const targetId = normalizeId(action.payload);
      if (!targetId) return state;

      const nextMap = { ...state.chatMap };
      const unreadByChat = { ...state.unreadByChat };
      const removedChatIds = { ...state.removedChatIds };

      // Remove by direct ID
      if (nextMap[targetId]) {
        delete nextMap[targetId];
        delete unreadByChat[targetId];
      }

      // Also remove any entry whose chatId or groupId matches the target
      Object.keys(nextMap).forEach((key) => {
        const entry = nextMap[key];
        const entryChatId = normalizeId(entry?.chatId);
        const entryGroupId = normalizeId(entry?.groupId || entry?.group?._id);
        if (entryChatId === targetId || entryGroupId === targetId) {
          delete nextMap[key];
          delete unreadByChat[key];
        }
      });

      // Track as removed so HYDRATE_CHATS won't re-add it
      removedChatIds[targetId] = Date.now();

      const sections = buildOrderedSections(nextMap);

      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
        unreadByChat,
        totalUnread: recomputeTotalUnread(unreadByChat),
        removedChatIds,
      };
    }

    // ─── BROADCAST CHANNEL: branding update or (de)activation ───
    // Admin updated a broadcast channel. If it went INACTIVE, drop it from the
    // chat list (but do NOT add to removedChatIds — reactivation must let it
    // re-hydrate from getChatList). If it stays active, refresh its branding on
    // the existing row.
    case 'UPDATE_BROADCAST_CHANNEL': {
      const { channelId, isActive, chatName, chatAvatar, isVerified } = action.payload || {};
      const id = normalizeId(channelId);
      if (!id) return state;
      const nextMap = { ...state.chatMap };
      const key = nextMap[id]
        ? id
        : Object.keys(nextMap).find((k) => normalizeId(nextMap[k]?.chatId) === id);

      if (isActive === false) {
        if (!key) return state;
        delete nextMap[key];
        const unreadByChat = { ...state.unreadByChat };
        delete unreadByChat[key];
        const sections = buildOrderedSections(nextMap);
        return {
          ...state,
          chatMap: nextMap,
          sortedChatIds: sections.sortedChatIds,
          pinnedChatIds: sections.pinnedChatIds,
          regularChatIds: sections.regularChatIds,
          archivedChatIds: sections.archivedChatIds,
          unreadByChat,
          totalUnread: recomputeTotalUnread(unreadByChat),
        };
      }

      // Active → refresh branding on the existing row (no-op if not present yet;
      // it'll arrive branded via getChatList / the next broadcast).
      if (!key) return state;
      nextMap[key] = {
        ...nextMap[key],
        chatType: 'broadcast',
        isBroadcast: true,
        readOnly: true,
        ...(chatName != null ? { chatName } : {}),
        ...(chatAvatar !== undefined ? { chatAvatar } : {}),
        ...(isVerified !== undefined ? { isVerified } : {}),
      };
      const sections = buildOrderedSections(nextMap);
      return {
        ...state,
        chatMap: nextMap,
        sortedChatIds: sections.sortedChatIds,
        pinnedChatIds: sections.pinnedChatIds,
        regularChatIds: sections.regularChatIds,
        archivedChatIds: sections.archivedChatIds,
      };
    }

    // ─── GROUP: Current user left or was removed from a group ───
    // Marks the group inactive so sending is disabled and incoming messages
    // are ignored (see INCOMING_GROUP_MESSAGE guard).
    case 'GROUP_MEMBERSHIP_ENDED': {
      const gid = normalizeId(action.payload?.groupId ?? action.payload);
      if (!gid || state.inactiveGroupIds[gid]) return state;
      return {
        ...state,
        inactiveGroupIds: { ...state.inactiveGroupIds, [gid]: Date.now() },
      };
    }

    // ─── Phase 10 Step 1: an admin restored these chats ───
    // Lift the "removed in this session" guard so the next hydrate (REST list)
    // can add the row back.
    case 'CHAT_RESTORED': {
      const ids = (Array.isArray(action.payload) ? action.payload : []).map(normalizeId).filter(Boolean);
      if (!ids.some((id) => state.removedChatIds[id])) return state;
      const removedChatIds = { ...state.removedChatIds };
      ids.forEach((id) => { delete removedChatIds[id]; });
      return { ...state, removedChatIds };
    }

    // ─── GROUP: Current user re-joined / was re-added to a group ───
    // Clears the inactive flag (and the removed-chat guard) so the group can
    // receive messages and be re-hydrated again.
    case 'GROUP_MEMBERSHIP_RESTORED': {
      const gid = normalizeId(action.payload?.groupId ?? action.payload);
      if (!gid) return state;
      if (!state.inactiveGroupIds[gid] && !state.removedChatIds[gid]) return state;
      const inactiveGroupIds = { ...state.inactiveGroupIds };
      const removedChatIds = { ...state.removedChatIds };
      delete inactiveGroupIds[gid];
      delete removedChatIds[gid];
      return { ...state, inactiveGroupIds, removedChatIds };
    }

    // ─── GROUP: Update member list on a group chat ───
    case 'GROUP_MEMBER_JOINED': {
      const { groupId, userId, username, timestamp } = action.payload || {};
      const chatId = normalizeId(groupId);
      if (!chatId || !state.chatMap[chatId]) return state;

      const chat = state.chatMap[chatId];
      const existingMembers = Array.isArray(chat.members) ? chat.members : [];
      const alreadyExists = existingMembers.some((m) => {
        const mId = typeof m.userId === 'object' ? m.userId?._id : m.userId;
        return normalizeId(mId) === normalizeId(userId);
      });
      if (alreadyExists) return state;

      return {
        ...state,
        chatMap: {
          ...state.chatMap,
          [chatId]: {
            ...chat,
            members: [...existingMembers, { userId, fullName: username, role: 'member', joinedAt: timestamp }],
            memberCount: (chat.memberCount || existingMembers.length) + 1,
          },
        },
      };
    }

    case 'GROUP_MEMBER_LEFT': {
      const { groupId, userId } = action.payload || {};
      const chatId = normalizeId(groupId);
      if (!chatId || !state.chatMap[chatId]) return state;

      const chat = state.chatMap[chatId];
      const existingMembers = Array.isArray(chat.members) ? chat.members : [];
      const filteredMembers = existingMembers.filter((m) => {
        const mId = typeof m.userId === 'object' ? m.userId?._id : m.userId;
        return normalizeId(mId) !== normalizeId(userId);
      });

      return {
        ...state,
        chatMap: {
          ...state.chatMap,
          [chatId]: {
            ...chat,
            members: filteredMembers,
            memberCount: filteredMembers.length,
          },
        },
      };
    }

    // ─── GROUP: Member removed (kicked) ───
    case 'GROUP_MEMBER_REMOVED': {
      const { groupId, userId } = action.payload || {};
      const chatId = normalizeId(groupId);
      if (!chatId || !state.chatMap[chatId]) return state;

      const chat = state.chatMap[chatId];
      const members = Array.isArray(chat.members) ? chat.members : [];
      const filtered = members.filter((m) => {
        const mId = typeof m.userId === 'object' ? m.userId?._id : m.userId;
        return normalizeId(mId) !== normalizeId(userId);
      });

      return {
        ...state,
        chatMap: {
          ...state.chatMap,
          [chatId]: { ...chat, members: filtered, memberCount: filtered.length },
        },
      };
    }

    // ─── GROUP: Member role changed (promote/demote) ───
    case 'GROUP_MEMBER_ROLE_CHANGED': {
      const { groupId, userId, newRole } = action.payload || {};
      const chatId = normalizeId(groupId);
      if (!chatId || !state.chatMap[chatId]) return state;

      const chat = state.chatMap[chatId];
      const members = Array.isArray(chat.members) ? chat.members : [];
      const updatedMembers = members.map((m) => {
        const mId = typeof m.userId === 'object' ? m.userId?._id : m.userId;
        if (normalizeId(mId) === normalizeId(userId)) {
          return { ...m, role: newRole };
        }
        return m;
      });

      return {
        ...state,
        chatMap: {
          ...state.chatMap,
          [chatId]: { ...chat, members: updatedMembers },
        },
      };
    }

    // ─── GROUP: Member muted ───
    case 'GROUP_MEMBER_MUTED': {
      const { groupId, userId, mutedTill } = action.payload || {};
      const chatId = normalizeId(groupId);
      if (!chatId || !state.chatMap[chatId]) return state;

      const chat = state.chatMap[chatId];
      const members = Array.isArray(chat.members) ? chat.members : [];
      const updatedMembers = members.map((m) => {
        const mId = typeof m.userId === 'object' ? m.userId?._id : m.userId;
        if (normalizeId(mId) === normalizeId(userId)) {
          return { ...m, isMuted: true, mutedTill };
        }
        return m;
      });

      return {
        ...state,
        chatMap: {
          ...state.chatMap,
          [chatId]: { ...chat, members: updatedMembers },
        },
      };
    }

    // ─── GROUP: Member unmuted ───
    case 'GROUP_MEMBER_UNMUTED': {
      const { groupId, userId } = action.payload || {};
      const chatId = normalizeId(groupId);
      if (!chatId || !state.chatMap[chatId]) return state;

      const chat = state.chatMap[chatId];
      const members = Array.isArray(chat.members) ? chat.members : [];
      const updatedMembers = members.map((m) => {
        const mId = typeof m.userId === 'object' ? m.userId?._id : m.userId;
        if (normalizeId(mId) === normalizeId(userId)) {
          return { ...m, isMuted: false, mutedTill: null };
        }
        return m;
      });

      return {
        ...state,
        chatMap: {
          ...state.chatMap,
          [chatId]: { ...chat, members: updatedMembers },
        },
      };
    }

    default:
      return state;
  }
};

// ─── Split contexts ───────────────────────────────────────────────────────────
// One context carrying `state` re-rendered EVERY consumer on every typing tick,
// presence heartbeat and unread bump — including the always-mounted tab bar and
// banner host. The value is split three ways so a consumer subscribes only to
// what it actually reads:
//
//   ActionsContext — the ~50 action callbacks. All useCallback-stable, so this
//                    value's identity effectively never changes: action-only
//                    consumers never re-render from realtime traffic at all.
//   ListsContext   — { chatList, archivedChatList }, recomputed only when the
//                    chat list itself changes.
//   StoreContext   — an external store (useSyncExternalStore) over `state`, so
//                    a consumer can select ONE slice and re-render only when
//                    that slice changes, or take a ref and never re-render.
//
// `useRealtimeChat()` still returns the merged shape, so untouched callers keep
// working — but it subscribes to everything, so prefer the narrow hooks.
const RealtimeChatActionsContext = createContext(null);
const RealtimeChatListsContext = createContext(null);
const RealtimeChatStoreContext = createContext(null);

export function RealtimeChatProvider({ children }) {
  const [state, dispatch] = useReducer(reducer, initialState);

  // Step 19: pause automatic downloads the new network/settings no longer
  // allow, resume them when allowed again (event-driven, no polling).
  useEffect(() => startAutoDownloadNetworkWatch(), []);

  // Step 29: chat lock list (boot, user change, foreground, list rows, socket).
  useEffect(() => {
    startChatLockStore();
    return subscribeChatLocks(() => dispatch({ type: 'CHAT_LOCKS_CHANGED' }));
  }, []);

  // ─── External store over `state` ───
  // `stateRef` is assigned during render so a selector reading it mid-render
  // (and `useRealtimeChatStateRef` consumers) always sees the committed value;
  // subscribers are notified after commit, which is what useSyncExternalStore
  // expects.
  const stateRef = useRef(state);
  stateRef.current = state;
  const storeListenersRef = useRef(null);
  if (storeListenersRef.current === null) storeListenersRef.current = new Set();

  useEffect(() => {
    storeListenersRef.current.forEach((listener) => {
      try { listener(); } catch { /* a bad subscriber must not break the rest */ }
    });
  }, [state]);

  const store = useMemo(() => ({
    subscribe: (listener) => {
      storeListenersRef.current.add(listener);
      return () => storeListenersRef.current.delete(listener);
    },
    getSnapshot: () => stateRef.current,
    stateRef,
  }), []);

  // Mirror the set of left/removed groups into a cross-module registry so the
  // FCM service (including its headless background handler) can suppress
  // notifications for groups the user is no longer a participant of.
  useEffect(() => {
    setInactiveGroupIds(state.inactiveGroupIds);
  }, [state.inactiveGroupIds]);

  // T-A-02/03: a peer read/delivered watermark must also move the CHAT-LIST tick.
  // SQLite chat row first (alias-aware, forward-only, seq proof from the last
  // message's own row); when it changed, tell the in-memory list with every alias
  // of that message so the Redux reducer's alias-set match accepts it.
  // Safe to call from any handler: it never throws and ignores our own echo.
  const applyWatermarkToChatList = (chatId, readUpTo, delUpTo) => {
    const me = currentUserIdRef.current;
    if (!chatId || !me) return;
    ChatDatabase.applyPeerWatermarkToChatRow(chatId, me, readUpTo, delUpTo)
      .then((res) => {
        if (!res || !res.status) return;
        dispatch({
          type: 'UPDATE_LAST_MESSAGE_STATUS',
          payload: {
            chatId,
            status: res.status === 'seen' ? 'read' : res.status,
            messageId: res.ids[0] || null,
            messageIds: res.ids,
            upToSeq: res.status === 'seen' ? (Number(readUpTo) || null) : null,
          },
        });
      })
      .catch(() => {});
  };

  // Start the durable send-outbox worker once per provider lifetime.
  // It drains the SQLite `outbox` table on a 1.5s poll (or wakes
  // immediately when something is enqueued).
  useEffect(() => {
    OutboxWorker.start();
    // Multi-chat Share: copies to the other chosen chats go out when the
    // first chat's upload finishes — must listen from boot (kill + relaunch).
    startShareFanout();
    return () => OutboxWorker.stop();
  }, []);

  // Reconcile sends that the OutboxWorker delivered via REST (i.e. the socket
  // fast-path didn't settle them — offline send drained after reconnect, or a
  // resume after app kill). Swap the optimistic temp row for the canonical
  // server id in SQLite and flip its status to 'sent'; subsequent
  // delivered/read receipts then match on the server id. On terminal failure,
  // mark the row 'failed' so the UI can surface a retry affordance.
  useEffect(() => {
    const offAck = OutboxWorker.onAck(({ clientMessageId, ack }) => {
      if (!clientMessageId) return;
      const serverMessageId = ack?.messageId || ack?._id || null;
      if (serverMessageId && serverMessageId !== clientMessageId) {
        // A-14: pass the ack seq so the row can take peer watermark ticks.
        ChatDatabase.acknowledgeMessage(clientMessageId, serverMessageId, ack?.seq ?? ack?.data?.seq).catch(() => {});
        // T-A-21: tell a mounted thread so its in-memory row swaps id / ticks too.
        DeviceEventEmitter.emit('chat:outbox:acked', {
          clientMessageId, serverMessageId, seq: ack?.seq ?? ack?.data?.seq,
        });
      }
      ChatDatabase.updateMessageStatus(serverMessageId || clientMessageId, 'sent').catch(() => {});
    });
    const offFailure = OutboxWorker.onFailure(({ clientMessageId }) => {
      if (!clientMessageId) return;
      ChatDatabase.updateMessageStatus(clientMessageId, 'failed').catch(() => {});
    });
    return () => { offAck(); offFailure(); };
  }, []);

  // Continuous location streaming is intentionally DISABLED (product + store
  // policy decision, Aug-2026): location is captured only as a one-shot at
  // sign-in and when the user places a call (see callSignalService). Keeping
  // the hook mounted-but-off preserves the wiring if it's ever needed again.
  useLocationTracking(false);

  // Track app usage (foreground time, opens) + screen behaviour, flushed as
  // daily rollups to the backend. Surfaced in the admin panel.
  useAppUsageTracking(!!state.currentUserId);

  const typingTimersRef = useRef({});
  const chatHighlightTimersRef = useRef({});
  const chatListUpdateQueueRef = useRef([]);
  const chatListUpdateFlushRef = useRef(null);
  const storageSaveTimerRef = useRef(null);
  const socketUnsubscribersRef = useRef([]);
  const attachedSocketRef = useRef(null);
  const handledGroupMsgIdsRef = useRef(new Set());
  // The backend mirrors REST-created private messages (status replies, media,
  // scheduled) to BOTH 'message:new' AND 'message:received'. Dedupe by id so
  // the second event doesn't double-dispatch (double unread bump, double
  // preview churn, redundant SQLite work).
  const handledPrivateMsgIdsRef = useRef(new Set());
  // Tracks messageIds we've already sent a delivery receipt for, so the same
  // incoming message arriving via both 'message:new' and 'message:received'
  // doesn't emit 'delivered' twice.
  const deliveredEmittedRef = useRef(new Set());
  const currentUserIdRef = useRef(state.currentUserId);
  currentUserIdRef.current = state.currentUserId || getCurrentUserId() || null;
  // Step 37: this account's running live-location shares (resume after a
  // restart; a different / no user drops the old ones). Same user → no-op.
  const liveShareOwner = currentUserIdRef.current;
  useEffect(() => { initLiveLocation(liveShareOwner).catch(() => {}); }, [liveShareOwner]);
  // Step 39: this account's call-location consent (cached gate for the call path).
  useEffect(() => { initCallLocationConsent(liveShareOwner).catch(() => {}); }, [liveShareOwner]);
  // `stateRef` is declared with the external store near the top of the provider
  // (it backs both this file's socket handlers and useRealtimeChatStateRef).
  // Bridge: hydrateChats is declared AFTER attachSocketListeners (which needs
  // it for the connect/foreground chat-list reconcile). Kept current via the
  // assignment right after hydrateChats' definition.
  const hydrateChatsRef = useRef(null);

  const clearTypingTimer = useCallback((chatId) => {
    const timer = typingTimersRef.current[chatId];
    if (timer) {
      clearTimeout(timer);
      delete typingTimersRef.current[chatId];
    }
  }, []);

  const handleTypingStart = useCallback((payload) => {
    const normalized = normalizeTypingPayload(payload);
    const chatId = normalized.chatId;
    const userId = normalized.userId;
    if (!chatId || !userId) return;

    dispatch({ type: 'TYPING_START', payload: { chatId, userId, messageType: normalized.messageType } });

    clearTypingTimer(chatId);
    typingTimersRef.current[chatId] = setTimeout(() => {
      dispatch({ type: 'TYPING_STOP', payload: { chatId } });
      clearTypingTimer(chatId);
    }, TYPING_TTL);
  }, [clearTypingTimer]);

  const handleTypingStop = useCallback((payload) => {
    const normalized = normalizeTypingPayload(payload);
    const chatId = normalized.chatId;
    if (!chatId) return;
    clearTypingTimer(chatId);
    dispatch({ type: 'TYPING_STOP', payload: { chatId } });
  }, [clearTypingTimer]);

  const handlePresenceUpdate = useCallback((payload) => {
    const normalized = normalizePresencePayload(payload);
    const userId = normalized.userId;
    if (!userId) return;
    dispatch({ type: 'PRESENCE_UPDATE', payload: { userId, presence: normalized.presence } });
  }, []);

  const subscribePresenceForChats = useCallback((chatMap) => {
    const socket = getSocket();
    if (!socket || !isSocketConnected()) return;

    const userIds = Object.values(chatMap || {})
      .map((chat) => chat?.peerUser?._id)
      .filter(Boolean);

    const uniqueUserIds = Array.from(new Set(userIds));
    if (uniqueUserIds.length === 0) return;

    socket.emit('presence:subscribe', { userIds: uniqueUserIds });
    socket.emit('presence:fetch', { userIds: uniqueUserIds, detailed: true });
  }, []);

  const detachSocketListeners = useCallback(() => {
    socketUnsubscribersRef.current.forEach((off) => {
      if (typeof off === 'function') off();
    });
    socketUnsubscribersRef.current = [];
    attachedSocketRef.current = null;
  }, []);

  const attachSocketListeners = useCallback(() => {
    const socket = getSocket();
    if (!socket) return false;
    if (attachedSocketRef.current === socket && socketUnsubscribersRef.current.length > 0) {
      return true;
    }

    if (attachedSocketRef.current && attachedSocketRef.current !== socket) {
      detachSocketListeners();
    }

    // Emit a delivery receipt for an incoming message from a peer. This runs
    // app-wide (the context is always mounted), so the SENDER gets the double
    // gray "delivered" tick the moment the message reaches our device — even
    // when we're on the chat list and haven't opened the conversation. (When
    // the chat IS open, useChatLogic also emits this; duplicate delivered
    // receipts are idempotent on the sender side.)
    // True when THIS call owns the receipt for `messageId` (socket up, not yet
    // emitted by any path). Marks it emitted; a false return means skip.
    const claimReceiptForEmit = (messageId) => {
      if (!messageId) return false;
      const key = String(messageId);
      if (deliveredEmittedRef.current.has(key)) return false;
      const socket = getSocket();
      if (!socket || !isSocketConnected()) return false;
      // App-wide guard: the open chat screen and ChatSocketProvider emit too.
      if (!claimDeliveryReceipt(key)) { deliveredEmittedRef.current.add(key); return false; }
      deliveredEmittedRef.current.add(key);
      if (deliveredEmittedRef.current.size > 2000) {
        const first = deliveredEmittedRef.current.values().next().value;
        deliveredEmittedRef.current.delete(first);
      }
      return true;
    };

    const emitDeliveryReceipt = ({ isGroup, messageId, chatId, groupId, senderId }) => {
      if (!claimReceiptForEmit(messageId)) return;
      // Through emitSocketEvent, never a raw emit: on a reconnect the server
      // (connection-state recovery) replays missed messages BEFORE the session is
      // re-authenticated, and a receipt emitted in that window is rejected
      // NOT_AUTHENTICATED — after the id was already claimed, so the sender was
      // stuck on one tick for good. emitSocketEvent holds it until 'authenticated'.
      if (isGroup) {
        emitSocketEvent('group:message:delivered', {
          groupId,
          messageIds: [messageId],
          userId: currentUserIdRef.current,
          deliveredAt: new Date().toISOString(),
        });
      } else {
        emitSocketEvent('message:delivered', { messageId, chatId, senderId });
      }
    };

    // Delivery receipts for messages that reached this device WITHOUT a live
    // message:new — the reconnect catch-up (the offline-then-online case) and
    // a brand-new chat's latest message from the chat-list reconcile. Those
    // paths stored and rendered the message but never told the server, so the
    // SENDER sat on a single grey tick forever (verified on device: receiver had
    // the row in SQLite + unread 1, sender still 'sent'). Only a peer's message
    // the server still reports as undelivered is acknowledged; emitDeliveryReceipt
    // dedupes per id, so overlap with the live path is harmless.
    const emitReceiptsForFetched = (msgs, fallbackChatId) => {
      if (!Array.isArray(msgs) || msgs.length === 0) return;
      const me = String(currentUserIdRef.current || '');
      // A-13: a backlog used to emit one event per message. Batch per
      // (chat, sender) / per group through the bulk events the server already
      // handles (message:delivered:bulk caps at 100 ids; group:message:delivered
      // takes messageIds[]). One id keeps the original single-message event.
      const privateBatches = new Map(); // `${chatId}|${senderId}` -> { chatId, senderId, ids[] }
      const groupBatches = new Map();   // groupId -> ids[]
      for (const m of msgs) {
        if (!m || typeof m !== 'object') continue;
        const senderId = normalizeId(m.senderId || m.sender?._id || m.sender);
        if (!senderId || (me && String(senderId) === me)) continue;
        const status = String(m.status || '').toLowerCase();
        if (status && status !== 'sent' && status !== 'pending') continue; // already delivered/seen
        const type = String(m.messageType || m.type || '');
        if (type === 'system' || type === 'call') continue;
        const chatId = m.chatId || fallbackChatId || null;
        const groupId = normalizeId(m.groupId) || null;
        const isGroup = !!groupId || m.chatType === 'group' || (chatId && !String(chatId).startsWith('u_') && !String(chatId).includes('_'));
        const messageId = m.messageId || m.serverMessageId || m.id || normalizeId(m._id);
        if (!claimReceiptForEmit(messageId)) continue;
        if (isGroup) {
          const gid = groupId || chatId;
          if (!groupBatches.has(gid)) groupBatches.set(gid, []);
          groupBatches.get(gid).push(messageId);
        } else {
          const k = `${chatId}|${senderId}`;
          if (!privateBatches.has(k)) privateBatches.set(k, { chatId, senderId, ids: [] });
          privateBatches.get(k).ids.push(messageId);
        }
      }
      // Through emitSocketEvent (held until 'authenticated'), see emitDeliveryReceipt.
      for (const { chatId, senderId, ids } of privateBatches.values()) {
        if (ids.length === 1) {
          emitSocketEvent('message:delivered', { messageId: ids[0], chatId, senderId });
          continue;
        }
        for (let i = 0; i < ids.length; i += 100) {
          emitSocketEvent('message:delivered:bulk', { messageIds: ids.slice(i, i + 100), chatId, senderId });
        }
      }
      for (const [groupId, ids] of groupBatches) {
        for (let i = 0; i < ids.length; i += 100) {
          emitSocketEvent('group:message:delivered', {
            groupId,
            messageIds: ids.slice(i, i + 100),
            userId: currentUserIdRef.current,
            deliveredAt: new Date().toISOString(),
          });
        }
      }
    };

    // Persist RAW server message docs (catch-up / range fetch: messageId/_id/
    // messageType, not the client shape) through the serialized writer, render
    // them in any open thread, and acknowledge delivery.
    //
    // Resolves { committed, failed, aborted }. Only rows SQLite really committed
    // are rendered and acknowledged (A-02): a failed row gets no delivered
    // receipt and is not dispatched, and the caller derives its cursor from the
    // local committed max so the next trigger re-fetches it (A-01/A-03).
    // `runUserId` (A-15): the account that started the run; if the signed-in
    // user changed since, nothing is dispatched or acknowledged.
    const persistServerMessages = async (rawMsgs, chatId, runUserId = null) => {
      if (!Array.isArray(rawMsgs) || rawMsgs.length === 0) return { committed: 0, failed: 0, aborted: false };
      const sameUser = () => !runUserId || String(currentUserIdRef.current || '') === String(runUserId);
      // Normalize so upsert derives id/serverMessageId correctly (otherwise it
      // inserts `unknown_*` rows) and preserves `seq` + media type.
      const normalizedNew = rawMsgs.map((m) => {
        const n = normalizeMessagePayload({ ...m, chatId: m.chatId || chatId });
        return {
          ...n,
          type: m.messageType || m.type || n.type || 'text',
          mediaUrl: m.mediaUrl || null,
          mediaType: m.mediaType || null,
          previewUrl: m.mediaThumbnailUrl || m.previewUrl || null,
          mediaId: m.mediaId || null,
          // Dedupe bridge (cleanBeforeUpsert rule 0): a row the warm restore
          // stored under the Mongo _id is replaced, not doubled.
          mongoId: normalizeId(m._id) || null,
          synced: 1,
        };
      });
      let outcome;
      try {
        const { default: SqliteWriter } = await import('../services/SqliteWriter');
        outcome = await SqliteWriter.enqueue('upsertMessages', normalizedNew);
      } catch { outcome = undefined; }
      // A sealed/dropped write resolves undefined -> nothing committed.
      const committedIds = committedIdSet(outcome);
      const idOf = (m) => m?.serverMessageId || m?.id || m?.tempId;
      const okIdx = [];
      normalizedNew.forEach((m, i) => { const id = idOf(m); if (id != null && committedIds.has(String(id))) okIdx.push(i); });
      const failed = normalizedNew.length - okIdx.length;
      if (!sameUser()) return { committed: okIdx.length, failed, aborted: true };
      okIdx.forEach((i) => {
        dispatch({ type: 'INCOMING_MESSAGE', payload: normalizedNew[i] });
      });
      // Receipt only for rows that landed (M-12); the rest are redelivered by
      // the next catch-up because the cursor did not move past them.
      emitReceiptsForFetched(okIdx.map((i) => rawMsgs[i]), chatId);
      return { committed: okIdx.length, failed, aborted: false };
    };

    // Seq gap repair. A message the server pushed over a socket that
    // died before the app processed it (sent seconds before Android froze the
    // backgrounded app, 2026-09-25) is never re-sent live, and the server
    // skips FCM because the device looked online. The next live message then
    // lands with a HIGHER seq, and every later sync asks "since MAX(seq)" — the
    // hole is permanent: the receiver never sees it, the sender never gets a
    // delivered tick. Seen seq > local max + 1 → fetch the missing range.
    // Groups share the repair (A-16) and a range over the server's page cap
    // continues from the last seq received (hasMore) instead of stopping.
    const seqGapInFlight = new Set();
    const seqHolesChecked = new Set();
    const seqHoleRecheck = new Set(); // chats with a failed local commit: repair until clean
    const fillSeqGap = (chatId, fromSeq, toSeq, depth = 0) => {
      if (!chatId || !(fromSeq > 0) || !(toSeq >= fromSeq)) return;
      const key = `${chatId}:${fromSeq}-${toSeq}`;
      if (seqGapInFlight.has(key)) return;
      const socket = getSocket();
      if (!socket || !isSocketConnected() || !isSocketAuthed()) return;
      seqGapInFlight.add(key);
      const runUser = currentUserIdRef.current;
      let settled = false;
      const done = (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        seqGapInFlight.delete(key);
        const data = response?.data || response || {};
        const msgs = Array.isArray(data?.messages) ? data.messages : [];
        if (msgs.length) {
          dlog('🩹 seq gap filled', { chatId, fromSeq, toSeq, got: msgs.length });
          persistServerMessages(msgs, chatId, runUser).then((r) => {
            if (!data?.hasMore || depth >= 10 || r?.aborted || r?.failed > 0) return;
            // Server clamped the window (200): walk on from where it stopped.
            const end = Number(data?.toSeq) || msgs.reduce((mx, m) => Math.max(mx, Number(m?.seq) || 0), 0);
            if (end > 0 && end < toSeq) fillSeqGap(chatId, end + 1, toSeq, depth + 1);
          }).catch(() => {});
        }
      };
      const timer = setTimeout(() => done(null), 15000);
      try { socket.emit('message:fetch', { chatId, fromSeq, toSeq }, done); } catch { done(null); }
    };

    const onMessage = (payload) => {
      const source = unwrapPayload(payload);
      // [1] New message received from the server — log the raw payload + the
      // unwrapped schema (keys) so we can see exactly what the backend sent.
      dlog('⬇️ new message from server', {
        rawPayload: payload,
        sourceKeys: source && typeof source === 'object' ? Object.keys(source) : typeof source,
        messageId: source?.messageId || source?._id || source?.data?.messageId || source?.data?._id,
        chatId: source?.chatId || source?.data?.chatId,
        senderId: source?.senderId || source?.data?.senderId,
        type: source?.messageType || source?.type || source?.data?.messageType,
        text: source?.text || source?.data?.text,
      });
      // Handle group messages — forward to INCOMING_GROUP_MESSAGE for proper unread count tracking.
      // Only treat as group if chatType is explicitly 'group' AND the message has a groupId target.
      // Don't treat forwarded/replied 1-on-1 messages that merely reference a groupId from their origin.
      const sourceIsGroup = (source?.chatType === 'group' || source?.data?.chatType === 'group') &&
        (source?.groupId || source?.data?.groupId);
      if (sourceIsGroup) {
        // Dedup: skip if already processed by onGroupMessageNew
        const grpMsgId = normalizeId(source?.messageId || source?._id || source?.data?.messageId || source?.data?._id);
        if (grpMsgId && handledGroupMsgIdsRef.current.has(grpMsgId)) return;
        if (grpMsgId) {
          handledGroupMsgIdsRef.current.add(grpMsgId);
          if (handledGroupMsgIdsRef.current.size > 2000) {
            const first = handledGroupMsgIdsRef.current.values().next().value;
            handledGroupMsgIdsRef.current.delete(first);
          }
        }

        const grpGroupId = normalizeId(source?.groupId || source?.data?.groupId);
        const grpChatId = normalizeId(source?.chatId || source?.data?.chatId) || grpGroupId;
        const grpSenderId = normalizeId(source?.senderId || source?.data?.senderId);

        // Resolve senderName — look up from group members if not in payload
        let grpSenderName = source?.senderName || source?.data?.senderName || source?.sender?.fullName || source?.data?.sender?.fullName || '';
        if (!grpSenderName && grpSenderId) {
          const currentState = stateRef.current;
          const resolvedKey = (grpChatId && currentState.chatMap[grpChatId])
            ? grpChatId
            : (grpGroupId && currentState.chatMap[grpGroupId])
              ? grpGroupId
              : findChatIdByGroupId(currentState.chatMap, grpGroupId || grpChatId);
          const groupEntry = resolvedKey ? currentState.chatMap[resolvedKey] : null;
          if (groupEntry) {
            const members = Array.isArray(groupEntry.members) ? groupEntry.members : (Array.isArray(groupEntry.participants) ? groupEntry.participants : []);
            const member = members.find((m) => {
              const mId = normalizeId(m?.userId || m?._id || m?.id);
              return mId && mId === String(grpSenderId);
            });
            grpSenderName = member?.fullName || member?.username || member?.name || '';
          }
        }

        const grpText = source?.text || source?.data?.text || '';
        const grpMessageType = source?.messageType || source?.data?.messageType || source?.type || 'text';
        // Handle both ISO string (createdAt) and epoch ms (sentAt) timestamps
        const grpRawTs = source?.createdAt || source?.data?.createdAt || source?.sentAt || source?.data?.sentAt || source?.timestamp || source?.data?.timestamp;
        const grpCreatedAt = grpRawTs
          ? (typeof grpRawTs === 'number' ? new Date(grpRawTs).toISOString() : grpRawTs)
          : new Date().toISOString();

        // Build preview text for chat list
        const isSystem = grpMessageType === 'system';
        let previewText = grpText;
        if (grpMessageType === 'image') previewText = 'Photo';
        else if (grpMessageType === 'video') previewText = 'Video';
        else if (grpMessageType === 'audio') previewText = 'Audio';
        else if (grpMessageType === 'file') previewText = 'Document';
        else if (grpMessageType === 'location') previewText = locationPreviewText(source?.data && !source?.location ? source.data : source);
        else if (grpMessageType === 'contact') previewText = 'Contact';
        else if (grpMessageType === 'album') previewText = grpText || 'Album';

        const fullPreview = isSystem ? previewText : (grpSenderName ? `${grpSenderName}: ${previewText}` : previewText);

        // Delivery receipt for incoming group messages from other members.
        const grpIsSelf = grpSenderId && currentUserIdRef.current && String(grpSenderId) === String(currentUserIdRef.current);
        if (!grpIsSelf && !isSystem) {
          emitDeliveryReceipt({
            isGroup: true,
            messageId: grpMsgId,
            groupId: grpGroupId,
          });
        }

        // Auto-download incoming group media (background chats included).
        // Never for view-once — bytes only via the single-use open flow.
        if (!source?.isViewOnce
          && !(grpSenderId && currentUserIdRef.current && String(grpSenderId) === String(currentUserIdRef.current))) {
          maybeAutoDownloadIncomingMedia(source);
        }

        dispatch({
          type: 'INCOMING_GROUP_MESSAGE',
          payload: {
            chatId: grpChatId,
            groupId: grpGroupId,
            senderId: grpSenderId,
            senderName: grpSenderName,
            text: fullPreview,
            messageType: grpMessageType,
            createdAt: grpCreatedAt,
            messageId: grpMsgId,
          },
        });
        return;
      }

      // Check if this is a scheduled message being delivered now (scheduleTime passed)
      const schedTime = source?.scheduleTime || source?.schedule_time || source?.data?.scheduleTime;
      const schedTimeMs = schedTime ? new Date(schedTime).getTime() : 0;
      const isScheduledDelivery = (source?.isScheduled || source?.data?.isScheduled) &&
        (!schedTime || !Number.isFinite(schedTimeMs) || schedTimeMs <= Date.now() + 5000);

      // Block pending scheduled/processing messages — UNLESS it's a scheduled delivery
      const msgStatus = source?.status || source?.data?.status;
      if ((msgStatus === 'scheduled' || msgStatus === 'processing') && !isScheduledDelivery) return;
      if (msgStatus === 'cancelled' || msgStatus === 'failed') return;

      // Block premature scheduled messages (scheduleTime in future)
      if (schedTime && Number.isFinite(schedTimeMs) && schedTimeMs > Date.now() + 5000) return;

      // Strip schedule flags for delivered scheduled messages so chat list shows them as normal
      // normalizeId both sides — a populated sender object stringifies to
      // "[object Object]" and would make our own echo look incoming.
      // Fall back to the module-level identity store: this handler runs on
      // every socket frame, including ones that land before the provider's own
      // async `userInfo` read resolves. With a null viewer id EVERY message
      // looks like someone else's, and that verdict used to be frozen into the
      // row's sender_type.
      const viewerId = currentUserIdRef.current || getCurrentUserId();
      const isSelf = Boolean(source?.senderId) && Boolean(viewerId)
        && normalizeId(source.senderId) === normalizeId(viewerId);
      if (!isSelf && (source?.isScheduled || source?.data?.isScheduled)) {
        if (source) { source.isScheduled = false; source.scheduleTime = null; source.scheduleTimeLabel = null; source.status = source.status === 'scheduled' ? 'sent' : source.status; }
        if (source?.data) { source.data.isScheduled = false; source.data.scheduleTime = null; source.data.scheduleTimeLabel = null; }
      }
      const normalized = normalizeMessagePayload(payload);
      const msgId = normalized.serverMessageId || normalized.messageId || normalized.id;

      // Dedupe the mirrored 'message:new' / 'message:received' pair (REST-
      // created messages arrive on BOTH) — the second event must not
      // re-dispatch (double unread) or re-run the SQLite work.
      if (msgId) {
        const key = String(msgId);
        if (handledPrivateMsgIdsRef.current.has(key)) return;
        handledPrivateMsgIdsRef.current.add(key);
        if (handledPrivateMsgIdsRef.current.size > 1000) {
          const it = handledPrivateMsgIdsRef.current.values();
          for (let i = 0; i < 200; i += 1) {
            const v = it.next();
            if (v.done) break;
            handledPrivateMsgIdsRef.current.delete(v.value);
          }
        }
      }

      // Auto-download incoming media per the user's per-network matrix — this
      // path also covers chats whose screen is not open. NEVER for view-once:
      // the bytes may only be fetched via the single-use /view-once/open flow
      // (auto-downloading here surfaced the full media in the thread).
      if (!isSelf && !source?.isViewOnce) {
        maybeAutoDownloadIncomingMedia(source);
      }

      dispatch({ type: 'INCOMING_MESSAGE', payload: normalized });

      // Persist to SQLite so messages are available when ChatScreen opens
      // later. SELF messages are persisted too — the sender echo is how a
      // message sent from another device (or created via REST, e.g. a status
      // reply) reaches this device's local DB; skipping them left the sender's
      // own thread empty until the next sync round. The upsert reconciles the
      // echo against any optimistic temp row (cleanBeforeUpsert), so the
      // socket-send fast path can't duplicate.
      if (msgId) {
        // Send delivery receipt back to the sender (double gray tick) regardless
        // of whether this chat is open — but never for our own echo.
        // (M-12: the receipt is emitted from the upsert .then below, AFTER the
        // row is stored; a failed write emits nothing so catch-up redelivers.)
        // Seq gap check — read the local max BEFORE this row is written.
        const liveSeq = Number(source?.seq ?? normalized?.seq);
        if (Number.isFinite(liveSeq) && liveSeq > 1 && normalized.chatId) {
          ChatDatabase.getLatestSeq(normalized.chatId)
            .then((localMax) => {
              const max = Number(localMax) || 0;
              if (max > 0 && liveSeq > max + 1) fillSeqGap(normalized.chatId, max + 1, liveSeq - 1);
            })
            .catch(() => {});
        }
        const ts = normalized.createdAt ? new Date(normalized.createdAt).getTime() : Date.now();

        // Reply data — UUID id + replyPreview snapshot (see utils/replyFields).
        const {
          replyToMessageId: replyToMsgId, replyPreviewText, replyPreviewType,
          replySenderId, replySenderName, replyPreviewThumbnail,
        } = extractReplyFields(source);

        // Status reply / share snapshot — the status owner (receiver) is almost
        // never inside the chat when a status reply lands, so THIS global path is
        // what persists it. Without these fields the row is saved plain-text and
        // the StatusReplyPreview card is missing when the receiver opens the chat.
        const statusPreview = source?.statusPreview || normalized?.statusPreview || null;
        const statusRef = source?.statusRef || source?.statusRefId || normalized?.statusRef
          || (statusPreview && (statusPreview.statusId || statusPreview._id)) || null;

        // [2] About to persist this message to SQLite.
        dlog('💾 storing message in SQLite', {
          id: msgId,
          chatId: normalized.chatId,
          senderId: normalized.senderId,
          type: source?.messageType || source?.type || 'text',
          text: normalized.text || '',
          seq: source?.seq ?? normalized?.seq ?? null,
        });

        ChatDatabase.upsertMessage({
          id: msgId,
          // Persist the server seq so getLatestSeq() advances and reconnect
          // catch-up only fetches the true delta (not from 0).
          seq: (source?.seq != null && !Number.isNaN(Number(source.seq))) ? Number(source.seq) : (normalized?.seq ?? null),
          serverMessageId: msgId,
          // Dedupe bridges (cleanBeforeUpsert rule 0): the Mongo _id form and
          // the cross-transport idempotency key — rows stored under either by
          // other ingest paths get replaced instead of duplicated.
          mongoId: source?._id ? String(source._id) : null,
          clientMessageId: source?.clientMessageId || source?.clientId || null,
          tempId: normalized.tempId || null,
          chatId: normalized.chatId,
          senderId: normalized.senderId,
          // Record the side ONLY when the viewer is actually known. Writing a
          // guessed 'other' here is permanent (the upsert COALESCEs this
          // column), which is what pinned whole threads to the received side;
          // null instead leaves the row to be resolved from senderId vs the
          // authenticated user at render time.
          senderType: computeSenderType(normalized.senderId, viewerId),
          text: normalized.text || '',
          type: source?.messageType || source?.type || 'text',
          status: normalized.status || 'sent',
          timestamp: Number.isFinite(ts) ? ts : Date.now(),
          createdAt: normalized.createdAt,
          synced: 1,
          // View-once rows are metadata-only: no url/preview/mediaId may ever
          // persist for them (the bubble is the ①-metadata layout).
          mediaUrl: source?.isViewOnce ? null : (source?.mediaUrl || null),
          // Broadcast (and some server) payloads only send messageType/type, not
          // mediaType. Derive it so media UI/branches stay consistent on reload.
          mediaType: source?.mediaType || source?.fileCategory
            || (['image', 'video', 'audio', 'file', 'album'].includes(source?.messageType || source?.type)
              ? (source?.messageType || source?.type) : null),
          previewUrl: source?.isViewOnce ? null : (source?.mediaThumbnailUrl || source?.previewUrl || null),
          // Keep the thumbnail under its own key too — the video bubble reads
          // mediaThumbnailUrl (it must NOT fall back to the media file itself),
          // so folding it into previewUrl alone left videos posterless.
          mediaThumbnailUrl: source?.isViewOnce ? null : (source?.mediaThumbnailUrl || source?.thumbnailUrl || null),
          mediaId: source?.isViewOnce ? null : (source?.mediaId || null),
          // View Once — persisted into the payload JSON by the upsert.
          isViewOnce: Boolean(source?.isViewOnce),
          viewOnce: (source?.viewOnce && typeof source.viewOnce === 'object') ? source.viewOnce : null,
          mediaMeta: source?.mediaMeta || null,
          // Step 35: server `location` (kind/name/live fields) — payload JSON.
          location: (source?.location && typeof source.location === 'object') ? source.location : null,
          // Business-API template layout — persisted into the payload JSON.
          templateParts: (source?.templateParts && typeof source.templateParts === 'object') ? source.templateParts : null,
          // Album fields — survive the SQLite round-trip via payload JSON
          mediaGroupId: source?.mediaGroupId || null,
          mediaItems: Array.isArray(source?.mediaItems) ? source.mediaItems : null,
          // Server-side media availability (mediaStatus / mediaUnavailableReason).
          ...pickMediaAvailability(source),
          // Group system event — see the group-message path below. Rides the
          // payload JSON so the thread can re-render "X added Y" with names
          // resolved locally after a reload.
          systemEvent: (source?.systemEvent && typeof source.systemEvent === 'object') ? source.systemEvent : null,
          // Download-ticks marker — payload-only, see ChatDatabase.
          ...(source?.downloadGate === true ? { downloadGate: true } : {}),
          // Call log details (duration/outcome) — see ChatDatabase pickCallFields.
          // A call that ends with the thread closed lands HERE; without this the
          // bubble showed no duration.
          callDetails: source?.callDetails
            || ((source?.messageType || source?.type) === 'call' ? source?.payload : null) || null,
          // @mentions. THIS is the path a mention normally arrives on — the
          // chat screen's own ingest only runs while that screen is mounted,
          // so a group mention received with the thread closed came through
          // here, and this object never carried the array. The row was written
          // without it and the bubble rendered "@User Ballu hi" as flat text
          // for the receiver while the sender's own copy stayed highlighted.
          mentions: normalizeMentions(source) || normalizeMentions(normalized),
          replyToMessageId: replyToMsgId,
          replyPreviewText,
          replyPreviewType,
          replySenderName,
          replySenderId,
          replyPreviewThumbnail,
          // Persist the status snapshot so the reply's status card renders when
          // the receiver opens the chat later (loaded back from SQLite payload).
          statusRef,
          statusPreview,
        }).then(async (r) => {
          // Row is durable — NOW tell the sender it was delivered (never for
          // our own echo). Not awaited by the UI dispatch above. A row the
          // write reported failed (or a sealed write) gets no receipt (A-02):
          // the cursor stays below it, so catch-up redelivers and acks it.
          if (!isSelf && r !== undefined && !(r?.failedIds?.length)) {
            emitDeliveryReceipt({
              isGroup: false,
              messageId: msgId,
              chatId: normalized.chatId,
              senderId: normalized.senderId,
            });
          }
          // [3] Write landed — report how many rows this chatId now holds in SQLite.
          if (DEBUG_MSG_STORE) {
            try {
              const count = await ChatDatabase.getMessageCount(normalized.chatId);
              dlog('✅ stored. SQLite record count for chatId', normalized.chatId, '=', count);
            } catch (e) {
              dlog('⚠️ getMessageCount failed for chatId', normalized.chatId, e?.message);
            }
          }
          // Bridge to an OPEN chat screen: the chat screen (useChatLogic) has its
          // OWN message:new listener but filters by the active chatId and can miss
          // a message (chatId-format mismatch, handler race) — yet THIS context
          // still persisted it, so it appears in the chat LIST but not the open
          // SCREEN. Emitting after the write lands lets the open screen reconcile
          // straight from SQLite, guaranteeing it shows what was persisted.
          DeviceEventEmitter.emit('chat:thread:update', { chatId: normalized.chatId });
        }).catch(() => {});

        // Save reply data to permanent reply table
        if (replyToMsgId) {
          ChatDatabase.saveReplyData(msgId, {
            replyToMessageId: replyToMsgId,
            replyPreviewText,
            replyPreviewType,
            replySenderName,
            replySenderId,
          }).catch(() => {});
        }

        // Update chatlist in SQLite — last message + unread count (unread
        // never bumps for our own echo). For an incoming message the sender IS
        // the peer, so persist their identity with the same write: without it a
        // brand-new chat row sits nameless in SQLite until the debounced
        // chat-list flush runs, and shows "Unknown" after an early kill/reload.
        // Broadcast channel: identity is the CHANNEL branding, never the admin
        // sender — seeding sender identity here is how a channel row ended up
        // named after the admin user.
        const isBroadcastMsg = source?.chatType === 'broadcast' || Boolean(source?.isBroadcast)
          || normalized?.chatType === 'broadcast';
        const peerName = !isSelf
          ? (isBroadcastMsg
            ? (source?.chatName || source?.senderName || '')
            : (source?.senderName || normalized?.senderName || ''))
          : '';
        const peerAvatar = !isSelf
          ? (isBroadcastMsg
            ? (source?.chatAvatar || null)
            : (source?.senderProfileImage || source?.senderAvatar || null))
          : null;
        ChatDatabase.updateChatLastMessage(normalized.chatId, {
          text: normalized.text || '',
          type: source?.messageType || source?.type || 'text',
          senderId: normalized.senderId,
          status: normalized.status || 'sent',
          createdAt: normalized.createdAt,
          serverMessageId: msgId,
        }, {
          chatType: isBroadcastMsg ? 'broadcast' : undefined,
          chatName: peerName || null,
          chatAvatar: peerAvatar,
          // Only ship a peerUser when it carries a real name/number — writing a
          // nameless JSON would occupy the fill-if-missing slot and block a
          // later, better identity from landing.
          peerUser: (!isSelf && !isBroadcastMsg && normalized.senderId && (peerName || source?.senderMobile))
            ? {
                _id: String(normalized.senderId),
                fullName: peerName,
                profileImage: peerAvatar,
                mobileNumber: source?.senderMobile || null,
              }
            : null,
        }).catch(() => {});
        // Not for the open chat — its messages are read on arrival, and the
        // +1 left SQLite with a phantom count that returned on cold start.
        if (!isSelf && !isChatOpenNow(stateRef, normalized.chatId)) {
          ChatDatabase.incrementChatUnread(normalized.chatId).catch(() => {});
        }
      }
    };

    const dispatchLastMessageStatusUpdate = (payload, fallbackStatus) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.roomId || source?.chat || source?.data?.chatId || null);
      const messageId = normalizeId(source?.messageId || source?._id || source?.data?.messageId || source?.data?._id || null);
      const messageIds = Array.isArray(source?.messageIds) ? source.messageIds : null;
      const status = normalizeMessageDeliveryStatus(source?.status || fallbackStatus);
      if (!chatId || !status) return;

      dispatch({
        type: 'UPDATE_LAST_MESSAGE_STATUS',
        payload: { chatId, status, messageId, messageIds, upToSeq: Number(source?.readUpToSeq) || null },
      });

      // Persist the bump to SQLite chat list so the tick survives reload.
      // Only updates when the row's last_message_id matches — prevents an ack
      // for an older message from overwriting a newer last-message.
      // A batch receipt names several ids; the stored last_message_id is
      // whichever alias the row was written with, so try each until one matches.
      const persistIds = [messageId, ...((messageIds || []).map((m) => normalizeId(m)))].filter(Boolean);
      if (persistIds.length) {
        (async () => {
          for (const id of [...new Set(persistIds.map(String))]) {
            if (await ChatDatabase.updateChatLastMessageStatusById(chatId, id, status).catch(() => false)) return;
          }
        })();
      }
    };

    // Persist a peer receipt onto SQLite message ROWS from the global layer, so
    // delivered/seen survive when no thread is mounted (UCL handlers only run
    // while a thread is open). Monotonic via the CDB status coalescer
    // (sent -> delivered -> seen, never backwards).
    const persistPeerReceipt = (payload, status) => {
      try {
        const source = unwrapPayload(payload);
        const ids = [];
        if (source?.messageId) ids.push(source.messageId);
        if (Array.isArray(source?.messageIds)) ids.push(...source.messageIds);
        const clean = ids.map((i) => normalizeId(i)).filter(Boolean);
        if (clean.length) {
          clean.forEach((id) => { ChatDatabase.updateMessageStatus(String(id), status).catch(() => {}); });
          return;
        }
        // Bulk-by-chat read: bounded (M-09) — seq, else the event's timestamp,
        // else the stored peer watermark (inside CDB). Never unbounded.
        const chatId = normalizeId(source?.chatId || source?.roomId || source?.chat);
        if (status === 'seen' && chatId) {
          // seq only — an ack's own timestamp is "now" and covers unseen messages
          const seq = Number(source?.readUpToSeq);
          ChatDatabase.updateAllSentMessagesInChatToSeen(chatId, currentUserIdRef.current, {
            upToSeq: seq > 0 ? seq : undefined,
          }).catch(() => {});
        }
      } catch (_) { /* best-effort */ }
    };

    const onMessageRead = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.roomId || source?.chat || null);
      // Backend sends field as `readerId`; also check legacy aliases
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      // MARK_READ clears unread badge — always do this when we read incoming messages
      if (chatId && readerId && String(readerId) === String(currentUserIdRef.current)) {
        dispatch({ type: 'MARK_READ', payload: chatId });
        return; // Don't update lastMessageStatus — this is OUR read, not the peer's
      }
      // Only update last message status to 'read' if a peer triggered it
      if (readerId && String(readerId) !== String(currentUserIdRef.current)) {
        persistPeerReceipt(payload, 'seen');
        dispatchLastMessageStatusUpdate(payload, 'read');
      }
    };
    const onMessageDelivered = (payload) => {
      persistPeerReceipt(payload, 'delivered');
      dispatchLastMessageStatusUpdate(payload, 'delivered');
    };
    const onMessageReadBulk = (payload) => {
      const source = unwrapPayload(payload);
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;
      persistPeerReceipt(payload, 'seen');
      dispatchLastMessageStatusUpdate(payload, 'read');
    };
    const onMessageReadBulkResponse = (payload) => {
      const source = unwrapPayload(payload);
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;
      dispatchLastMessageStatusUpdate(payload, 'read');
    };
    const onMessageReadResponse = (payload) => {
      const source = unwrapPayload(payload);
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;
      persistPeerReceipt(payload, 'seen');
      dispatchLastMessageStatusUpdate(payload, 'read');
    };
    const onMessageSeen = (payload) => {
      const source = unwrapPayload(payload);
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;
      persistPeerReceipt(payload, 'seen');
      dispatchLastMessageStatusUpdate(payload, 'read');
    };
    const onPresence = (payload) => handlePresenceUpdate(payload);
    const onOnline = (payload) => handlePresenceUpdate({ ...payload, status: 'online' });
    const onOffline = (payload) => handlePresenceUpdate({ ...payload, status: 'offline' });
    const onTypingStartSocket = (payload) => handleTypingStart(payload);
    const onTypingStopSocket = (payload) => handleTypingStop(payload);

    // Group typing handlers — server broadcasts group:typing:started / group:typing:stopped
    const onGroupTypingStarted = (payload) => {
      const source = unwrapPayload(payload);
      const groupId = normalizeId(source?.groupId);
      const senderId = normalizeId(source?.senderId || source?.userId);
      if (!groupId || !senderId) return;
      // Skip own typing
      if (currentUserIdRef.current && String(senderId) === String(currentUserIdRef.current)) return;
      handleTypingStart({ chatId: groupId, senderId, userId: senderId, messageType: source?.messageType });
    };
    const onGroupTypingStopped = (payload) => {
      const source = unwrapPayload(payload);
      const groupId = normalizeId(source?.groupId);
      if (!groupId) return;
      handleTypingStop({ chatId: groupId });
    };
    const onPresenceFetchResponse = (payload) => {
      const source = unwrapPayload(payload);
      const rows = source?.users || source?.presence || source || [];
      if (!Array.isArray(rows)) return;
      rows.forEach((row) => handlePresenceUpdate(row));
    };
    const onTypingIndicator = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = source?.chatId || source?.groupId;
      if (!chatId) return;

      // Skip own typing events
      const senderId = normalizeId(source?.senderId || source?.userId);
      if (senderId && currentUserIdRef.current && String(senderId) === String(currentUserIdRef.current)) return;

      if (source?.isTyping) {
        handleTypingStart({
          chatId,
          userId: source.userId || source.senderId,
          messageType: source.messageType,
        });
      } else {
        handleTypingStop({ chatId });
      }
    };
    const flushChatListUpdates = () => {
      if (chatListUpdateFlushRef.current) {
        clearTimeout(chatListUpdateFlushRef.current);
        chatListUpdateFlushRef.current = null;
      }

      const queued = chatListUpdateQueueRef.current;
      if (!Array.isArray(queued) || queued.length === 0) return;
      chatListUpdateQueueRef.current = [];

      try {
        dispatch({ type: 'APPLY_CHAT_LIST_UPDATES', payload: queued });

        queued.forEach((rawUpdate) => {
          const normalized = normalizeChatListUpdate(rawUpdate);
          if (!normalized) return;

          const { chatId, type } = normalized;
          if (type === 'typing_start') {
            clearTypingTimer(chatId);
            typingTimersRef.current[chatId] = setTimeout(() => {
              dispatch({ type: 'TYPING_STOP', payload: { chatId } });
              clearTypingTimer(chatId);
            }, TYPING_TTL);
          }

          if (type === 'new_message') {
            const existingTimer = chatHighlightTimersRef.current[chatId];
            if (existingTimer) {
              clearTimeout(existingTimer);
            }

            chatHighlightTimersRef.current[chatId] = setTimeout(() => {
              dispatch({ type: 'CLEAR_CHAT_HIGHLIGHT', payload: chatId });
              delete chatHighlightTimersRef.current[chatId];
            }, CHAT_HIGHLIGHT_TTL);
          }
        });
      } catch (error) {
        console.warn('chat:list:update flush failed', error);
      }
    };

    const onChatListUpdate = (payload) => {
      chatListUpdateQueueRef.current.push(payload);
      // A deleted last message also lands in SQLite (not just the preview).
      if (payload?.item?.lastMessage?.isDeleted === true) {
        healDeletedLastMessages([{ chatId: payload.chatId, ...payload.item }], stateRef.current?.currentUserId);
      }

      // INSTANT FLUSH for the active chat — batching this means the user
      // sees their own chat preview update 90ms late, which feels janky.
      // Other chats keep the 90ms batch to coalesce burst updates.
      const incomingChatId = normalizeId(payload?.chatId);
      // stateRef, NOT state — this closure is created once at attach time, so
      // `state.activeChatId` is frozen at its initial value (null) and the
      // instant-flush path would never trigger.
      const liveActiveChatId = stateRef.current?.activeChatId;
      const activeChatId = liveActiveChatId ? normalizeId(liveActiveChatId) : null;
      if (incomingChatId && activeChatId && incomingChatId === activeChatId) {
        flushChatListUpdates();
        return;
      }

      if (chatListUpdateFlushRef.current) {
        return;
      }

      chatListUpdateFlushRef.current = setTimeout(() => {
        flushChatListUpdates();
      }, CHAT_UPDATE_BATCH_WINDOW);
    };

    const onChatInfoResponse = (payload) => {
      const source = unwrapPayload(payload);
      const item = source?.item || source?.chat || source?.data || source;
      const chatId = normalizeId(source?.chatId || item?.chatId || item?._id);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_info',
        reason: 'chat:info:response',
        chatId,
        item: {
          ...item,
          chatId,
          timestamp: item?.timestamp || getChatTimestampIso(item),
        },
      });
    };

    const onChatPinResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_pinned',
        reason: 'chat:pin:response',
        chatId,
        item: {
          chatId,
          isPinned: true,
          pinnedAt: source?.pinnedAt || source?.data?.pinnedAt || new Date().toISOString(),
          timestamp: source?.timestamp || Date.now(),
        },
      });
    };

    const onChatUnpinResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_unpinned',
        reason: 'chat:unpin:response',
        chatId,
        item: {
          chatId,
          isPinned: false,
          pinnedAt: null,
          timestamp: source?.timestamp || Date.now(),
        },
      });
    };

    const onChatMuteResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_muted',
        reason: 'chat:mute:response',
        chatId,
        item: {
          chatId,
          isMuted: true,
          muteUntil: source?.muteUntil || source?.data?.muteUntil || null,
        },
      });
    };

    const onChatUnmuteResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_unmuted',
        reason: 'chat:unmute:response',
        chatId,
        item: {
          chatId,
          isMuted: false,
          muteUntil: null,
        },
      });
    };

    // ── Canonical mute contract (shared/muteContract.ts) ──────────────────
    // mute:updated arrives on this user's OTHER devices when a mute is set/cleared
    // anywhere; mute:sync:response answers our mute:sync on (re)connect. Both feed
    // the SAME reducer path as the legacy chat:mute responses, so the chat-row
    // mute icon + the local banner gate (AppBannerHost) stay in sync. mutedUntil
    // is epoch ms; null = unmuted.
    const applyCanonicalMute = (chatId, mutedUntil, notifyOnMention) => {
      const cid = normalizeId(chatId);
      if (!cid) return;
      if (mutedUntil == null) {
        onChatListUpdate({ type: 'chat_unmuted', reason: 'mute:updated', chatId: cid, item: { chatId: cid, isMuted: false, muteUntil: null, notifyOnMention: false } });
      } else {
        onChatListUpdate({ type: 'chat_muted', reason: 'mute:updated', chatId: cid, item: { chatId: cid, isMuted: true, muteUntil: mutedUntil, notifyOnMention: Boolean(notifyOnMention) } });
      }
    };

    const onMuteUpdated = (payload) => {
      const source = unwrapPayload(payload);
      const data = source?.data || source || {};
      applyCanonicalMute(data.chatId, data.mutedUntil, data.notifyOnMention);
    };

    const onMuteSyncResponse = (payload) => {
      const source = unwrapPayload(payload);
      const settings = source?.data?.settings || source?.settings || [];
      if (!Array.isArray(settings)) return;
      // Reconcile: any chat NOT in the active-mute list is treated as unmuted
      // (covers remote unmute + lazily-expired timed mutes).
      const mutedIds = new Set(settings.map((s) => normalizeId(s?.chatId)).filter(Boolean));
      const currentMap = stateRef.current?.chatMap || {};
      Object.keys(currentMap).forEach((cid) => {
        if (currentMap[cid]?.isMuted && !mutedIds.has(normalizeId(cid))) {
          applyCanonicalMute(cid, null, false);
        }
      });
      settings.forEach((s) => applyCanonicalMute(s?.chatId, s?.mutedUntil, s?.notifyOnMention));
    };

    const onChatArchiveResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_archived',
        reason: 'chat:archive:response',
        chatId,
        item: {
          chatId,
          isArchived: true,
        },
      });
    };

    const onChatUnarchiveResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId);
      if (!chatId) return;
      onChatListUpdate({
        type: 'chat_unarchived',
        reason: 'chat:unarchive:response',
        chatId,
        item: {
          chatId,
          isArchived: false,
        },
      });
    };

    const onChatCleared = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.data?.chatId || source?.chat || source?.roomId);
      if (!chatId) return;
      const serverClearedAt = Number(source?.clearedAt || source?.timestamp) || Date.now();

      // 1. Update the in-memory chat list preview immediately so the UI reflects
      //    the cleared state regardless of which screen the user is on.
      onChatListUpdate({
        type: 'chat_cleared',
        reason: 'chat:cleared',
        chatId,
        item: {
          chatId,
          unreadCount: 0,
          lastMessage: {
            text: 'No messages yet',
            type: 'text',
            senderId: null,
            status: null,
            createdAt: null,
            isDeleted: false,
          },
          lastMessageAt: null,
          lastMessageType: 'text',
          lastMessageSender: null,
        },
      });

      // 2. Durable cleanup — must run regardless of whether the chat screen is
      //    mounted (the per-chat useChatLogic handler runs only when the user
      //    is actively inside the chat). Without this, User B keeps the SQLite
      //    history if they're on ChatList when User A clears the chat.
      //    `performDurableChatClear` is module-level deduped, so concurrent
      //    callers (this handler + useChatLogic + REST resolution) cooperate
      //    on a single SQLite write instead of racing the lock.
      performDurableChatClear(chatId, { clearedAt: serverClearedAt }).catch(() => {});
    };

    // Bulk chat removal — fired by the "deleted chats password" panic purge:
    //   - chat:bulk:cleared:me        → my other devices remove these chats
    //   - chat:bulk:deleted:everyone  → both the requester AND the peer remove
    //                                   these chats from their lists
    // Each chat is dropped from the in-memory list (REMOVE_CHAT, which also
    // tombstones the id so a later HYDRATE_CHATS won't re-add it), its SQLite
    // row is deleted, and its local history is durably wiped.
    const onChatBulkRemoved = (payload) => {
      const source = unwrapPayload(payload);
      const rawIds = source?.chatIds || source?.data?.chatIds || [];
      const ids = (Array.isArray(rawIds) ? rawIds : [])
        .map((id) => normalizeId(id))
        .filter(Boolean);
      if (ids.length === 0) return;
      ids.forEach((chatId) => {
        dispatch({ type: 'REMOVE_CHAT', payload: chatId });
        ChatDatabase.deleteChatRow(chatId).catch(() => {});
        performDurableChatClear(chatId).catch(() => {});
      });
    };

    // Phase 10 Step 1 — chat:restored { chatIds, timestamp }: an admin brought
    // these chats back. Undo the local clear (cleared_at, tombstones, server
    // rows; unsent kept), lift the removed-chat guard, then tell ChatList to
    // re-read the list and an open chat to reload from page 1.
    const onChatRestored = (payload) => {
      const source = unwrapPayload(payload);
      const rawIds = source?.chatIds || source?.data?.chatIds || [];
      const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map((id) => normalizeId(id)).filter(Boolean))];
      if (ids.length === 0) return;
      (async () => {
        await Promise.all(ids.map((chatId) => performChatRestoreLocal(chatId).catch(() => {})));
        dispatch({ type: 'CHAT_RESTORED', payload: ids });
        DeviceEventEmitter.emit(CHAT_RESTORED_EVENT, { chatIds: ids, reloadList: true });
      })();
    };

    // Handle message:delivered:response — update last message status in chat list
    const onMessageDeliveredResponse = (payload) => {
      persistPeerReceipt(payload, 'delivered');
      dispatchLastMessageStatusUpdate(payload, 'delivered');
    };

    // Handle message:read:all:response — mark chat as fully read in list
    const onMessageReadAllResponse = (payload) => {
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.roomId || source?.chat);
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      // Only a CONFIRMED peer read turns our outgoing tick blue. Our own read-all
      // (emitted when WE open the chat) is fanned back to us — often WITHOUT a
      // readerId — so anything that isn't a confirmed peer just clears our unread
      // badge and must NOT bump the tick to 'read'.
      const isPeerRead = readerId && String(readerId) !== String(currentUserIdRef.current);
      if (!isPeerRead) {
        if (chatId) dispatch({ type: 'MARK_READ', payload: chatId });
        return;
      }
      persistPeerReceipt(payload, 'seen');
      dispatchLastMessageStatusUpdate(payload, 'read');
    };

    // Handle message:seen:response — update last message seen status
    const onMessageSeenResponse = (payload) => {
      const source = unwrapPayload(payload);
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      // Only a CONFIRMED peer read turns our outgoing tick blue. A seen-ack with
      // no readerId (or our own id) must not bump the tick — it's the echo of our
      // own chat-open read, not the peer actually seeing the message.
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;
      persistPeerReceipt(payload, 'seen');
      dispatchLastMessageStatusUpdate(payload, 'read');
    };

    // Handle message edit events — update chat list preview for both sender and receiver
    const onMessageEditedForChatList = (payload) => {
      const source = payload?.data || payload || {};
      const messageId = normalizeId(source?.messageId || source?.id || source?._id);
      const newText = source?.text || source?.newText;
      const chatId = normalizeId(source?.chatId);
      if (!messageId || !chatId || !newText) return;

      // P-A-05: refresh the displayed notification line in place (Android).
      try { require('../firebase/fcmService').refreshEditedMessageNotification(chatId, messageId, newText); } catch (_) { /* */ }

      // Queue as a message_edited chat list update so it goes through the reducer
      onChatListUpdate({
        type: 'message_edited',
        reason: 'message.edited',
        chatId,
        item: {
          chatId,
          messageId,
          lastMessage: {
            text: newText,
            serverMessageId: messageId,
            messageId,
            isEdited: true,
            editedAt: source?.editedAt || Date.now(),
          },
          lastMessageSender: source?.senderId || null,
          lastMessageAt: source?.createdAt || null,
          editedAt: source?.editedAt || Date.now(),
          isEdited: true,
        },
      });
    };

    // Receiver-side: scheduled message cancelled by sender — remove from chat list
    const onScheduledCancelled = (payload) => {
      const source = unwrapPayload(payload);
      const msgId = normalizeId(source?.messageId || source?._id || source?.id);
      if (msgId) {
        dispatch({ type: 'REMOVE_CANCELLED_SCHEDULED', payload: { messageId: msgId } });
      }
    };
    socket.on('message:scheduled:cancelled', onScheduledCancelled);
    socket.on('message:cancel:scheduled', onScheduledCancelled);
    socket.on('message:cancel:scheduled:response', onScheduledCancelled);

    // Handle message sent ACK — update chat list for BOTH scheduled and normal messages
    const onSentAckForChatList = (rawPayload) => {
      // socket.io hands the SAME object to every listener. This handler strips
      // isScheduled below; doing that on the shared object made the open
      // chat's own scheduled-ack handler (useChatLogic onScheduledSentAck,
      // registered later) see isScheduled:false and bail — the delivered
      // bubble kept its clock until the chat was reopened. Work on a copy.
      const payload = (rawPayload && typeof rawPayload === 'object')
        ? { ...rawPayload, ...(rawPayload.data && typeof rawPayload.data === 'object' ? { data: { ...rawPayload.data } } : {}) }
        : rawPayload;
      const source = unwrapPayload(payload);
      const chatId = normalizeId(source?.chatId || source?.roomId || source?.chat || source?.data?.chatId);
      const groupId = normalizeId(source?.groupId || source?.data?.groupId);
      const resolvedId = chatId || groupId;
      if (!resolvedId) return;

      // Settle the SEND first, unconditionally. The dedup below only guards the
      // chat-list preview dispatch — but it used to return BEFORE this, and the
      // server's own echo of a group message (group:message:received) routinely
      // lands a millisecond ahead of the ack and marks the id handled. The ack
      // then skipped acknowledgeMessage + outboxRemove, the outbox row survived,
      // and the worker RE-SENT the already-delivered message 4s later (verified
      // on device: resend answered `duplicate: true`). All three calls are
      // idempotent, so running them for every ack copy is safe.
      {
        const earlyClientId = normalizeId(
          source?.clientMessageId || source?.tempId
          || source?.data?.clientMessageId || source?.data?.tempId,
        );
        const earlyMsgId = normalizeId(source?.messageId || source?._id || source?.data?.messageId);
        if (earlyClientId) {
          if (earlyMsgId && earlyMsgId !== earlyClientId) {
            ChatDatabase.acknowledgeMessage(earlyClientId, earlyMsgId, source?.seq ?? source?.data?.seq).catch(() => {});
          }
          ChatDatabase.updateMessageStatus(earlyMsgId || earlyClientId, 'sent').catch(() => {});
          ChatDatabase.outboxRemove(earlyClientId).catch(() => {});
          // Step 37: the server id a running live share sends its updates with.
          if (earlyMsgId && earlyMsgId !== earlyClientId) onLiveShareAcked(earlyClientId, earlyMsgId, source);
        }
      }

      // Dedup: if this message was already processed by onGroupMessageNew, skip
      const dedupId = normalizeId(source?.messageId || source?._id || source?.data?.messageId);
      if (dedupId && handledGroupMsgIdsRef.current.has(dedupId)) return;
      if (dedupId) {
        handledGroupMsgIdsRef.current.add(dedupId);
        if (handledGroupMsgIdsRef.current.size > 2000) {
          const first = handledGroupMsgIdsRef.current.values().next().value;
          handledGroupMsgIdsRef.current.delete(first);
        }
      }
      const text = source?.text || source?.data?.text || '';
      const messageId = normalizeId(source?.messageId || source?._id || source?.data?.messageId);
      const isGroup = !!(groupId || source?.chatType === 'group' || source?.data?.chatType === 'group');

      // Reconcile the optimistic SQLite row here too — the per-screen
      // (useChatLogic) ack handler only exists while a ChatScreen is mounted,
      // so acks for sends fired elsewhere (ForwardMessageScreen) or after the
      // user backed out of the chat left the row stuck as a 'sending' temp
      // row until the next sync. Idempotent alongside the screen handler.
      const ackClientId = normalizeId(
        source?.clientMessageId || source?.tempId
        || source?.data?.clientMessageId || source?.data?.tempId,
      );
      if (ackClientId) {
        if (messageId && messageId !== ackClientId) {
          ChatDatabase.acknowledgeMessage(ackClientId, messageId, source?.seq ?? source?.data?.seq).catch(() => {});
        }
        ChatDatabase.updateMessageStatus(messageId || ackClientId, 'sent').catch(() => {});
        ChatDatabase.outboxRemove(ackClientId).catch(() => {});
      }

      // For scheduled messages: strip schedule flags
      if (source?.isScheduled) {
        // The delivery ack carries no clientMessageId, so the reconcile above
        // never ran for it: move the stored row off 'scheduled' here, or it
        // keeps its clock until that chat is opened and synced.
        if (messageId) ChatDatabase.clearScheduleData(messageId, 'sent').catch(() => {});
        if (source) { source.isScheduled = false; source.scheduleTime = null; source.status = 'sent'; }
        if (source?.data) { source.data.isScheduled = false; source.data.scheduleTime = null; }
      }

      if (isGroup) {
        const senderName = source?.senderName || source?.data?.senderName || '';
        const messageType = source?.messageType || source?.data?.messageType || 'text';
        // Build preview text — sent ACK is always our own message, so prefix with "You:"
        let previewText = text;
        if (messageType === 'image') previewText = 'Photo';
        else if (messageType === 'video') previewText = 'Video';
        else if (messageType === 'audio') previewText = 'Audio';
        else if (messageType === 'file') previewText = 'Document';
        else if (messageType === 'location') previewText = locationPreviewText(source?.data && !source?.location ? source.data : source);
        else if (messageType === 'contact') previewText = 'Contact';
        else if (messageType === 'album') previewText = text || 'Album';
        dispatch({
          type: 'INCOMING_GROUP_MESSAGE',
          payload: {
            chatId: resolvedId,
            groupId: groupId || resolvedId,
            senderId: normalizeId(source?.senderId || currentUserIdRef.current),
            senderName,
            text: `You: ${previewText}`,
            messageType,
            createdAt: source?.createdAt || source?.data?.createdAt || new Date().toISOString(),
            messageId,
            tempId: source?.tempId || source?.data?.tempId || source?.clientMessageId || source?.data?.clientMessageId,
          },
        });
      } else {
        if (source) source.status = source.status || 'sent';
        const normalized = normalizeMessagePayload(payload);
        dispatch({ type: 'INCOMING_MESSAGE', payload: normalized });
      }
    };
    socket.on('message:sent:ack', onSentAckForChatList);
    socket.on('group:message:sent', onSentAckForChatList);
    socket.on('group:message:sent:ack', onSentAckForChatList);
    socket.on('group:message:send:response', onSentAckForChatList);

    socket.on('message:new', onMessage);
    socket.on('message:received', onMessage);

    // ── Reconnect catchup ─────────────────────────────────────────────────
    // On every (re)connect, send one event listing every known chat + its
    // highest local seq. Server returns differential payload per chat in a
    // single round-trip. Covers the offline-then-online case the user
    // described (User B was offline; new messages should sync into SQLite
    // and appear instantly on reopen).
    // Chat-LIST reconcile: the seq catchup below only covers chats we already
    // know about — a BRAND-NEW chat (first message from an unknown sender)
    // whose chat:list:update was missed while the app was killed/frozen would
    // never appear until a full relogin. Pull the server's chat-list summary
    // over the socket and merge it (HYDRATE_CHATS + ChatCache.setChats both
    // merge, never wipe) so the list shows every chat with its latest recent
    // message the moment it's opened. Throttled — this walks summaries
    // server-side, so once per 30s is plenty.
    let lastListReconcileAt = 0;
    // Resolves once the list response is hydrated (or on timeout/throttle) so
    // the reconnect catch-up can await it — a chat created while offline must
    // be known before the per-chat sync derives its chat list.
    const reconcileChatList = () => new Promise((resolveDone) => {
      const now = Date.now();
      if (now - lastListReconcileAt < 30000) { resolveDone(false); return; }
      lastListReconcileAt = now;
      try {
        let settled = false;
        const finish = (response) => {
          if (settled) return;
          settled = true;
          try { socket.off('chat:list:response', finish); } catch {}
          clearTimeout(timer);
          const payload = response?.data || response || {};
          const chats = Array.isArray(payload?.chats) ? payload.chats : null;
          if (chats && chats.length > 0) {
            try { hydrateChatsRef.current?.(chats); } catch {}
            // A chat the catch-up doesn't know yet (first message from someone
            // new while we were offline) only arrives here — acknowledge its
            // latest message so that sender gets their delivered tick too.
            try {
              emitReceiptsForFetched(
                chats.map((c) => (c && c.lastMessage && typeof c.lastMessage === 'object'
                  ? { ...c.lastMessage, chatId: c.lastMessage.chatId || c.chatId || c._id, groupId: c.lastMessage.groupId || (c.chatType === 'group' ? (c.groupId || c.chatId) : null) }
                  : null)).filter(Boolean),
              );
            } catch {}
          }
          resolveDone(true);
        };
        const timer = setTimeout(() => finish(null), 20000);
        socket.on('chat:list:response', finish);
        socket.emit('chat:list', {}, finish);
      } catch { resolveDone(false); }
    });

    // The server binds socket.userId ASYNCHRONOUSLY after 'connect' — every
    // raw emit below (chat:list, message:sync:catchup, mute:sync) fired in
    // that window was rejected NOT_AUTHENTICATED server-side and NEVER
    // retried: the whole offline-window catch-up silently did nothing (the
    // "internet wapas aane par messages sync nahi hote" bug). Wait for the
    // auth bind (the 'authenticated' event flips the flag; the client's
    // AUTH_FLUSH fallback covers servers that never send it) before any round.
    // Event-driven, not a setTimeout poll: Android pauses JS timers while the
    // app is backgrounded, so a poll loop stalled the whole reconnect catch-up
    // (a message missed during a network drop never arrived until the app was
    // opened). The socket's own 'authenticated' event still fires then. The
    // timeout is only a backstop.
    const waitForSocketAuth = (timeoutMs = 15000) => new Promise((resolve) => {
      if (!socket.connected) { resolve(false); return; }
      if (isSocketAuthed()) { resolve(true); return; }
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off('authenticated', onAuth);
        socket.off('disconnect', onDrop);
        resolve(ok);
      };
      const onAuth = (response) => done(response?.status === true || isSocketAuthed());
      const onDrop = () => done(false);
      const timer = setTimeout(() => done(isSocketAuthed()), timeoutMs);
      socket.on('authenticated', onAuth);
      socket.on('disconnect', onDrop);
    });

    // Single-flight (A-12): triggers (connect, foreground, network-regain, auth
    // retry) arriving while a run is in flight set `catchupAgain` instead of
    // starting a concurrent run — concurrent rounds used to share the
    // `message:sync:catchup:response` event and could consume each other's reply.
    let catchupInFlight = false;
    let catchupAgain = false;
    let authRetryArmed = false;
    // Auth wait timed out (15s) while still connected: run again the moment
    // 'authenticated' fires (event-driven, no timer).
    const onAuthRetry = () => {
      authRetryArmed = false;
      try { socket.off('authenticated', onAuthRetry); } catch {}
      onConnectCatchup();
    };
    // Last delivered watermark announced per chat (A-10); persisted in sync_meta
    // so a restart does not re-announce every chat.
    const deliveredWmSent = new Map();
    let deliveredWmUser = null;

    const onConnectCatchup = async () => {
      if (catchupInFlight) { catchupAgain = true; return; }
      catchupInFlight = true;
      try {
        await runCatchupOnce();
      } catch (_) {
        // Best-effort — catchup is a non-essential reconciliation path.
      } finally {
        catchupInFlight = false;
        if (catchupAgain) { catchupAgain = false; onConnectCatchup(); }
      }
    };

    const runCatchupOnce = async () => {
      if (!(await waitForSocketAuth())) {
        if (socket.connected && !authRetryArmed) {
          authRetryArmed = true;
          socket.on('authenticated', onAuthRetry);
        }
        return;
      }
      // A-15: the account this run belongs to. An account switch mid-run stops
      // dispatches, receipts and cursor writes (writes are sealed separately).
      const runUser = currentUserIdRef.current || getCurrentUserId() || null;
      const sameRun = () => !runUser || String(currentUserIdRef.current || getCurrentUserId() || '') === String(runUser);
      // The list reconcile runs in PARALLEL — never ahead of the message
      // catch-up. `chat:list` measured 27s server-side (2026-09-25) while the
      // catch-up round answers in <1s; awaiting it first (20s timeout) meant a
      // message missed during a network drop surfaced ~26s after reconnect.
      // A chat CREATED while offline is only known once the list lands, so it
      // gets its own catch-up pass after the main one (below).
      const listReconciled = reconcileChatList().catch(() => false);
      // Missed CALLS while offline: the server re-rings any still-pending
      // invite to this socket (call:incoming) — pullPendingCalls previously
      // had no caller at all, so a ring that landed while offline was lost.
      // Lazy require: a top-level import would create a require cycle.
      try {
        const callSignals = require('../calls/services/callSignalService');
        callSignals.pullPendingCalls?.().catch?.(() => {});
      } catch (_) { /* calls module absent — non-fatal */ }

      // Source the chat list from BOTH the persistent DB and the live in-memory
      // map (via stateRef — NOT the stale `state` captured when this effect was
      // set up, which is empty/partial on a cold reopen). The DB list is
      // available immediately on cold start, before the in-memory chatMap has
      // finished loading, closing the race that left some chats un-synced — the
      // "missed messages sometimes don't appear on reopen" bug.
      let dbChatIds = [];
      try { dbChatIds = await ChatDatabase.getAllChatIds(); } catch (_) {}
      const memChatIds = Object.keys(stateRef.current?.chatMap || {});
      const knownChatIds = Array.from(new Set([...dbChatIds, ...memChatIds]));

      // Gather { chatId, lastSeq, mutatedSince } per chat. The mutation cursor is
      // ALWAYS sent (A-04): stored value, else a seed derived from the oldest
      // local message (see deriveMutationSeed); only a chat with no local rows
      // has nothing to mutate and omits it.
      const entriesFor = (ids) => Promise.all(ids.map(async (chatId) => {
        try {
          const lastSeq = await ChatDatabase.getLatestSeq(chatId);
          const stored = await _getMutationCursor(chatId);
          const oldestLocalTs = stored > 0 ? 0 : await ChatDatabase.getOldestMessageTimestamp(chatId);
          const mutatedSince = deriveMutationSeed({ stored, oldestLocalTs });
          return { chatId, lastSeq, ...(mutatedSince > 0 ? { mutatedSince } : {}) };
        } catch { return { chatId, lastSeq: 0 }; }
      }));

      // One catch-up round-trip. Resolves from EITHER the Socket.IO ack
      // callback (servers that honor it) or the `message:sync:catchup:response`
      // event (the wrapHandler convention) — older servers NEVER invoked the
      // ack callback, which silently killed this entire reconnect catch-up
      // path (messages that arrived while the app was killed only surfaced
      // on the next per-chat open). Whichever arrives first wins. Because the
      // run is single-flight there is one request in flight; the event path
      // additionally ignores a reply that names chats we did not ask for.
      // Resolves { chats, truncated, skippedChatIds } or null (timeout/error).
      const emitCatchupRound = (entriesArg) => new Promise((resolve) => {
        let settled = false;
        const asked = new Set(entriesArg.map((e) => e.chatId));
        const finish = (response, viaEvent) => {
          const payload = response?.data || response || {};
          if (viaEvent && Array.isArray(payload?.chats) && !payload.chats.every((c) => !c || asked.has(c.chatId))) return;
          if (settled) return;
          settled = true;
          try { socket.off('message:sync:catchup:response', onEvent); } catch {}
          clearTimeout(timer);
          resolve(Array.isArray(payload?.chats)
            ? {
              chats: payload.chats,
              truncated: payload.truncated === true,
              skippedChatIds: Array.isArray(payload.skippedChatIds) ? payload.skippedChatIds.map(String) : [],
            }
            : null);
        };
        const onEvent = (r) => finish(r, true);
        const timer = setTimeout(() => finish(null, false), 20000);
        socket.on('message:sync:catchup:response', onEvent);
        socket.emit('message:sync:catchup', { chats: entriesArg }, (r) => finish(r, false));
      });

      // Apply one round's per-chat results. Resolves { aborted, stats } where
      // stats[chatId] = { failed } (rows not committed locally).
      const processCatchupChats = async (chats) => {
        const stats = {};
        for (const entry of chats) {
          if (!entry || !entry.chatId) continue;
          if (!sameRun()) return { aborted: true, stats };
          const newMessages = Array.isArray(entry.newMessages) ? entry.newMessages : [];
          let failed = 0;

          // Persist through the writer queue — serialized, never races —
          // and acknowledge only what committed: the catch-up is how an offline
          // device receives.
          if (newMessages.length > 0) {
            const r = await persistServerMessages(newMessages, entry.chatId, runUser);
            if (r.aborted) return { aborted: true, stats };
            failed = r.failed;
          }
          stats[entry.chatId] = { failed };

          // Mutation delta — edits/deletes applied to already-stored messages
          // while we were away. Idempotent absolute-value writes, then advance
          // the per-chat mutation cursor (only when every doc applied).
          const mutated = Array.isArray(entry.mutatedMessages) ? entry.mutatedMessages : [];
          let mutErr = false;
          if (mutated.length > 0) {
            const myId = currentUserIdRef.current;
            for (const doc of mutated) {
              let kind = null;
              try { kind = await _applyMutatedDoc(doc, myId); } catch { mutErr = true; }
              // The list row isn't touched by the SQLite writes above: re-point
              // it when the hidden/deleted message was the chat's last one.
              const mutMid = normalizeId(doc?.messageId || doc?._id || doc?.id);
              if (kind === 'hide' && mutMid) {
                refreshChatPreviewAfterRemoval({
                  chatId: entry.chatId,
                  removedIds: [mutMid],
                  getListLastMessage: (cid) => stateRef.current?.chatMap?.[cid]?.lastMessage || null,
                  dispatchPreview: (p) => dispatch({ type: 'LOCAL_LAST_MESSAGE_OVERRIDE', payload: p }),
                }).catch(() => {});
              } else if (kind === 'delete' && mutMid) {
                const delBy = normalizeId(doc?.deletedBy);
                const ph = delBy && myId && delBy === normalizeId(myId) ? 'You deleted this message' : 'This message was deleted';
                dispatch({ type: 'UPDATE_LAST_MESSAGE_DELETED', payload: { chatId: entry.chatId, messageId: mutMid, placeholderText: ph } });
                ChatDatabase.markChatLastMessageDeleted(entry.chatId, mutMid, ph).catch(() => {});
              }
              // Only re-dispatch edits into the chat map; deletes must not
              // resurrect a removed row in the list.
              if (kind === 'edit') {
                const n = normalizeMessagePayload({ ...doc, chatId: doc.chatId || entry.chatId });
                dispatch({ type: 'INCOMING_MESSAGE', payload: n });
              }
            }
          }
          if (mutErr) entry.hasMoreMutations = false; // cursor held; next trigger retries
          else if (Number(entry.latestMutationAt) > 0) {
            await _setMutationCursor(entry.chatId, entry.latestMutationAt);
          }

          // Own group messages that reached delivered/read while we were away
          // (A-11). Forward-only: updateMessageStatus never downgrades.
          if (Array.isArray(entry.ownMessageStatuses)) {
            for (const o of entry.ownMessageStatuses) {
              const st = forwardOnlyStatus('sent', o?.status);
              if (!o?.messageId || !st) continue;
              ChatDatabase.updateMessageStatus(String(o.messageId), st === 'read' ? 'seen' : st).catch(() => {});
            }
          }

          // Peer's read watermark — drives our outgoing-message ticks.
          if (entry.peerReadUpToSeq) {
            // Delivered watermark comes from its own field; fall back to the
            // read seq only for servers that predate peerDeliveredUpToSeq
            // (read implies delivered, so the fallback is never wrong).
            const _peerDelSeq = Number(entry.peerDeliveredUpToSeq) || entry.peerReadUpToSeq;
            ChatDatabase.setPeerReadWatermark(entry.chatId, entry.peerReadUpToSeq, _peerDelSeq).catch(() => {});
            ChatDatabase.applyPeerWatermarkToOwnMessages(
              entry.chatId, currentUserIdRef.current, entry.peerReadUpToSeq, _peerDelSeq,
            ).then(() => applyWatermarkToChatList(entry.chatId, entry.peerReadUpToSeq, _peerDelSeq)).catch(() => {});
          }

          // Peer's chat-cleared timestamp — replay durable cleanup if
          // we missed the live event.
          if (entry.peerClearedAt) {
            try {
              const localClearedAt = (await ChatDatabase.getClearedAt(entry.chatId)) || 0;
              if (entry.peerClearedAt > localClearedAt) {
                await performDurableChatClear(entry.chatId, { clearedAt: entry.peerClearedAt });
              }
            } catch {}
          }
        }
        return { aborted: false, stats };
      };

      // Fresh chat (nothing local, lastSeq 0): the catch-up scan is ascending, so
      // it would hand back the OLDEST 200 and leave the thread without its head
      // (A-07). Bootstrap the NEWEST page with message:history instead — older
      // history is walked by the existing backward backfill — then the chat joins
      // the normal catch-up with a real cursor (watermarks, clears, mutations).
      const bootstrapNewestPage = (chatId) => new Promise((resolve) => {
        let settled = false;
        const done = (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const data = response?.data || response || {};
          resolve(Array.isArray(data?.messages) ? data.messages : null);
        };
        const timer = setTimeout(() => done(null), 12000);
        try { socket.emit('message:history', { chatId, beforeSeq: null, limit: 50 }, done); } catch { done(null); }
      }).then(async (msgs) => {
        if (!msgs || !msgs.length) return;
        await persistServerMessages(msgs, chatId, runUser);
      });

      // One chunk of chats: bounded continuation loop. The server caps each
      // round at 200 messages per chat and flags the overflow with
      // { hasMore, latestSeq }. The next cursor comes from what is COMMITTED
      // locally (A-03); a chat whose cursor did not advance stops, so the next
      // trigger retries the same cursor. Bounded to 10 rounds.
      const failedChats = new Set();
      const runChunk = async (idChunk) => {
        let pending = await entriesFor(idChunk);
        const fresh = pending.filter((e) => !(e.lastSeq > 0));
        if (fresh.length) {
          for (let i = 0; i < fresh.length; i += 5) {
            if (!sameRun()) return;
            await Promise.all(fresh.slice(i, i + 5).map((e) => bootstrapNewestPage(e.chatId).catch(() => {})));
          }
          const bootstrapped = await entriesFor(fresh.map((e) => e.chatId));
          const byId = new Map(bootstrapped.map((e) => [e.chatId, e]));
          // Still no cursor -> leave it out this run (retried next trigger)
          // rather than fall back to the oldest-first window.
          pending = pending.map((e) => byId.get(e.chatId) || e).filter((e) => e.lastSeq > 0 || !fresh.includes(e));
        }
        for (let round = 0; round < 10 && pending.length > 0; round += 1) {
          if (!sameRun()) return;
          const sentCursor = {};
          const entriesById = {};
          pending.forEach((e) => { sentCursor[e.chatId] = e.lastSeq; entriesById[e.chatId] = e; });
          const resp = await emitCatchupRound(pending);
          if (!resp) break; // timeout / old server — per-chat message:sync remains the fallback
          const { aborted, stats } = await processCatchupChats(resp.chats);
          if (aborted) return;
          const localMax = {};
          for (const c of resp.chats) {
            if (!c || !c.chatId) continue;
            const failed = stats[c.chatId]?.failed || 0;
            if (failed > 0) { failedChats.add(c.chatId); seqHoleRecheck.add(c.chatId); }
            const local = Number(await ChatDatabase.getLatestSeq(c.chatId)) || 0;
            // No failed row: the server's latestSeq is safe; any failure holds at
            // the local committed max (see effectiveLocalMax).
            localMax[c.chatId] = effectiveLocalMax({ failed, local, latestSeq: c.latestSeq });
          }
          pending = continuationEntries(resp.chats, localMax, sentCursor);
          // Server truncated the request (its per-request chat cap): re-request
          // the skipped chats in the next round (A-06).
          if (resp.truncated) pending = pending.concat(followUpEntries(resp, entriesById));
        }
      };

      // Chunk by recency (A-06): <=100 chats per request, most recently active
      // first, sequential rounds so a big account neither exceeds the server's
      // 200-chat cap nor delays the chats the user is actually looking at.
      const runCatchup = async (ids) => {
        if (!ids.length) return;
        const activity = await ChatDatabase.getChatActivityMap();
        const ordered = orderChatIdsByActivity(ids, activity);
        for (const idChunk of chunk(ordered, CATCHUP_CHUNK_SIZE)) {
          if (!sameRun()) return;
          await runChunk(idChunk);
        }
      };

      // Re-announce a delivered watermark (A-10): an ACK lost to a kill, a
      // dropped frame or a push-only arrival left the sender on one tick. For
      // every chat whose local committed max seq is above the last watermark we
      // announced, send the existing message:read:upto with deliveredUpToSeq
      // ONLY (never read). Skips chats that failed to commit rows this run.
      const announceDeliveredWatermarks = async (ids) => {
        if (deliveredWmUser !== String(runUser || '')) { deliveredWmSent.clear(); deliveredWmUser = String(runUser || ''); }
        for (const chatId of ids) {
          if (!sameRun() || !isSocketConnected()) return;
          if (!chatId || failedChats.has(chatId)) continue;
          try {
            const local = Number(await ChatDatabase.getLatestSeq(chatId)) || 0;
            if (!(local > 0)) continue;
            let last = deliveredWmSent.get(chatId);
            if (last == null) {
              last = Number(await ChatDatabase.getSyncMeta(`dlv_wm:${chatId}`)) || 0;
              deliveredWmSent.set(chatId, last);
            }
            const send = deliveredWatermarkToSend(local, last);
            if (!send) continue;
            emitSocketEvent('message:read:upto', { chatId, deliveredUpToSeq: send });
            deliveredWmSent.set(chatId, send);
            ChatDatabase.setSyncMeta(`dlv_wm:${chatId}`, send).catch(() => {});
          } catch { /* best-effort */ }
        }
      };

      await runCatchup(knownChatIds);

      // Reads requested from a notification's "Mark as read" while the socket
      // was down / the app was killed: the pushed messages are in SQLite now, so
      // emit the real read receipts (idempotent on the server).
      try { require('../firebase/messageNotificationActions').flushPendingNotificationReads(); } catch (_) { /* */ }

      // Holes BELOW the max seq: the catch-up above only asks "since
      // MAX(seq)", so a message lost before a later one arrived (see
      // fillSeqGap) stays missing forever. One range fetch per chat (1:1 and
      // group) per session — the server has holes of its own, so never retry a range.
      for (const chatId of knownChatIds) {
        if (!sameRun()) return;
        // A chat that had a row fail to commit is re-checked on EVERY trigger
        // (wider window) until its hole is gone, not once per process.
        const recheck = seqHoleRecheck.has(chatId);
        if (seqHolesChecked.has(chatId) && !recheck) continue;
        seqHolesChecked.add(chatId);
        try {
          const hole = await ChatDatabase.getRecentSeqHole(chatId, recheck ? 300 : 60);
          if (hole) fillSeqGap(chatId, hole[0], hole[1]);
          else seqHoleRecheck.delete(chatId);
        } catch { /* best-effort */ }
      }
      await announceDeliveredWatermarks(knownChatIds);

      // Chats the list reconcile just introduced (created while offline).
      await listReconciled;
      let laterDbIds = [];
      try { laterDbIds = await ChatDatabase.getAllChatIds(); } catch (_) {}
      const known = new Set(knownChatIds);
      const newChatIds = Array.from(new Set([
        ...laterDbIds, ...Object.keys(stateRef.current?.chatMap || {}),
      ])).filter((id) => id && !known.has(id));
      await runCatchup(newChatIds);
      await announceDeliveredWatermarks(newChatIds);
    };
    socket.on('connect', onConnectCatchup);
    if (socket.connected) onConnectCatchup();
    // Foreground catchup: coming back to the app with the socket still
    // "connected" (the OS froze JS but the TCP conn survived) fires NO
    // reconnect event — any message:new dropped while frozen would stay
    // missing until the next real reconnect. Run the same delta catchup on
    // every background→active transition (throttled; it's a cheap no-op when
    // nothing was missed) so the chat list is fresh the moment it's opened.
    let lastFgCatchupAt = 0;
    let prevAppState = AppState.currentState;
    const fgCatchupSub = AppState.addEventListener('change', (next) => {
      const cameForeground = /inactive|background/.test(prevAppState || '') && next === 'active';
      prevAppState = next;
      if (!cameForeground || !socket.connected) return;
      const now = Date.now();
      if (now - lastFgCatchupAt < 5000) return;
      lastFgCatchupAt = now;
      onConnectCatchup();
      onConnectScheduledSync(); // throttled inside; picks up a cancel done on another device
      onConnectLiveCatchup(); // Step 38: live shares that moved/stopped while backgrounded
    });
    // Network-regain catchup: if internet drops and returns while the app
    // stays FOREGROUNDED, socket.io usually reconnects (→ 'connect' fires),
    // but a short blip can leave the socket "connected" with events lost in
    // between — and the AppState fg-catchup never fires because the app never
    // backgrounded. Run the same delta catchup on every offline→online
    // transition (small delay lets the socket/auth settle; the catchup itself
    // waits for auth and is a cheap no-op when nothing was missed).
    let prevNetOnline = null;
    const netCatchupSub = NetInfo.addEventListener((s) => {
      const online = !!(s?.isConnected && s?.isInternetReachable !== false);
      const cameOnline = prevNetOnline === false && online;
      prevNetOnline = online;
      if (!cameOnline) return;
      setTimeout(() => { if (socket.connected) onConnectCatchup(); }, 1500);
    });
    // Hydrate mutes from the server on (re)connect — mute is a server-owned
    // per-user setting; mute:sync:response reconciles the local chat rows.
    // Waits for auth: a pre-auth mute:sync was silently dropped server-side.
    const onConnectMuteSync = () => {
      waitForSocketAuth().then((ok) => {
        if (!ok) return;
        try { socket.emit('mute:sync'); } catch { /* non-fatal */ }
      }).catch(() => {});
    };
    socket.on('connect', onConnectMuteSync);
    if (socket.connected) onConnectMuteSync();
    // Pending scheduled messages live only on the server + the sender's
    // SQLite; restore them after a reinstall / on a new phone and drop ones
    // cancelled on another device. See utils/scheduledListSync.
    const onConnectScheduledSync = () => {
      waitForSocketAuth().then((ok) => {
        if (!ok) return;
        const uid = stateRef.current?.currentUserId;
        if (uid) { syncPendingScheduled(socket, uid); return; }
        // Boot: the socket can authenticate before the store knows the user.
        setTimeout(() => {
          const later = stateRef.current?.currentUserId;
          if (later && socket.connected) syncPendingScheduled(socket, later);
        }, 4000);
      }).catch(() => {});
    };
    socket.on('connect', onConnectScheduledSync);
    if (socket.connected) onConnectScheduledSync();
    // Step 38: live-location moves/stops, app-wide (open chat or not), and a
    // one-shot catch-up of shares that still look live after a reconnect.
    const onLiveLocationUpdated = (payload) => { try { onRemoteLiveUpdate(payload); } catch (_) {} };
    socket.on('location:live:updated', onLiveLocationUpdated);
    const onConnectLiveCatchup = () => {
      waitForSocketAuth().then((ok) => { if (ok) catchUpAllLiveLocations().catch(() => {}); }).catch(() => {});
    };
    socket.on('connect', onConnectLiveCatchup);
    if (socket.connected) onConnectLiveCatchup();
    socket.on('message:delivered', onMessageDelivered);
    socket.on('message:delivered:response', onMessageDeliveredResponse);
    socket.on('message:seen', onMessageSeen);
    socket.on('message:seen:response', onMessageSeenResponse);
    socket.on('message:read', onMessageRead);
    socket.on('message:read:response', onMessageReadResponse);
    socket.on('message:read:bulk', onMessageReadBulk);
    socket.on('message:read:bulk:response', onMessageReadBulkResponse);
    // ack events sent by server to the ORIGINAL MESSAGE SENDER when peer reads messages
    socket.on('message:read:bulk:ack', onMessageReadBulk);
    socket.on('message:read:all', onMessageReadAllResponse);
    socket.on('message:read:all:response', onMessageReadAllResponse);
    socket.on('message:read:all:ack', onMessageReadAllResponse);

    socket.on('presence:update', onPresence);
    socket.on('presence:subscribed:update', onPresence);
    socket.on('presence:get:response', onPresence);
    socket.on('presence:fetch:response', onPresenceFetchResponse);
    socket.on('user:online', onOnline);
    socket.on('user:offline', onOffline);

    socket.on('typing:start', onTypingStartSocket);
    socket.on('typing:stop', onTypingStopSocket);
    socket.on('typing:indicator', onTypingIndicator);
    socket.on('group:typing:started', onGroupTypingStarted);
    socket.on('group:typing:stopped', onGroupTypingStopped);
    socket.on('group:typing:start', onGroupTypingStarted);
    socket.on('group:typing:stop', onGroupTypingStopped);
    socket.on('chat:list:update', onChatListUpdate);

    // Admin (de)activated or rebranded a broadcast channel. Inactive → drop it
    // from the chat list + SQLite (it must not be shown); active → refresh its
    // name/avatar/verified badge live.
    const onBroadcastChannelUpdated = (payload) => {
      const data = payload?.data || payload || {};
      const ch = data.channel || {};
      const channelId = normalizeId(ch.channelId || ch.chatId || ch._id || data.channelId);
      if (!channelId) return;
      const isActive = data.isActive;
      dispatch({
        type: 'UPDATE_BROADCAST_CHANNEL',
        payload: { channelId, isActive, chatName: ch.name, chatAvatar: ch.avatarUrl, isVerified: ch.isVerified },
      });
      // An open ChatScreen renders from a static chatData snapshot — re-emit
      // locally so its header rebrands live too.
      DeviceEventEmitter.emit('broadcast:channel:updated', {
        channelId,
        chatName: ch.name,
        chatAvatar: ch.avatarUrl ?? null,
        isVerified: ch.isVerified,
        isActive,
      });
      if (isActive === false) {
        try { ChatDatabase.deleteChatRow(channelId); } catch (e) { /* best-effort */ }
      } else {
        // Persist the rebrand — the chat list boots from SQLite, so without
        // this a cold start shows the old name/logo until the next API sync.
        try {
          ChatDatabase.updateChatGroupMeta(channelId, { name: ch.name, avatar: ch.avatarUrl });
        } catch (e) { /* best-effort */ }
      }
    };
    socket.on('broadcast:channel_updated', onBroadcastChannelUpdated);

    // Peer's read watermark — drives the sender-side tick from gray → blue
    // without N per-message events. Body: { chatId, readerId, readUpToSeq,
    // deliveredUpToSeq }. We store it on the chat row so any message with
    // seq <= readUpToSeq renders as read.
    const onPeerReadWatermark = (payload) => {
      const data = payload?.data || payload || {};
      const chatId = normalizeId(data?.chatId);
      if (!chatId) return;
      const readUpTo = Number(data?.readUpToSeq) || 0;
      const delUpTo  = Number(data?.deliveredUpToSeq) || 0;
      // Our own echo (readerId === me) is OUR read, never the peer's watermark:
      // storing it would blue our outgoing ticks for messages nobody read.
      const _wmReader = data?.readerId || data?.userId;
      const _wmIsOwnEcho = Boolean(_wmReader) && String(_wmReader) === String(currentUserIdRef.current);
      if (_wmIsOwnEcho) return;
      ChatDatabase.setPeerReadWatermark(chatId, readUpTo, delUpTo).catch(() => {});
      // Persist onto our own outgoing ROWS (monotonic) so ticks survive without
      // a mounted thread.
      ChatDatabase.applyPeerWatermarkToOwnMessages(chatId, currentUserIdRef.current, readUpTo, delUpTo)
        .then(() => applyWatermarkToChatList(chatId, readUpTo, delUpTo))
        .catch(() => {});
      // Tell the in-memory reducer too so open chat lists redraw ticks now.
      dispatch({
        type: 'APPLY_CHAT_LIST_UPDATES',
        payload: [{
          chatId,
          type: 'peer_read_watermark',
          item: { peerReadUpToSeq: readUpTo, peerDeliveredUpToSeq: delUpTo },
          timestamp: Date.now(),
        }],
      });
    };
    socket.on('message:read:upto', onPeerReadWatermark);

    // ─── VIEW ONCE — status flips ─────────────────────────────────────────
    // viewonce:opened → sender bubble flips to "Opened" (and the opener's own
    // linked devices lock their copy). viewonce:expired → media deleted /
    // 14-day window elapsed. Both persist into the row's payload JSON via the
    // serialized writer, then nudge any open thread to re-read SQLite.
    const onViewOnceOpened = (payload) => {
      const data = payload?.data || payload || {};
      const messageId = normalizeId(data?.messageId);
      if (!messageId) return;
      const selfId = normalizeId(currentUserIdRef.current);
      const patch = {
        openedCount: data.openedCount != null ? Number(data.openedCount) : undefined,
        totalRecipients: data.totalRecipients != null ? Number(data.totalRecipients) : undefined,
        ...(selfId && normalizeId(data.userId) === selfId
          ? { myStatus: 'opened', openedAt: data.openedAt || new Date().toISOString() }
          : {}),
      };
      // Try the server id first; the sender's row may still be keyed only by
      // its client id (ack race) — the second call no-ops when the first hit.
      const clientId = normalizeId(data?.clientMessageId);
      ChatDatabase.updateMessageViewOnce(messageId, patch)
        .catch(() => {})
        .then(() => (clientId && clientId !== messageId
          ? ChatDatabase.updateMessageViewOnce(clientId, patch).catch(() => {})
          : null))
        .finally(() => {
          if (data.chatId) DeviceEventEmitter.emit('chat:thread:update', { chatId: normalizeId(data.chatId) });
        });
    };
    const onViewOnceExpired = (payload) => {
      const data = payload?.data || payload || {};
      const messageId = normalizeId(data?.messageId);
      if (!messageId) return;
      const clientId = normalizeId(data?.clientMessageId);
      ChatDatabase.updateMessageViewOnce(messageId, { mediaDeleted: true, myStatus: 'expired' })
        .catch(() => {})
        .then(() => (clientId && clientId !== messageId
          ? ChatDatabase.updateMessageViewOnce(clientId, { mediaDeleted: true, myStatus: 'expired' }).catch(() => {})
          : null))
        .finally(() => {
          if (data.chatId) DeviceEventEmitter.emit('chat:thread:update', { chatId: normalizeId(data.chatId) });
        });
    };
    socket.on('viewonce:opened', onViewOnceOpened);
    socket.on('viewonce:expired', onViewOnceExpired);

    socket.on('message:edit:response', onMessageEditedForChatList);
    socket.on('message:edited', onMessageEditedForChatList);
    socket.on('chat:info:response', onChatInfoResponse);
    socket.on('chat:pin:response', onChatPinResponse);
    socket.on('chat:unpin:response', onChatUnpinResponse);
    socket.on('chat:mute:response', onChatMuteResponse);
    socket.on('chat:unmute:response', onChatUnmuteResponse);
    socket.on('mute:updated', onMuteUpdated);
    socket.on('mute:sync:response', onMuteSyncResponse);
    socket.on('chat:archive:response', onChatArchiveResponse);
    // Chat lock (Step 29): the lock list follows the account across devices.
    // A reconnect may have missed chat:lock:updated, so re-read the list then.
    const onChatLockUpdated = (payload) => applyChatLockUpdate(payload);
    const onLockSocketAuthed = () => { refreshChatLocks(); };
    socket.on('chat:lock:updated', onChatLockUpdated);
    socket.on('authenticated', onLockSocketAuthed);
    socket.on('chat:unarchive:response', onChatUnarchiveResponse);
    socket.on('chat:cleared:me', onChatCleared);
    socket.on('chat:cleared:everyone', onChatCleared);
    socket.on('chat:bulk:cleared:me', onChatBulkRemoved);
    socket.on('chat:bulk:deleted:everyone', onChatBulkRemoved);
    socket.on('chat:restored', onChatRestored);

    // ─── GROUP MESSAGE LISTENERS (chat list updates) ───

    const onGroupMessageNew = (payload) => {
      const data = payload?.data || payload;
      // Block cancelled/failed messages from updating group chat list
      if (data?.status === 'cancelled' || data?.status === 'failed') return;
      // Block scheduled/processing ONLY if scheduleTime is still in the future
      if (data?.status === 'scheduled' || data?.status === 'processing') {
        const st = data?.scheduleTime || data?.schedule_time;
        const stMs = st ? new Date(st).getTime() : 0;
        const isDeliveryNow = data?.isScheduled === false || !st || !Number.isFinite(stMs) || stMs <= Date.now() + 5000;
        if (!isDeliveryNow) return;
      }

      // Dedup: skip if already processed (prevents double unread count from new + received)
      const dedupId = normalizeId(data?.messageId || data?._id || data?.id);
      if (dedupId) {
        if (handledGroupMsgIdsRef.current.has(dedupId)) return;
        handledGroupMsgIdsRef.current.add(dedupId);
        // Evict old entries to prevent memory leak
        if (handledGroupMsgIdsRef.current.size > 2000) {
          const first = handledGroupMsgIdsRef.current.values().next().value;
          handledGroupMsgIdsRef.current.delete(first);
        }
      }

      // Block isScheduled on receiver side only if scheduleTime is still in the future
      // normalizeId on BOTH sides: the server sometimes sends senderId as a
      // populated object, and String({...}) is "[object Object]" — which never
      // equals our id, so our OWN echo looked like an incoming message and the
      // `!isSelf` upsert below wrote it as a second row beside the optimistic
      // one (two bubbles for one send until the next reconcile).
      const isSelf = Boolean(data?.senderId) && Boolean(currentUserIdRef.current)
        && normalizeId(data.senderId) === normalizeId(currentUserIdRef.current);
      if (!isSelf && data?.isScheduled) {
        const st = data?.scheduleTime || data?.schedule_time;
        const stMs = st ? new Date(st).getTime() : 0;
        if (Number.isFinite(stMs) && stMs > Date.now() + 5000) return;
        // scheduleTime passed — strip flags, allow through
        data.isScheduled = false;
        data.scheduleTime = null;
        data.scheduleTimeLabel = null;
      }
      const groupId = normalizeId(data?.groupId);
      const chatId = normalizeId(data?.chatId) || groupId; // fallback chatId to groupId
      if (!chatId && !groupId) return;

      const senderId = normalizeId(data?.senderId);

      // Resolve senderName: payload may not include it, so look up from group members in chatMap
      let senderName = data?.senderName || data?.sender?.fullName || '';
      if (!senderName && senderId) {
        const currentState = stateRef.current;
        const resolvedKey = (chatId && currentState.chatMap[chatId])
          ? chatId
          : (groupId && currentState.chatMap[groupId])
            ? groupId
            : findChatIdByGroupId(currentState.chatMap, groupId || chatId);
        const groupEntry = resolvedKey ? currentState.chatMap[resolvedKey] : null;
        if (groupEntry) {
          const members = Array.isArray(groupEntry.members) ? groupEntry.members : (Array.isArray(groupEntry.participants) ? groupEntry.participants : []);
          const member = members.find((m) => {
            const mId = normalizeId(m?.userId || m?._id || m?.id);
            return mId && mId === String(senderId);
          });
          senderName = member?.fullName || member?.username || member?.name || '';
        }
      }

      const text = data?.text || '';
      const messageType = data?.messageType || data?.type || 'text';
      // Handle both ISO string (createdAt) and epoch ms (sentAt) timestamps
      const rawTimestamp = data?.createdAt || data?.sentAt || data?.timestamp;
      const createdAt = rawTimestamp
        ? (typeof rawTimestamp === 'number' ? new Date(rawTimestamp).toISOString() : rawTimestamp)
        : new Date().toISOString();

      // Build preview text for chat list
      const isSystemMsg = messageType === 'system';
      let previewText = text;
      if (messageType === 'image') previewText = 'Photo';
      else if (messageType === 'video') previewText = 'Video';
      else if (messageType === 'audio') previewText = 'Audio';
      else if (messageType === 'file') previewText = 'Document';
      else if (messageType === 'location') previewText = locationPreviewText(data);
      else if (messageType === 'contact') previewText = 'Contact';
      else if (messageType === 'album') previewText = text || 'Album';

      // System messages show as-is (no sender prefix)
      const fullPreview = isSystemMsg ? previewText : (senderName ? `${senderName}: ${previewText}` : previewText);

      const resolvedMessageId = normalizeId(data?.messageId || data?._id);

      // Auto-download for group media whose chat is closed (Step 17). Group
      // messages arrive here, not through the message:new path above, so a
      // closed group never auto-downloaded before. The gate inside skips own,
      // deleted, view once, unavailable, gallery-deleted, paused, cancelled
      // and already-downloaded media; MediaDownloadManager dedupes with the
      // open-chat trigger.
      if (!isSelf && !isSystemMsg) {
        maybeAutoDownloadIncomingMedia({ ...data, groupId: groupId || data?.groupId, chatId });
      }

      dispatch({
        type: 'INCOMING_GROUP_MESSAGE',
        payload: {
          chatId,
          groupId,
          senderId,
          senderName,
          text: fullPreview,
          messageType,
          createdAt,
          messageId: resolvedMessageId,
          tempId: data?.tempId,
          // Group metadata for restoring a locally-deleted chat with correct name/image.
          groupName: data?.groupName || data?.group?.name || null,
          groupAvatar: data?.groupAvatar || data?.group?.avatar || null,
          groupDescription: data?.groupDescription || data?.group?.description || null,
          // "X added Y" etc. — the chat-list row renders the names locally.
          systemEvent: (data?.systemEvent && typeof data.systemEvent === 'object') ? data.systemEvent : null,
        },
      });

      // Delivery receipt is emitted AFTER the row is persisted (see the upsert
      // .then below): "delivered" must mean "stored on this device". On a
      // failed write nothing is emitted, so the server still counts it
      // undelivered and reconnect catch-up redelivers it.

      // Persist to SQLite so messages are available when ChatScreen opens later
      if (resolvedMessageId && !isSelf) {
        const ts = rawTimestamp
          ? (typeof rawTimestamp === 'number' ? rawTimestamp : new Date(rawTimestamp).getTime())
          : Date.now();
        // Reply data — UUID id + replyPreview snapshot (see utils/replyFields).
        const replyFields = extractReplyFields(data);
        const {
          replyToMessageId, replyPreviewText, replyPreviewType, replyPreviewThumbnail,
        } = replyFields;
        // Sender name falls back to the group member list below.
        const { replySenderId } = replyFields;
        let { replySenderName } = replyFields;
        if (!replySenderName && replySenderId) {
          const currentState = stateRef.current;
          if (currentState.currentUserId && String(replySenderId) === String(currentState.currentUserId)) {
            replySenderName = 'You';
          } else if (groupEntry) {
            const mbrs = Array.isArray(groupEntry.members) ? groupEntry.members : (Array.isArray(groupEntry.participants) ? groupEntry.participants : []);
            const rm = mbrs.find((m) => {
              const mId = normalizeId(m?.userId || m?._id || m?.id);
              return mId && String(mId) === String(replySenderId);
            });
            replySenderName = rm?.fullName || rm?.username || rm?.name || null;
          }
        }

        // Seq gap check for groups (A-16) — read the local max BEFORE this row is written.
        {
          const liveGrpSeq = Number(data?.seq);
          const gapChat = chatId || groupId;
          if (Number.isFinite(liveGrpSeq) && liveGrpSeq > 1 && gapChat) {
            ChatDatabase.getLatestSeq(gapChat)
              .then((localMax) => {
                const max = Number(localMax) || 0;
                if (max > 0 && liveGrpSeq > max + 1) fillSeqGap(gapChat, max + 1, liveGrpSeq - 1);
              })
              .catch(() => {});
          }
        }

        ChatDatabase.upsertMessage({
          id: resolvedMessageId,
          serverMessageId: resolvedMessageId,
          // Dedupe bridges (cleanBeforeUpsert rule 0), same as the 1:1 path: a
          // row stored under the Mongo _id or the send's idempotency key by
          // another ingest path is replaced instead of duplicated.
          mongoId: data?._id ? normalizeId(data._id) : null,
          clientMessageId: data?.clientMessageId || data?.clientId || null,
          tempId: data?.tempId || null,
          // A-05: persist the server seq so getLatestSeq() advances for groups too.
          seq: (data?.seq != null && !Number.isNaN(Number(data.seq))) ? Number(data.seq) : null,
          chatId: chatId || groupId,
          groupId: groupId || chatId,
          senderId,
          senderName: senderName || null,
          text: text || '',
          type: messageType || 'text',
          status: data?.status || 'sent',
          timestamp: ts,
          createdAt,
          synced: 1,
          // View-once rows are metadata-only — no url/preview/mediaId.
          mediaUrl: data?.isViewOnce ? null : (data?.mediaUrl || null),
          mediaType: data?.mediaType || data?.fileCategory
            || (['image', 'video', 'audio', 'file', 'album'].includes(data?.messageType || data?.type)
              ? (data?.messageType || data?.type) : null),
          previewUrl: data?.isViewOnce ? null : (data?.mediaThumbnailUrl || data?.previewUrl || null),
          mediaId: data?.isViewOnce ? null : (data?.mediaId || null),
          isViewOnce: Boolean(data?.isViewOnce),
          viewOnce: (data?.viewOnce && typeof data.viewOnce === 'object') ? data.viewOnce : null,
          mediaMeta: data?.mediaMeta || null,
          // Step 35: server `location` (kind/name/live fields) — payload JSON.
          location: (data?.location && typeof data.location === 'object') ? data.location : null,
          templateParts: (data?.templateParts && typeof data.templateParts === 'object') ? data.templateParts : null,
          // Album fields — survive the SQLite round-trip via payload JSON
          mediaGroupId: data?.mediaGroupId || null,
          mediaItems: Array.isArray(data?.mediaItems) ? data.mediaItems : null,
          ...pickMediaAvailability(data),
          // Group system event — lets the thread render "X added Y" with names
          // resolved from THIS device's address book instead of the frozen
          // account-name text the server had to bake in. Also rides the payload
          // JSON, so it survives the SQLite round-trip.
          systemEvent: (data?.systemEvent && typeof data.systemEvent === 'object') ? data.systemEvent : null,
          // Download-ticks marker — payload-only, see ChatDatabase.
          ...(data?.downloadGate === true ? { downloadGate: true } : {}),
          // Group call log details (duration/outcome).
          callDetails: data?.callDetails
            || ((data?.messageType || data?.type) === 'call' ? data?.payload : null) || null,
          // @mentions — a group thread is where they actually get used, and
          // this is the write that lands when the thread is not open. Without
          // it the row reloads as flat text and the highlight the sender saw
          // never reaches anyone else.
          mentions: normalizeMentions(data),
          replyToMessageId: replyToMessageId || null,
          replyPreviewText: replyPreviewText || null,
          replyPreviewType: replyPreviewType || null,
          replySenderName: replySenderName || null,
          replySenderId: replySenderId || null,
          replyPreviewThumbnail: replyPreviewThumbnail || null,
          contact: data?.contact ? JSON.stringify(data.contact) : null,
          forwardedFrom: data?.forwardedFrom || null,
        }).then((r) => {
          // Receipt only for a row that really committed (A-02).
          if (!isSystemMsg && !(r?.failedIds?.length) && r !== undefined) {
            emitDeliveryReceipt({ isGroup: true, messageId: resolvedMessageId, groupId });
          }
        }).catch(() => {});

        // Save reply data to permanent reply table
        if (replyToMessageId && resolvedMessageId) {
          ChatDatabase.saveReplyData(resolvedMessageId, {
            replyToMessageId,
            replyPreviewText,
            replyPreviewType,
            replySenderName,
            replySenderId,
          }).catch(() => {});
        }

        // Update chatlist in SQLite — last message + unread count
        const chatKey = chatId || groupId;
        ChatDatabase.updateChatLastMessage(chatKey, {
          text: fullPreview,
          type: messageType,
          senderId,
          senderName,
          status: data?.status || 'sent',
          createdAt,
          serverMessageId: resolvedMessageId,
          // Group notice ("X added Y") — persisted so the cold-start list
          // renders the names locally instead of the server's frozen text.
          systemEvent: (data?.systemEvent && typeof data.systemEvent === 'object') ? data.systemEvent : null,
        }, {
          // Seed a correct GROUP row if it was deleted locally, so it restores
          // with the real name/image instead of a blank "private" placeholder.
          isGroup: true,
          groupId: groupId || chatKey,
          chatName: data?.groupName || data?.group?.name || null,
          chatAvatar: data?.groupAvatar || data?.group?.avatar || null,
          group: { _id: groupId || chatKey, name: data?.groupName || data?.group?.name || null, avatar: data?.groupAvatar || data?.group?.avatar || null, description: data?.groupDescription || data?.group?.description || null },
        }).catch(() => {});
        if (!isChatOpenNow(stateRef, chatKey)) {
          ChatDatabase.incrementChatUnread(chatKey).catch(() => {});
        }
      }
    };

    socket.on('group:message:new', onGroupMessageNew);
    socket.on('group:message:received', onGroupMessageNew);

    // ─── GROUP MESSAGE DELETE (chat list update) ───
    // Only listen to the broadcast event (group:message:deleted).
    // group:message:delete:success is sender-only confirmation — not needed here
    // because the sender's chat screen already updated optimistically.
    const onGroupMessageDeleteForChatList = (payload) => {
      const source = payload?.data || payload;
      if (source?.status === false) return;

      const messageId = normalizeId(source?.messageId || source?._id || source?.id);
      const groupId = normalizeId(source?.groupId || source?.group?._id);
      const chatId = normalizeId(source?.chatId) || groupId;
      if (!messageId || !chatId) return;

      const isEveryoneDel = Boolean(source?.deleteForEveryone);
      if (!isEveryoneDel) {
        // Group "delete for me": the server sends no message:hidden for groups,
        // only this event (deleteForEveryone:false) and only to the deleter's
        // own devices. Done on ANOTHER device of ours while this group is
        // closed, nothing removed it from SQLite. Same app-wide path as 1:1
        // message:hidden (utils/hiddenMessageSync). Someone else's
        // delete-for-me never changes our copy.
        const forMeBy = normalizeId(source?.deletedBy || source?.userId);
        const myId = normalizeId(stateRef.current?.currentUserId);
        if (forMeBy && myId && forMeBy === myId) {
          applyHiddenToStore({ messageId, chatId, deletedBy: forMeBy }, {
            currentUserId: myId,
            listLastMessageFor: (cid) => {
              const map = stateRef.current?.chatMap || {};
              const entry = map[cid] || Object.values(map).find((c) => (
                String(c?.chatId || '') === cid || String(c?._id || '') === cid
                || String(c?.groupId || c?.group?._id || '') === cid
              ));
              return entry?.lastMessage || null;
            },
            dispatchPreview: (p) => dispatch({ type: 'LOCAL_LAST_MESSAGE_OVERRIDE', payload: p }),
          }).catch(() => {});
        }
        return;
      }

      // P-A-05: the deleted message must leave the tray too.
      try { require('../firebase/fcmService').dismissDeletedMessageNotification(chatId, messageId); } catch (_) { /* */ }

      const deletedBy = normalizeId(source?.deletedBy || source?.senderId || source?.userId);
      const placeholderText = deletedBy && deletedBy === stateRef.current?.currentUserId
        ? 'You deleted this message'
        : 'This message was deleted';

      // Update chat list preview if this was the last message
      dispatch({
        type: 'UPDATE_LAST_MESSAGE_DELETED',
        payload: { chatId, messageId, placeholderText },
      });

      // Persist message deletion to SQLite
      ChatDatabase.markMessageDeleted(messageId, deletedBy, placeholderText).catch(() => {});

      // Update the SQLite chats row ONLY if the deleted message is the current
      // last message (guarded inside markChatLastMessageDeleted). The old
      // unguarded updateChatLastMessage call rewrote the preview, nulled
      // last_message_id, and bumped last_message_at to "now" for deletes of
      // OLDER messages too — wrong preview + wrong chat ordering on next cold
      // start for every group member.
      ChatDatabase.markChatLastMessageDeleted(chatId, messageId, placeholderText).catch(() => {});
    };
    socket.on('group:message:deleted', onGroupMessageDeleteForChatList);

    // ─── 1:1 MESSAGE DELETE-FOR-EVERYONE (SQLite, app-wide) ───
    // useChatLogic only hears deletes while THAT chat is open; a delete that
    // arrived on the chat list never reached SQLite, so reopening the chat
    // still showed the message. See utils/privateDeleteSync.
    const onPrivateDeleteForStore = (payload) => {
      applyEveryoneDeleteEvent(payload, stateRef.current?.currentUserId);
    };
    socket.on('message:delete', onPrivateDeleteForStore);
    socket.on('message:delete:everyone', onPrivateDeleteForStore);
    socket.on('message:deleted', onPrivateDeleteForStore);

    // ─── "DELETE FOR ME" FROM ANOTHER DEVICE (message:hidden, app-wide) ───
    // Sent to this user's own devices only. Removes the row from SQLite (and
    // registers it so a later sync can't bring it back) and re-points the
    // chat-list preview when it was the last message. The open chat removes
    // its row via its own listener in useChatLogic. See utils/hiddenMessageSync.
    const onMessageHiddenForStore = (payload) => {
      const hidden = parseHiddenPayload(payload);
      if (!hidden) return;
      applyHiddenToStore(hidden, {
        currentUserId: stateRef.current?.currentUserId,
        listLastMessageFor: (cid) => {
          const map = stateRef.current?.chatMap || {};
          const entry = map[cid] || Object.values(map).find((c) => (
            String(c?.chatId || '') === cid || String(c?._id || '') === cid
            || String(c?.groupId || c?.group?._id || '') === cid
          ));
          return entry?.lastMessage || null;
        },
        dispatchPreview: (p) => dispatch({ type: 'LOCAL_LAST_MESSAGE_OVERRIDE', payload: p }),
      }).catch(() => {});
    };
    socket.on('message:hidden', onMessageHiddenForStore);

    // ─── REACTIONS WHILE THE CHAT IS CLOSED (SQLite, app-wide) ───
    // useChatLogic only hears reactions while THAT chat is open, so a reaction
    // made while it was closed — by the peer, a group member, or me on the web
    // — was lost until a full re-fetch. Write it to the stored row; the open
    // chat is skipped (its own listener already applies it). Own events are
    // applied unless this phone's own tap is still in flight. utils/reactionSync.
    const reactionStoreOpts = (forcedAction) => ({
      currentUserId: stateRef.current?.currentUserId,
      isChatOpen: (cid) => isChatOpenNow(stateRef, cid),
      forcedAction,
    });
    const onGroupReactionForStore = (payload) => {
      applyReactionEventToStore(payload, reactionStoreOpts(null)).catch(() => {});
    };
    const onPrivateReactionAddedForStore = (payload) => {
      applyReactionEventToStore(payload, reactionStoreOpts('add')).catch(() => {});
    };
    const onPrivateReactionRemovedForStore = (payload) => {
      applyReactionEventToStore(payload, reactionStoreOpts('remove')).catch(() => {});
    };
    const GROUP_REACTION_EVENTS = [
      'group:message:reaction', 'group:message:reaction:update', 'group:message:reacted',
      'group:reaction', 'group:reaction:update',
    ];
    GROUP_REACTION_EVENTS.forEach((ev) => socket.on(ev, onGroupReactionForStore));
    socket.on('message:reaction:added', onPrivateReactionAddedForStore);
    socket.on('message:reaction', onPrivateReactionAddedForStore);
    socket.on('message:reaction:removed', onPrivateReactionRemovedForStore);

    // ─── CHAT-LIST REACTION LINE ───
    // {chatId, timestamp, lastReaction | null}. utils/chatListReaction.
    const onChatListReaction = (payload) => {
      const src = unwrapPayload(payload) || {};
      if (!src?.chatId && !src?.groupId) return;
      if (!Object.prototype.hasOwnProperty.call(src, 'lastReaction')) return;
      dispatch({
        type: 'SET_CHAT_LAST_REACTION',
        payload: { chatId: src.chatId, groupId: src.groupId, lastReaction: src.lastReaction, timestamp: src.timestamp },
      });
    };
    socket.on('chat:list:reaction', onChatListReaction);

    // ─── GROUP SOCKET LISTENERS ───

    // Confirmation: you successfully joined a group
    const onGroupJoined = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      console.log('📥 [GROUP] Joined group:', groupId);
      // If the user had previously left / been removed, clear the inactive flag
      // so the group can receive messages and the input is re-enabled.
      dispatch({ type: 'GROUP_MEMBERSHIP_RESTORED', payload: { groupId } });

      // Determine creator name for the system message
      const creatorName = data?.createdByName || data?.creatorName || data?.username || data?.fullName || '';
      const groupName = data?.groupName || data?.name || '';
      const systemText = creatorName
        ? `${creatorName} created group "${groupName || 'this group'}"`
        : `Group "${groupName || ''}" created`;

      // Show "X created this group" system message in chat list
      dispatch({
        type: 'INCOMING_GROUP_MESSAGE',
        payload: {
          chatId: groupId,
          groupId,
          senderId: null,
          senderName: null,
          text: systemText,
          messageType: 'system',
          createdAt: data?.joinedAt ? new Date(data.joinedAt).toISOString() : new Date().toISOString(),
          messageId: data?.messageId || `sys_created_${groupId}`,
        },
      });
    };

    // Confirmation: you successfully left a group
    const onGroupLeft = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      console.log('📥 [GROUP] Left group:', groupId);
      // Mark inactive (blocks sending + receiving) then remove from chat list
      dispatch({ type: 'GROUP_MEMBERSHIP_ENDED', payload: { groupId } });
      dispatch({ type: 'REMOVE_CHAT', payload: groupId });
    };

    // Broadcast: another member joined the group
    const onGroupMemberJoined = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      const memberName = data?.username || data?.fullName || data?.name || '';
      // Membership-only update (member list / count). The chat-thread and
      // chat-list line for a real membership change is delivered by the server
      // as a durable, seq-ordered system message (`members_added` and friends),
      // so we do NOT inject an ephemeral one here — exactly the rule
      // onGroupMemberLeft below already follows.
      //
      // This event is re-emitted on reconnect and group sync, so the ephemeral
      // line that used to be dispatched here re-wrote the chat-list preview to
      // "X joined" long after the fact, and its thread counterpart persisted a
      // fresh duplicate row every time.
      dispatch({
        type: 'GROUP_MEMBER_JOINED',
        payload: { groupId, userId, username: memberName, timestamp: data?.timestamp },
      });
    };

    // Broadcast: another member left the group
    const onGroupMemberLeft = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      // Membership-only update (member list / count). The "X left" chat-thread +
      // chat-list line is delivered by the server as a durable, seq-ordered system
      // message on `group:message:received`, so we do NOT inject an ephemeral one
      // here (it would duplicate the persisted line and vanish on reload).
      dispatch({
        type: 'GROUP_MEMBER_LEFT',
        payload: { groupId, userId },
      });
    };

    // Confirmation: you left all groups
    const onGroupLeaveAllSuccess = (payload) => {
      const data = payload?.data || payload;
      const leftGroupIds = Array.isArray(data?.groupIds) ? data.groupIds : [];
      console.log('📥 [GROUP] Left all groups:', data?.leftGroups || leftGroupIds.length || 0);
      // Remove specific group IDs if provided, otherwise will refresh on next hydrate
      leftGroupIds.forEach((gid) => {
        const id = normalizeId(gid);
        if (id) dispatch({ type: 'REMOVE_CHAT', payload: id });
      });
    };

    // ─── GROUP MEMBER MANAGEMENT LISTENERS ───

    // Broadcast: member was added to the group.
    // Two server shapes land here: the room broadcast `group:member:added`
    // carries a single `addedUserId`, while the sender ack
    // `group:member:add:success` carries `addedMembers: [{ userId, role }]`.
    // (`userId` is kept as a fallback for older payloads.)
    const onGroupMemberAdded = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      const added = [];
      const singleId = normalizeId(data?.addedUserId || data?.userId);
      if (singleId) {
        added.push({
          userId: singleId,
          username: data?.username || data?.fullName || data?.name || '',
        });
      }
      if (Array.isArray(data?.addedMembers)) {
        data.addedMembers.forEach((m) => {
          const id = normalizeId(m?.userId || m);
          if (id && !added.some((x) => x.userId === id)) {
            added.push({ userId: id, username: m?.username || m?.fullName || '' });
          }
        });
      }
      if (!added.length) return;
      // Membership-only update (member list / count). The "X added Y" chat-thread
      // + chat-list line is delivered by the server as a durable system message
      // on `group:message:received`, so we do NOT inject an ephemeral one here
      // (it would duplicate the persisted line and vanish on reload).
      added.forEach(({ userId, username }) => {
        dispatch({
          type: 'GROUP_MEMBER_JOINED',
          payload: { groupId, userId, username, timestamp: data?.timestamp },
        });
        // If the current user is the one being (re-)added, clear the inactive /
        // removed flags so messaging + receiving are re-enabled. Without this the
        // "you're no longer a member" banner would persist after an admin re-adds
        // a member who had previously left or been removed, incoming messages
        // would be dropped, and `chat:list:update` for the group would stay
        // suppressed by `removedChatIds` — the group opens BLANK. This mirrors
        // the membership-ENDED dispatch in `onGroupRemoved`.
        if (userId === normalizeId(currentUserIdRef.current)) {
          dispatch({ type: 'GROUP_MEMBERSHIP_RESTORED', payload: { groupId } });
        }
      });
    };

    // Broadcast: member was removed (kicked) from the group
    const onGroupMemberRemoved = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      // Membership-only update. The "X removed Y" line is delivered by the server
      // as a durable, seq-ordered system message on `group:message:received`, so we
      // do NOT inject an ephemeral one here (it would duplicate + vanish on reload).
      dispatch({ type: 'GROUP_MEMBER_REMOVED', payload: { groupId, userId } });
    };

    // Personal: you were removed from a group
    const onGroupRemoved = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      console.log('📥 [GROUP] You were removed from group:', groupId);
      // Mark inactive (blocks sending + receiving) then remove from chat list
      dispatch({ type: 'GROUP_MEMBERSHIP_ENDED', payload: { groupId } });
      dispatch({ type: 'REMOVE_CHAT', payload: groupId });
    };

    // Personal: you were invited to a group
    const onGroupInvitation = (payload) => {
      const data = payload?.data || payload;
      console.log('📥 [GROUP] Invitation received for group:', data?.groupId);
      // Chat list will pick up the new group on next hydrate/refresh
    };

    // Broadcast: member was promoted to admin
    const onGroupMemberPromoted = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      console.log('📥 [GROUP] Member promoted:', userId, 'to', data?.newRole || 'admin');
      dispatch({
        type: 'GROUP_MEMBER_ROLE_CHANGED',
        payload: { groupId, userId, newRole: data?.newRole || 'admin' },
      });
    };

    // Broadcast: member was demoted from admin
    const onGroupMemberDemoted = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      console.log('📥 [GROUP] Member demoted:', userId, 'to member');
      dispatch({
        type: 'GROUP_MEMBER_ROLE_CHANGED',
        payload: { groupId, userId, newRole: 'member' },
      });
    };

    // Broadcast: member was muted
    const onGroupMemberMuted = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      console.log('📥 [GROUP] Member muted:', userId, 'till:', data?.mutedTill);
      dispatch({
        type: 'GROUP_MEMBER_MUTED',
        payload: { groupId, userId, mutedTill: data?.mutedTill },
      });
    };

    // Broadcast: member was unmuted
    const onGroupMemberUnmuted = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const userId = normalizeId(data?.userId);
      if (!groupId || !userId) return;
      console.log('📥 [GROUP] Member unmuted:', userId);
      dispatch({
        type: 'GROUP_MEMBER_UNMUTED',
        payload: { groupId, userId },
      });
    };

    // Response: member list loaded (no-op for now — handled by Redux thunk in GroupInfo)
    const onGroupMemberListResponse = (payload) => {
      console.log('📥 [GROUP] Member list response:', payload?.data?.total || 0, 'members');
    };

    // Response: single member info (no-op for now)
    const onGroupMemberInfoResponse = (payload) => {
      console.log('📥 [GROUP] Member info response:', payload?.data?.userId);
    };

    socket.on('group:joined', onGroupJoined);
    socket.on('group:left', onGroupLeft);
    socket.on('group:member:joined', onGroupMemberJoined);
    socket.on('group:member:left', onGroupMemberLeft);
    socket.on('group:leave:all:success', onGroupLeaveAllSuccess);
    // Member management events
    socket.on('group:member:added', onGroupMemberAdded);
    socket.on('group:member:add:success', onGroupMemberAdded);
    socket.on('group:member:removed', onGroupMemberRemoved);
    socket.on('group:member:remove:success', onGroupMemberRemoved);
    socket.on('group:removed', onGroupRemoved);
    socket.on('group:invitation', onGroupInvitation);
    socket.on('group:member:promoted', onGroupMemberPromoted);
    socket.on('group:member:promote:success', onGroupMemberPromoted);
    socket.on('group:member:demoted', onGroupMemberDemoted);
    socket.on('group:member:demote:success', onGroupMemberDemoted);
    socket.on('group:admin:promoted', onGroupMemberPromoted);
    socket.on('group:admin:demoted', onGroupMemberDemoted);
    socket.on('group:member:muted', onGroupMemberMuted);
    socket.on('group:member:mute:success', onGroupMemberMuted);
    socket.on('group:muted', onGroupMemberMuted);
    socket.on('group:member:unmuted', onGroupMemberUnmuted);
    socket.on('group:member:unmute:success', onGroupMemberUnmuted);
    socket.on('group:unmuted', onGroupMemberUnmuted);
    socket.on('group:member:list:response', onGroupMemberListResponse);
    socket.on('group:member:info:response', onGroupMemberInfoResponse);

    // ─── GROUP SETTINGS & METADATA LISTENERS ───

    const onGroupSettingsUpdated = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, ...data }] });
    };

    const onGroupNameUpdated = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId || !data?.name) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, groupName: data?.name, name: data?.name }] });
      ChatDatabase.updateChatGroupMeta(groupId, { name: data.name }).catch(() => {});
    };

    const onGroupDescriptionUpdated = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, description: data?.description }] });
      ChatDatabase.updateChatGroupMeta(groupId, { description: data?.description }).catch(() => {});
    };

    const onGroupAvatarUpdated = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      const avatar = data?.avatarUrl || data?.avatar;
      if (!groupId || !avatar) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, avatar, profileImage: avatar }] });
      ChatDatabase.updateChatGroupMeta(groupId, { avatar }).catch(() => {});
    };

    // A contact changed their own profile — refresh their avatar/name in our
    // 1-1 chat rows in realtime.
    const onContactUpdated = (payload) => {
      const data = payload?.data || payload || {};
      const userId = normalizeId(data?.contactUserId || data?.userId || data?._id);
      if (!userId) return;
      dispatch({
        type: 'PATCH_PEER_PROFILE',
        payload: {
          userId,
          profileImage: data?.profileImage ?? data?.profilePicture,
          about: data?.about,
          name: data?.fullName || data?.name,
          // Public handle + contact-privacy state ride the SAME event as every
          // other profile change (no parallel sync channel). Without these two
          // the chat header of someone who just hid their number keeps
          // rendering the cached number until reinstall.
          // `?? undefined`, NEVER `?? null`: every sink below skips an
          // undefined key but STORES a null one. A partial `contact:updated`
          // (an avatar or about change that ships no `userName`) therefore
          // erased the peer's handle app-wide — and with `hideContact` true the
          // resolver then also drops the number, so it fell all the way through
          // to the caller's raw account name.
          userName: data?.userName ?? undefined,
          hideContact: Boolean(data?.hideContact),
          // '' when the peer hid it — the resolver treats an empty number as
          // unknown and falls through to the handle.
          mobileNumber: data?.phoneNumber ?? undefined,
        },
      });

      // …and persist it. The dispatch above only touches React state, so
      // without this the patch was lost on the next cold start and the chat
      // list re-read the PREVIOUS values out of SQLite — which is why a peer
      // who turned their privacy toggle back OFF kept showing as "@handle".
      ChatDatabase.updatePeerProfile(userId, {
        fullName: data?.fullName ?? data?.name,
        userName: data?.userName ?? undefined,
        hideContact: Boolean(data?.hideContact),
        mobileNumber: data?.phoneNumber,
        profileImage: data?.profileImage ?? data?.profilePicture,
        about: data?.about,
      }).catch(() => {});

      // The status list renders from its own cached snapshot, in which the
      // label was baked by the server at fetch time. The backend drops its 60s
      // feed cache on this same change, so the next fetch is right — this keeps
      // the COLD render right until then.
      ChatDatabase.updateStatusFeedIdentity(userId, {
        fullName: data?.fullName ?? data?.name,
        userName: data?.userName ?? null,
        hideContact: Boolean(data?.hideContact),
        mobileNumber: data?.phoneNumber,
        profileImage: data?.profileImage ?? data?.profilePicture,
      }).catch(() => {});

      // …and record it centrally. THIS is what makes the change reach the
      // surfaces that are not chat rows — status list, status viewers, likers,
      // call logs, call info, forward picker, message info. They all render
      // server rows fetched earlier, so each one holds the peer's PRE-toggle
      // state; every resolver consults this overlay, so a single event corrects
      // all of them at once and re-renders them (the version bump).
      setPeerIdentity(userId, {
        userName: data?.userName ?? undefined,
        hideContact: Boolean(data?.hideContact),
        fullName: data?.fullName ?? data?.name,
        mobileNumber: data?.phoneNumber,
      });
    };
    socket.on('contact:updated', onContactUpdated);

    // Admin granted/revoked the verified badge (`POST /admin/user/set-verified`
    // → profile.service.emitProfileUpdate fans `profile:update` to the user and
    // everyone who has them as a contact or chat peer). Toggle the badge on our
    // 1-1 rows in realtime, persist to SQLite (chats + contacts) so it survives
    // a restart, and nudge any open thread header via DeviceEventEmitter.
    const onProfileUpdate = (payload) => {
      const data = payload?.data || payload || {};
      const userId = normalizeId(data.userId || data._id);
      if (!userId || typeof data.isVerified !== 'boolean') return;
      const isVerified = data.isVerified;

      dispatch({ type: 'PATCH_PEER_PROFILE', payload: { userId, isVerified } });
      ChatDatabase.updatePeerVerified(userId, isVerified).catch(() => {});
      try {
        const cd = require('../services/ContactDatabase');
        (cd.default || cd).setUserVerified(userId, isVerified).catch(() => {});
      } catch (e) {}
      DeviceEventEmitter.emit('peer:profile:updated', { userId, isVerified });

      // The badge was toggled on THIS account — refresh the profile slice so
      // Setting.jsx shows/hides it without a re-login.
      if (currentUserIdRef.current && String(currentUserIdRef.current) === userId) {
        try {
          const mod = require('../Redux/Store');
          const store = mod.store || mod.default || mod;
          const pr = require('../Redux/Reducer/Profile/Profile.reducer');
          if (store?.dispatch && pr.setVerified) store.dispatch(pr.setVerified(isVerified));
        } catch (e) {}
      }
    };
    socket.on('profile:update', onProfileUpdate);

    socket.on('group:settings:updated', onGroupSettingsUpdated);
    socket.on('group:settings:response', onGroupSettingsUpdated);
    socket.on('group:settings:update:success', onGroupSettingsUpdated);
    socket.on('group:name:updated', onGroupNameUpdated);
    socket.on('group:name:update:success', onGroupNameUpdated);
    socket.on('group:description:updated', onGroupDescriptionUpdated);
    socket.on('group:description:update:success', onGroupDescriptionUpdated);
    socket.on('group:avatar:updated', onGroupAvatarUpdated);
    socket.on('group:avatar:update:success', onGroupAvatarUpdated);

    // ─── GROUP NOTIFICATION/PREFERENCE LISTENERS ───

    const onGroupMutedSuccess = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, isMuted: true, mutedTill: data?.mutedTill }] });
    };
    const onGroupUnmutedSuccess = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, isMuted: false, mutedTill: null }] });
    };
    const onGroupPinnedSuccess = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, isPinned: true }] });
    };
    const onGroupUnpinnedSuccess = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, isPinned: false }] });
    };
    const onGroupArchivedSuccess = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'ARCHIVE_CHAT', payload: groupId });
    };
    const onGroupUnarchivedSuccess = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'UNARCHIVE_CHAT', payload: groupId });
    };

    socket.on('group:muted:success', onGroupMutedSuccess);
    socket.on('group:unmuted:success', onGroupUnmutedSuccess);
    socket.on('group:pinned:success', onGroupPinnedSuccess);
    socket.on('group:unpinned:success', onGroupUnpinnedSuccess);
    socket.on('group:archived:success', onGroupArchivedSuccess);
    socket.on('group:unarchived:success', onGroupUnarchivedSuccess);

    // ─── GROUP ADMIN TRANSFER & DELETE LISTENERS ───

    const onGroupAdminTransferred = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({
        type: 'GROUP_ADMIN_TRANSFERRED',
        payload: { groupId, previousAdmin: data?.previousAdmin, newAdmin: data?.newAdmin },
      });
    };
    // The owner deleted the group → it is gone for EVERY member. Mark the
    // membership ended FIRST (that is what disables the composer and makes a
    // member sitting inside the thread stop treating it as a live chat), then
    // drop the row. Removing the row alone left a member who had the group open
    // typing into a chat that no longer exists.
    const onGroupDeleted = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      dispatch({ type: 'GROUP_MEMBERSHIP_ENDED', payload: { groupId } });
      dispatch({ type: 'REMOVE_CHAT', payload: groupId });
      // REMOVE_CHAT only guards the in-memory list; SQLite is the source of
      // truth on the next launch, so the row has to go from there too or the
      // deleted group reappears after a restart.
      ChatDatabase.deleteChatRow(groupId).catch(() => {});
      performDurableChatClear(groupId).catch(() => {});
    };

    socket.on('group:admin:transferred', onGroupAdminTransferred);
    socket.on('group:admin:transfer:success', onGroupAdminTransferred);
    socket.on('group:admin:received', onGroupAdminTransferred);
    socket.on('group:deleted', onGroupDeleted);
    socket.on('group:delete:success', onGroupDeleted);

    // ─── GROUP INVITATION LISTENERS ───

    const onGroupInvitationReceived = (payload) => {
      const data = payload?.data || payload;
      console.log('[GROUP] Invitation received:', data?.groupId, 'from:', data?.invitedBy);
    };
    const onGroupInviteListResponse = (payload) => {
      console.log('[GROUP] Invite list response:', payload?.data?.invites?.length || 0, 'invites');
    };

    socket.on('group:invitation:received', onGroupInvitationReceived);
    // NOTE: the invite send/accept/reject confirmations are intentionally not
    // bound here. They previously used inline no-op handlers that could never be
    // detached (anonymous fns absent from the unsubscriber list), so they
    // accumulated on every re-attach. The acting client already handles these
    // via the emit's ack callback; no passive listener is needed.
    socket.on('group:invite:list:response', onGroupInviteListResponse);

    // ─── GROUP STATS & ACTIVITY LISTENERS ───

    const onGroupStatsResponse = (payload) => {
      console.log('[GROUP] Stats response:', payload?.data?.groupId);
    };
    const onGroupActivityResponse = (payload) => {
      console.log('[GROUP] Activity response:', payload?.data?.activities?.length || 0, 'entries');
    };

    socket.on('group:stats:response', onGroupStatsResponse);
    socket.on('group:activity:response', onGroupActivityResponse);

    // ─── GROUP MEDIA UPDATED LISTENER ───

    const onGroupMediaUpdated = (payload) => {
      const data = payload?.data || payload;
      const groupId = normalizeId(data?.groupId);
      if (!groupId) return;
      // Dispatch for chat list update if last message media changed
      dispatch({ type: 'UPDATE_CHATS_BATCH', payload: [{ chatId: groupId, ...data }] });
    };
    socket.on('group:message:media:updated', onGroupMediaUpdated);

    // ─── 1:1 MEDIA REPAIRED (message:media:attached) ───
    // The server repaired an earlier empty media row with the real upload.
    // Persist the media fields + mediaStatus:'available' (clears any "File
    // unavailable"), then let the open thread re-read SQLite through the
    // existing chat:thread:update path. The chat-list preview is derived from
    // the message type, which the repair doesn't change.
    const onMediaAttached = (payload) => {
      const data = unwrapPayload(payload) || payload?.data || payload;
      if (!data || (!data.messageId && !data.clientMessageId)) return;
      ChatDatabase.applyMediaAttached({
        ...data,
        messageId: normalizeId(data.messageId) || null,
        clientMessageId: normalizeId(data.clientMessageId) || null,
      }).then((row) => {
        const chatId = row?.chatId || normalizeId(data.chatId);
        const mediaId = normalizeId(data.mediaId);
        // Clear the bubble's stale "Download failed" from the earlier refusal.
        const reset = mediaId ? mediaDownloadManager.markRepaired(mediaId) : Promise.resolve();
        return reset.catch(() => {}).then(() => {
          if (chatId) DeviceEventEmitter.emit('chat:thread:update', { chatId: String(chatId) });
        });
      }).catch((e) => console.warn('[media:attached] persist failed:', e?.message));
    };
    socket.on('message:media:attached', onMediaAttached);

    // ─── GROUP per-message receipts (T-A-04) ──────────────────────────────
    // These used to be consumed ONLY by the open thread, so a group sender with
    // the thread closed kept grey ticks / empty "delivered to" lists until the
    // next catch-up. Persist from the global layer, forward-only, for rows WE
    // sent (see ChatDatabase.applyGroupReceipt). The tick follows the server's
    // all-recipients aggregate; one member's receipt alone never advances it.
    const groupAggregateOf = (source, mid) => {
      const fromBulk = source?.aggregateStatuses?.[String(mid)];
      const agg = source?.aggregate;
      return fromBulk || (agg?.allRead ? 'read' : (agg?.allDelivered ? 'delivered' : null));
    };
    const persistGroupReceipt = (payload, kind) => {
      try {
        const me = currentUserIdRef.current;
        const source = unwrapPayload(payload);
        if (!me || !source) return;
        const rawIds = Array.isArray(source.messageIds) && source.messageIds.length
          ? source.messageIds : [source.messageId];
        const ids = rawIds.map((i) => normalizeId(i)).filter(Boolean).map(String);
        if (!ids.length) return;
        const userId = normalizeId(kind === 'read'
          ? (source.userId || (typeof source.readBy === 'string' ? source.readBy : null))
          : (source.userId || (typeof source.deliveredTo === 'string' ? source.deliveredTo : null)));
        // Our own read/delivered echo is not a member's receipt.
        if (userId && String(userId) === String(me)) return;
        const at = kind === 'read' ? source.readAt : source.deliveredAt;
        // Per-id aggregate (bulk read map) when present, else the single one.
        const byAgg = new Map();
        ids.forEach((mid) => {
          const a = groupAggregateOf(source, mid) || null;
          const key = a || '';
          if (!byAgg.has(key)) byAgg.set(key, []);
          byAgg.get(key).push(mid);
        });
        byAgg.forEach((list, a) => {
          ChatDatabase.applyGroupReceipt({
            messageIds: list, myUserId: me, userId, kind, at, aggregateStatus: a || null,
          }).catch(() => {});
        });
      } catch (_) { /* best-effort */ }
    };
    const onGroupReceiptDelivered = (payload) => persistGroupReceipt(payload, 'delivered');
    const onGroupReceiptRead = (payload) => persistGroupReceipt(payload, 'read');
    const GROUP_DELIVERED_EVENTS = ['group:message:delivered:update', 'group:message:delivered', 'group:message:delivered:receipt'];
    const GROUP_READ_EVENTS = ['group:message:read:update', 'group:message:read'];
    GROUP_DELIVERED_EVENTS.forEach((ev) => socket.on(ev, onGroupReceiptDelivered));
    GROUP_READ_EVENTS.forEach((ev) => socket.on(ev, onGroupReceiptRead));

    // ─── MULTI-DEVICE status mirror (T-A-05) ──────────────────────────────
    // Server shapes (chat.handler.js via multiDeviceSync.service):
    //  a) per-message: messageStatusService.updateStatus() result
    //     { messageId, chatId, userId (who reported it), status, effectiveStatus,
    //       aggregate, skipped? } -> sender's devices AND the reporter's other devices
    //  b) bulk read mirror: { chatId, status:'read', readerId, timestamp }
    //     -> the reader's other devices (clear unread) / the sender's devices
    //  c) bulk delivered: { chatId, status:'delivered', receiverId } (no ids)
    // Forward-only, same paths as the live per-message events. Bulk shapes without
    // ids never raise a peer tick (no proof which messages they cover).
    const onNotificationStatusUpdate = (payload) => {
      try {
        const me = currentUserIdRef.current;
        const source = unwrapPayload(payload);
        if (!me || !source || source.skipped) return;
        const chatId = normalizeId(source.chatId || source.roomId);
        if (!chatId) return;
        const status = String(source.status || '').toLowerCase();
        const messageId = normalizeId(source.messageId);
        const readerId = normalizeId(source.readerId);
        if (status === 'read' || status === 'seen') {
          // Read on ANOTHER of my devices: clear unread here.
          if (readerId && String(readerId) === String(me) && !messageId) {
            dispatch({ type: 'MARK_READ', payload: chatId });
            ChatDatabase.updateChatUnread(chatId, 0)
              .then(() => { try { require('../firebase/appBadge').syncAppBadge(); } catch (_) { /* */ } })
              .catch(() => {});
            // P-A-05: read on another device while this phone holds a live socket
            // — the silent clear push is not sent to live devices, so drop this
            // chat's tray notification here (same helper the clear push uses).
            try { require('../firebase/fcmService').clearChatNotifications(chatId); } catch (_) { /* */ }
            return;
          }
        }
        if (!messageId) return;
        const reporter = normalizeId(source.userId || source.receiverId || source.readerId);
        const isGroup = !String(chatId).startsWith('u_');
        if (reporter && String(reporter) === String(me)) {
          // My other device reported it for a message I RECEIVED: mirror the
          // read state onto that incoming row only.
          if (status === 'read' || status === 'seen') {
            ChatDatabase.updateMessageStatus(String(messageId), 'seen').catch(() => {});
            // That one message was read elsewhere: drop its line from the tray.
            try { require('../firebase/fcmService').dismissDeletedMessageNotification(chatId, messageId); } catch (_) { /* */ }
          }
          return;
        }
        if (isGroup) {
          const kind = (status === 'read' || status === 'seen') ? 'read' : 'delivered';
          const eff = String(source.effectiveStatus || '').toLowerCase();
          const aggregate = source.aggregate || (eff === 'read' || eff === 'seen'
            ? { allRead: true } : (eff === 'delivered' ? { allDelivered: true } : null));
          persistGroupReceipt({ messageId, groupId: chatId, userId: reporter, aggregate, readAt: source.updatedAt, deliveredAt: source.updatedAt }, kind);
          return;
        }
        if (status === 'delivered') {
          onMessageDelivered({ messageId, chatId, receiverId: reporter });
        } else if (status === 'read' || status === 'seen') {
          onMessageRead({ messageId, chatId, readerId: reporter });
        }
      } catch (_) { /* best-effort */ }
    };
    socket.on('notification:status:update', onNotificationStatusUpdate);

    socketUnsubscribersRef.current = [
      () => GROUP_DELIVERED_EVENTS.forEach((ev) => socket.off(ev, onGroupReceiptDelivered)),
      () => GROUP_READ_EVENTS.forEach((ev) => socket.off(ev, onGroupReceiptRead)),
      () => socket.off('notification:status:update', onNotificationStatusUpdate),
      () => socket.off('message:scheduled:cancelled', onScheduledCancelled),
      () => socket.off('message:cancel:scheduled', onScheduledCancelled),
      () => socket.off('message:cancel:scheduled:response', onScheduledCancelled),
      () => socket.off('message:sent:ack', onSentAckForChatList),
      () => socket.off('group:message:sent', onSentAckForChatList),
      () => socket.off('group:message:sent:ack', onSentAckForChatList),
      () => socket.off('group:message:send:response', onSentAckForChatList),
      () => socket.off('message:new', onMessage),
      () => socket.off('message:received', onMessage),
      () => socket.off('connect', onConnectCatchup),
      () => { try { socket.off('authenticated', onAuthRetry); } catch (_) { /* */ } },
      () => { try { fgCatchupSub.remove(); } catch (_) { /* */ } },
      () => { try { netCatchupSub(); } catch (_) { /* */ } },
      () => socket.off('connect', onConnectMuteSync),
      () => socket.off('connect', onConnectScheduledSync),
      () => socket.off('location:live:updated', onLiveLocationUpdated),
      () => socket.off('connect', onConnectLiveCatchup),
      () => socket.off('message:delivered', onMessageDelivered),
      () => socket.off('message:seen', onMessageSeen),
      () => socket.off('message:read', onMessageRead),
      () => socket.off('message:read:response', onMessageReadResponse),
      () => socket.off('message:read:bulk', onMessageReadBulk),
      () => socket.off('message:read:bulk:response', onMessageReadBulkResponse),
      () => socket.off('message:read:all', onMessageReadAllResponse),
      () => socket.off('message:delivered:response', onMessageDeliveredResponse),
      () => socket.off('message:read:all:response', onMessageReadAllResponse),
      () => socket.off('message:seen:response', onMessageSeenResponse),
      () => socket.off('presence:update', onPresence),
      () => socket.off('presence:subscribed:update', onPresence),
      () => socket.off('presence:get:response', onPresence),
      () => socket.off('presence:fetch:response', onPresenceFetchResponse),
      () => socket.off('user:online', onOnline),
      () => socket.off('user:offline', onOffline),
      () => socket.off('typing:start', onTypingStartSocket),
      () => socket.off('typing:stop', onTypingStopSocket),
      () => socket.off('typing:indicator', onTypingIndicator),
      () => socket.off('group:typing:started', onGroupTypingStarted),
      () => socket.off('group:typing:stopped', onGroupTypingStopped),
      () => socket.off('group:typing:start', onGroupTypingStarted),
      () => socket.off('group:typing:stop', onGroupTypingStopped),
      () => socket.off('chat:list:update', onChatListUpdate),
      () => socket.off('broadcast:channel_updated', onBroadcastChannelUpdated),
      () => socket.off('message:read:upto', onPeerReadWatermark),
      () => socket.off('viewonce:opened', onViewOnceOpened),
      () => socket.off('viewonce:expired', onViewOnceExpired),
      () => socket.off('message:edit:response', onMessageEditedForChatList),
      () => socket.off('message:edited', onMessageEditedForChatList),
      () => socket.off('chat:info:response', onChatInfoResponse),
      () => socket.off('chat:pin:response', onChatPinResponse),
      () => socket.off('chat:unpin:response', onChatUnpinResponse),
      () => socket.off('chat:mute:response', onChatMuteResponse),
      () => socket.off('chat:unmute:response', onChatUnmuteResponse),
      () => socket.off('mute:updated', onMuteUpdated),
      () => socket.off('mute:sync:response', onMuteSyncResponse),
      () => socket.off('chat:archive:response', onChatArchiveResponse),
      () => socket.off('chat:lock:updated', onChatLockUpdated),
      () => socket.off('authenticated', onLockSocketAuthed),
      () => socket.off('chat:unarchive:response', onChatUnarchiveResponse),
      () => socket.off('chat:cleared:me', onChatCleared),
      () => socket.off('chat:cleared:everyone', onChatCleared),
      () => socket.off('chat:bulk:cleared:me', onChatBulkRemoved),
      () => socket.off('chat:restored', onChatRestored),
      () => socket.off('chat:bulk:deleted:everyone', onChatBulkRemoved),
      () => socket.off('group:message:new', onGroupMessageNew),
      () => socket.off('group:message:received', onGroupMessageNew),
      () => socket.off('group:message:deleted', onGroupMessageDeleteForChatList),
      () => socket.off('message:delete', onPrivateDeleteForStore),
      () => socket.off('message:delete:everyone', onPrivateDeleteForStore),
      () => socket.off('message:deleted', onPrivateDeleteForStore),
      () => socket.off('message:hidden', onMessageHiddenForStore),
      () => GROUP_REACTION_EVENTS.forEach((ev) => socket.off(ev, onGroupReactionForStore)),
      () => socket.off('message:reaction:added', onPrivateReactionAddedForStore),
      () => socket.off('message:reaction', onPrivateReactionAddedForStore),
      () => socket.off('message:reaction:removed', onPrivateReactionRemovedForStore),
      () => socket.off('chat:list:reaction', onChatListReaction),
      () => socket.off('group:joined', onGroupJoined),
      () => socket.off('group:left', onGroupLeft),
      () => socket.off('group:member:joined', onGroupMemberJoined),
      () => socket.off('group:member:left', onGroupMemberLeft),
      () => socket.off('group:leave:all:success', onGroupLeaveAllSuccess),
      () => socket.off('group:member:added', onGroupMemberAdded),
      () => socket.off('group:member:add:success', onGroupMemberAdded),
      () => socket.off('group:member:removed', onGroupMemberRemoved),
      () => socket.off('group:member:remove:success', onGroupMemberRemoved),
      () => socket.off('group:removed', onGroupRemoved),
      () => socket.off('group:invitation', onGroupInvitation),
      () => socket.off('group:member:promoted', onGroupMemberPromoted),
      () => socket.off('group:member:promote:success', onGroupMemberPromoted),
      () => socket.off('group:member:demoted', onGroupMemberDemoted),
      () => socket.off('group:member:demote:success', onGroupMemberDemoted),
      () => socket.off('group:admin:promoted', onGroupMemberPromoted),
      () => socket.off('group:admin:demoted', onGroupMemberDemoted),
      () => socket.off('group:member:muted', onGroupMemberMuted),
      () => socket.off('group:member:mute:success', onGroupMemberMuted),
      () => socket.off('group:muted', onGroupMemberMuted),
      () => socket.off('group:member:unmuted', onGroupMemberUnmuted),
      () => socket.off('group:member:unmute:success', onGroupMemberUnmuted),
      () => socket.off('group:unmuted', onGroupMemberUnmuted),
      () => socket.off('group:member:list:response', onGroupMemberListResponse),
      () => socket.off('group:member:info:response', onGroupMemberInfoResponse),
      () => socket.off('contact:updated', onContactUpdated),
      () => socket.off('profile:update', onProfileUpdate),
      // Settings & metadata
      () => socket.off('group:settings:updated', onGroupSettingsUpdated),
      () => socket.off('group:settings:response', onGroupSettingsUpdated),
      () => socket.off('group:settings:update:success', onGroupSettingsUpdated),
      () => socket.off('group:name:updated', onGroupNameUpdated),
      () => socket.off('group:name:update:success', onGroupNameUpdated),
      () => socket.off('group:description:updated', onGroupDescriptionUpdated),
      () => socket.off('group:description:update:success', onGroupDescriptionUpdated),
      () => socket.off('group:avatar:updated', onGroupAvatarUpdated),
      () => socket.off('group:avatar:update:success', onGroupAvatarUpdated),
      // Notification/preference
      () => socket.off('group:muted:success', onGroupMutedSuccess),
      () => socket.off('group:unmuted:success', onGroupUnmutedSuccess),
      () => socket.off('group:pinned:success', onGroupPinnedSuccess),
      () => socket.off('group:unpinned:success', onGroupUnpinnedSuccess),
      () => socket.off('group:archived:success', onGroupArchivedSuccess),
      () => socket.off('group:unarchived:success', onGroupUnarchivedSuccess),
      // Admin transfer & delete
      () => socket.off('group:admin:transferred', onGroupAdminTransferred),
      () => socket.off('group:admin:transfer:success', onGroupAdminTransferred),
      () => socket.off('group:admin:received', onGroupAdminTransferred),
      () => socket.off('group:deleted', onGroupDeleted),
      () => socket.off('group:delete:success', onGroupDeleted),
      // Invitations
      () => socket.off('group:invitation:received', onGroupInvitationReceived),
      () => socket.off('group:invite:list:response', onGroupInviteListResponse),
      // Stats & activity
      () => socket.off('group:stats:response', onGroupStatsResponse),
      () => socket.off('group:activity:response', onGroupActivityResponse),
      // Media updated
      () => socket.off('group:message:media:updated', onGroupMediaUpdated),
      () => socket.off('message:media:attached', onMediaAttached),
    ];

    attachedSocketRef.current = socket;

    return true;
  }, [detachSocketListeners, handlePresenceUpdate, handleTypingStart, handleTypingStop]);

  useEffect(() => {
    let disposed = false;
    let intervalId = null;

    const tryAttach = () => {
      if (disposed) return;
      const attached = attachSocketListeners();
      if (attached && intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    tryAttach();
    intervalId = setInterval(tryAttach, 800);

    // The interval above stops after the FIRST successful attach, but the
    // socket module replaces its io() instance on relogin, account-state
    // reset, and the reauth fallback in reconnectSocket. Listeners bound to
    // the dead instance never fire again — chat list frozen until app
    // restart. Re-run tryAttach on every socket-state transition; the guard
    // inside attachSocketListeners makes this a no-op unless the instance
    // actually changed, and detaches from the old one before rebinding.
    const unsubscribeSocketState = subscribeSocketState(() => {
      tryAttach();
    });

    return () => {
      disposed = true;
      unsubscribeSocketState();
      if (intervalId) clearInterval(intervalId);
      if (chatListUpdateFlushRef.current) {
        clearTimeout(chatListUpdateFlushRef.current);
        chatListUpdateFlushRef.current = null;
      }
      if (storageSaveTimerRef.current) {
        clearTimeout(storageSaveTimerRef.current);
        storageSaveTimerRef.current = null;
      }
      detachSocketListeners();
      Object.keys(typingTimersRef.current).forEach((chatId) => clearTypingTimer(chatId));
      Object.keys(chatHighlightTimersRef.current).forEach((chatId) => {
        clearTimeout(chatHighlightTimersRef.current[chatId]);
      });
      chatHighlightTimersRef.current = {};
    };
  }, [attachSocketListeners, clearTypingTimer, detachSocketListeners]);

  // ─── SQLite-first chatlist loading ───
  // Load chatlist from SQLite on mount. No API call needed if data exists.
  useEffect(() => {
    let cancelled = false;

    const loadChatListFromSQLite = async () => {
      try {
        // Populate in-memory cache FIRST for instant reads
        const chats = await ChatDatabase.loadChatList({ includeArchived: true });
        if (cancelled) return;
        ChatCache.setChats(chats);
        if (chats.length > 0) {
          dispatch({ type: 'HYDRATE_CHAT_CACHE', payload: chats });
        } else {
          dispatch({ type: 'HYDRATE_CHAT_CACHE', payload: [] });
        }
      } catch {
        if (!cancelled) {
          dispatch({ type: 'HYDRATE_CHAT_CACHE', payload: [] });
        }
      }
    };

    loadChatListFromSQLite();
    return () => { cancelled = true; };
  }, []);

  // ─── Debounced SQLite chatlist save ───
  // Business-sender peer ids for code outside React (CallProvider's startCall
  // refuses to ring them) — see utils/businessChat.
  useEffect(() => {
    setKnownBusinessPeers(businessPeerIdSet(state.chatMap));
  }, [state.chatMap]);

  // Persist chatMap changes to SQLite chats table (replaces AsyncStorage cache)
  useEffect(() => {
    if (!state.hasHydratedCache) return;

    if (storageSaveTimerRef.current) {
      clearTimeout(storageSaveTimerRef.current);
    }

    storageSaveTimerRef.current = setTimeout(async () => {
      try {
        const chatList = buildStorageChatList(state);
        await ChatDatabase.upsertChats(chatList);
      } catch {
        // noop
      }
    }, CHAT_LIST_SAVE_DEBOUNCE_MS);

    return () => {
      if (storageSaveTimerRef.current) {
        clearTimeout(storageSaveTimerRef.current);
        storageSaveTimerRef.current = null;
      }
    };
  }, [state]);

  useEffect(() => {
    const loadCurrentUser = async () => {
      // primeCurrentUser reads (and caches) `userInfo` once for the whole app,
      // so every synchronous "is this mine?" check anywhere has the id as soon
      // as this resolves — not just the ones with the provider in scope.
      const userId = await primeCurrentUser();
      if (!userId) return;
      dispatch({ type: 'SET_CURRENT_USER', payload: userId });
    };
    loadCurrentUser();
  }, []);

  // Mirror the provider's id into the app-wide store. SET_CURRENT_USER also
  // fires on login and account switch, and the store must never lag behind it.
  useEffect(() => {
    if (state.currentUserId) publishCurrentUserId(state.currentUserId);
  }, [state.currentUserId]);

  // One-time repair of rows whose sender_type was decided before this id was
  // known (they were all stamped 'other'). Rendering already ignores a stale
  // value, so this only tidies the column for readers that still consult it.
  const repairedSenderTypesForRef = useRef(null);
  useEffect(() => {
    const uid = state.currentUserId;
    if (!uid || repairedSenderTypesForRef.current === String(uid)) return;
    repairedSenderTypesForRef.current = String(uid);
    ChatDatabase.repairSenderTypes(uid).catch(() => {});
    // Same one-shot slot: clear the "X joined" rows the old client-side
    // injection left behind (the injection itself is gone).
    ChatDatabase.purgeInjectedJoinedRows().catch(() => {});
  }, [state.currentUserId]);

  useEffect(() => {
    const unsubscribeReset = subscribeSessionReset(() => {
      ChatCache.clearAll();
      dispatch({ type: 'RESET_STATE', payload: { currentUserId: null } });
    });

    const unsubscribeUserChanged = subscribeUserChanged(({ userId }) => {
      ChatCache.clearAll();
      dispatch({ type: 'RESET_STATE', payload: { currentUserId: userId || null } });
    });

    return () => {
      unsubscribeReset();
      unsubscribeUserChanged();
    };
  }, []);

  const resetRealtimeState = useCallback(() => {
    dispatch({ type: 'RESET_STATE', payload: { currentUserId: state.currentUserId || null } });
  }, [state.currentUserId]);

  const hydrateChats = useCallback(async (inputChats, opts = {}) => {
    // Rows that carry `isLocked` (socket chat:list, REST list) feed the lock list.
    try { applyChatLockRows(inputChats); } catch (_) { /* best-effort */ }
    // The server's count can lag a read that is still in flight — never let
    // it re-badge the chat that is open or was read moments ago.
    const liveActive = stateRef.current?.activeChatId ? normalizeId(stateRef.current.activeChatId) : null;
    const chats = (inputChats || []).map((c) => {
      const id = normalizeId(c?.chatId || c?._id);
      if (!id || !(Number(c?.unreadCount) > 0)) return c;
      if ((liveActive && id === liveActive) || wasReadLocallyRecently(id)) return { ...c, unreadCount: 0 };
      return c;
    });
    ChatCache.setChats(chats || []);
    dispatch({ type: 'HYDRATE_CHATS', payload: chats || [] });
    try { healDeletedLastMessages(chats, stateRef.current?.currentUserId); } catch (_) { /* best-effort */ }
    const tempMap = {};
    (chats || []).forEach((chat) => {
      const chatId = normalizeId(chat?.chatId || chat?._id);
      if (chatId) tempMap[chatId] = chat;
    });
    subscribePresenceForChats(tempMap);

    // The server chat list is the freshest record of each peer's privacy
    // toggle. Publish it app-wide so surfaces built from the phonebook (which
    // stores no privacy bit) also stop printing a hidden peer's number.
    if (!opts.skipSQLiteWrite) {
      seedPeerIdentities((chats || [])
        .filter((c) => c && c.chatType !== 'group' && !c.isGroup && !c.isSelfChat)
        .map((c) => ({
          userId: c?.peerUserId || c?.peerUser?._id || null,
          hideContact: c?.hideContact ?? c?.peerUser?.hideContact,
          userName: c?.userName || c?.peerUser?.userName || null,
        })));
    }

    // Persist chatlist to SQLite (write-through on API sync / initial load)
    if (!opts.skipSQLiteWrite) {
      ChatDatabase.upsertChats(chats || []).catch(() => {});
    }

    // ── Server "cleared chat" reconciliation ─────────────────────────────
    // If the peer cleared this chat while we were offline, the socket event
    // never reached us — but the server still set ChatSummary.clearedAt.
    // For every chat whose server clearedAt is ahead of our local SQLite
    // tombstone, replay the durable cleanup so old SQLite history can't
    // resurface on app reload.
    //
    // Phase 10 Step 1 — the other direction: an admin restored a chat while we
    // were offline (chat:restored is not stored). A REST row that CARRIES
    // clearedAt (socket chat:list rows have no such key — skip those) with
    // clearedAt:null while we still hold a local clear means "this chat is
    // back": undo the local clear, lift the removed-chat guard and re-add the
    // row. A clear made in the last minute is skipped: a list request that was
    // already in flight would still report the old null.
    (async () => {
      const restored = [];
      const restoredRows = [];
      for (const chat of (chats || [])) {
        const chatId = normalizeId(chat?.chatId || chat?._id);
        if (!chatId) continue;
        const serverClearedAt = chat?.clearedAt ? new Date(chat.clearedAt).getTime() : 0;
        if (!serverClearedAt) {
          if (!chat || !Object.prototype.hasOwnProperty.call(chat, 'clearedAt')) continue;
          const gid = normalizeId(chat?.groupId || chat?.group?._id);
          if (gid && stateRef.current?.inactiveGroupIds?.[gid]) continue;
          try {
            const localClearedAt = Number(await ChatDatabase.getClearedAt(chatId)) || 0;
            if (localClearedAt > 0 && Date.now() - localClearedAt > 60000) {
              await performChatRestoreLocal(chatId);
              restored.push(chatId);
              restoredRows.push(chat);
            }
          } catch (e) { /* best-effort — next hydration will retry */ }
          continue;
        }
        try {
          const localClearedAt = (await ChatDatabase.getClearedAt(chatId)) || 0;
          if (serverClearedAt > localClearedAt) {
            await performDurableChatClear(chatId, { clearedAt: serverClearedAt });
          }
        } catch (e) {
          // best-effort — next hydration will retry
        }
      }
      if (restored.length > 0) {
        dispatch({ type: 'CHAT_RESTORED', payload: restored });
        dispatch({ type: 'HYDRATE_CHATS', payload: restoredRows });
        DeviceEventEmitter.emit(CHAT_RESTORED_EVENT, { chatIds: restored, reloadList: false });
      }
    })();

    // Sync lastMessage from SQLite — SQLite is the source of truth for message content.
    // The API/cache may have stale lastMessage (before edit/delete).
    try {
      const chatIds = Object.keys(tempMap);
      for (const chatId of chatIds) {
        // Try chatId first, then groupId for group chats
        const chat = tempMap[chatId];
        const groupId = normalizeId(chat?.groupId || chat?.group?._id);
        let latestMsg = await ChatDatabase.getLatestMessage(chatId);
        if (!latestMsg && groupId) {
          latestMsg = await ChatDatabase.getLatestMessage(groupId);
        }
        if (!latestMsg) continue;

        const apiLastMsg = tempMap[chatId]?.lastMessage;
        const apiMsgId = normalizeId(apiLastMsg?.serverMessageId || apiLastMsg?.messageId || apiLastMsg?.id || apiLastMsg?._id);
        const localMsgId = normalizeId(latestMsg.serverMessageId || latestMsg.id);

        // If SQLite has a locally edited or deleted version that the API doesn't reflect, use SQLite's
        const localIsEdited = Boolean(latestMsg.isEdited);
        const localIsDeleted = Boolean(latestMsg.isDeleted);
        const apiIsEdited = Boolean(apiLastMsg?.isEdited || apiLastMsg?.editedAt);
        const apiIsDeleted = Boolean(apiLastMsg?.isDeleted);

        // A hydrate row with NO meaningful lastMessage (empty server summary,
        // wiped cache row) must BACKFILL from the local messages table — the
        // old condition required apiLastMsg.createdAt to exist, so an empty
        // summary never healed and the row sat on "No messages yet" (no
        // timestamp) across app restarts even though the messages were right
        // there in SQLite.
        const apiHasMsg = Boolean(
          apiLastMsg && (apiLastMsg.text || apiMsgId || apiLastMsg.createdAt)
        ) || Boolean(tempMap[chatId]?.lastMessageAt);
        // Both deleted, same message: the server summary's text is a generic
        // "This message was deleted" — the stored placeholder knows whether WE
        // deleted it ("You deleted this message"), so it wins.
        // A tombstone written by a server row (not the live event) has no
        // placeholder: derive it — only the sender can delete for everyone.
        const myIdForPh = normalizeId(stateRef.current?.currentUserId);
        const localPlaceholder = localIsDeleted
          ? (latestMsg.placeholderText
            || (myIdForPh && normalizeId(latestMsg.senderId) === myIdForPh ? 'You deleted this message' : 'This message was deleted'))
          : null;
        const sameDeletedMsg = localIsDeleted && apiIsDeleted && apiMsgId && localMsgId
          && String(apiMsgId) === String(localMsgId)
          && apiLastMsg?.text !== localPlaceholder;
        const shouldOverride =
          !apiHasMsg ||
          (localIsEdited && !apiIsEdited) ||
          (localIsDeleted && !apiIsDeleted) ||
          sameDeletedMsg ||
          // Also override if SQLite has a newer message than the API
          (latestMsg.timestamp && apiLastMsg?.createdAt &&
            latestMsg.timestamp > new Date(apiLastMsg.createdAt).getTime());

        if (shouldOverride) {
          dispatch({
            type: 'LOCAL_LAST_MESSAGE_OVERRIDE',
            payload: {
              chatId,
              lastMessage: {
                text: latestMsg.isDeleted ? (localPlaceholder || 'This message was deleted') : (latestMsg.text || ''),
                type: latestMsg.type || 'text',
                senderId: latestMsg.senderId || null,
                status: latestMsg.status || null,
                createdAt: latestMsg.createdAt || new Date(latestMsg.timestamp || Date.now()).toISOString(),
                serverMessageId: latestMsg.serverMessageId || latestMsg.id,
                messageId: latestMsg.serverMessageId || latestMsg.id,
                isEdited: localIsEdited,
                editedAt: latestMsg.editedAt || null,
                isDeleted: localIsDeleted,
                deletedFor: latestMsg.deletedFor || null,
                placeholderText: localPlaceholder || latestMsg.placeholderText || null,
              },
              lastMessageAt: latestMsg.createdAt || new Date(latestMsg.timestamp || Date.now()).toISOString(),
              lastMessageType: latestMsg.type || 'text',
              lastMessageSender: latestMsg.senderId || null,
              lastMessageEdited: localIsEdited,
            },
          });
        }
      }
    } catch (err) {
      console.warn('[RealtimeChat] SQLite sync after hydrate error:', err);
    }
  }, [subscribePresenceForChats]);
  hydrateChatsRef.current = hydrateChats;

  const deferDispatch = useCallback((action) => {
    // Guard against render-phase updates from consuming components.
    setTimeout(() => {
      dispatch(action);
    }, 0);
  }, []);

  // Resolves true when the open-chat read receipts went out (or were queued),
  // false when they were deliberately withheld because the app is not in the
  // foreground (T-A-06). The caller re-invokes on the next foreground/focus —
  // event-driven, no timer — and only then clears the local unread (T-A-18).
  const setActiveChat = useCallback(async (chatId) => {
    deferDispatch({ type: 'SET_ACTIVE_CHAT', payload: chatId || null });
    if (chatId) {
      // "Read" needs a chat that is actually on screen: not while backgrounded.
      // (Screen focus is checked by the caller, which owns the navigation state.)
      if (!canSendReadReceipt({ appState: AppState.currentState, screenFocused: true, chatOpen: true })) {
        return false;
      }
      // Opening a chat → clear its WhatsApp-style grouped message notification +
      // accumulated thread so already-read messages don't linger in the shade.
      // Lazy require avoids pulling the firebase/notifee modules into this
      // context's import graph at module-eval time.
      try { require('../firebase/fcmService').clearChatNotifications(chatId); } catch (_) { /* */ }
      const socket = getSocket();
      {
        // Offline (or mid-reconnect, the usual state right after tapping a
        // notification) these receipts used to be skipped entirely and nothing
        // retried them — the chat read locally while the SENDER's ticks never
        // turned blue. emitSocketEvent buffers them instead and sends them once
        // the server confirms `authenticated` (a pre-auth emit is rejected, so
        // firing them on plain 'connect' would drop them just as silently).
        const sendOrQueue = (event, payload) => { emitSocketEvent(event, payload); };
        // Group chat IDs are raw ObjectIds; private chat IDs are `u_<a>_<b>`.
        // The private `message:read:all` / `message:read` handlers validate
        // membership by parsing `u_a_b`, so sending a group id there fails with
        // NOT_IN_CHAT. Route groups to the dedicated group read-all handler.
        const isGroupChat = !String(chatId).startsWith('u_');
        // Throttle: chat-init (useChatLogic) also emits read:all on open, and
        // re-renders re-trigger this — collapse the duplicates (idempotent).
        if (shouldEmitReadAll(chatId)) {
          try {
            if (isGroupChat) {
              sendOrQueue('group:message:read:all', { groupId: chatId });
            } else {
              const raw = await AsyncStorage.getItem('userInfo');
              const user = raw ? JSON.parse(raw) : null;
              const senderId = user?._id || user?.id;
              if (senderId) {
                // "Read" only covers what THIS device holds: bound the read-all by
                // the newest local seq (0 = nothing yet). Unbounded, an offline
                // recipient's read-all fired before catch-up and blued messages it
                // had never received.
                // T-A-06: ONLY rows already held locally. The chat-list row's seq
                // can name a message that never committed to SQLite on this
                // device (failed write / lag), and covering it marked a message
                // read that was never displayed. The thread's own trailing
                // read-all (in-memory + SQLite) raises the bound as rows load.
                const dbSeq = await ChatDatabase.getLatestSeq(chatId).catch(() => 0);
                sendOrQueue('message:read:all', { chatId, senderId, upToSeq: readAllUpToSeq(dbSeq) });
              }
            }
          } catch (e) {
            // Fallback without senderId (private chats only)
            if (!isGroupChat) sendOrQueue('message:read', { chatId });
          }
        }

        // ── Advance the read watermark immediately ───────────────────────
        // Single bulk call that drives the sender's outgoing-message ticks
        // to blue without waiting for the legacy per-message read events
        // to round-trip. The server's chatReadState lookup is keyed by seq,
        // so we send the highest local seq we know about.
        try {
          const lastSeq = await ChatDatabase.getLatestSeq(chatId);
          if (lastSeq > 0) {
            sendOrQueue('message:read:upto', {
              chatId,
              readUpToSeq: lastSeq,
              deliveredUpToSeq: lastSeq,
            });
          }
        } catch (e) { /* best-effort */ }
      }
      return true;
    }
    return false;
  }, [deferDispatch]);

  const markChatRead = useCallback((chatId) => {
    noteLocalRead(chatId);
    deferDispatch({ type: 'MARK_READ', payload: chatId });
    // Reset unread in SQLite, then bring the launcher badge to the new total.
    if (chatId) {
      ChatDatabase.updateChatUnread(chatId, 0)
        .then(() => { try { require('../firebase/appBadge').syncAppBadge(); } catch (_) { /* */ } })
        .catch(() => {});
    }
  }, [deferDispatch]);

  const onLocalOutgoingMessage = useCallback((message) => {
    deferDispatch({ type: 'OUTGOING_MESSAGE', payload: message });

    // Mirror the new last-message to SQLite so the chat list survives app
    // restart with the freshest preview + 'sent' status for the sender side.
    const chatKey = normalizeId(message?.chatId || message?.groupId);
    if (chatKey) {
      const previewText =
        (message?.groupId || message?.chatType === 'group')
          ? `You: ${message?.text || ''}`
          : (message?.text || '');
      ChatDatabase.updateChatLastMessage(chatKey, {
        text: previewText,
        type: message?.messageType || message?.type || 'text',
        senderId: message?.senderId || null,
        status: normalizeMessageDeliveryStatus(message?.status) || 'sent',
        createdAt: message?.createdAt || new Date().toISOString(),
        serverMessageId: message?.serverMessageId || message?.messageId || message?.id || null,
        messageId: message?.serverMessageId || message?.messageId || message?.id || null,
        isEdited: false,
        isDeleted: false,
      }).catch(() => {});
      ChatDatabase.updateChatUnread(chatKey, 0).catch(() => {});
    }
  }, [deferDispatch]);

  const updateLocalLastMessagePreview = useCallback((payload) => {
    deferDispatch({ type: 'LOCAL_LAST_MESSAGE_OVERRIDE', payload });
  }, [deferDispatch]);

  const applyOptimisticAction = useCallback((chatId, patch) => {
    deferDispatch({
      type: 'APPLY_OPTIMISTIC_CHAT_ACTION',
      payload: { chatId, patch },
    });
  }, [deferDispatch]);

  const emitChatAction = useCallback((event, payload = {}) => {
    const socket = getSocket();
    if (!socket || !isSocketConnected()) return;
    socket.emit(event, payload);
  }, []);

  const requestChatInfo = useCallback((chatId) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    emitChatAction('chat:info', { chatId: normalizedChatId });
  }, [emitChatAction]);

  const pinChat = useCallback((chatId, chatType) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    const nowIso = new Date().toISOString();
    applyOptimisticAction(normalizedChatId, {
      isPinned: true,
      pinnedAt: nowIso,
    });
    emitChatAction('chat:pin', { chatId: normalizedChatId, chatType: chatType || 'private' });
  }, [applyOptimisticAction, emitChatAction]);

  const unpinChat = useCallback((chatId, chatType) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    applyOptimisticAction(normalizedChatId, {
      isPinned: false,
      pinnedAt: null,
    });
    emitChatAction('chat:unpin', { chatId: normalizedChatId, chatType: chatType || 'private' });
  }, [applyOptimisticAction, emitChatAction]);

  // `duration` is a span in ms (0 = "Always"). Emits the canonical mute:set with
  // a concrete mutedUntil (epoch ms) — the server routes 1:1 vs group itself and
  // fans out mute:updated to this user's other devices. (The legacy chat:mute
  // path treated `duration` as MINUTES; mute:set sidesteps that mismatch.)
  const muteChat = useCallback((chatId, duration, chatType, notifyOnMention = false) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;

    const durationMs = Number(duration || 0);
    const mutedUntil = durationMs > 0 ? Date.now() + durationMs : ALWAYS_MUTED_MS;
    applyOptimisticAction(normalizedChatId, {
      isMuted: true,
      muteUntil: mutedUntil,
      notifyOnMention: Boolean(notifyOnMention),
    });
    emitChatAction('mute:set', {
      chatId: normalizedChatId,
      mutedUntil,
      notifyOnMention: Boolean(notifyOnMention),
    });
  }, [applyOptimisticAction, emitChatAction]);

  const unmuteChat = useCallback((chatId, chatType) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    applyOptimisticAction(normalizedChatId, {
      isMuted: false,
      muteUntil: null,
      notifyOnMention: false,
    });
    emitChatAction('mute:clear', { chatId: normalizedChatId });
  }, [applyOptimisticAction, emitChatAction]);

  const archiveChat = useCallback((chatId, chatType) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    applyOptimisticAction(normalizedChatId, {
      isArchived: true,
    });
    emitChatAction('chat:archive', { chatId: normalizedChatId, chatType: chatType || 'private' });
  }, [applyOptimisticAction, emitChatAction]);

  const unarchiveChat = useCallback((chatId, chatType) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    applyOptimisticAction(normalizedChatId, {
      isArchived: false,
    });
    emitChatAction('chat:unarchive', { chatId: normalizedChatId, chatType: chatType || 'private' });
  }, [applyOptimisticAction, emitChatAction]);

  const applyChatClearedPreview = useCallback((chatId, scope = 'me') => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;

    markChatRead(normalizedChatId);
    applyOptimisticAction(normalizedChatId, {
      lastMessage: {
        text: scope === 'everyone' ? 'Chat cleared' : 'No messages yet',
        type: 'text',
        senderId: null,
        status: null,
        createdAt: null,
        isDeleted: false,
      },
      lastMessageAt: null,
      lastMessageType: 'text',
      lastMessageSender: null,
      unreadCount: 0,
    });
  }, [applyOptimisticAction, markChatRead]);

  // ═══════════════════════════════════════════
  // GROUP SOCKET ACTIONS
  // ═══════════════════════════════════════════

  const removeChat = useCallback((chatId) => {
    const normalizedChatId = normalizeId(chatId);
    if (!normalizedChatId) return;
    deferDispatch({ type: 'REMOVE_CHAT', payload: normalizedChatId });
  }, [deferDispatch]);

  const joinGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:join', { groupId: id });
  }, [emitChatAction]);

  const leaveGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    // Optimistically mark inactive so sending is disabled and incoming messages
    // are ignored immediately, without waiting for the server's `group:left` ack.
    deferDispatch({ type: 'GROUP_MEMBERSHIP_ENDED', payload: { groupId: id } });
    emitChatAction('group:leave', { groupId: id });
  }, [emitChatAction, deferDispatch]);

  // Clear the inactive flag for a group once we know the current user is a member
  // again (e.g. an admin re-added them). Used as a fallback when the realtime
  // `group:member:added` event doesn't reach us — callers that have authoritative
  // server membership (viewGroup) invoke this to re-enable send + receive.
  const restoreGroupMembership = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    deferDispatch({ type: 'GROUP_MEMBERSHIP_RESTORED', payload: { groupId: id } });
  }, [deferDispatch]);

  const leaveAllGroups = useCallback(() => {
    emitChatAction('group:leave:all', {});
  }, [emitChatAction]);

  // ─── GROUP MEMBER MANAGEMENT EMITTERS ───

  const addGroupMembers = useCallback((groupId, userIds) => {
    const id = normalizeId(groupId);
    if (!id || !Array.isArray(userIds) || userIds.length === 0) return;
    emitChatAction('group:member:add', { groupId: id, userIds });
  }, [emitChatAction]);

  const removeGroupMember = useCallback((groupId, userId) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(userId);
    if (!gid || !uid) return;
    emitChatAction('group:member:remove', { groupId: gid, userId: uid });
  }, [emitChatAction]);

  const promoteGroupMember = useCallback((groupId, userId) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(userId);
    if (!gid || !uid) return;
    emitChatAction('group:member:promote', { groupId: gid, userId: uid });
  }, [emitChatAction]);

  const demoteGroupMember = useCallback((groupId, userId) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(userId);
    if (!gid || !uid) return;
    emitChatAction('group:member:demote', { groupId: gid, userId: uid });
  }, [emitChatAction]);

  const muteGroupMember = useCallback((groupId, userId, duration) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(userId);
    if (!gid || !uid) return;
    emitChatAction('group:member:mute', { groupId: gid, userId: uid, duration: Number(duration) || 3600 });
  }, [emitChatAction]);

  const unmuteGroupMember = useCallback((groupId, userId) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(userId);
    if (!gid || !uid) return;
    emitChatAction('group:member:unmute', { groupId: gid, userId: uid });
  }, [emitChatAction]);

  const listGroupMembers = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:member:list', { groupId: id });
  }, [emitChatAction]);

  const getGroupMemberInfo = useCallback((groupId, userId) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(userId);
    if (!gid || !uid) return;
    emitChatAction('group:member:info', { groupId: gid, userId: uid });
  }, [emitChatAction]);

  // ─── GROUP SETTINGS & METADATA EMITTERS ───

  const getGroupSettings = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:settings:get', { groupId: id });
  }, [emitChatAction]);

  const updateGroupSettings = useCallback((groupId, settings) => {
    const id = normalizeId(groupId);
    if (!id || !settings) return;
    emitChatAction('group:settings:update', { groupId: id, settings });
  }, [emitChatAction]);

  const updateGroupName = useCallback((groupId, name) => {
    const id = normalizeId(groupId);
    if (!id || !name?.trim()) return;
    emitChatAction('group:name:update', { groupId: id, name: name.trim() });
  }, [emitChatAction]);

  const updateGroupDescription = useCallback((groupId, description) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:description:update', { groupId: id, description: description || '' });
  }, [emitChatAction]);

  const updateGroupAvatar = useCallback((groupId, avatarUrl) => {
    const id = normalizeId(groupId);
    if (!id || !avatarUrl) return;
    emitChatAction('group:avatar:update', { groupId: id, avatarUrl });
  }, [emitChatAction]);

  // ─── GROUP NOTIFICATION & PREFERENCE EMITTERS (user-level) ───

  const muteGroup = useCallback((groupId, duration = 0) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:mute', { groupId: id, duration: Number(duration) || 0 });
  }, [emitChatAction]);

  const unmuteGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:unmute', { groupId: id });
  }, [emitChatAction]);

  const pinGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:pinned', { groupId: id });
  }, [emitChatAction]);

  const unpinGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:unpinned', { groupId: id });
  }, [emitChatAction]);

  const archiveGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:archive', { groupId: id });
  }, [emitChatAction]);

  const unarchiveGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:unarchive', { groupId: id });
  }, [emitChatAction]);

  // ─── GROUP ADMIN TRANSFER & DELETION EMITTERS ───

  const transferGroupAdmin = useCallback((groupId, newAdminId) => {
    const gid = normalizeId(groupId);
    const uid = normalizeId(newAdminId);
    if (!gid || !uid) return;
    emitChatAction('group:admin:transfer', { groupId: gid, newAdminId: uid });
  }, [emitChatAction]);

  const deleteGroup = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:delete', { groupId: id });
  }, [emitChatAction]);

  // ─── GROUP INVITATION EMITTERS ───

  const sendGroupInvite = useCallback((groupId, userIds) => {
    const id = normalizeId(groupId);
    if (!id || !Array.isArray(userIds) || userIds.length === 0) return;
    emitChatAction('group:invite:send', { groupId: id, userIds });
  }, [emitChatAction]);

  const acceptGroupInvite = useCallback((groupId, inviteId) => {
    const id = normalizeId(groupId);
    if (!id || !inviteId) return;
    emitChatAction('group:invite:accept', { groupId: id, inviteId });
  }, [emitChatAction]);

  const rejectGroupInvite = useCallback((groupId, inviteId) => {
    const id = normalizeId(groupId);
    if (!id || !inviteId) return;
    emitChatAction('group:invite:reject', { groupId: id, inviteId });
  }, [emitChatAction]);

  const listGroupInvites = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:invite:list', { groupId: id });
  }, [emitChatAction]);

  // ─── GROUP STATS & ACTIVITY EMITTERS ───

  const getGroupStats = useCallback((groupId) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:stats', { groupId: id });
  }, [emitChatAction]);

  const getGroupActivity = useCallback((groupId, limit = 20, offset = 0) => {
    const id = normalizeId(groupId);
    if (!id) return;
    emitChatAction('group:activity', { groupId: id, limit, offset });
  }, [emitChatAction]);

  // Per-chat view-model cache. Both lists below used to rebuild EVERY row object
  // whenever ANY chat, presence entry, typing flag or unread count changed, so
  // the memoized ChatListRow/ChatCard saw every row as changed and the whole list
  // re-rendered on each message event (80–160 row renders per sent message,
  // measured on device — even while hidden under an open chat). A row is now
  // rebuilt only when ITS inputs change; the minute bucket keeps "2m ago"-style
  // relative times fresh.
  const chatRowCacheRef = useRef(new Map());
  const buildChatRow = (chatId, { withPresenceFallback }) => {
    const item = state.chatMap[chatId];
    const peerId = item?.peerUser?._id;
    const rawPresence = peerId ? state.presenceByUser[peerId] : undefined;
    const typing = state.typingStates[chatId] || null;
    const unreadRaw = state.unreadByChat[chatId];
    const highlight = state.highlightByChat[chatId] || null;
    const minute = Math.floor(Date.now() / 60000);
    const cacheKey = `${withPresenceFallback ? 'a' : 'b'}:${chatId}`;
    const cached = chatRowCacheRef.current.get(cacheKey);
    if (cached
      && cached.item === item && cached.rawPresence === rawPresence && cached.typing === typing
      && cached.unreadRaw === unreadRaw && cached.highlight === highlight
      && cached.userId === state.currentUserId && cached.minute === minute) {
      return cached.out;
    }
    const presence = peerId
      ? (rawPresence || (withPresenceFallback ? {
          status: normalizeStatus(item?.participantPresence),
          lastSeen: item?.participantLastSeen || null,
          lastSeenDisplay: formatLastSeen(item?.participantLastSeen || null),
        } : null))
      : null;
    const unreadCount = Number(unreadRaw || item?.unreadCount || 0);
    const lastMessageDisplay = buildLastMessageDisplay({
      chat: item,
      currentUserId: state.currentUserId,
      isTyping: Boolean(typing?.isTyping),
      typingUserName: typing?.userName || null,
    });
    // Group reaction line: the row's member list is usually partial, so the
    // reactor's number / handle / privacy come from their own 1-1 row when
    // the roster has nothing. ChatCard names them by the app rule.
    let lastReactionUser;
    const isGroupItem = item?.chatType === 'group' || item?.isGroup;
    if (isGroupItem && item?.lastReaction?.userId) {
      const rid = normalizeId(item.lastReaction.userId);
      const me = normalizeId(state.currentUserId);
      const pairId = me && rid ? `u_${[me, rid].sort().join('_')}` : null;
      const dmId = (pairId && state.chatMap[pairId]) ? pairId : findChatIdByPeer(state.chatMap, rid, chatId);
      const dm = dmId ? state.chatMap[dmId] : null;
      const pu = dm?.peerUser || null;
      if (pu) {
        lastReactionUser = {
          userId: rid,
          mobileNumber: pu.mobileNumber || dm?.mobileNumber
            || (pu.mobile?.number ? `${pu.mobile.code || ''}${pu.mobile.number}` : null),
          userName: pu.userName || dm?.userName || null,
          hideContact: pu.hideContact ?? dm?.hideContact,
          fullName: pu.fullName || null,
        };
      }
    }
    const out = {
      ...item,
      ...(lastReactionUser ? { lastReactionUser } : {}),
      otherUser: item?.otherUser || item?.peerUser || {},
      unreadCount,
      timestampDisplay: formatRelativeTime(item?.lastMessageAt),
      lastSeenDisplay: presence?.status === 'offline'
        ? (presence?.lastSeenDisplay || formatLastSeen(presence?.lastSeen || item?.participantLastSeen))
        : '',
      lastMessageDisplay,
      realtime: {
        presence,
        typing,
        isHighlighted: Boolean(highlight),
        highlightedAt: highlight,
      },
    };
    chatRowCacheRef.current.set(cacheKey, {
      item, rawPresence, typing, unreadRaw, highlight, userId: state.currentUserId, minute, out,
    });
    return out;
  };

  // Step 30: locked chats leave the main list and Archived; they live only in
  // `lockedChatList` (the "Locked chats" row / screen). Every consumer of the
  // two main lists (forward, share, search pools …) thus never sees them.
  const chatList = useMemo(() => {
    return state.sortedChatIds
      .filter((chatId) => !isChatLocked(chatId))
      .map((chatId) => buildChatRow(chatId, { withPresenceFallback: true }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sortedChatIds, state.chatMap, state.presenceByUser, state.typingStates, state.unreadByChat, state.highlightByChat, state.currentUserId, state.lockVersion]);

  const archivedChatList = useMemo(() => {
    return state.archivedChatIds
      .filter((chatId) => !isChatLocked(chatId))
      .map((chatId) => buildChatRow(chatId, { withPresenceFallback: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.archivedChatIds, state.chatMap, state.presenceByUser, state.typingStates, state.unreadByChat, state.highlightByChat, state.currentUserId, state.lockVersion]);

  const lockedChatList = useMemo(() => {
    const ids = [...state.sortedChatIds, ...state.archivedChatIds].filter((chatId) => isChatLocked(chatId));
    return ids.map((chatId) => buildChatRow(chatId, { withPresenceFallback: false }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.sortedChatIds, state.archivedChatIds, state.chatMap, state.presenceByUser, state.typingStates, state.unreadByChat, state.highlightByChat, state.currentUserId, state.lockVersion]);

  // Actions only — every entry is useCallback-stable, so this value's identity
  // holds across realtime traffic and action-only consumers never re-render.
  const actionsValue = useMemo(() => ({
    // Chat lifecycle
    hydrateChats,
    setActiveChat,
    markChatRead,
    onLocalOutgoingMessage,
    updateLocalLastMessagePreview,
    resetRealtimeState,
    requestChatInfo,
    pinChat,
    unpinChat,
    muteChat,
    unmuteChat,
    archiveChat,
    unarchiveChat,
    applyChatClearedPreview,
    // Group actions
    joinGroup,
    leaveGroup,
    leaveAllGroups,
    removeChat,
    restoreGroupMembership,
    // Group member management
    addGroupMembers,
    removeGroupMember,
    promoteGroupMember,
    demoteGroupMember,
    muteGroupMember,
    unmuteGroupMember,
    listGroupMembers,
    getGroupMemberInfo,
    // Group settings & metadata
    getGroupSettings,
    updateGroupSettings,
    updateGroupName,
    updateGroupDescription,
    updateGroupAvatar,
    // Group notification preferences (user-level)
    muteGroup,
    unmuteGroup,
    pinGroup,
    unpinGroup,
    archiveGroup,
    unarchiveGroup,
    // Group admin & deletion
    transferGroupAdmin,
    deleteGroup,
    // Group invitations
    sendGroupInvite,
    acceptGroupInvite,
    rejectGroupInvite,
    listGroupInvites,
    // Group stats & activity
    getGroupStats,
    getGroupActivity,
  }), [
    hydrateChats,
    setActiveChat,
    markChatRead,
    onLocalOutgoingMessage,
    updateLocalLastMessagePreview,
    resetRealtimeState,
    requestChatInfo,
    pinChat,
    unpinChat,
    muteChat,
    unmuteChat,
    archiveChat,
    unarchiveChat,
    applyChatClearedPreview,
    joinGroup,
    leaveGroup,
    leaveAllGroups,
    removeChat,
    restoreGroupMembership,
    addGroupMembers,
    removeGroupMember,
    promoteGroupMember,
    demoteGroupMember,
    muteGroupMember,
    unmuteGroupMember,
    listGroupMembers,
    getGroupMemberInfo,
    getGroupSettings,
    updateGroupSettings,
    updateGroupName,
    updateGroupDescription,
    updateGroupAvatar,
    muteGroup,
    unmuteGroup,
    pinGroup,
    unpinGroup,
    archiveGroup,
    unarchiveGroup,
    transferGroupAdmin,
    deleteGroup,
    sendGroupInvite,
    acceptGroupInvite,
    rejectGroupInvite,
    listGroupInvites,
    getGroupStats,
    getGroupActivity,
  ]);

  // The two derived lists, recomputed only when the chat list itself changes.
  const listsValue = useMemo(
    () => ({ chatList, archivedChatList, lockedChatList }),
    [chatList, archivedChatList, lockedChatList],
  );

  return (
    <RealtimeChatStoreContext.Provider value={store}>
      <RealtimeChatActionsContext.Provider value={actionsValue}>
        <RealtimeChatListsContext.Provider value={listsValue}>
          {children}
        </RealtimeChatListsContext.Provider>
      </RealtimeChatActionsContext.Provider>
    </RealtimeChatStoreContext.Provider>
  );
}

const useStore = (hook) => {
  const store = useContext(RealtimeChatStoreContext);
  if (!store) throw new Error(`${hook} must be used within RealtimeChatProvider`);
  return store;
};

/**
 * The ~50 action callbacks. Stable identity — a consumer that only dispatches
 * actions (and never reads state) re-renders zero times from realtime traffic.
 * Prefer this over `useRealtimeChat()` wherever no state is read.
 */
export const useRealtimeChatActions = () => {
  const actions = useContext(RealtimeChatActionsContext);
  if (!actions) throw new Error('useRealtimeChatActions must be used within RealtimeChatProvider');
  return actions;
};

/** `{ chatList, archivedChatList }` — re-renders only when a list changes. */
export const useRealtimeChatLists = () => {
  const lists = useContext(RealtimeChatListsContext);
  if (!lists) throw new Error('useRealtimeChatLists must be used within RealtimeChatProvider');
  return lists;
};

/**
 * Select one slice of realtime state; re-renders only when THAT slice changes.
 * `selector` must be stable (module scope or useCallback) and cheap — it runs
 * on every store notification. `isEqual` defaults to Object.is, so a selector
 * returning a fresh object each call must supply its own comparator.
 */
export const useRealtimeChatSlice = (selector, isEqual) => {
  const store = useStore('useRealtimeChatSlice');
  // Cache the last selected value so an unchanged slice returns an identical
  // reference — without this, getSnapshot would return a new value on every
  // notification and useSyncExternalStore would re-render regardless.
  const lastRef = useRef({ hasValue: false, value: undefined });
  const getSelection = useCallback(() => {
    const next = selector(store.getSnapshot());
    const last = lastRef.current;
    if (last.hasValue) {
      const same = isEqual ? isEqual(last.value, next) : Object.is(last.value, next);
      if (same) return last.value;
    }
    lastRef.current = { hasValue: true, value: next };
    return next;
  }, [store, selector, isEqual]);
  return useSyncExternalStore(store.subscribe, getSelection, getSelection);
};

/**
 * A ref that always holds the current realtime state, WITHOUT subscribing.
 * For consumers that read state only inside callbacks/effects (never during
 * render) — they get fresh data and never re-render. Reading `.current` during
 * render is a bug: the component won't update when the value changes.
 */
export const useRealtimeChatStateRef = () => useStore('useRealtimeChatStateRef').stateRef;

/**
 * Back-compat merged shape. Subscribes to the WHOLE state, so it re-renders on
 * every typing tick and presence heartbeat — prefer the narrow hooks above.
 */
export const useRealtimeChat = () => {
  const actions = useContext(RealtimeChatActionsContext);
  const lists = useContext(RealtimeChatListsContext);
  const store = useContext(RealtimeChatStoreContext);
  if (!actions || !lists || !store) {
    throw new Error('useRealtimeChat must be used within RealtimeChatProvider');
  }
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return useMemo(() => ({
    ...actions,
    ...lists,
    state,
    inactiveGroupIds: state.inactiveGroupIds,
  }), [actions, lists, state]);
};
