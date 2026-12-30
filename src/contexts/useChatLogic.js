import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { showMediaUnavailable } from '../utils/mediaUnavailableBus';
import { Alert, AppState, Keyboard, Platform, DeviceEventEmitter, Image, ToastAndroid } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from 'expo-file-system/legacy';
import moment from "moment";
import { useDispatch, useSelector } from "react-redux";
import { chatMessage, chatListData, mediaUpload } from "../Redux/Reducer/Chat/Chat.reducer";
import { viewGroup } from "../Redux/Reducer/Group/Group.reducer";
import { getSocket, isSocketConnected, isSocketAuthed, reconnectSocket, emitSocketEvent } from "../Redux/Services/Socket/socket";
import { useNetwork } from "../contexts/NetworkContext";
import { useImage } from "../contexts/ImageProvider";
import { useFocusEffect } from "@react-navigation/native";
import { normalizePresencePayload, normalizeStatus, PRESENCE_STATUS } from "../utils/presence";
import { formatLastSeen } from "../presence/services/lastSeenFormatter.service";
import { useRealtimeChatActions, useRealtimeChatSlice } from "./RealtimeChatContext";

const selectInactiveGroupIds = (s) => s?.inactiveGroupIds;
import localStorageService from '../services/LocalStorageService';
import ChatDatabase from '../services/ChatDatabase';
import {
  sanitizeReactions, parseReactionEvent, resolveReactionEvent, applyIncrementalReaction,
  markReactionTap, settleReactionTap, isLatestReactionTap,
} from '../utils/reactionSync';
import { SCHEDULED_SYNC_EVENT } from '../utils/scheduledListSync';
import { deriveMutationSeed } from '../utils/catchupChunks';
import ContactDatabase from '../services/ContactDatabase';
import { hashPhoneForMatch, onlyDigits } from '../utils/savedContactName';
import ChatCache from '../services/ChatCache';
import {
  reportMediaDownloaded,
  flushMediaDownloadReports,
  retryMediaDownloadReport,
  retryAllMediaDownloadReports,
  isMediaDownloadReported,
  hasPendingMediaDownloadReports,
  registerMediaDownloadReportDropCheck,
} from '../services/mediaDownloadReport';
import OutboxWorker from '../services/OutboxWorker';
import { isInForwardWindow, clearForwardTimestamp } from '../utils/forwardState';
import { shouldEmitReadAll } from '../utils/readAllThrottle';
import { canSendReadReceipt, mergeStatus } from '../utils/receiptStatus';
import {
  MSG_OFFLINE,
  getEditBlockReason,
  blockReasonMessage,
  editExitDecision,
  editErrorCode,
  editErrorMessage,
  isEditRejected,
  shouldRevertEdit,
  editFingerprint,
  checkEditText,
  serverIdOf,
} from '../utils/messageEditPolicy';
import mediaDownloadManager, { MEDIA_DOWNLOAD_STATUS, resolveMediaIdentity } from '../services/MediaDownloadManager';
import { isMediaUnavailableError } from '../services/MediaService';
import { isServerMediaId, mediaRefProblem, pickMediaAvailability, readSendRefusal, redactUrls } from '../utils/mediaRef';
import { apiCall } from '../Config/Https';
import {
  clearChatLocalArtifacts,
  getChatClearedAt,
  getChatMessagesKey,
  removeMessagesByChatId,
  performDurableChatClear,
  CHAT_RESTORED_EVENT,
} from '../utils/chatClearStorage';

import {
  normalizeUri,
  uploadMediaFile,
  mediaResolve,
} from "../utils/mediaService";
import { abortChunkSession, CHUNKED_UPLOAD_THRESHOLD } from '../utils/chunkedUpload';
import { captionOf } from '../utils/mediaCaption';
import {
  pauseUpload as registryPauseUpload,
  resumeUpload as registryResumeUpload,
  cancelUpload as registryCancelUpload,
  clearUploadFlags as registryClearUploadFlags,
  isUploadPaused,
  isUploadCancelled,
  registerUploadAbort,
  hydratePausedUploads,
} from '../services/uploadPauseRegistry';
import DownloadQueue from '../services/DownloadQueue';
import { autoDownloadMessage } from '../services/autoDownloadRunner';
import { compressImage } from '../utils/mediaCompressor';
import { generateThumbnail, generateLocalVideoThumbnail } from '../utils/thumbnailGenerator';
import { computeFileSha256, MAX_HASH_BYTES } from '../utils/fileHash';
import SqliteWriter from "../services/SqliteWriter";
import { pauseBackgroundSyncFor } from "../services/syncPriority";
import { subscribeSessionReset, subscribeUserChanged } from "../services/sessionEvents";
import { claimDeliveryReceipt } from '../utils/deliveryReceiptGuard';
import {
  getCurrentUserId, setCurrentUser, primeCurrentUser, subscribeCurrentUser,
} from "../services/currentUser";
import { computeSenderType, isOutgoingMessage } from "../utils/messageDirection";
import { dropAlternateIdTwins } from "../utils/messageIdentity";
import { normalizeMentions } from "../utils/mentions";
import { mergeBusinessFlag } from "../utils/businessChat";
import { probeBusinessPeer, knownBusinessPeer } from "../utils/businessPeerProbe";
import { buildLocationField, rawLocationOf, mergeLocationField } from "../utils/locationMessage";
import {
  registerLiveShare, onLiveShareAcked, onLiveShareFailed, LOCATION_PATCHED_EVENT, catchUpLiveLocations,
} from "../services/liveLocationShare";

// Module-level cache of the logged-in user (id + display name). `initializeChat`
// used to `await AsyncStorage.getItem("userInfo")` on EVERY chat open before it
// could paint the cached/SQLite messages — an async I/O hop on the first-paint
// critical path. The value never changes within a session, so we read it once
// and reuse it synchronously on every later open. Cleared on session reset or
// account switch so the next open re-reads the new account.
let _cachedUserInfo = null;
subscribeSessionReset(() => { _cachedUserInfo = null; });
subscribeUserChanged(() => { _cachedUserInfo = null; });
// Priming the app-wide identity store the moment this module loads is what
// makes bubble alignment independent of arrival order: every ingest path can
// then ask "who am I?" synchronously instead of stamping a guess onto the row.
primeCurrentUser();

// Per-chat "last on-open server delta-sync" timestamp, MODULE-LEVEL so it survives
// ChatScreen unmount/remount (rapid open→close→reopen remounts the screen). WhatsApp
// doesn't re-sync a chat from the server on every open: while a chat is open the live
// socket delivers new messages, and on reconnect message:sync:catchup fills gaps. So
// a re-open within the throttle window skips the redundant server request — far fewer
// requests, no reload churn. Cleared on logout/account switch so a new account never
// reuses a stale throttle.
const _lastChatSyncAt = new Map();
subscribeSessionReset(() => { _lastChatSyncAt.clear(); });
subscribeUserChanged(() => { _lastChatSyncAt.clear(); });
// Synchronous peek at the module-level user cache. Populated by the first
// getCachedUserInfo() of the session (chat list, sync screen, a prior chat
// open), so by the time any chat is opened it is essentially always warm.
// Returns null when it isn't — callers must fall back to the async read.
const getCachedUserInfoSync = () => _cachedUserInfo
  || (getCurrentUserId() ? { _id: getCurrentUserId() } : null);

const getCachedUserInfo = async () => {
  if (_cachedUserInfo) return _cachedUserInfo;
  try {
    const raw = await AsyncStorage.getItem("userInfo");
    if (!raw) return null;
    _cachedUserInfo = JSON.parse(raw);
    // Keep the app-wide store in step — other ingest paths read it synchronously.
    setCurrentUser(_cachedUserInfo);
    return _cachedUserInfo;
  } catch {
    return null;
  }
};

/* Constants */
const MAX_LOCAL_SAVE = 300;
const MAX_RECONNECT_ATTEMPTS = 5;
// Once the fast attempts are exhausted we keep retrying silently at this
// interval (never surfacing an error) so the socket self-heals after a
// screen-off suspend or a Wi-Fi/data drop the moment the host is reachable.
const MAX_RECONNECT_BACKOFF_MS = 15000;

// Debug switch for tracing WHERE chat-thread messages come from (SQLite vs the
// socket sync). Flip to false to silence. The chat thread always renders from
// SQLite first; the socket sync only fills gaps — these logs make that visible.
const DEBUG_CHAT_SOURCE = true;
const cslog = (...args) => { if (DEBUG_CHAT_SOURCE) console.log('[CHAT-SOURCE]', ...args); };
const TYPING_TIMEOUT = 3000; // 3 seconds
const PRESENCE_HEARTBEAT_INTERVAL = 30000;
const PRESENCE_POLL_INTERVAL = 45000;
const PRESENCE_BACKGROUND_AWAY_DELAY = 30000;
const PRESENCE_IDLE_TIMEOUT = 5 * 60 * 1000;
const MANUAL_PRESENCE_QUEUE_KEY = "presence_manual_queue";
const DELETED_TOMBSTONES_PREFIX = "chat_deleted_tombstones_";
const PENDING_EDITS_PREFIX = "chat_pending_edits_";
const READ_MARK_DELAY = 800;
const SOCKET_FETCH_LIMIT = 50;
// First-paint page: small for the fastest possible initial render. Scroll-up
// paging grows the displayed window; refreshMessagesFromDB then reads at least
// the whole loaded window so a re-read never shrinks the list back to one page.
const INITIAL_PAGE_SIZE = 40;
// Very first paint of a chat reads just ONE visible screenful so the open is
// instant even on a slow/contended SQLite; the window immediately grows to
// INITIAL_PAGE_SIZE in a background follow-up refresh (see refreshMessagesFromDB).
const FIRST_PAINT_PAGE_SIZE = 20;
const LOCAL_SAVE_DEBOUNCE_MS = 220;
// Open-at-message (jumpToMessage) bounds: server pages to backfill (x SOCKET_FETCH_LIMIT),
// rows from the target up to now, and older context rows under the target.
const JUMP_MAX_SERVER_PAGES = 20;
const JUMP_MAX_WINDOW_ROWS = 2000;
const JUMP_OLDER_CONTEXT_ROWS = 15;
const MEDIA_UPLOAD_QUEUE_KEY = 'media_upload_queue';
const MEDIA_UPLOAD_MAX_RETRIES = 4;
const MEDIA_UPLOAD_TIMEOUT_MS = 30000;

// APP-WIDE in-flight upload registry — MODULE level on purpose. The per-hook
// refs below (activeMediaUploadTempIdsRef / mediaUploadQueueInFlightRef) die
// with the hook instance, but the async send keeps running after an unmount.
// A ChatScreen/ChatList reload therefore mounted a FRESH instance that knew
// nothing about the still-running upload and its boot/reconnect flush re-ran
// the same queue row concurrently — the two runs raced, and the partial-fail
// split path minted NEW tempIds, so the receiver got DUPLICATE albums. These
// globals make "is this tempId uploading right now" and "is a flush running"
// true across every instance, no matter how often the UI remounts.
const globalActiveMediaUploads = new Set();
let globalMediaFlushInFlight = false;
// A flush asked for while another was running (a retry timer, a reconnect):
// remembered and re-run when that flush ends, instead of being dropped.
let globalMediaFlushPending = false;
// tempId → ms when sendMedia STARTED preparing it. Between painting the
// optimistic bubble and registering the upload (globalActiveMediaUploads / the
// durable queue) sendMedia awaits SQLite, the queue persist and media/exists —
// seconds under write-lock contention. Nothing owned the bubble in that window,
// so reconcileStaleSendingMedia (1.2s after a chat opens — exactly when a SHARE
// starts its send) took it for an orphan and painted "Failed • Tap to retry",
// and the upload then finished and flipped it to sent a moment later.
const globalPreparingMediaSends = new Map();
const PREPARING_MEDIA_TTL_MS = 120000;
// reconcileStaleSendingMedia only touches bubbles older than this.
const STALE_SENDING_MEDIA_MIN_AGE_MS = 60000;
const isPreparingMediaSend = (tempId) => {
  const at = globalPreparingMediaSends.get(tempId);
  if (!at) return false;
  if (Date.now() - at > PREPARING_MEDIA_TTL_MS) {
    globalPreparingMediaSends.delete(tempId);
    return false;
  }
  return true;
};

const normalizeId = (value) => {
  if (value == null) return null;
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (typeof value === "object") {
    // Prefer _id.$oid for MongoDB
    if (value._id && value._id.$oid) return String(value._id.$oid);
    const candidate = value._id || value.id || value.userId || value.$oid || null;
    if (candidate == null) return null;
    return String(candidate);
  }
  return null;
};

// Upper bound for a peer "read everything" event. A read receipt only covers
// messages that existed when the peer read, so never mark later ones seen.
// Bounded by the reader's synced seq ONLY. The event's own timestamp used to be
// a fallback, but a server ack is stamped "now", so it covered every message sent
// up to now — including ones the reader's device never received. Returns null
// when the event carries no seq (caller leaves in-memory rows alone; the stored
// peer watermark bounds the SQLite write; the explicit `message:read` with ids is
// what blues individual bubbles).
const readBoundOf = (source) => {
  const seq = Number(source?.readUpToSeq);
  if (Number.isFinite(seq) && seq > 0) return { seq };
  return null;
};
const msgWithinReadBound = (msg, bound) => {
  if (!bound) return false;
  if (bound.seq != null) return msg?.seq != null && Number(msg.seq) <= bound.seq;
  const t = Number(msg?.timestamp) || new Date(msg?.createdAt || 0).getTime() || 0;
  return t > 0 && t <= bound.ts;
};

const sameId = (a, b) => {
  const left = normalizeId(a);
  const right = normalizeId(b);
  return Boolean(left && right && left === right);
};

// Private chat ids MUST be deterministic so the sender, the receiver, and the
// backend all compute the SAME id for a pair. The backend sorts the two user
// ids (`u_<min>_<max>`); the app must do the identical sort, otherwise the
// sender stores `u_A_B` while everyone else uses `u_<min>_<max>` → duplicate
// SQLite/chatMap rows and "Unknown User" on brand-new chats.
export const buildPrivateChatId = (a, b) => {
  const left = a == null ? '' : String(a);
  const right = b == null ? '' : String(b);
  return `u_${[left, right].sort().join('_')}`;
};

// The inverse of buildPrivateChatId: recover the OTHER participant from the id.
// A private thread id already names both sides, so even a route that carried
// nothing but a chatId can still resolve who the chat is with — which is what
// keeps ChatScreen off its "User information is missing" dead end.
// A self-chat (`u_X_X`) correctly resolves the peer to yourself.
export const peerIdFromPrivateChatId = (chatId, myUserId) => {
  const id = chatId == null ? '' : String(chatId);
  const me = myUserId == null ? '' : String(myUserId);
  if (!id.startsWith('u_') || !me) return null;
  const parts = id.slice(2).split('_').filter(Boolean);
  if (parts.length !== 2) return null;
  if (parts[0] === me) return parts[1];
  if (parts[1] === me) return parts[0];
  return null;
};

// Private chat ids are minted as `u_<userA>_<userB>` and the two participants may
// have opposite orderings locally. Compare by the participant set so a message
// arriving as `u_A_B` is not dropped on a receiver whose local id is `u_B_A`.
const sameChatId = (a, b) => {
  const left = normalizeId(a);
  const right = normalizeId(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.startsWith('u_') && right.startsWith('u_')) {
    const lp = left.slice(2).split('_').filter(Boolean).sort().join('_');
    const rp = right.slice(2).split('_').filter(Boolean).sort().join('_');
    return lp === rp;
  }
  return false;
};

const isDeletedForUser = (deletedFor, userId) => {
  const normalizedUserId = normalizeId(userId);
  if (!deletedFor) return false;

  if (typeof deletedFor === 'string') {
    return deletedFor.toLowerCase() === 'everyone' || sameId(deletedFor, normalizedUserId);
  }

  if (Array.isArray(deletedFor)) {
    return deletedFor.some((id) => sameId(id, normalizedUserId));
  }

  if (typeof deletedFor === 'object') {
    const users = Array.isArray(deletedFor?.users) ? deletedFor.users : [];
    if (users.some((id) => sameId(id, normalizedUserId))) return true;
    return sameId(deletedFor?.userId || deletedFor?._id || deletedFor?.id, normalizedUserId);
  }

  return false;
};

// `computeSenderType` is imported from utils/messageDirection. It returns null
// — not 'other' — when the viewer id is not yet known, which is deliberate: the
// column is written with COALESCE, so a speculative 'other' would be permanent,
// while null leaves the row to be resolved from its ids at render time.

// Sanitize reactions from any source (API, SQLite, socket) into { emoji: { count, users } }
const buildDeletePlaceholderText = (isDeletedBySelf) => (
  isDeletedBySelf ? 'You deleted this message' : 'This message was deleted'
);

const generateClientMessageId = () => (
  `msg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
);

// One-shot per app session: storage usage log + quota eviction + orphan cleanup.
// Fired from the media bootstrap effect, never awaited on the startup path.
let _storageHygieneRan = false;

// One-shot per app session: resume downloads interrupted by an app kill.
// (Re-running on every chat open would re-attempt permanently-failed rows.)
let _downloadResumeRan = false;

// Watchdog for an upload with REAL progress: scale with file size at a ~50KB/s
// floor so a large upload that IS moving isn't killed at the old flat 30s.
const uploadTimeoutForSize = (sizeBytes) => Math.max(
  MEDIA_UPLOAD_TIMEOUT_MS,
  Math.ceil(Number(sizeBytes || 0) / (50 * 1024)) * 1000
);

// Prepare an outgoing media file for upload:
//   - images (except GIFs) are re-encoded via expo-image-manipulator, which both
//     shrinks them AND strips EXIF (GPS etc.) — that re-encode is the point.
//     Pass { hd: true } to skip compression and send the original.
//   - the FINAL bytes are sha256-hashed (≤64MB) so the server can dedupe
//     via user/media/exists and receivers can verify integrity.
// Video transcoding is intentionally NOT attempted (no ffmpeg dep — server side
// handles it).
const prepareOutgoingMediaFile = async (file, messageType, { hd = false } = {}) => {
  let prepared = { ...file };
  const type = String(messageType || '').toLowerCase();
  const mime = String(file?.type || '').toLowerCase();
  const isImage = type === 'image' || type === 'photo' || mime.startsWith('image/');
  const isGif = mime.includes('gif');

  if (isImage && !isGif && !hd) {
    try {
      const compressed = await compressImage(prepared);
      if (compressed?.uri) {
        // Re-encode outputs JPEG — keep the extension honest.
        // The fallback name must be UNIQUE per file: album files are prepared
        // concurrently, so a plain `image_${Date.now()}` gave two photos the
        // SAME name — they then overwrote each other in the Sent/ copy and both
        // album items uploaded one photo's bytes.
        const baseName = String(prepared.name || `image_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
          .replace(/\.(png|webp|heic|heif|jpeg|jpg)$/i, '');
        prepared = { ...prepared, ...compressed, name: `${baseName}.jpg` };
      }
    } catch (error) {
      console.warn('media compression failed — sending original', error?.message || error);
    }
  }

  // Refresh size from disk (compression changed it; pickers sometimes omit it).
  try {
    const info = await FileSystem.getInfoAsync(prepared.uri, { size: true });
    if (info?.exists && Number(info?.size || 0) > 0) {
      prepared = { ...prepared, size: Number(info.size) };
    }
  } catch { /* keep picker-reported size */ }

  // sha256 of the final bytes.
  //
  // Chunked-size files (> CHUNKED_UPLOAD_THRESHOLD) do NOT wait for it: the
  // crypto-js hash costs ~10-30s of JS-thread time for a big video, and it
  // used to run BEFORE the upload — the receiver saw nothing while the sender
  // was still hashing. The hash now runs CONCURRENTLY with the upload as
  // `sourceHashPromise`; the chunked loop dedup-checks mid-flight and aborts
  // the session on a hit. Small files keep the awaited hash (fast, and the
  // /exists pre-check + single-POST path want it up front).
  //
  // The deferred path passes maxBytes: Infinity — the 64MB MAX_HASH_BYTES cap
  // only protects AWAITED hashes from stalling a send; here the hash runs
  // concurrently with the upload (1MB chunks + 16ms yields keep the JS thread
  // alive), so >64MB files hash too and retries of big files dedup instead of
  // creating duplicate S3 objects.
  if (Number(prepared?.size || 0) > CHUNKED_UPLOAD_THRESHOLD) {
    const sourceHashPromise = computeFileSha256(prepared.uri, { maxBytes: Infinity })
      .catch(() => null);
    return { file: prepared, sourceHash: null, sourceHashPromise };
  }
  const sourceHash = await computeFileSha256(prepared.uri, { maxBytes: MAX_HASH_BYTES });

  return { file: prepared, sourceHash };
};

const extractFileName = (nameOrUri = '') => {
  const value = String(nameOrUri || '').trim();
  if (!value) return 'media';
  const withoutQuery = value.split('?')[0];
  const parts = withoutQuery.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : 'media';
};

const resolveUploadMediaId = (uploadData = {}) => {
  if (uploadData?.mediaId) return String(uploadData.mediaId);
  if (uploadData?._id?.$oid) return String(uploadData._id.$oid);
  if (uploadData?._id) return String(uploadData._id);
  if (uploadData?.id) return String(uploadData.id);
  return null;
};

// Same rendered content? A DB re-read produces a fresh object for every row;
// reusing the previous object when nothing it carries changed lets memoized
// rows skip re-rendering. Keys the fresh copy leaves undefined are ignored
// (in-memory-only fields survive, as before); objects compare by value.
const isSameRowContent = (prev, next) => {
  if (!prev || !next || prev === next) return prev === next;
  for (const k of Object.keys(next)) {
    const b = next[k];
    if (b === undefined) continue;
    const a = prev[k];
    if (a === b) continue;
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      try { if (JSON.stringify(a) === JSON.stringify(b)) continue; } catch { /* fall through */ }
    }
    return false;
  }
  return true;
};

export default function useChatLogic({ navigation, route }) {
  const dispatch = useDispatch();
  const { isConnected, networkType } = useNetwork();
  // Stable ref so long-lived callbacks (auto-download on message receive) read
  // the CURRENT network type without re-memoizing on every network flip.
  const networkTypeRef = useRef(networkType);
  networkTypeRef.current = networkType;
  const { pickMedia, pickMediaMultiple } = useImage();
  // Actions have a stable identity, and only the inactive-group map is read as
  // state — so ChatScreen no longer re-renders for typing/presence/unread
  // traffic in this or any other chat.
  const { setActiveChat, markChatRead, onLocalOutgoingMessage, updateLocalLastMessagePreview, removeChat, restoreGroupMembership } = useRealtimeChatActions();
  const inactiveGroupIds = useRealtimeChatSlice(selectInactiveGroupIds);
  const { currentGroup } = useSelector((s) => s.group || {});

  const deferRealtimeUpdate = useCallback((fn) => {
    // Ensure provider mutations run after current render/commit cycle.
    setTimeout(() => {
      try {
        fn?.();
      } catch (error) {
        console.warn('deferRealtimeUpdate error', error);
      }
    }, 0);
  }, []);
  const chatMessagesData = useSelector(state => state.chat?.chatMessagesData || state.chat?.data || state.chat);
  
  // otp_2sv — org-2SV login codes in the Talkstry Authenticator channel. Must
  // survive EVERY normalizer path (REST list, sync, history, catchup): if it
  // falls out of this set it downgrades to 'text' and renders as a plain
  // bubble instead of the highlighted OTP bubble.
  const ENUM_MESSAGE_TYPES = new Set(['text', 'image', 'video', 'audio', 'file', 'location', 'contact', 'system', 'call', 'album', 'otp_2sv']);
  const MEDIA_MESSAGE_TYPES = new Set(['image', 'photo', 'video', 'audio', 'file', 'document']);

  const normalizeOutboundMessageType = (value) => {
    const type = String(value || '').toLowerCase();
    if (type === 'photo') return 'image';
    if (type === 'document') return 'file';
    if (ENUM_MESSAGE_TYPES.has(type)) return type;
    return 'file';
  };
  
  const isMediaMessageType = (value) => {
    const type = String(value || '').toLowerCase();
    return MEDIA_MESSAGE_TYPES.has(type);
  };

  // Media the bubble RENDERS (a photo/video is its own content), as opposed to
  // media the bubble has to NAME (a document/audio row shows the file name).
  // Only the first kind ships with an empty caption — see
  // createMediaMessagePayload.
  const isVisualMediaType = (value) => {
    const type = String(value || '').toLowerCase();
    return type === 'image' || type === 'photo' || type === 'video';
  };
  
  const normalizeMessagePayloadWithDownloadFlag = (messageType, payload = {}) => {
    const base = payload && typeof payload === 'object' ? { ...payload } : {};
    if (isMediaMessageType(messageType)) {
      return {
        ...base,
        isMediaDownloaded: Boolean(base?.isMediaDownloaded),
      };
    }
    if ('isMediaDownloaded' in base) {
      delete base.isMediaDownloaded;
    }
    return base;
  };

  const mergePayloadKeepingDownloadState = (existingMessage = {}, incomingMessage = {}) => {
    const resolvedType = incomingMessage?.type || incomingMessage?.mediaType || incomingMessage?.messageType || existingMessage?.type || 'text';
    const mergedLocalUri = incomingMessage?.localUri || existingMessage?.localUri || null;
    const isDownloaded = Boolean(
      existingMessage?.payload?.isMediaDownloaded ||
      incomingMessage?.payload?.isMediaDownloaded ||
      existingMessage?.isMediaDownloaded ||
      incomingMessage?.isMediaDownloaded ||
      mergedLocalUri
    );

    return normalizeMessagePayloadWithDownloadFlag(resolvedType, {
      ...(existingMessage?.payload || {}),
      ...(incomingMessage?.payload || {}),
      isMediaDownloaded: isDownloaded,
    });
  };

  // Build chatData safely from route.params (supports both `item` and `user`)
  const { item, chatId: routeChatId, user } = (route && route.params) || {};
  const routePeerUser = item?.peerUser || user || null;
  const normalizedPeerUser = routePeerUser
    ? {
        ...routePeerUser,
        _id: routePeerUser._id || routePeerUser.userId || routePeerUser.id || null,
      }
    : null;
  // A chat opened from a notification/banner carries only what that payload
  // held — often no avatar (and the sender's @handle instead of the saved
  // name), so the header showed a letter placeholder until the user went back
  // and re-opened the chat from the list. The row we already hold locally is
  // the richer source: fill the GAPS from it, route params still win.
  const lookupChatId = item?.chatId || item?._id || routeChatId || null;
  const knownChatRow = useRealtimeChatSlice(
    useCallback((st) => (lookupChatId ? (st?.chatMap?.[lookupChatId] || null) : null), [lookupChatId])
  );
  // Preserve chatType + group fields from the route item. The locally known row
  // is consulted too: a route that carried nothing but a chatId (a stale push, a
  // deep link) would otherwise be treated as a PRIVATE chat, find no peer, and
  // land on the "User information is missing" screen even for a group we know.
  const isGroupChat = item?.chatType === 'group' || item?.isGroup || Boolean(item?.group)
    || (!item?.chatType && (knownChatRow?.chatType === 'group' || Boolean(knownChatRow?.isGroup)));
  // Broadcast channel: a one-way, read-only chat. It has no peer and no group —
  // its branding (name/logo/verified) rides on the chat-list item, so carry it
  // onto chatData explicitly (otherwise the header falls back to "Group").
  const isBroadcastChat = item?.chatType === 'broadcast' || Boolean(item?.isBroadcast)
    || (!item?.chatType && (knownChatRow?.chatType === 'broadcast' || Boolean(knownChatRow?.isBroadcast)));
  const chatTypeField = item?.chatType || (isGroupChat ? 'group' : (isBroadcastChat ? 'broadcast' : 'private'));
  // `item` is optional throughout: a chat can be opened with nothing but a
  // chatId, in which case the locally known row supplies the branding.
  const broadcastFields = isBroadcastChat ? {
    isBroadcast: true,
    readOnly: true,
    broadcastChannelId: item?.broadcastChannelId || item?.chatId || item?._id
      || knownChatRow?.broadcastChannelId || lookupChatId || null,
    chatName: item?.chatName || item?.broadcastChannel?.name || knownChatRow?.chatName || null,
    chatAvatar: item?.chatAvatar || item?.broadcastChannel?.avatarUrl || knownChatRow?.chatAvatar || null,
    groupName: item?.chatName || knownChatRow?.chatName || null,
    groupAvatar: item?.chatAvatar || knownChatRow?.chatAvatar || null,
    isVerified: item?.isVerified ?? item?.broadcastChannel?.isVerified ?? knownChatRow?.isVerified ?? false,
  } : {};
  // Live group metadata overlay — updated in realtime when an admin/owner
  // changes the group name/avatar/description while this chat is open, so the
  // header reflects it instantly. Keyed by groupId so it never leaks to another chat.
  const [liveGroupMeta, setLiveGroupMeta] = useState(null);
  const _gid = isGroupChat
    ? (item?.groupId || item?.group?._id || knownChatRow?.groupId || knownChatRow?.group?._id || lookupChatId)
    : null;
  const _meta = (liveGroupMeta && _gid && String(liveGroupMeta.groupId) === String(_gid)) ? liveGroupMeta : null;
  const _liveName = _meta?.name;
  const _liveAvatar = _meta?.avatar;
  const groupFields = isGroupChat ? {
    isGroup: true,
    groupId: _gid,
    group: {
      ...(knownChatRow?.group || {}),
      ...(item?.group || {}),
      ...(_liveName != null ? { name: _liveName } : {}),
      ...(_liveAvatar != null ? { avatar: _liveAvatar } : {}),
      ...(_meta?.description != null ? { description: _meta.description } : {}),
    },
    chatName: _liveName || item?.chatName || item?.group?.name || knownChatRow?.chatName,
    chatAvatar: _liveAvatar || item?.chatAvatar || item?.group?.avatar || knownChatRow?.chatAvatar,
    groupName: _liveName || item?.chatName || item?.group?.name || knownChatRow?.chatName,
    groupAvatar: _liveAvatar || item?.chatAvatar || item?.group?.avatar || knownChatRow?.chatAvatar,
    members: item?.members || knownChatRow?.members,
    memberCount: item?.members?.length || item?.memberCount || knownChatRow?.memberCount,
  } : {};

  // Group chats take priority — even if peerUser exists on the item, treat as group.
  // Memoized so its object reference stays stable across renders: chatData feeds
  // many useCallback/useEffect dependency arrays (e.g. renderChatsItem), and an
  // unstable reference here forces the whole message list to re-render every
  // render — which shows up as old messages "blinking"/refreshing repeatedly.
  // All inputs below are pure functions of [item, user, routeChatId, liveGroupMeta].
  // Business-sender fallback for servers that don't put `isBusinessSender` on
  // the row yet: probe the peer's profile once (utils/businessPeerProbe).
  const probePeerId = (!isGroupChat && !isBroadcastChat)
    ? (normalizeId(knownChatRow?.peerUser?._id || item?.peerUser?._id || item?.peerUserId || knownChatRow?.peerUserId)
      || peerIdFromPrivateChatId(lookupChatId, getCachedUserInfoSync()?._id || getCachedUserInfoSync()?.id)
      || null)
    : null;
  const rowBusinessFlag = mergeBusinessFlag(knownChatRow, item);
  const [probedBusinessPeer, setProbedBusinessPeer] = useState(() => knownBusinessPeer(probePeerId) === true);
  useEffect(() => {
    if (!probePeerId || rowBusinessFlag !== undefined) { setProbedBusinessPeer(false); return undefined; }
    let alive = true;
    setProbedBusinessPeer(knownBusinessPeer(probePeerId) === true);
    probeBusinessPeer(probePeerId).then((isBiz) => { if (alive) setProbedBusinessPeer(isBiz === true); });
    return () => { alive = false; };
  }, [probePeerId, rowBusinessFlag]);

  const chatData = useMemo(() => {
    // Gap-fill the peer from the locally known chat row (see knownChatRow).
    const rowPeer = knownChatRow?.peerUser || null;

    // LAST-RESORT peer, rebuilt from whatever flat fields the route carried.
    //
    // The REST chat list (Redux `chat.chatsData`) has NO `peerUser` object at
    // all — it ships `peerUserId` + `chatName` + `chatAvatar` and nothing else.
    // RealtimeChatContext rebuilds a peer when it ingests that payload; this
    // hook never did. So any screen that hands us a row straight off the REST
    // list (the share picker and the forward picker each merge both sources)
    // arrived with no peer, and the chat dead-ended on "Unable to load chat.
    // User information is missing." whenever `knownChatRow` couldn't cover for
    // it — on a cold start, or for a chat only the REST list knows about.
    // Reproduced on device 2026-09-23 with exactly that row shape.
    //
    // And when even the id is absent, the chat id itself names both sides
    // (`u_<a>_<b>`), so the peer is still recoverable from a bare chatId.
    const cachedMe = getCachedUserInfoSync();
    const flatSource = item || knownChatRow || null;
    const flatPeerId = (!isGroupChat && !isBroadcastChat)
      ? (normalizeId(flatSource?.peerUserId)
        || normalizeId(flatSource?.otherUser)
        || normalizeId(knownChatRow?.peerUserId)
        || peerIdFromPrivateChatId(lookupChatId, cachedMe?._id || cachedMe?.id))
      : null;
    const flatPeer = flatPeerId
      ? {
          ...(flatSource?.otherUser || {}),
          _id: flatPeerId,
          fullName: flatSource?.otherUser?.fullName || flatSource?.chatName || '',
          profileImage: flatSource?.otherUser?.profileImage || flatSource?.chatAvatar || '',
          mobileNumber: flatSource?.otherUser?.mobileNumber || flatSource?.mobileNumber || '',
        }
      : null;

    const peerUser = (normalizedPeerUser || rowPeer || flatPeer)
      ? {
          ...(flatPeer || {}),
          ...(rowPeer || {}),
          ...(normalizedPeerUser || {}),
          _id: normalizedPeerUser?._id || rowPeer?._id || flatPeer?._id || null,
          fullName: normalizedPeerUser?.fullName || rowPeer?.fullName || knownChatRow?.chatName
            || flatPeer?.fullName || '',
          profileImage: normalizedPeerUser?.profileImage || rowPeer?.profileImage
            || knownChatRow?.chatAvatar || flatPeer?.profileImage || '',
          mobileNumber: normalizedPeerUser?.mobileNumber || rowPeer?.mobileNumber
            || flatPeer?.mobileNumber || '',
        }
      : null;
    // Business-API sender (read-only chat). The live chat-list row wins over
    // whatever the route carried; see utils/businessChat.
    const bizFlag = rowBusinessFlag !== undefined ? rowBusinessFlag : (probedBusinessPeer || undefined);
    const bizField = bizFlag === true ? { isBusinessSender: true } : {};
    // Keep the peer in step — every reader also checks peerUser.isBusinessSender.
    const bizPeer = (bizFlag === true && peerUser) ? { ...peerUser, isBusinessSender: true } : peerUser;
    return (
    isBroadcastChat
      ? { peerUser: null, chatId: item?.chatId || item?._id || routeChatId || null, chatType: 'broadcast', ...broadcastFields }
      : isGroupChat
        ? { peerUser: null, chatId: item?.chatId || item?._id || routeChatId || null, chatType: 'group', ...groupFields }
        : (item && peerUser)
          ? { peerUser: bizPeer, chatId: item.chatId || item._id || routeChatId || null, chatType: chatTypeField, ...bizField }
          // Keep the thread id even with no peer at all: messages can still load,
          // and the id is what lets a later hydration fill the header in.
          : (peerUser
            ? { peerUser: bizPeer, chatId: routeChatId || null, chatType: chatTypeField, ...bizField }
            : { peerUser: null, chatId: lookupChatId || null, chatType: 'private', ...bizField })
    );
  }, [item, user, routeChatId, liveGroupMeta, knownChatRow, lookupChatId, isGroupChat, isBroadcastChat, rowBusinessFlag, probedBusinessPeer]);

  // True when this is a group chat the current user has left or been removed
  // from — used to disable the message input (you can no longer send messages).
  const amNotGroupMember = useMemo(() => {
    if (!isGroupChat || !inactiveGroupIds) return false;
    const gid = _gid || chatData?.groupId || chatData?.chatId;
    return Boolean(gid && inactiveGroupIds[String(gid)]);
  }, [isGroupChat, inactiveGroupIds, _gid, chatData]);
  // Mirror into a ref so send handlers can short-circuit without adding this to
  // every useCallback dependency array.
  const amNotGroupMemberRef = useRef(false);
  amNotGroupMemberRef.current = amNotGroupMember;

  // Reconcile the realtime "inactive group" flag against authoritative server
  // membership. When an admin re-adds a member who previously left/was removed,
  // the realtime `group:member:added` event may not reach this client (or arrives
  // with a non-matching id), so the inactiveGroupIds flag — which gates BOTH
  // sending and receiving — stays set and the "you're no longer a member" banner
  // persists. viewGroup (dispatched on open) fetches the real member list with
  // per-member status, so if it shows us as an active member while the flag is
  // still set, clear it to re-enable send + receive.
  useEffect(() => {
    if (!isGroupChat) return;
    const gid = _gid || chatData?.groupId || chatData?.chatId;
    if (!gid || !inactiveGroupIds || !inactiveGroupIds[String(gid)]) return;
    const cgId = currentGroup?.group?._id || currentGroup?.group?.id;
    if (!cgId || !sameId(cgId, gid) || !Array.isArray(currentGroup?.members)) return;
    const me = currentGroup.members.find((m) => {
      const mid = (typeof m.userId === 'object' && m.userId !== null)
        ? (m.userId._id || m.userId.id)
        : (m.userId || m._id || m.id);
      return sameId(mid, currentUserId);
    });
    if (me && me.status !== 'removed' && !me.isDeleted) {
      restoreGroupMembership(gid);
    }
  }, [isGroupChat, _gid, chatData, inactiveGroupIds, currentGroup, currentUserId, restoreGroupMembership]);

  // Live participant count for the header — prefer the freshly-fetched
  // currentGroup.members (kept in sync by viewGroup) so the count drops live when
  // a member leaves/is removed, instead of the stale route-param count. Guarded by
  // a group-id match because currentGroup is a single shared redux slot.
  const liveMemberCount = useMemo(() => {
    if (!isGroupChat) return undefined;
    const cgId = currentGroup?.group?._id || currentGroup?.group?.id;
    if (cgId && _gid && sameId(cgId, _gid) && Array.isArray(currentGroup?.members)) {
      return currentGroup.members.filter((m) => m?.status !== 'removed' && !m?.isDeleted).length;
    }
    return chatData?.group?.memberCount || chatData?.members?.length || chatData?.memberCount;
  }, [isGroupChat, currentGroup, _gid, chatData]);

  // Refs
  const fadeAnimRef = useRef(null);
  const flatListRef = useRef(null);
  const socketRef = useRef(null);
  const typingTimeoutRef = useRef(null);
  const peerTypingTimeoutRef = useRef(null); // Separate timeout for peer typing
  const appState = useRef(AppState.currentState);
  // T-A-06: read receipts need the chat on screen — app foreground AND this
  // screen focused (not covered by Group info / Message info / a viewer pushed
  // on top, which keep ChatScreen mounted). Both are event-driven refs.
  const screenFocusedRef = useRef(true);
  const foregroundReadRef = useRef(null);
  const canReadNow = () => canSendReadReceipt({
    appState: AppState.currentState,
    screenFocused: screenFocusedRef.current,
    chatOpen: Boolean(chatIdRef.current),
  });
  const presenceCheckInterval = useRef(null);
  const hasSyncedRef = useRef(false);
  const chatIdRef = useRef(null);
  // True until the chat-init effect has run once. Guards the seed against the
  // effect's unconditional list reset. See the init effect below.
  const isFirstInitRunRef = useRef(true);
  const currentUserIdRef = useRef(null);
  const currentUserNameRef = useRef('');
  const groupMembersMapRef = useRef({});
  const allMessagesRef = useRef([]);
  // Size of the currently-loaded message window (grows as the user scrolls up).
  // refreshMessagesFromDB reads at least this many rows so a re-read triggered
  // by an incoming message / receipt / reaction never collapses the list back
  // to the first page (which made it "load again and again" on every event).
  const loadedLimitRef = useRef(INITIAL_PAGE_SIZE);
  const pendingMessagesRef = useRef([]);
  const socketCheckInterval = useRef(null);
  const isComponentMounted = useRef(true);
  const reconnectAttempts = useRef(0);
  // mediaId → message whose bubble download failed on the NETWORK; re-run
  // automatically on reconnect (see the connectivity effect).
  const networkFailedDownloadsRef = useRef(new Map());
  const handleDownloadMediaRef = useRef(null);
  const reconnectTimeoutRef = useRef(null);
  const searchTimeoutRef = useRef(null);
  const initialLoadDoneRef = useRef(false);
  // True once the first (small) DB paint of the current chat has run. Separate
  // from initialLoadDoneRef (which flips only after the WHOLE open sequence,
  // socket join included) so the background grow-to-full-window refresh can't
  // be mistaken for another first paint and read the small page again.
  const firstPaintDoneRef = useRef(false);
  // Cold-start recovery: set when the on-open message fetch could not be
  // emitted (socket still connecting). The `connect` handler checks it and
  // fires the FULL fetch the open owed, instead of a seq-delta that assumes
  // local rows already exist.
  const pendingInitialFetchRef = useRef(false);
  const heartbeatIntervalRef = useRef(null);
  const idleTimeoutRef = useRef(null);
  const backgroundAwayTimeoutRef = useRef(null);
  const lastInteractionAtRef = useRef(Date.now());
  const queuedManualPresenceRef = useRef([]);
  const queuedMediaUploadsRef = useRef([]);
  const mediaUploadQueueInFlightRef = useRef(false);
  // tempIds with an upload currently running. Queue rows are persisted BEFORE
  // the upload starts (kill-safety), so the reconnect flush must skip rows
  // whose upload is still in flight or it would double-upload them.
  const activeMediaUploadTempIdsRef = useRef(new Set());
  // Socket payloads for media whose HTTP upload finished but whose realtime
  // emit hasn't been ack'd yet — keyed by tempId. The delivery watchdog re-emits
  // from here (idempotent; server dedupes on clientMessageId) instead of showing
  // a scary Retry for media that is already safely on the server.
  const pendingMediaEmitRef = useRef({});
  const mediaReemitTriedRef = useRef(new Set());
  // tempIds whose text send has a durable outbox row: a NON-terminal refusal
  // on those is retried by OutboxWorker, so the bubble keeps its clock.
  const outboxBackedRef = useRef(new Set());
  const flushQueuedMediaUploadsRef = useRef(async () => {});
  // Rebuilds the "sending" bubble for any still-queued media/album upload on chat
  // open — the durable AsyncStorage upload queue (NOT the lock-contended SQLite
  // messages table) is the source of truth for in-flight uploads, so the bubble
  // survives even when the optimistic SQLite write lost a WAL-lock race.
  const rehydratePendingUploadBubblesRef = useRef(async () => {});
  const reconcileStaleSendingMediaRef = useRef(async () => {});
  const presenceUpdateVersionRef = useRef(0);
  const readMarkTimeoutRef = useRef(null);
  const lastMessageSyncAtRef = useRef(0);
  const forceReloadPendingRef = useRef(false);
  const visibilityReadTimeoutRef = useRef(null);
  const loadMoreInFlightRef = useRef(false);
  const fetchOlderCursorRef = useRef(null);
  const lastInitializedChatRef = useRef(null);
  const isHardReloadingRef = useRef(false);
  const deletedTombstonesRef = useRef({});
  // Pending edits for messages not yet in local state (out-of-order arrival).
  // Keyed by normalized messageId → { text, editedAt }. Persisted per-chat so a
  // relaunch before the message syncs in still applies the edit on arrival.
  const pendingEditsRef = useRef({});
  // Latest applyMutatedMessages — held in a ref so the socket-handler closure
  // (setupSocketListeners, defined earlier) can call the up-to-date function
  // without a TDZ forward-reference in its dependency array.
  const applyMutatedMessagesRef = useRef(null);
  // Snapshots of messages optimistically deleted-for-everyone, keyed by resolved
  // id, so a server rejection (CANNOT_DELETE_FOR_EVERYONE / DELETE_TIMEOUT) can
  // restore the original message.
  const pendingDeleteSnapshotsRef = useRef({});
  // Tracks chatIds whose local "clear" cleanup is currently in-flight.
  // Prevents the REST success path and the `chat:cleared:*` socket echo from
  // racing on the same SQLite writes (which surfaces as "database is locked").
  const clearInFlightRef = useRef(new Set());
  // Track tempIds of recently sent messages for dedup against sync responses
  const sentTempIdsRef = useRef(new Set());
  // Track message IDs that were created by forwarding — persists across chat navigations
  const forwardedMsgIdsRef = useRef(new Set());
  const cancelledMsgIdsRef = useRef(new Set());
  const groupScheduleTimersRef = useRef(new Map()); // tempId → timer for client-side group scheduling
  const pendingPreviewSyncRef = useRef(false);
  // Cache reply data by messageId — never lost even if SQLite row is overwritten
  const replyDataCacheRef = useRef({});
  // Track pending reply/quote tempIds for response mapping (server doesn't echo tempId)
  const pendingReplyTempIdRef = useRef(null);
  const localSaveTimeoutRef = useRef(null);
  const socketHandlerRegistryRef = useRef(new Map());

  // ── SYNCHRONOUS FIRST-PAINT SEED ──────────────────────────────────────────
  // The whole point: paint real bubbles in the FIRST render, the way WhatsApp
  // does, instead of mounting empty and filling in from an effect.
  //
  // Everything below is derived with zero awaits. `chatData.chatId` comes
  // straight off the route item the chat list passed in, and the user id is
  // read from the module cache — so for a normal list tap the chat id is known
  // before React commits, and ChatCache.getMessages() is a plain Map lookup.
  //
  // The chat id MUST be computed exactly the way initializeChat computes
  // `generatedChatId`, or the derive effect below would filter the seeded rows
  // out against a different id. Where it can't be derived deterministically
  // (a brand-new group with no id yet, or a private chat before the user cache
  // is warm) we seed nothing and fall back to the old async path — correctness
  // first, speed second.
  const seed = useMemo(() => {
    const isGrp = chatData.chatType === 'group' || chatData.isGroup;
    const isBcast = chatData.chatType === 'broadcast' || Boolean(chatData.isBroadcast);
    const cachedUser = getCachedUserInfoSync();
    const uid = cachedUser ? (cachedUser._id || cachedUser.id) : null;
    let cid = chatData.chatId || routeChatId || null;
    if (!cid) {
      if (isGrp) cid = chatData.groupId || chatData.group?._id || null; // NEVER the grp_<now> fallback
      else if (!isBcast && uid && chatData.peerUser?._id) cid = buildPrivateChatId(uid, chatData.peerUser._id);
    }
    if (!cid) return { chatId: null, userId: uid, messages: [] };
    const cached = ChatCache.hasMessages(cid) ? ChatCache.getMessages(cid) : [];
    return { chatId: cid, userId: uid, messages: Array.isArray(cached) ? cached : [] };
    // Deliberately computed ONCE per mount: this is a first-paint seed, not a
    // live subscription. Every later update flows through initializeChat and
    // the normal SQLite/socket paths.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const hasSeed = seed.messages.length > 0;

  // State
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [messages, setMessages] = useState(seed.messages);
  const [allMessages, setAllMessages] = useState(seed.messages);
  const [scheduledMessages, setScheduledMessages] = useState([]);
  const [selectedMessage, setSelectedMessages] = useState([]);
  const [currentUserId, setCurrentUserId] = useState(seed.userId);
  // Seeding the id (not just the messages) is what makes the seed survive: the
  // derive effect below bails out and CLEARS `messages` while `chatId` is null,
  // which would wipe the seeded rows on the very first commit.
  const [chatId, setChatId] = useState(seed.chatId);
  // A seeded chat is, by definition, already loaded — never show it a spinner.
  const [isLoadingInitial, setIsLoadingInitial] = useState(!hasSeed);
  // Lazy ref init (idempotent, runs only on the first render): the hot paths
  // read chatIdRef/currentUserIdRef/allMessagesRef, not state, so leaving them
  // null while the seeded state was already painted would make a message that
  // arrives in that first tick fail its chat-id check and be dropped.
  if (seed.chatId && chatIdRef.current === null) chatIdRef.current = seed.chatId;
  if (seed.userId && currentUserIdRef.current === null) currentUserIdRef.current = seed.userId;
  if (hasSeed && allMessagesRef.current.length === 0) allMessagesRef.current = seed.messages;
  const [userStatus, setUserStatus] = useState("");
  const [lastSeen, setLastSeen] = useState(null);
  const [customStatus, setCustomStatus] = useState("");
  const [presenceDetails, setPresenceDetails] = useState(null);
  const [manualPresencePending, setManualPresencePending] = useState(false);
  
  // FIXED: Separate typing states for local user and peer
  const [isPeerTyping, setIsPeerTyping] = useState(false); // Peer is typing
  const [isLocalTyping, setIsLocalTyping] = useState(false); // Local user is typing
  
  const [currentPage, setCurrentPage] = useState(1);
  const [hasMoreMessages, setHasMoreMessages] = useState(true);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  // True ONLY while an older-history page is being fetched from the server
  // (network), never during local SQLite reads — drives the top-of-list spinner.
  const [isBackfilling, setIsBackfilling] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isManualReloading, setIsManualReloading] = useState(false);
  const [isLoadingFromLocal, setIsLoadingFromLocal] = useState(!hasSeed);
  const [hasLoadedFromAPI, setHasLoadedFromAPI] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [searchResults, setSearchResults] = useState([]);
  const [currentSearchIndex, setCurrentSearchIndex] = useState(-1);
  const [showMediaOptions, setShowMediaOptions] = useState(false);
  const [downloadedMedia, setDownloadedMedia] = useState({});
  const [mediaViewer, setMediaViewer] = useState({ visible: false, uri: null, type: null });
  const [pendingMedia, setPendingMedia] = useState(null);
  const [downloadProgress, setDownloadProgress] = useState({});
  const [uploadProgress, setUploadProgress] = useState({});

  // Mark an optimistic media row failed in ALL THREE layers.
  //
  // Every media failure path used to update React state ONLY, so the row stayed
  // 'sending' in SQLite and in the in-memory ChatCache. Reopening the chat
  // repainted a stuck "uploading" bubble for an upload that had already been
  // permanently rejected (e.g. a 400 "file type is blocked"), and the user had no
  // way to tell it would never finish. The failed-bubble UI only renders when the
  // PERSISTED status says 'failed'.
  //
  // Declared up here (not next to sendMedia) so the reconciliation on the chat
  // read path can call it too — that runs long before sendMedia is defined.
  const markMediaFailed = useCallback((tempId, why = 'unknown') => {
    if (!tempId) return;
    console.warn('[FAILED-TRACE] markMediaFailed', { tempId, why });
    setAllMessages((prev) => prev.map((m) => (m.tempId === tempId ? { ...m, status: 'failed' } : m)));
    setUploadProgress((prev) => ({ ...prev, [tempId]: 0 }));
    try {
      ChatCache.updateMessage(chatIdRef.current, tempId, { status: 'failed' });
    } catch { /* cache is best-effort */ }
    SqliteWriter.enqueue('updateMessageStatus', { id: tempId, status: 'failed' }).catch(() => {});
  }, []);

  // Kick the upload queue again shortly after a TRANSIENT failure.
  //
  // The queue flush otherwise only runs on a socket reconnect or when the chat
  // is reopened. A plain network blip on an otherwise healthy connection is
  // neither, so the re-send waited for the user to navigate away and back —
  // which is exactly what made a shared photo sit there looking broken and
  // then "fix itself" when they returned to the chat.
  const mediaRetryTimersRef = useRef(new Map());
  const scheduleMediaRetry = useCallback((tempId, attempt = 0) => {
    if (!tempId) return;
    const timers = mediaRetryTimersRef.current;
    if (timers.has(tempId)) clearTimeout(timers.get(tempId));
    // 3s, 6s, 12s, 24s — long enough for a flapping link to settle, short
    // enough that the bubble never looks stuck.
    const delay = Math.min(3000 * (2 ** Math.max(0, attempt)), 24000);
    const timer = setTimeout(async () => {
      timers.delete(tempId);
      let outcome = null;
      try { outcome = await flushQueuedMediaUploadsRef.current?.(); } catch { /* best effort */ }
      // Offline right now: the reconnect flush normally takes over, but a link
      // that never flips NetInfo (weak Wi-Fi) would leave the row parked for
      // good — keep a slow heartbeat until the flush can actually run.
      if (outcome === 'offline') scheduleMediaRetryRef.current?.(tempId, Math.max(attempt, 2));
    }, delay);
    timers.set(tempId, timer);
  }, []);
  const scheduleMediaRetryRef = useRef(null);
  scheduleMediaRetryRef.current = scheduleMediaRetry;
  useEffect(() => () => {
    mediaRetryTimersRef.current.forEach((t) => clearTimeout(t));
    mediaRetryTimersRef.current.clear();
  }, []);

  // tempId -> true for uploads the user paused (mirrors the durable
  // `paused: true` flag on the persisted media_upload_queue rows + the
  // module-level uploadPauseRegistry, but as React state so bubbles re-render).
  const [pausedUploads, setPausedUploads] = useState({});
  const [mediaDownloadStates, setMediaDownloadStates] = useState({});
  const [isChatMuted, setIsChatMuted] = useState(Boolean(item?.isMuted));
  const [muteUntil, setMuteUntil] = useState(item?.muteUntil || null);
  const [editingMessage, setEditingMessage] = useState(null);
  const [replyTarget, setReplyTarget] = useState(null);

  const buildMediaUploadQueueStorageKey = useCallback(
    () => `${MEDIA_UPLOAD_QUEUE_KEY}_${currentUserIdRef.current || 'anon'}`,
    []
  );

  const buildMediaStatusEventKey = useCallback((chatIdValue, messageIdValue) => {
    const normalizedChatId = normalizeId(chatIdValue);
    const normalizedMessageId = normalizeId(messageIdValue);
    if (!normalizedChatId || !normalizedMessageId) return null;
    return `${normalizedChatId}:${normalizedMessageId}:downloaded`;
  }, []);

  const getOrCreateDeviceId = useCallback(async () => {
    try {
      const existing = await AsyncStorage.getItem('deviceId');
      if (existing && String(existing).trim()) {
        return String(existing);
      }
      const generated = `device_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
      await AsyncStorage.setItem('deviceId', generated);
      return generated;
    } catch (error) {
      console.error('getOrCreateDeviceId error', error);
      return `device_fallback_${Date.now()}`;
    }
  }, []);

  const validateMediaMessagePayload = useCallback((messagePayload = {}) => {
    const missing = [];
    if (!messagePayload?.mediaId) missing.push('mediaId');
    if (!messagePayload?.mediaUrl) missing.push('mediaUrl');
    // View Once ships with NO thumbnail by design (metadata-only bubble) —
    // requiring one here failed every view-once send with "missing fields".
    if (!messagePayload?.mediaThumbnailUrl && !messagePayload?.viewOnce) missing.push('mediaThumbnailUrl');
    if (!messagePayload?.mediaMeta || typeof messagePayload.mediaMeta !== 'object') {
      missing.push('mediaMeta');
    }
    return {
      isValid: missing.length === 0,
      missing,
    };
  }, []);

  const createMediaMessagePayload = useCallback(({
    uploadResponse,
    file,
    messageType,
    senderId,
    senderDeviceId,
    receiverId,
    chatId,
    messageId,
    caption = '',
  }) => {
    const uploadData = uploadResponse?.data || uploadResponse || {};
    const normalizedMessageType = normalizeOutboundMessageType(
      uploadData?.fileCategory || messageType || file?.type || 'file'
    );
    // The local message id must be UNIQUE PER SEND. It must NEVER be derived
    // from the upload response: the sha256 dedupe returns the SAME media doc
    // (same _id / messageId) when the same file is sent twice, so deriving the
    // message id from it gave two different messages one id — SQLite's
    // ON CONFLICT(id) then overwrote bubble #1 with bubble #2 (the "previous
    // view-once disappears when I send another" bug). The server allocates its
    // own canonical UUID at persist time regardless; this id only has to be
    // locally unique until the ack renames the row.
    const generatedMessageId = String(messageId || generateClientMessageId());
    const resolvedFileName = file?.name || extractFileName(file?.uri || uploadData?.previewUrl || uploadData?.thumbnailUrl);
    const resolvedMimeType = file?.type || uploadData?.mimeType || `application/${normalizedMessageType}`;
    const mediaId = resolveUploadMediaId(uploadData) || generatedMessageId;

    const isGrpPayload = chatData?.chatType === 'group' || chatData?.isGroup;
    return {
      chatId,
      chatType: chatData?.chatType || 'private',
      ...(isGrpPayload && { groupId: chatData?.groupId || chatData?.group?._id || chatId }),
      messageId: generatedMessageId,
      senderId,
      senderDeviceId,
      receiverId: isGrpPayload ? null : receiverId,
      messageType: normalizedMessageType,
      mediaId,
      mediaUrl: uploadData?.previewUrl || uploadData?.mediaUrl || '',
      mediaThumbnailUrl: uploadData?.thumbnailUrl || uploadData?.previewUrl || '',
      mediaMeta: {
        fileName: resolvedFileName,
        // Never null when the picked file reported a size — prep refreshes
        // size from disk, and the server's sizeAfter wins when present.
        fileSize: uploadData?.sizeAfter || uploadData?.fileSize || file?.size || file?.fileSize || null,
        mimeType: resolvedMimeType,
        width: uploadData?.width || null,
        height: uploadData?.height || null,
        // Server-persisted integrity hashes — receivers verify contentHash
        // after download; sourceHash enables upload dedupe on replays.
        ...(uploadData?.contentHash ? { contentHash: uploadData.contentHash } : {}),
        ...((uploadData?.sourceHash || file?.sourceHash)
          ? { sourceHash: uploadData?.sourceHash || file?.sourceHash }
          : {}),
      },
      status: 'sent',
      // `text` is the CAPTION, and a photo/video has none unless the user typed
      // one — it must never be the file name. It used to be, and the server
      // persists + echoes whatever it gets, so every image arrived at the
      // recipient captioned "Screenshot_20260910-101828.jpg" (shown under the
      // image, and used as the group chat-list preview). The name still travels
      // in `mediaMeta.fileName` above, which is what the file bubble, the
      // chat-list preview and every download/save/share path actually read.
      // Documents/audio keep it: their name IS the content the row shows, and
      // older rows without mediaMeta still fall back to it.
      text: isVisualMediaType(normalizedMessageType) ? (caption || '') : (file?.name || ''),
      createdAt: uploadData?.createdAt || new Date().toISOString(),
    };
  }, [normalizeOutboundMessageType]);

  // Download reports (sender's blue tick) live in the app-wide
  // services/mediaDownloadReport queue; loading it here just kicks a flush of
  // anything left pending (same AsyncStorage key as before).
  const loadQueuedMediaStatusUpdates = useCallback(async () => {
    flushMediaDownloadReports().catch(() => {});
  }, []);

  const persistMediaUploadQueue = useCallback(async (queueItems) => {
    try {
      await AsyncStorage.setItem(buildMediaUploadQueueStorageKey(), JSON.stringify(queueItems || []));
    } catch (error) {
      console.error('persistMediaUploadQueue error', error);
    }
  }, [buildMediaUploadQueueStorageKey]);

  const loadQueuedMediaUploads = useCallback(async () => {
    try {
      const raw = await AsyncStorage.getItem(buildMediaUploadQueueStorageKey());
      const parsed = raw ? JSON.parse(raw) : [];
      const rows = Array.isArray(parsed) ? parsed : [];
      queuedMediaUploadsRef.current = rows;

      // Re-hydrate paused flags so a killed app comes back with the same
      // uploads paused — and the flush loop keeps skipping them (no
      // auto-resume until the user taps play).
      const pausedIds = rows
        .filter((row) => row?.paused === true && row?.tempId)
        .map((row) => String(row.tempId));
      if (pausedIds.length > 0) {
        hydratePausedUploads(pausedIds);
        setPausedUploads((prev) => {
          const next = { ...prev };
          pausedIds.forEach((id) => { next[id] = true; });
          return next;
        });
      }
      // Resumable rows (chunked session with a server offset) come back with
      // their real percent — the ring showed 2% after a relaunch although the
      // resume continues from the stored offset.
      const restored = {};
      rows.forEach((row) => {
        const off = Number(row?.chunkSession?.offset || 0);
        const size = Number(row?.chunkSession?.totalBytes || row?.mediaObj?.file?.size || 0);
        if (row?.tempId && off > 0 && size > 0 && off < size) {
          restored[String(row.tempId)] = Math.max(0.02, Math.min(0.98, off / size));
        }
      });
      if (Object.keys(restored).length > 0) {
        setUploadProgress((prev) => ({ ...restored, ...prev }));
      }
    } catch (error) {
      console.error('loadQueuedMediaUploads error', error);
      queuedMediaUploadsRef.current = [];
    }
  }, [buildMediaUploadQueueStorageKey]);

  const persistMessagesForChatImmediate = useCallback(async (chatIdValue, nextMessages) => {
    try {
      const normalizedChatId = normalizeId(chatIdValue || chatIdRef.current);
      if (!normalizedChatId) return;
      const rows = Array.isArray(nextMessages) ? nextMessages : [];
      if (rows.length > 0) {
        await ChatDatabase.saveMessages(rows.map(m => ({ ...m, chatId: m.chatId || normalizedChatId })));
      }
    } catch (error) {
      console.error('persistMessagesForChatImmediate error', error);
    }
  }, []);

  const applyMediaDownloadedStateLocally = useCallback(async ({ messageId, chatId: targetChatId, isMediaDownloaded = true, localUri = null }) => {
    const normalizedMessageId = normalizeId(messageId);
    if (!normalizedMessageId) return;

    const applyPatch = (msg) => {
      const msgId = normalizeId(msg?.serverMessageId || msg?.id || msg?.tempId || msg?.mediaId);
      if (!sameId(msgId, normalizedMessageId)) return msg;
      if (msg?.isDeleted || isDeletedForUser(msg?.deletedFor, currentUserIdRef.current) || msg?.type === 'system') {
        return msg;
      }

      const nextPayload = normalizeMessagePayloadWithDownloadFlag(
        msg.type || msg.mediaType || msg.messageType,
        { ...(msg.payload || {}), isMediaDownloaded: Boolean(isMediaDownloaded) }
      );

      return {
        ...msg,
        localUri: localUri || msg.localUri || null,
        payload: nextPayload,
        isMediaDownloaded: Boolean(nextPayload?.isMediaDownloaded || localUri || msg?.localUri),
        downloadStatus: Boolean(isMediaDownloaded)
          ? MEDIA_DOWNLOAD_STATUS.DOWNLOADED
          : (msg?.downloadStatus || MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED),
      };
    };

    setMessages((prev) => prev.map(applyPatch));

    let cachedUpdated = null;
    setAllMessages((prev) => {
      const updated = prev.map(applyPatch);
      cachedUpdated = updated;
      return updated;
    });

    if (cachedUpdated) {
      await persistMessagesForChatImmediate(targetChatId || chatIdRef.current, cachedUpdated);
    } else {
      // Download completed AFTER this screen unmounted (user navigated away
      // mid-download): setState updaters never run on a dead instance, so
      // patch the SQLite row directly — the bubble must show the downloaded
      // media when the user returns, from persisted state alone.
      try {
        const existingRow = await ChatDatabase.getMessage(normalizedMessageId);
        if (existingRow) {
          const patched = applyPatch(existingRow);
          if (patched !== existingRow) {
            await ChatDatabase.upsertMessage({
              ...patched,
              chatId: patched.chatId || targetChatId || chatIdRef.current,
            });
          }
        }
      } catch { /* best-effort — LocalStorageService media record still covers the bubble */ }
    }
  }, [persistMessagesForChatImmediate]);

  const markMediaRemovedLocally = useCallback(async (mediaIds = []) => {
    const normalizedIds = Array.isArray(mediaIds)
      ? mediaIds.map(normalizeId).filter(Boolean)
      : [];

    if (normalizedIds.length === 0) return;

    const idSet = new Set(normalizedIds);
    const matchesMedia = (msg = {}) => {
      const candidates = [
        normalizeId(msg?.mediaId),
        normalizeId(msg?.serverMessageId),
        normalizeId(msg?.id),
        normalizeId(msg?.tempId),
      ].filter(Boolean);
      return candidates.some((candidate) => idSet.has(candidate));
    };

    const applyPatch = (msg = {}) => {
      if (!matchesMedia(msg)) return msg;
      const nextPayload = normalizeMessagePayloadWithDownloadFlag(
        msg.type || msg.mediaType || msg.messageType,
        { ...(msg.payload || {}), isMediaDownloaded: false }
      );

      return {
        ...msg,
        localUri: null,
        payload: nextPayload,
        isMediaDownloaded: false,
        downloadStatus: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
      };
    };

    setDownloadedMedia((prev) => {
      const next = { ...prev };
      normalizedIds.forEach((id) => {
        delete next[id];
      });
      return next;
    });

    setMediaDownloadStates((prev) => {
      const next = { ...prev };
      normalizedIds.forEach((id) => {
        next[id] = {
          ...(next[id] || { mediaId: id }),
          status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
          progress: 0,
          localPath: null,
          error: null,
          updatedAt: Date.now(),
        };
      });
      return next;
    });

    setMessages((prev) => prev.map(applyPatch));

    let cachedUpdated = null;
    setAllMessages((prev) => {
      const updated = prev.map(applyPatch);
      cachedUpdated = updated;
      return updated;
    });

    if (cachedUpdated) {
      await persistMessagesForChatImmediate(chatIdRef.current, cachedUpdated);
    }
  }, [persistMessagesForChatImmediate]);

  useEffect(() => {
    let mounted = true;

    const bootstrap = async () => {
      try {
        await mediaDownloadManager.rehydrate();
        const cachedMap = await mediaDownloadManager.getCachedMediaMap();
        if (!mounted) return;

        const nextDownloaded = {};
        const nextStates = {};

        Object.entries(cachedMap || {}).forEach(([mediaId, row]) => {
          if (!mediaId) return;
          if (row?.localPath) {
            nextDownloaded[String(mediaId)] = row.localPath;
          }
          nextStates[String(mediaId)] = {
            mediaId: String(mediaId),
            status: row?.downloadStatus || MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
            progress: row?.downloadStatus === MEDIA_DOWNLOAD_STATUS.DOWNLOADED ? 100 : 0,
            localPath: row?.localPath || null,
            error: null,
          };
        });

        // RE-ATTACH to live transfers. Downloads are owned by the module-level
        // MediaDownloadManager and keep running while this screen was away —
        // the cached map above only knows COMPLETED/FAILED rows, so without
        // this overlay an in-flight download rendered as NOT_DOWNLOADED on
        // remount (the "download got cancelled" illusion). Live states win
        // over persisted rows: DOWNLOADING/PAUSED come back with their real
        // current progress, and a download that finished while the user was in
        // another chat comes back DOWNLOADED with its localPath.
        const liveStates = typeof mediaDownloadManager.getAllStates === 'function'
          ? mediaDownloadManager.getAllStates()
          : {};
        Object.entries(liveStates).forEach(([mediaId, live]) => {
          if (!mediaId || !live) return;
          nextStates[String(mediaId)] = { ...live };
          if (live.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADED && live.localPath) {
            nextDownloaded[String(mediaId)] = live.localPath;
          }
        });

        setDownloadedMedia((prev) => ({ ...prev, ...nextDownloaded }));
        // Merge order matters: `prev` may already hold FRESHER live progress
        // from subscription events that fired between mount and this async
        // bootstrap — never clobber a live DOWNLOADING entry with a stale row.
        setMediaDownloadStates((prev) => {
          const merged = { ...prev, ...nextStates };
          Object.entries(prev).forEach(([mediaId, existing]) => {
            if (
              existing?.status === MEDIA_DOWNLOAD_STATUS.DOWNLOADING &&
              Number(existing?.updatedAt || 0) > Number(merged[mediaId]?.updatedAt || 0)
            ) {
              merged[mediaId] = existing;
            }
          });
          return merged;
        });
      } catch (error) {
        console.warn('media download bootstrap failed', error);
      }
    };

    bootstrap().catch(() => {});

    // Resume interrupted downloads after an app kill: single-media downloads
    // (MediaService.downloadToLocal) and album tiles (DownloadQueue) share the
    // same persisted download-queue rows, so one hydratePending() re-drains
    // everything left in 'pending' / 'downloading' / 'failed'. Called directly
    // on the service — the old MediaContext that used to do this was never
    // mounted (dead code, now removed). Once per app session.
    if (!_downloadResumeRan) {
      _downloadResumeRan = true;
      DownloadQueue.hydratePending().catch(() => {});
    }

    // Storage hygiene — once per app session, fire-and-forget, never blocks
    // startup: usage snapshot, orphaned-record cleanup, aged thumbnail-cache
    // sweep. NO automatic quota eviction: WhatsApp never deletes downloaded
    // media on its own — the old 1GB LRU eviction deleted users' photos and
    // they came back as "Couldn't download — ask to resend".
    if (!_storageHygieneRan) {
      _storageHygieneRan = true;
      (async () => {
        const usage = await localStorageService.getStorageUsage();
        console.log('[MEDIA:STORAGE:USAGE]', usage);
        await localStorageService.cleanupOrphanedMedia();
        await localStorageService.cleanupCache();
      })().catch(() => {});
    }

    const unsubscribe = mediaDownloadManager.subscribe((event) => {
      if (!mounted || !event?.mediaId) return;

      const mediaId = String(event.mediaId);
      const state = event?.state || {};
      const stateStatus = String(state?.status || '').toUpperCase();

      setMediaDownloadStates((prev) => ({
        ...prev,
        [mediaId]: {
          ...(prev[mediaId] || { mediaId, status: MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED, progress: 0 }),
          status: stateStatus || MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
          progress: Number(state?.progress || 0),
          localPath: state?.localPath || null,
          error: state?.error || null,
          updatedAt: Date.now(),
        },
      }));

      if (stateStatus === MEDIA_DOWNLOAD_STATUS.DOWNLOADING) {
        setDownloadProgress((prev) => ({
          ...prev,
          [mediaId]: Math.max(0, Math.min(1, Number(state?.progress || 0) / 100)),
        }));
      }

      if (stateStatus === MEDIA_DOWNLOAD_STATUS.DOWNLOADED && state?.localPath) {
        setDownloadedMedia((prev) => ({ ...prev, [mediaId]: state.localPath }));
        setDownloadProgress((prev) => {
          const copy = { ...prev };
          delete copy[mediaId];
          return copy;
        });
      }

      if (stateStatus === MEDIA_DOWNLOAD_STATUS.FAILED) {
        setDownloadProgress((prev) => {
          const copy = { ...prev };
          delete copy[mediaId];
          return copy;
        });
      }
    });

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  // Color helper
  const pastelColors = [
    "#833AB4", "#1DB954", "#02958a", "#026158", "#777737",
    "#F56040", "#34B7F1", "#03b0a2", "#FF5A5F", "#3A3A3A",
    "#FF0000", "#00A699",
  ];
  const getUserColor = useCallback((str) => {
    if (!str) return pastelColors[0];
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    const index = Math.abs(hash) % pastelColors.length;
    return pastelColors[index];
  }, []);

  // Keep refs in sync
  useEffect(() => {
    chatIdRef.current = chatId;
    // Never downgrade a known id back to null: the hot ingest paths read this
    // ref to decide which side a row belongs on, and a momentary null is what
    // stamps an outgoing message as received.
    currentUserIdRef.current = currentUserId || getCurrentUserId() || null;
  }, [chatId, currentUserId]);

  // The authenticated id can land AFTER the first messages are already on
  // screen (a cold start reads it from disk while the seeded bubbles paint).
  // Adopting it here re-runs every viewer-relative derivation — bubble side
  // included — so alignment settles correctly no matter which arrived first.
  useEffect(() => {
    const adopt = (userId) => {
      if (!userId) return;
      currentUserIdRef.current = userId;
      // `prev ||` — initializeChat's own read is authoritative for this mount;
      // this only fills the gap before it lands.
      setCurrentUserId((prev) => prev || userId);
    };
    adopt(getCurrentUserId());
    return subscribeCurrentUser(adopt);
  }, []);

  // Keep allMessagesRef in sync for stale-closure-safe reads
  useEffect(() => {
    allMessagesRef.current = allMessages;
  }, [allMessages]);

  // Keep scheduledMessagesRef in sync for stale-closure-safe reads
  const scheduledMessagesRef = useRef([]);
  useEffect(() => {
    scheduledMessagesRef.current = scheduledMessages;
  }, [scheduledMessages]);

  // ── Scheduled-message bookkeeping ──
  // tempId → serverId once the server accepted the schedule (ack OR the
  // message:schedule:response event, whichever lands first — both are handled).
  const boundScheduledRef = useRef(new Map());
  // Cancel tapped before the server acked: the cancel is sent once the real id
  // is known (the server cannot cancel a temp_sched_ id).
  // tempId → function(serverId) that sends the cancel.
  const pendingScheduleCancelRef = useRef(new Map());

  const bindScheduledToServer = useCallback((tempId, serverId, schedTime) => {
    if (!tempId || !serverId) return;
    if (boundScheduledRef.current.get(tempId) === String(serverId)) return;
    boundScheduledRef.current.set(tempId, String(serverId));
    const row = (scheduledMessagesRef.current || []).find((m) => m.tempId === tempId);
    setScheduledMessages((prev) => prev.map((m) => (m.tempId !== tempId ? m : {
      ...m,
      id: serverId,
      serverMessageId: serverId,
      synced: true,
      isScheduled: true,
      scheduleTime: schedTime || m.scheduleTime,
    })));
    const pendingCancel = pendingScheduleCancelRef.current.get(tempId);
    if (pendingCancel) {
      pendingScheduleCancelRef.current.delete(tempId);
      cancelledMsgIdsRef.current.add(String(serverId));
      try { pendingCancel(serverId, tempId); } catch (_) { /* */ }
      return; // the row is already shown as cancelled locally
    }
    (async () => {
      try {
        await ChatDatabase.acknowledgeMessage(tempId, serverId);
        if (row) {
          await ChatDatabase.upsertMessage({
            ...row,
            id: serverId,
            serverMessageId: serverId,
            status: 'scheduled',
            isScheduled: true,
            scheduleTime: schedTime || row.scheduleTime,
          });
        }
      } catch (e) {
        console.warn('[Schedule] DB persist error:', e?.message);
      }
    })();
  }, []);

  // Server refused (or never confirmed) a schedule: drop the optimistic row
  // and give the text back, so nothing sits there looking scheduled.
  const rollbackScheduled = useCallback((tempId, msgText, reason) => {
    if (!tempId || boundScheduledRef.current.has(tempId)) return;
    boundScheduledRef.current.set(tempId, null);
    // Already cancelled by the user while unconfirmed → just drop it quietly.
    const userCancelled = pendingScheduleCancelRef.current.delete(tempId);
    setScheduledMessages((prev) => prev.filter((m) => m.tempId !== tempId));
    setAllMessages((prev) => prev.filter((m) => m.tempId !== tempId && m.id !== tempId));
    SqliteWriter.enqueue('deleteMessageForMe', { messageId: tempId }).catch(() => {});
    if (userCancelled) return;
    if (msgText) setText((cur) => (cur && cur.trim() ? cur : msgText));
    Alert.alert("Couldn't schedule message", reason || 'Please try again.');
  }, []);

  // Server copies of our own pending scheduled rows. A copy that the server
  // reports sent/delivered/read after scheduleTime IS the delivery — this
  // device missed message:sent:ack (app closed / offline at that moment).
  // Before, sync/history were blocked as "echoes" and the row kept its clock
  // (and a Cancel the server refuses) forever.
  const indexPendingScheduled = useCallback(() => {
    const map = new Map();
    for (const sm of (scheduledMessagesRef.current || [])) {
      if (sm.status !== 'scheduled' && sm.status !== 'processing') continue;
      [sm.id, sm.tempId, sm.serverMessageId].filter(Boolean).forEach((id) => map.set(String(id), sm));
    }
    return map;
  }, []);
  const isServerDeliveryOf = (raw, sm) => {
    if (!['sent', 'delivered', 'read', 'seen'].includes(String(raw?.status || '').toLowerCase())) return false;
    if (raw?.scheduledSentAt) return true;
    const dueMs = Date.parse(sm?.scheduleTime || raw?.scheduleTime || '');
    return Number.isFinite(dueMs) && dueMs <= Date.now();
  };
  // Clear the local schedule state BEFORE the upsert, so neither the
  // scheduledMessages state nor the SQLite guard holds the row back.
  const promoteDeliveredScheduled = useCallback(async (pairs) => {
    if (!pairs.length) return;
    const ids = new Set();
    pairs.forEach(({ sm }) => [sm.id, sm.tempId, sm.serverMessageId].filter(Boolean).forEach((i) => ids.add(String(i))));
    setScheduledMessages((prev) => prev.filter((m) => ![m.id, m.tempId, m.serverMessageId].some((i) => i && ids.has(String(i)))));
    for (const { sm, raw } of pairs) {
      const st = String(raw?.status || 'sent').toLowerCase();
      await ChatDatabase.clearScheduleData(sm.serverMessageId || sm.id, st).catch(() => {});
    }
  }, []);

  // Build group members name lookup map from route item members or Redux currentGroup.
  // Display-name priority (per product spec): device contact name > backend name >
  // mobile number. The device contact name is resolved purely client-side from the
  // local contacts SQLite table (ContactDatabase) — contacts never leave the device.
  useEffect(() => {
    if (!isGroupChat) return;
    // Prefer currentGroup.members (from viewGroup API - has populated user objects with fullName)
    // over chatData.members (from chat list - may have unpopulated userId strings)
    const membersList = (currentGroup?.members?.length > 0 ? currentGroup.members : null)
      || chatData.members;
    if (!membersList || !Array.isArray(membersList) || membersList.length === 0) return;

    let cancelled = false;

    (async () => {
      const map = {};
      membersList.forEach((m) => {
        const u = (typeof m.userId === 'object' && m.userId !== null) ? m.userId : {};
        const id = u._id || (typeof m.userId === 'string' ? m.userId : null) || m._id || m.id;
        if (id) {
          const serverName = u.fullName || m.fullName || m.name || m.username || '';
          const mobileNumber = u.mobileNumber || u.phoneNumber || u.phone || m.mobileNumber || null;
          map[String(id)] = {
            // `fullName` is the resolved display name; device contact name is
            // overlaid below. `serverName` keeps the backend name as fallback.
            fullName: serverName || mobileNumber || '',
            serverName,
            profileImage: u.profileImage || m.profileImage || null,
            mobileNumber,
            role: m.role || 'member',
            // Contact privacy, carried so group sender lines and the member
            // list can apply the rule. Without these the resolver was called
            // with `hideContact: false` for every member and a hidden member
            // kept showing under the viewer's saved name for them.
            userName: u.userName || u.username || m.userName || null,
            hideContact: Boolean(
              u.hideContact ?? u.privacySettings?.hideContact ?? m.hideContact ?? false,
            ),
          };
        }
      });
      if (Object.keys(map).length === 0) return;

      // Overlay device/saved contact names (single bulk read — O(contacts), no
      // per-member DB hits, safe for large groups). Device name wins over backend.
      // Match each member against the registered contact list by user id first,
      // then by the phone-number HASH (the canonical join — works even when the
      // saved contact row has no user_id), then by normalized phone digits.
      try {
        const contacts = await ContactDatabase.loadRegisteredContacts();
        if (!cancelled && Array.isArray(contacts)) {
          const byUserId = {};
          const byHash = {};
          const byPhone = {};
          for (const c of contacts) {
            const nm = (c?.fullName || '').trim();
            if (!nm) continue;
            if (c.userId) byUserId[String(c.userId)] = nm;
            if (c.hash) byHash[String(c.hash).toLowerCase()] = nm;
            const p = onlyDigits(c.normalizedPhone || c.phone || c.number);
            if (p) byPhone[p] = nm;
          }
          Object.keys(map).forEach((id) => {
            let saved = byUserId[id];
            const mobile = map[id].mobileNumber;
            if (!saved && mobile) {
              const h = hashPhoneForMatch(mobile);
              if (h) saved = byHash[h];
              if (!saved) saved = byPhone[onlyDigits(mobile)];
            }
            // A member who hides their details keeps the server's label
            // ("@handle"): the toggle outranks this device's address book, so
            // the saved name must NOT be overlaid for them.
            if (saved && !map[id].hideContact) map[id].fullName = saved;
          });
        }
      } catch (_) { /* contacts optional — fall back to backend names */ }

      if (cancelled) return;
      groupMembersMapRef.current = map;

      // Patch existing messages so device-resolved names take effect immediately.
      // Override (not just fill) so a device contact name replaces a stale backend name.
      setAllMessages((prev) => {
        let changed = false;
        const patched = prev.map((msg) => {
          let updates = null;

          if (msg.senderId) {
            const resolved = map[String(msg.senderId)]?.fullName;
            if (resolved && resolved !== msg.senderName) {
              updates = { ...updates, senderName: resolved };
            }
          }

          if (msg.replyToMessageId && msg.replySenderId) {
            if (sameId(msg.replySenderId, currentUserIdRef.current)) {
              const youName = currentUserNameRef.current || 'You';
              if (msg.replySenderName !== youName) updates = { ...updates, replySenderName: youName };
            } else {
              const resolvedReply = map[String(msg.replySenderId)]?.fullName;
              if (resolvedReply && resolvedReply !== msg.replySenderName) {
                updates = { ...updates, replySenderName: resolvedReply };
              }
            }
          }

          if (updates) {
            changed = true;
            return { ...msg, ...updates };
          }
          return msg;
        });
        return changed ? patched : prev;
      });
    })();

    return () => { cancelled = true; };
  }, [isGroupChat, chatData.members, currentGroup?.members]);

  // Keyboard listeners
  useEffect(() => {
    const showSub = Keyboard.addListener("keyboardDidShow", (e) => setKeyboardHeight(e.endCoordinates.height));
    const hideSub = Keyboard.addListener("keyboardDidHide", () => setKeyboardHeight(0));
    return () => { showSub.remove(); hideSub.remove(); };
  }, []);

  // Cleanup timeouts on unmount
  useEffect(() => {
    return () => {
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
      if (readMarkTimeoutRef.current) clearTimeout(readMarkTimeoutRef.current);
      if (visibilityReadTimeoutRef.current) clearTimeout(visibilityReadTimeoutRef.current);
      if (idleTimeoutRef.current) clearTimeout(idleTimeoutRef.current);
      if (backgroundAwayTimeoutRef.current) clearTimeout(backgroundAwayTimeoutRef.current);
      if (heartbeatIntervalRef.current) clearInterval(heartbeatIntervalRef.current);
      if (localSaveTimeoutRef.current) {
        clearTimeout(localSaveTimeoutRef.current);
        localSaveTimeoutRef.current = null;
      }
    };
  }, []);

  // Focus effect: ensure socket reconnect on focus
  useEffect(() => {
    hasSyncedRef.current = false;
    isComponentMounted.current = true;
    reconnectAttempts.current = 0;
    initialLoadDoneRef.current = false;
    firstPaintDoneRef.current = false;
    checkAndReconnectSocket();
    return () => {
      isComponentMounted.current = false;
      if (reconnectTimeoutRef.current) clearTimeout(reconnectTimeoutRef.current);
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current);
      if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
      if (readMarkTimeoutRef.current) clearTimeout(readMarkTimeoutRef.current);
      if (visibilityReadTimeoutRef.current) clearTimeout(visibilityReadTimeoutRef.current);
      if (idleTimeoutRef.current) clearTimeout(idleTimeoutRef.current);
      if (backgroundAwayTimeoutRef.current) clearTimeout(backgroundAwayTimeoutRef.current);
      if (heartbeatIntervalRef.current) clearInterval(heartbeatIntervalRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Watch network connectivity
  useEffect(() => {
    if (isConnected) {
      reconnectAttempts.current = 0;
      checkAndReconnectSocket();
      if (queuedManualPresenceRef.current.length > 0) {
        flushQueuedManualPresence();
      }
      if (hasPendingMediaDownloadReports()) {
        flushQueuedMediaStatusUpdates();
      }
      // Auto-resume queued/interrupted media uploads on reconnect (WhatsApp
      // behavior — "internet wapas aate hi upload khud resume ho"). This was
      // once disabled because a NetInfo flap re-ran an upload whose bytes were
      // already on the server; the flush is now structurally safe against that
      // duplicate: in-flight lock, live-queue reconcile, active-upload skip
      // (activeMediaUploadTempIdsRef), already-sent status drop, hash-dedup
      // fast-path, and chunked sessions resume from the server's offset — a
      // re-run never re-sends bytes the server already has. User-paused /
      // cancelled rows stay parked (explicit tap only). Short delay lets the
      // socket auth + chat state settle before the re-send.
      setTimeout(() => { flushQueuedMediaUploadsRef.current().catch(() => {}); }, 1500);
      // Downloads get the same reconnect treatment: interrupted/parked rows
      // re-enqueue with a fresh retry budget (their attempts died with the old
      // connection). User-paused/cancelled rows stay parked.
      setTimeout(() => { DownloadQueue.resumeInterrupted().catch(() => {}); }, 1500);
      // Bubble downloads that failed on the network retry by themselves once
      // it's back (WhatsApp) — through the full handleDownloadMedia path so
      // the row's localUri / delivered-media status are written too.
      setTimeout(() => {
        const pending = Array.from(networkFailedDownloadsRef.current.values());
        networkFailedDownloadsRef.current.clear();
        pending.forEach((m) => {
          Promise.resolve(handleDownloadMediaRef.current?.(m, { auto: true })).catch(() => {});
        });
      }, 2000);
    } else {
      setUserStatus("offline");
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
        reconnectTimeoutRef.current = null;
      }
    }
  }, [isConnected, checkAndReconnectSocket]);

  useEffect(() => {
    if (isConnected && isSocketConnected()) {
      emitPresenceActivity({ reason: "network-switch", metadata: { networkType } });
    }
  }, [networkType, isConnected]);

  // App state changes
  useEffect(() => {
    const appStateSubscription = AppState.addEventListener("change", nextAppState => {
      if (appState.current.match(/inactive|background/) && nextAppState === "active") {
        reconnectAttempts.current = 0;
        checkAndReconnectSocket();
        emitPresenceActivity({ reason: "app-foreground" });
        startHeartbeat();
        resetIdleTimer();
        if (backgroundAwayTimeoutRef.current) {
          clearTimeout(backgroundAwayTimeoutRef.current);
          backgroundAwayTimeoutRef.current = null;
        }

        const socket = socketRef.current || getSocket();
        if (socket && isSocketConnected()) {
          socket.emit("app:state", {
            state: "foreground",
            userId: currentUserIdRef.current,
            chatId: chatIdRef.current,
            networkType,
          });
        }

        requestUserPresence();
        if (chatIdRef.current) {
          fetchAndSyncMessagesViaSocket(chatIdRef.current, { limit: SOCKET_FETCH_LIMIT });
        }
        hasSyncedRef.current = false;
        // Back in the foreground with the chat open: reads that were withheld
        // while backgrounded (T-A-06) go out now.
        try { foregroundReadRef.current?.(); } catch { /* best-effort */ }
      } else if (nextAppState.match(/inactive|background/)) {
        if (!hasSyncedRef.current && chatIdRef.current) {
          syncMessagesToAPI();
          hasSyncedRef.current = true;
        }
        // FIXED: Use isLocalTyping state
        if (isLocalTyping) {
          sendTypingStatus(false);
          setIsLocalTyping(false);
        }

        stopHeartbeat();
        if (idleTimeoutRef.current) {
          clearTimeout(idleTimeoutRef.current);
          idleTimeoutRef.current = null;
        }

        const socket = socketRef.current || getSocket();
        if (socket && isSocketConnected()) {
          socket.emit("app:state", {
            state: "background",
            userId: currentUserIdRef.current,
            chatId: chatIdRef.current,
            networkType,
          });
        }

        if (backgroundAwayTimeoutRef.current) {
          clearTimeout(backgroundAwayTimeoutRef.current);
        }

        backgroundAwayTimeoutRef.current = setTimeout(() => {
          if (!isConnected || appState.current === "active") return;
          updatePresenceStatus(PRESENCE_STATUS.AWAY, { reason: "background-timeout" });
        }, PRESENCE_BACKGROUND_AWAY_DELAY);

        if (reconnectTimeoutRef.current) {
          clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = null;
        }
      }
      appState.current = nextAppState;
    });
    return () => { appStateSubscription.remove(); };
  }, [isLocalTyping, checkAndReconnectSocket, isConnected, networkType]);

  // Periodic socket check
  useEffect(() => {
    socketCheckInterval.current = setInterval(() => {
      if (isComponentMounted.current && appState.current === 'active') {
        const socket = getSocket();
        if (!socket || !isSocketConnected()) {
          checkAndReconnectSocket();
        } else {
          reconnectAttempts.current = 0;
        }
      }
    }, PRESENCE_HEARTBEAT_INTERVAL);
    return () => { if (socketCheckInterval.current) clearInterval(socketCheckInterval.current); };
  }, [checkAndReconnectSocket]);

  // Filter messages by current chat ID — always immediate for real-time feel
  // Merges scheduledMessages (sender-only) with chatMessages for display
  // Uses shallow comparison to skip setMessages when nothing actually changed
  const lastMessagesFingerprintRef = useRef('');
  // Live length of the PAINTED list. The fingerprint gate may only skip a
  // repaint when what's on screen already matches — comparing against this ref
  // (not the possibly-stale closure) makes a "gate holds an empty screen while
  // rows exist" state impossible no matter which reset/race preceded it.
  const paintedMessagesLenRef = useRef(0);
  useEffect(() => { paintedMessagesLenRef.current = messages.length; }, [messages]);
  useEffect(() => {
    if (!chatId || (allMessages.length === 0 && scheduledMessages.length === 0)) {
      // Reset the change-gate with the list. Keeping the old fingerprint here
      // was the "loader forever until back-and-reopen" bug: after a same-mount
      // chat re-init the freshly loaded rows can hash to the SAME fingerprint
      // as before the reset, the gate swallowed the setMessages, and the
      // screen sat on the loader/empty state even though SQLite had the rows.
      lastMessagesFingerprintRef.current = '';
      if (messages.length > 0) setMessages([]);
      return;
    }

    const isGrpFilter = chatData.chatType === 'group' || chatData.isGroup;
    const peerId = normalizeId(chatData.peerUser?._id);
    const myId = normalizeId(currentUserId);
    const normalizedChatId = normalizeId(chatId);
    const normalizedGroupId = normalizeId(chatData.groupId);

    const matchesChat = (msg) => {
      if (msg.chatId && sameId(msg.chatId, normalizedChatId)) return true;
      if (isGrpFilter && msg.groupId && (sameId(msg.groupId, normalizedChatId) || sameId(msg.groupId, normalizedGroupId))) return true;
      if (!peerId || !myId) return false;
      return (
        (sameId(msg.receiverId, myId) && sameId(msg.senderId, peerId)) ||
        (sameId(msg.senderId, myId) && sameId(msg.receiverId, peerId))
      );
    };

    const filteredChat = allMessages.filter(msg => {
      if (!matchesChat(msg)) return false;
      if ((msg.status === 'cancelled' || msg.status === 'failed') && !sameId(msg.senderId, myId)) return false;
      return true;
    });
    const filteredScheduled = scheduledMessages.filter(matchesChat);
    // A message held under both its UUID and its Mongo _id shares no id — keep
    // the UUID copy. The text fingerprint below never covers media, which is
    // where the "Unknown size" twin showed up.
    const combined = dropAlternateIdTwins([...filteredScheduled, ...filteredChat]);
    const sorted = combined.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    // Dedup by ID, plus a content fingerprint that ONLY suppresses
    // (a) optimistic-temp ↔ server twins (the pre-ack duplicate flash) and
    // (b) EXACT-same-timestamp twins — the same server message stored under
    // two id forms (uuid messageId vs Mongo _id) shares the identical ms.
    // Two server-confirmed messages may legitimately repeat the same short
    // text from the same sender within seconds ("ok", "hi", "?") — broad
    // fingerprinting those silently dropped real messages from history.
    const seenIds = new Set();
    const fpMap = new Map(); // fp → { tempish, ts } of the row that claimed it
    const isTempish = (m) => !m.serverMessageId
      && (Boolean(m.tempId) || String(m.id || '').startsWith('temp_'));
    const deduped = sorted.filter(msg => {
      // clientMessageId is the exact idempotency key the server now echoes on
      // every copy (ack, fan-out, fetch) — including it here links an optimistic
      // row to its confirmed twin by identity, so the text fingerprint below no
      // longer has to guess.
      const ids = [normalizeId(msg.serverMessageId), normalizeId(msg.id), normalizeId(msg.tempId), normalizeId(msg.clientMessageId)].filter(Boolean);
      if (ids.some(id => seenIds.has(id))) return false;
      // Content fingerprint is TEXT-ONLY (same policy as deduplicateMessages
      // and the SQLite dedupe rules). Media/album/view-once rows all share
      // text '' — fingerprinting them made every in-flight upload (tempish)
      // claim the fp first (list is newest-first) and DROP the sender's
      // earlier media/view-once bubbles in the same ±30s bucket until the
      // ack landed. Identity for media rows is ids only.
      const fpMediaLike = msg.isViewOnce || msg.mediaUrl || msg.mediaItems
        || msg.payload?.viewOnce || msg.payload?.file
        || ['image', 'video', 'audio', 'document', 'location', 'contact'].includes(String(msg.type || msg.messageType || '').toLowerCase());
      if (msg.senderId && msg.text != null && String(msg.text).trim() !== '' && !fpMediaLike) {
        const roundedTs = Math.round((msg.timestamp || 0) / 30000);
        const fp = `${normalizeId(msg.senderId)}|${msg.text}|${roundedTs}`;
        const fpPrev = `${normalizeId(msg.senderId)}|${msg.text}|${roundedTs - 1}`;
        const fpNext = `${normalizeId(msg.senderId)}|${msg.text}|${roundedTs + 1}`;
        const clash = fpMap.get(fp) || fpMap.get(fpPrev) || fpMap.get(fpNext);
        const tempish = isTempish(msg);
        // Only the SAME message stored twice (identical server timestamp) is a
        // content twin. "One side is optimistic" is NOT proof: a second genuine
        // "ok" typed while the first is already confirmed is optimistic too, and
        // hiding it made the new message vanish until its ack (verified: repeat
        // sends). Optimistic↔confirmed twins are now linked by clientMessageId
        // in `ids` above.
        if (clash && clash.ts === Number(msg.timestamp || 0) && clash.ts > 0) return false;
        if (!fpMap.has(fp)) fpMap.set(fp, { tempish, ts: Number(msg.timestamp || 0) });
      }
      for (const id of ids) seenIds.add(id);
      return true;
    });

    // Skip setMessages if content hasn't actually changed — prevents unnecessary FlatList reconciliation.
    // While a message is still sending, its upload progress MUST be part of the
    // fingerprint: album uploads live-patch mediaItems[].uploadProgress on the
    // allMessages row, and without this the gate swallowed every patch — the
    // album's progress ring sat frozen for the whole bulk upload.
    const fingerprint = deduped.map(m => {
      // View-once flips (opened/expired) change NOTHING the base fingerprint
      // tracks — without this the gate swallowed the patch and the sender's
      // bubble never showed "Opened" until some unrelated change re-rendered.
      const mvo = m.viewOnce || m.payload?.viewOnce;
      const voFp = mvo
        ? `:vo${Number(mvo.openedCount || 0)}.${mvo.myStatus || ''}.${mvo.mediaDeleted ? 1 : 0}`
        : '';
      // Call log details can land after the row (healed from callDetails) —
      // without them here the gate swallowed the patch and the bubble never
      // showed its duration.
      const callFp = (m.type === 'call' || m.messageType === 'call')
        ? `:c${m.payload?.outcome || ''}.${m.payload?.durationSec ?? ''}`
        : '';
      // Media availability (File unavailable / repaired by media:attached) and
      // the media id/url the repair patches — otherwise the gate swallows it.
      const availFp = (m.mediaStatus || m.mediaUnavailableReason)
        ? `:ma${m.mediaStatus || ''}.${m.mediaUnavailableReason || ''}.${m.mediaId || ''}`
        : '';
      // Step 35: a location share that moved / stopped (live updates patch
      // only `location`) — otherwise the gate swallows the patch.
      const mloc = m.location || m.payload?.location;
      const locFp = mloc ? `:l${mloc.lat},${mloc.lng}.${mloc.kind || ''}.${mloc.lastUpdatedAt || ''}.${mloc.stoppedAt || ''}.${mloc.liveUntil || ''}` : '';
      const base = `${m.serverMessageId || m.id || m.tempId}:${m.status}:${m.isEdited ? 1 : 0}:${m.isDeleted ? 1 : 0}:${m.reactions ? Object.keys(m.reactions).join(',') : ''}${voFp}${callFp}${availFp}${locFp}${editFingerprint(m)}`;
      if (m.status !== 'sending' && m.status !== 'uploading') return base;
      // localThumbUri flags: locally extracted video posters land via async
      // patches on sending rows — without them in the fingerprint the gate
      // swallows the patch and the tile stays a placeholder until send done.
      const itemsFp = Array.isArray(m.mediaItems)
        ? m.mediaItems.map(i => `${i.uploadStatus || ''}${Math.round(Number(i.uploadProgress || 0))}${i.localThumbUri ? 't' : ''}`).join('.')
        : '';
      return `${base}:${Math.round(Number(m.uploadProgress || 0))}:${m.localThumbUri ? 't' : ''}:${itemsFp}`;
    }).join('|');
    // Skip ONLY when the screen already shows this exact list. The second
    // check is the hard invariant: even if the fingerprint matches (stale ref
    // after a reset the ref-clearing paths missed), a painted-length mismatch
    // forces the repaint — the gate can never again pin an empty screen.
    if (fingerprint === lastMessagesFingerprintRef.current
      && paintedMessagesLenRef.current === deduped.length) return;
    lastMessagesFingerprintRef.current = fingerprint;

    setMessages(deduped);
  }, [chatId, allMessages, scheduledMessages, chatData.peerUser?._id, currentUserId]);

  useEffect(() => {
    if (!chatIdRef.current || !currentUserIdRef.current || allMessages.length === 0) return;
    if (appState.current !== 'active') return;
    scheduleMarkVisibleUnreadAsRead();
  }, [allMessages, scheduleMarkVisibleUnreadAsRead]);

  // Initialize chat on mount or when peer user / group changes
  const isGroupInit = chatData.chatType === 'group' || chatData.isGroup || Boolean(chatData.group);
  const isBroadcastInit = chatData.chatType === 'broadcast' || Boolean(chatData.isBroadcast);
  useEffect(() => {
    if (chatData.peerUser || isGroupInit || isBroadcastInit) {
      console.log('🔄 Initializing chat:', isBroadcastInit ? `broadcast:${chatData.chatId}` : isGroupInit ? `group:${chatData.groupId || chatData.chatId}` : `user:${chatData.peerUser?._id}`);

      // Clearing here is what makes a chat SWITCH not flash the previous
      // thread. But on the very first run of a SEEDED mount there is no
      // previous thread — the rows on screen are this chat's own cache — and
      // wiping them would undo the whole point of the synchronous seed: the
      // user would see bubbles for one frame, then a spinner. Skip exactly
      // that one case; every re-run still clears normally.
      const skipInitialClear = isFirstInitRunRef.current && hasSeed && seed.chatId
        && String(seed.chatId) === String(chatData.chatId || routeChatId || seed.chatId);
      isFirstInitRunRef.current = false;
      if (!skipInitialClear) {
        setMessages([]);
        setAllMessages([]);
      }
      // New chat lifecycle → the change-gate must start clean, or the first
      // rows loaded for this chat can be swallowed as a "no change" no-op.
      lastMessagesFingerprintRef.current = '';
      setCurrentPage(1);
      setHasMoreMessages(true);
      setHasLoadedFromAPI(false);
      setSearchResults([]);
      setCurrentSearchIndex(-1);
      setIsSearching(false);
      setIsPeerTyping(false); // Reset typing state
      setIsLocalTyping(false);
      initialLoadDoneRef.current = false;
    firstPaintDoneRef.current = false;
      
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (peerTypingTimeoutRef.current) {
        clearTimeout(peerTypingTimeoutRef.current);
        peerTypingTimeoutRef.current = null;
      }
      if (presenceCheckInterval.current) {
        clearInterval(presenceCheckInterval.current);
        presenceCheckInterval.current = null;
      }
      if (idleTimeoutRef.current) {
        clearTimeout(idleTimeoutRef.current);
        idleTimeoutRef.current = null;
      }
      if (backgroundAwayTimeoutRef.current) {
        clearTimeout(backgroundAwayTimeoutRef.current);
        backgroundAwayTimeoutRef.current = null;
      }
      stopHeartbeat();
      
      if (socketRef.current) {
        removeSocketListeners(socketRef.current);
      }
      
      initializeChat();
    } else {
      setIsLoadingInitial(false);
      setIsLoadingFromLocal(false);
    }

    return () => {
      console.log('🧹 Cleaning up chat for user:', chatData.peerUser?._id);

      const unreadOnExit = allMessages
        .filter(msg =>
          msg.chatId === chatIdRef.current &&
          msg.senderId &&
          !isOutgoingMessage(msg, currentUserIdRef.current) &&
          msg.status !== 'seen'
        )
        .map(msg => msg.serverMessageId || msg.id || msg.tempId)
        .filter(Boolean);

      if (unreadOnExit.length > 0) {
        markMessagesAsRead(unreadOnExit);
      }

      deferRealtimeUpdate(() => setActiveChat(null));
      
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      if (peerTypingTimeoutRef.current) {
        clearTimeout(peerTypingTimeoutRef.current);
        peerTypingTimeoutRef.current = null;
      }
      if (presenceCheckInterval.current) {
        clearInterval(presenceCheckInterval.current);
        presenceCheckInterval.current = null;
      }
      if (idleTimeoutRef.current) {
        clearTimeout(idleTimeoutRef.current);
        idleTimeoutRef.current = null;
      }
      if (backgroundAwayTimeoutRef.current) {
        clearTimeout(backgroundAwayTimeoutRef.current);
        backgroundAwayTimeoutRef.current = null;
      }
      stopHeartbeat();
      
      const socket = getSocket();
      if (socket && isSocketConnected() && currentUserIdRef.current && chatIdRef.current) {
        socket.emit('user:status', { 
          userId: currentUserIdRef.current, 
          status: 'offline', 
          chatId: chatIdRef.current 
        });
      }
      
      if (socketRef.current) {
        removeSocketListeners(socketRef.current);
      }

      // Clear any group schedule timers
      for (const timer of groupScheduleTimersRef.current.values()) {
        clearTimeout(timer);
      }
      groupScheduleTimersRef.current.clear();

      initialLoadDoneRef.current = false;
    firstPaintDoneRef.current = false;
      pendingInitialFetchRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatData.peerUser?._id, isGroupInit && chatData.chatId, isBroadcastInit && chatData.chatId]);

  /* ========== Socket connection & reconnection logic ========== */
  const checkAndReconnectSocket = useCallback(async () => {
    if (reconnectTimeoutRef.current) return;
    const socket = getSocket();
    if (!socket || !isSocketConnected()) {
      // We never block the user with a "Connection Error" dialog. The socket is
      // expected to drop on a screen-off suspend or a Wi-Fi/data toggle, so we
      // just keep retrying quietly until the host is reachable again. Past the
      // fast-retry budget we pin the counter (so the backoff stays capped at
      // MAX_RECONNECT_BACKOFF_MS) and keep going instead of giving up. NetInfo
      // and AppState-foreground also reset the counter to re-kick the fast loop.
      const exhaustedFastRetries = reconnectAttempts.current >= MAX_RECONNECT_ATTEMPTS;
      if (!exhaustedFastRetries) {
        reconnectAttempts.current += 1;
      }
      try {
        await reconnectSocket(navigation);
        const backoffDelay = exhaustedFastRetries
          ? MAX_RECONNECT_BACKOFF_MS
          : Math.min(1000 * Math.pow(2, reconnectAttempts.current - 1), 10000);
        reconnectTimeoutRef.current = setTimeout(() => {
          reconnectTimeoutRef.current = null;
          const newSocket = getSocket();
          if (newSocket && isSocketConnected()) {
            socketRef.current = newSocket;
            reconnectAttempts.current = 0;
            if (chatIdRef.current && currentUserIdRef.current) {
              setupSocketListeners(newSocket, chatIdRef.current);
              newSocket.emit('chat:join', { chatId: chatIdRef.current, userId: currentUserIdRef.current }, (response) => {});
              newSocket.emit('user:status', { userId: currentUserIdRef.current, status: 'online', chatId: chatIdRef.current });
              markUserOnline("socket-reconnect");
              startHeartbeat();
              flushQueuedManualPresence();
              flushQueuedMediaStatusUpdates();
              requestUserPresence();
              // Listeners were registered AFTER `connect` fired on this socket,
              // so the onConnect fetch never ran on this path. Settle any owed
              // cold-start full fetch (or a cheap delta) explicitly.
              if (pendingInitialFetchRef.current) {
                const emitted = fetchAndSyncMessagesViaSocket(chatIdRef.current, { limit: SOCKET_FETCH_LIMIT });
                if (emitted) {
                  pendingInitialFetchRef.current = false;
                  _lastChatSyncAt.set(chatIdRef.current, Date.now());
                }
              } else {
                fetchAndSyncMessagesViaSocket(chatIdRef.current, { limit: SOCKET_FETCH_LIMIT, syncOnly: true });
              }
            }
          } else {
            if (isComponentMounted.current) checkAndReconnectSocket();
          }
        }, backoffDelay);
      } catch (error) {
        reconnectTimeoutRef.current = null;
        if (isComponentMounted.current) {
          const retryDelay = Math.min(2000 * Math.pow(2, reconnectAttempts.current - 1), 15000);
          reconnectTimeoutRef.current = setTimeout(() => {
            reconnectTimeoutRef.current = null;
            checkAndReconnectSocket();
          }, retryDelay);
        }
      }
    } else {
      socketRef.current = socket;
      reconnectAttempts.current = 0;
    }
  }, [navigation]);

  /* ========== Chat initialization ========== */
  const initializeChat = async () => {
    if (initialLoadDoneRef.current) {
      console.log('⏭️ Skipping initialization - already done');
      return;
    }
    
    try {
      // Read the logged-in user from the module cache (synchronous after the
      // first open) instead of hitting AsyncStorage on every chat open — that
      // read sat on the first-paint critical path before any messages rendered.
      const user = await getCachedUserInfo();
      if (!user) {
        setIsLoadingInitial(false);
        setIsLoadingFromLocal(false);
        return;
      }
      const userId = user._id || user.id;
      const userName = user.fullName || user.name || user.username || '';
      setCurrentUserId(userId);
      currentUserIdRef.current = userId;
      currentUserNameRef.current = userName;
      setCurrentUser(user);

      const isGrpInit = chatData.chatType === 'group' || chatData.isGroup;
      const generatedChatId = chatData.chatId || routeChatId || (isGrpInit
        ? (chatData.groupId || chatData.group?._id || `grp_${Date.now()}`)
        : buildPrivateChatId(userId, chatData.peerUser?._id || 'unknown'));
      if (lastInitializedChatRef.current && lastInitializedChatRef.current === generatedChatId) {
        // Same chat re-initialized on the SAME mount: the init effect that led
        // here just CLEARED allMessages, so early-returning left a blank screen
        // ("loader/empty until back-and-reopen"). Repaint from cache/SQLite
        // before returning.
        if ((allMessagesRef.current?.length || 0) === 0) {
          const cachedSame = ChatCache.hasMessages(generatedChatId)
            ? ChatCache.getMessages(generatedChatId)
            : [];
          if (cachedSame.length > 0) {
            setAllMessages(cachedSame);
            allMessagesRef.current = cachedSame;
          } else {
            loadMessagesFromLocal(generatedChatId).catch(() => {});
          }
        }
        // The init effect's cleanup that led here also REMOVED every socket
        // listener of this screen and stopped heartbeat/presence. Returning
        // without re-attaching left an open chat deaf: no fetch responses,
        // no scheduled-delivery ack (the bubble kept its clock after the
        // server had sent it), no edits/typing — until back-and-reopen.
        const reSocket = getSocket();
        if (reSocket) {
          socketRef.current = reSocket;
          setupSocketListeners(reSocket, generatedChatId);
          if (isSocketConnected()) {
            reSocket.emit('chat:join', { chatId: generatedChatId, userId }, () => {});
            reSocket.emit('user:status', { userId, status: 'online', chatId: generatedChatId });
            startHeartbeat();
            resetIdleTimer();
            if (!presenceCheckInterval.current) {
              presenceCheckInterval.current = setInterval(() => {
                if (isSocketConnected()) requestUserPresence();
                else checkAndReconnectSocket();
              }, PRESENCE_POLL_INTERVAL);
            }
            // Catch up on whatever arrived while the listeners were detached.
            fetchAndSyncMessagesViaSocket(generatedChatId, { limit: SOCKET_FETCH_LIMIT, syncOnly: true });
          }
        }
        setIsLoadingInitial(false);
        setIsLoadingFromLocal(false);
        initialLoadDoneRef.current = true;
        return;
      }
      const isSameChat = lastInitializedChatRef.current === generatedChatId;
      setChatId(generatedChatId);
      chatIdRef.current = generatedChatId;
      // T-A-06/18: the read receipts and the local unread clear are ONE action —
      // setActiveChat resolves false when it withheld the receipts (app not in
      // the foreground), and then the unread stays until foreground re-runs it.
      deferRealtimeUpdate(() => {
        Promise.resolve(setActiveChat(generatedChatId))
          .then((sent) => { if (sent) markChatRead(generatedChatId); })
          .catch(() => {});
      });
      lastInitializedChatRef.current = generatedChatId;

      // Build group members map from route item data (no API call needed)
      if (isGrpInit && Array.isArray(chatData.members) && chatData.members.length > 0) {
        const map = {};
        chatData.members.forEach((m) => {
          const u = (typeof m.userId === 'object' && m.userId !== null) ? m.userId : {};
          const id = u._id || (typeof m.userId === 'string' ? m.userId : null) || m._id || m.id;
          if (id) {
            map[String(id)] = {
              fullName: u.fullName || m.fullName || m.name || m.username || '',
              profileImage: u.profileImage || m.profileImage || null,
              role: m.role || 'member',
            };
          }
        });
        groupMembersMapRef.current = map;
      }

      // ═══════════════════════════════════════════════════════════
      // STEP 1: INSTANT RENDER — Load messages from cache/SQLite FIRST
      // This MUST happen before any awaits so the screen renders immediately
      // ═══════════════════════════════════════════════════════════
      // Tell the post-login background message-warm to back off for a moment so
      // its BEGIN EXCLUSIVE writes don't block this chat's SQLite read. Keeps
      // chat-open instant even mid-warm; auto-expires so warming resumes after.
      pauseBackgroundSyncFor(1500);

      if (!isSameChat) {
        // New chat → start with a small fast first page; the window grows again
        // as the user scrolls up in this chat.
        loadedLimitRef.current = INITIAL_PAGE_SIZE;
        // Try memory cache first (synchronous — zero delay)
        const cached = ChatCache.hasMessages(generatedChatId)
          ? ChatCache.getMessages(generatedChatId)
          : [];

        if (cached.length > 0) {
          setAllMessages(cached);
          // The cache may already hold a grown window from a prior visit; keep
          // the floor at least that big so the first refresh doesn't shrink it.
          loadedLimitRef.current = Math.max(INITIAL_PAGE_SIZE, cached.length);
          allMessagesRef.current = cached;
          setIsLoadingInitial(false);
          setIsLoadingFromLocal(false);
        } else {
          // Cache miss — clear old messages and let SQLite load below
          setMessages([]);
          setAllMessages([]);
        }
        setScheduledMessages([]);
      } else {
        // Same chat — already have messages, just clear loading
        setIsLoadingInitial(false);
        setIsLoadingFromLocal(false);
      }

      // ═══════════════════════════════════════════════════════════
      // STEP 2: BACKGROUND — Load from SQLite for full data (non-blocking)
      // This enriches the cache data with reply previews, sender names, etc.
      // ═══════════════════════════════════════════════════════════
      const localLoadPromise = isSameChat
        ? Promise.resolve(allMessages.length)
        : loadMessagesFromLocal(generatedChatId);

      // Clear the loading state the moment local messages are ready — do NOT
      // wait for the socket reconnect/join below. On a slow or reconnecting
      // socket, `checkAndReconnectSocket()` in the parallel block can take
      // several seconds; gating the spinner on it (the old behavior) made an
      // already-cached chat appear to "load" for 15s. Messages render from
      // SQLite immediately; live sync catches up in the background.
      //
      // EXCEPT when local is EMPTY: the on-open network fetch (STEP 4) is then
      // the real source, and clearing here flashed "No messages yet" for the
      // whole fetch round-trip (fresh install / fresh login) before history
      // popped in. Keep the loading state; the fetch/sync response handlers
      // clear it (with the 12s timed-out retry UI as the offline backstop).
      localLoadPromise
        .then((count) => {
          if (Number(count) > 0 || ChatCache.hasMessages(generatedChatId)) {
            setIsLoadingInitial(false);
            setIsLoadingFromLocal(false);
          } else {
            // Local is EMPTY. The old contract armed the loader until the
            // socket fetch/sync response cleared it — a slow or reconnecting
            // socket (dev IP change, backend restart) meant a spinner pinned
            // for 10-12s on EVERY open. HARD CAP instead: give the network a
            // short grace, then show the screen regardless. The chat is fully
            // usable (composer works) and history paints the moment the fetch
            // response / recovery poll lands it.
            setTimeout(() => {
              setIsLoadingInitial(false);
              setIsLoadingFromLocal(false);
            }, 2500);
          }
        })
        .catch(() => {
          setIsLoadingInitial(false);
          setIsLoadingFromLocal(false);
        });

      // ═══════════════════════════════════════════════════════════
      // STEP 3: BACKGROUND — Socket setup + queued tasks (parallel with step 2)
      // ═══════════════════════════════════════════════════════════
      // Fetch full group details (background, updates members map when done).
      // NOT fire-and-forget: a member who was JUST added can race server-side
      // membership propagation — the first viewGroup then rejects
      // (NOT_GROUP_MEMBER), and with the error swallowed currentGroup never
      // populated, leaving the group header/member map empty. Retry with a
      // short backoff before giving up; retries are silent (no toast spam).
      if (isGrpInit) {
        const grpId = chatData.groupId || chatData.group?._id;
        if (grpId) {
          const fetchGroupDetails = (attempt) => {
            dispatch(viewGroup({ groupId: grpId, silent: attempt > 0 }))
              .unwrap()
              .catch((err) => {
                const msg = String(err?.message || err || '');
                // TERMINAL failures — retrying can never succeed:
                //   • the owner deleted the group (404), or
                //   • this user is no longer a member (403).
                // Before this, both were retried like a transient error and the
                // screen was left on a group that no longer exists. Drop the
                // local row instead, the same self-heal GroupInfo does.
                if (/not found|has been deleted|not a member|NOT_GROUP_MEMBER/i.test(msg)) {
                  try { removeChat(grpId); } catch (_) { /* best-effort */ }
                  return;
                }
                if (attempt < 2) {
                  setTimeout(() => fetchGroupDetails(attempt + 1), 1500 * (attempt + 1));
                }
              });
          };
          fetchGroupDetails(0);
        }
      }

      // Run all queued tasks + socket setup in parallel with SQLite load
      const [localCount] = await Promise.all([
        localLoadPromise,
        (async () => {
          await Promise.all([
            loadQueuedManualPresence(),
            loadQueuedMediaStatusUpdates(),
            loadQueuedMediaUploads(),
            loadDeletedTombstones(generatedChatId),
            loadPendingEdits(generatedChatId),
          ]);
          // Queue is now loaded — re-show the "sending" bubble for any in-flight
          // upload in this chat. Must run AFTER loadQueuedMediaUploads (the ref is
          // empty before it). SQLite may have lost the optimistic write to a
          // WAL-lock race during the heavy upload ("database is locked"), so this
          // durable-queue rebuild is what keeps the bubble on screen across a
          // navigate-away/reopen until the upload completes.
          try { await rehydratePendingUploadBubblesRef.current(); } catch {}
          await checkAndReconnectSocket();
          const socket = getSocket();
          // Register listeners on the socket OBJECT even while it is still
          // connecting (cold start): socket.io queues `.on` handlers, and the
          // `connect` handler is the ONLY thing that re-fetches this chat once
          // the connection comes up. Gating registration on isSocketConnected()
          // left the first open with no listeners at all — the socket connected
          // 1-2s later, nothing fetched, and the screen stayed empty until the
          // user backed out and reopened.
          if (socket) {
            socketRef.current = socket;
            setupSocketListeners(socket, generatedChatId);
          }
          if (socket && isSocketConnected()) {
            requestUserPresence();
            socket.emit('user:status', { userId, status: 'online', chatId: generatedChatId });
            socket.emit('chat:join', { chatId: generatedChatId, userId }, (response) => {});
            // Group chat IDs are raw ObjectIds; the private `message:read:all`
            // handler validates membership via `u_a_b` parsing and rejects
            // group ids with NOT_IN_CHAT. Route groups to the group handler.
            // Throttled: setActiveChat also emits read:all on open; collapse the
            // duplicate so the backend isn't hit with two read:all per open.
            if (canReadNow() && shouldEmitReadAll(generatedChatId)) {
              if (isGrpInit) {
                socket.emit('group:message:read:all', { groupId: generatedChatId });
              } else {
                // bound by what this device holds (see RealtimeChatContext setActiveChat)
                ChatDatabase.getLatestSeq(generatedChatId)
                  .then((seq) => socket.emit('message:read:all', { chatId: generatedChatId, senderId: userId, upToSeq: Number(seq) || 0 }))
                  .catch(() => socket.emit('message:read:all', { chatId: generatedChatId, senderId: userId }));
              }
            }
            markUserOnline("chat-init");
            startHeartbeat();
            resetIdleTimer();
            flushQueuedManualPresence();
            flushQueuedMediaStatusUpdates();
            // Media uploads are NOT auto-flushed on chat-init/socket-connect
            // either — see the reconnect effect above. Manual Retry only, so a
            // partially-uploaded / failed video never re-uploads on its own.
            presenceCheckInterval.current = setInterval(() => {
              if (isSocketConnected()) requestUserPresence();
              else checkAndReconnectSocket();
            }, PRESENCE_POLL_INTERVAL);
          } else {
            setUserStatus("offline");
          }
        })(),
      ]);

      // Messages + upload queue are both loaded — heal any media bubble stuck
      // at 'sending' whose upload actually finished (or genuinely died) before
      // a navigate-away/reload orphaned its ack. Small delay so a live ack or
      // the sync below gets first shot at reconciling it naturally.
      setTimeout(() => {
        try { reconcileStaleSendingMediaRef.current().catch(() => {}); } catch {}
      }, 1200);

      // ═══════════════════════════════════════════════════════════
      // STEP 4: BACKGROUND SYNC — fetch only new messages from server
      // ═══════════════════════════════════════════════════════════
      const SYNC_THROTTLE_MS = 15000;
      const nowTs = Date.now();
      const lastSyncTs = _lastChatSyncAt.get(generatedChatId) || 0;
      if (localCount === 0) {
        // No local data → must do the one full fetch regardless of throttle.
        cslog('🌐 SQLite empty for this chat → FULL fetch over SOCKET (message:sync/fetch)', {
          chatId: generatedChatId,
        });
        const emitted = fetchAndSyncMessagesViaSocket(generatedChatId, { limit: SOCKET_FETCH_LIMIT });
        if (emitted) {
          _lastChatSyncAt.set(generatedChatId, nowTs);
        } else {
          // Socket still connecting (cold start): the fetch never left the
          // device. Leave the throttle UNARMED (so a quick reopen retries) and
          // flag the owed full fetch for the `connect` handler to fire.
          pendingInitialFetchRef.current = true;
        }
      } else if (nowTs - lastSyncTs > SYNC_THROTTLE_MS) {
        // Has local data → cheap forward delta (seq cursor; never re-downloads
        // stored rows), but only if we haven't just synced this chat.
        cslog('🔄 SQLite had messages → DELTA sync only over SOCKET (fills gaps, not a reload)', {
          chatId: generatedChatId,
          sqliteRecordCount: localCount,
        });
        const emitted = fetchAndSyncMessagesViaSocket(generatedChatId, { limit: SOCKET_FETCH_LIMIT, syncOnly: true });
        if (emitted) _lastChatSyncAt.set(generatedChatId, nowTs);
      } else {
        // Re-opened within the throttle window → skip the server request entirely.
        // SQLite already rendered; the live socket keeps this chat fresh while open.
        cslog('⏭️ Skipped on-open delta sync (synced recently) — local-first, no server hit', {
          chatId: generatedChatId,
          msSinceLastSync: nowTs - lastSyncTs,
        });
      }
      scheduleMarkVisibleUnreadAsRead();

      if (route?.params?.openedFromForward) {
        setTimeout(() => {
          fetchAndSyncMessagesViaSocket(generatedChatId, { limit: SOCKET_FETCH_LIMIT });
        }, 400);
      }

      // Empty-local chats stay in the loading state until the network fetch
      // responds (or the 12s retry UI takes over) — see the localLoadPromise
      // comment above. Everything else is done loading here.
      if (localCount > 0 || ChatCache.hasMessages(generatedChatId)) {
        setIsLoadingInitial(false);
        setIsLoadingFromLocal(false);
      }
      initialLoadDoneRef.current = true;
    } catch (error) {
      console.error("initializeChat error", error);
      setIsLoadingInitial(false);
      setIsLoadingFromLocal(false);
    }
  };

  /* ========== Local storage helpers ========== */
  const loadMessagesFromLocal = async (chatIdParam) => {
    try {
      if (!chatIdParam) return 0;

      // INSTANT: If memory cache has messages, render immediately
      if (ChatCache.hasMessages(chatIdParam)) {
        const cached = ChatCache.getMessages(chatIdParam);
        if (cached.length > 0) {
          setAllMessages(cached);
        }
      }

      // Paint whatever SQLite already has, immediately — the user waits on this.
      // AWAITED: the caller clears the loading state when this promise chain
      // resolves, and clearing before the rows were actually in React state
      // dropped the skeleton onto a blank/"No messages yet" frame for the whole
      // DB-read duration — the "loads again and again" first-open flash. On a
      // re-open the cache path above already painted, so this await is ~free.
      try { await refreshMessagesFromDB(true); } catch {}

      // Restore PREVIOUS messages that exist only in the AsyncStorage backup
      // (the legacy/pre-SQLite per-chat store, or history SQLite somehow lost)
      // back INTO SQLite. Two fixes vs. the old migration: (1) it ran ONLY when
      // SQLite was completely empty (count===0), so once any row existed the
      // older backed-up messages were never reloaded — now it restores whenever
      // the backup holds MORE than SQLite; (2) it did one bulk upsert that held
      // the writer lock — now it writes in small AWAITED BATCHES with a yield
      // between, in the BACKGROUND, so it never blocks the first paint nor
      // contends with live writers. Idempotent + monotonic upsert dedups against
      // rows already present, so re-running is always safe.
      (async () => {
        try {
          const localKey = getChatMessagesKey(chatIdParam);
          if (!localKey) return;
          const saved = await AsyncStorage.getItem(localKey);
          if (!saved) return;
          let parsed = null;
          try { parsed = JSON.parse(saved); } catch { return; }
          if (!Array.isArray(parsed) || parsed.length === 0) return;

          const sqliteCount = await ChatDatabase.getMessageCount(chatIdParam);
          if (sqliteCount >= parsed.length) return; // nothing missing to restore

          // Newest-first so the most recent history lands (and paints) first.
          const rows = parsed
            .map((m) => ({ ...m, chatId: m.chatId || chatIdParam }))
            .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));

          const CHUNK = 25;
          for (let i = 0; i < rows.length; i += CHUNK) {
            await SqliteWriter.enqueue('upsertMessages', rows.slice(i, i + CHUNK));
            await new Promise((r) => setTimeout(r, 0)); // yield → live writers interleave
            // Surface the newest batch quickly; full reconcile happens at the end.
            if (i === 0 && chatIdRef.current === chatIdParam) refreshMessagesFromDB(true);
          }
          if (chatIdRef.current === chatIdParam) refreshMessagesFromDB(true);
        } catch (e) {
          console.warn('[restorePreviousMessages] failed:', e?.message);
        }
      })();

      const finalCount = await ChatDatabase.getMessageCount(chatIdParam);
      cslog('📂 MESSAGES rendered from SQLite', {
        chatId: chatIdParam,
        sqliteRecordCount: finalCount,
        memoryCacheHit: ChatCache.hasMessages(chatIdParam),
        source: 'SQLite (on-device DB) — NOT a REST API call',
      });

      // Heavy duplicate cleanup (4 full GROUP BY/correlated-subquery DELETEs)
      // is MAINTENANCE — it must not block the first render. The displayed list
      // is already correct: loadMessages does a lightweight temp-row sweep + an
      // in-memory dedup. Run the deep dedup AFTER render, off the critical path,
      // then refresh once more to drop anything it removed. Previously this was
      // awaited BEFORE render on every chat open — a major cause of the multi-
      // second open delay, made worse by SQLite write-lock contention.
      ChatDatabase.deduplicateChat(chatIdParam)
        .then(() => { refreshMessagesFromDB(true); })
        .catch(() => {});

      // NOTE: the "sending"-bubble rehydration from the upload queue is NOT
      // called here — this runs in PARALLEL with loadQueuedMediaUploads(), so the
      // queue ref may still be empty at this point. It is invoked in initializeChat
      // right AFTER loadQueuedMediaUploads() resolves (see rehydrate call there).

      return finalCount;
    } catch (err) {
      console.error("Error loading from local storage:", err);
      return 0;
    }
  };

  const normalizeMessageStatus = useCallback((status) => {
    const s = (status || '').toString().toLowerCase();
    if (s === 'read') return 'seen';
    if (s === 'seen') return 'seen';
    if (s === 'delivered') return 'delivered';
    if (s === 'sent') return 'sent';
    if (s === 'uploaded') return 'uploaded';
    if (s === 'sending') return 'sending';
    if (s === 'failed') return 'failed';
    if (s === 'scheduled') return 'scheduled';
    if (s === 'processing') return 'processing';
    if (s === 'cancelled') return 'cancelled';
    return undefined;
  }, []);

  const getMessageStatusPriority = useCallback((status) => {
    const normalized = normalizeMessageStatus(status) || status;
    if (normalized === 'seen') return 5;
    if (normalized === 'delivered') return 4;
    if (normalized === 'sent') return 3;
    if (normalized === 'uploaded') return 2;
    if (normalized === 'sending') return 1;
    if (normalized === 'failed') return 0;
    return 0;
  }, [normalizeMessageStatus]);

  const deletedKeyForChat = useCallback((chatIdParam) => `${DELETED_TOMBSTONES_PREFIX}${chatIdParam}`, []);

  const persistDeletedTombstones = useCallback(async () => {
    try {
      if (!chatIdRef.current) return;
      await AsyncStorage.setItem(
        deletedKeyForChat(chatIdRef.current),
        JSON.stringify(deletedTombstonesRef.current || {})
      );
    } catch (error) {
      console.error('persistDeletedTombstones error', error);
    }
  }, [deletedKeyForChat]);

  const loadDeletedTombstones = useCallback(async (chatIdParam) => {
    try {
      if (!chatIdParam) return;
      const raw = await AsyncStorage.getItem(deletedKeyForChat(chatIdParam));
      const parsed = raw ? JSON.parse(raw) : {};
      deletedTombstonesRef.current = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      deletedTombstonesRef.current = {};
      console.error('loadDeletedTombstones error', error);
    }
  }, [deletedKeyForChat]);

  const registerDeletedTombstone = useCallback(async (messageId, meta = {}) => {
    const normalizedId = normalizeId(messageId);
    if (!normalizedId) return;
    deletedTombstonesRef.current = {
      ...(deletedTombstonesRef.current || {}),
      [normalizedId]: {
        deletedFor: 'everyone',
        deletedBy: normalizeId(meta?.deletedBy) || null,
        placeholderText: meta?.placeholderText || null,
        updatedAt: Date.now(),
      },
    };
    await persistDeletedTombstones();
  }, [persistDeletedTombstones]);

  const removeDeletedTombstone = useCallback(async (messageId) => {
    const normalizedId = normalizeId(messageId);
    if (!normalizedId || !deletedTombstonesRef.current?.[normalizedId]) return;
    const next = { ...(deletedTombstonesRef.current || {}) };
    delete next[normalizedId];
    deletedTombstonesRef.current = next;
    await persistDeletedTombstones();
  }, [persistDeletedTombstones]);

  // ─── PENDING EDITS (out-of-order edit arrival) ───
  const pendingEditsKeyForChat = useCallback((chatIdParam) => `${PENDING_EDITS_PREFIX}${chatIdParam}`, []);

  const persistPendingEdits = useCallback(async () => {
    try {
      if (!chatIdRef.current) return;
      await AsyncStorage.setItem(
        pendingEditsKeyForChat(chatIdRef.current),
        JSON.stringify(pendingEditsRef.current || {})
      );
    } catch {}
  }, [pendingEditsKeyForChat]);

  const loadPendingEdits = useCallback(async (chatIdParam) => {
    try {
      if (!chatIdParam) return;
      const raw = await AsyncStorage.getItem(pendingEditsKeyForChat(chatIdParam));
      const parsed = raw ? JSON.parse(raw) : {};
      pendingEditsRef.current = parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      pendingEditsRef.current = {};
    }
  }, [pendingEditsKeyForChat]);

  const registerPendingEdit = useCallback(async (messageId, text, editedAt) => {
    const normalizedId = normalizeId(messageId);
    if (!normalizedId || !text) return;
    pendingEditsRef.current = {
      ...(pendingEditsRef.current || {}),
      [normalizedId]: { text, editedAt: editedAt || new Date().toISOString() },
    };
    await persistPendingEdits();
  }, [persistPendingEdits]);

  const removePendingEdit = useCallback(async (messageId) => {
    const normalizedId = normalizeId(messageId);
    if (!normalizedId || !pendingEditsRef.current?.[normalizedId]) return;
    const next = { ...(pendingEditsRef.current || {}) };
    delete next[normalizedId];
    pendingEditsRef.current = next;
    await persistPendingEdits();
  }, [persistPendingEdits]);

  // ─── MUTATION CURSOR (reconnect mutation delta — edits/deletes) ───
  // A-07: last on-open `message:sync` request ({chatId, sinceSeq, rounds}) so a
  // response flagged hasMore can continue the forward delta (bounded) instead of
  // stopping at the first 50 rows.
  const onOpenSyncReqRef = useRef(null);

  // Kept in SQLite sync_meta (A-04) so it survives a same-account logout; the
  // old AsyncStorage value is migrate-read inside ChatDatabase.
  const getMutationCursor = useCallback(async (chatIdParam) => {
    if (!chatIdParam) return 0;
    return ChatDatabase.getMutationCursor(chatIdParam);
  }, []);

  const setMutationCursor = useCallback(async (chatIdParam, at) => {
    await ChatDatabase.setMutationCursor(chatIdParam, at);
  }, []);

  const normalizeIncomingMessage = useCallback((apiMsg) => {
    const mediaMeta = apiMsg?.mediaMeta || apiMsg?.contact || apiMsg?.payload?.mediaMeta || apiMsg?.payload?.contact || {};
    // Canonical id MUST prefer the UUID `messageId` over the Mongo `_id` —
    // the realtime path (normalizeMessagePayload) keys rows by messageId, so
    // preferring `_id` here gave the SAME message two different SQLite ids
    // (one from the live event, one from sync/REST/history) → duplicate
    // bubbles that no dedupe rule could bridge.
    const serverId = normalizeId(apiMsg?.messageId || apiMsg?._id || apiMsg?.id);
    const normalizedMediaId = normalizeId(
      apiMsg?.mediaId ||
      mediaMeta?.mediaId ||
      apiMsg?.serverMessageId ||
      apiMsg?._id ||
      apiMsg?.messageId ||
      apiMsg?.id
    );
    const createdAtRaw = apiMsg?.createdAt || apiMsg?.timestamp || new Date().toISOString();
    const createdAt = typeof createdAtRaw === 'number' ? new Date(createdAtRaw).toISOString() : createdAtRaw;

    const normalizedSenderId = normalizeId(apiMsg?.senderId);
    const normalizedReceiverId = normalizeId(apiMsg?.receiverId);
    const normalizedCurrentUser = normalizeId(currentUserIdRef.current);
    const normalizedServerId = normalizeId(serverId);
    const tombstone = normalizedServerId ? deletedTombstonesRef.current?.[normalizedServerId] : null;
    const resolvedDeletedFor = apiMsg?.deletedFor ?? apiMsg?.deleteFor ?? apiMsg?.delete_type ?? null;
    const resolvedIsDeleted = apiMsg?.isDeleted === true || isDeletedForUser(resolvedDeletedFor, normalizedCurrentUser) || Boolean(tombstone);
    const resolvedDeletedBy = normalizeId(apiMsg?.deletedBy) || normalizeId(tombstone?.deletedBy) || null;
    const isDeletedBySelf = sameId(resolvedDeletedBy, normalizedCurrentUser);
    const resolvedPlaceholderText = apiMsg?.placeholderText || tombstone?.placeholderText || buildDeletePlaceholderText(isDeletedBySelf);

    // OUT-OF-ORDER edit: an edit that arrived before this message is applied here
    // on arrival. Only override when NOT deleted (a delete wins over an edit).
    const pendingEdit = (!resolvedIsDeleted && normalizedServerId)
      ? pendingEditsRef.current?.[normalizedServerId]
      : null;

    const incomingRawType = String(apiMsg?.messageType || apiMsg?.fileCategory || apiMsg?.type || '').toLowerCase();
    const incomingCategory = String(apiMsg?.fileCategory || mediaMeta?.fileCategory || '').toLowerCase();
    const hasMediaHints = Boolean(
      apiMsg?.mediaUrl ||
      apiMsg?.mediaThumbnailUrl ||
      apiMsg?.url ||
      apiMsg?.previewUrl ||
      apiMsg?.thumbnailUrl ||
      apiMsg?.payload?.mediaUrl ||
      apiMsg?.payload?.mediaThumbnailUrl ||
      apiMsg?.payload?.previewUrl ||
      apiMsg?.payload?.thumbnailUrl ||
      apiMsg?.payload?.file?.uri ||
      apiMsg?.payload?.file?.url ||
      apiMsg?.payload?.file?.previewUrl ||
      apiMsg?.payload?.file?.thumbnailUrl ||
      apiMsg?.payload?.fileName ||
      apiMsg?.mimeType
    );
    const resolvedMessageType = incomingRawType === 'media'
      ? (incomingCategory || 'file')
      : (isMediaMessageType(incomingRawType)
        ? incomingRawType
        : (ENUM_MESSAGE_TYPES.has(incomingRawType)
          ? incomingRawType
          : (hasMediaHints ? 'file' : 'text')));
    const payloadFile = apiMsg?.payload?.file || {};
    const resolvedMediaUrl =
      apiMsg?.mediaUrl ||
      apiMsg?.payload?.mediaUrl ||
      apiMsg?.previewUrl ||
      apiMsg?.payload?.previewUrl ||
      apiMsg?.url ||
      payloadFile?.url ||
      payloadFile?.uri ||
      null;
    const resolvedMediaThumbnailUrl =
      apiMsg?.mediaThumbnailUrl ||
      apiMsg?.payload?.mediaThumbnailUrl ||
      apiMsg?.thumbnailUrl ||
      apiMsg?.payload?.thumbnailUrl ||
      payloadFile?.thumbnailUrl ||
      payloadFile?.previewUrl ||
      apiMsg?.previewUrl ||
      apiMsg?.payload?.previewUrl ||
      resolvedMediaUrl;
    const incomingLocalUri = apiMsg?.localUri || apiMsg?.payload?.localUri || apiMsg?.payload?.file?.uri || null;
    const basePayload = apiMsg?.payload || {};
    // Ensure contact data is preserved in payload
    if (resolvedMessageType === 'contact' && !basePayload.contact && apiMsg?.contact) {
      basePayload.contact = apiMsg.contact;
    }
    // Call entries carry render details in `callDetails` over the wire (REST /
    // sync) or already in `payload` (realtime). Normalize both into the payload
    // shape CallMessageBubble reads (kind/media/outcome/durationSec). Direction
    // is derived per-viewer from senderId vs the authenticated user (see
    // utils/messageDirection), so it is intentionally NOT stored — a stored
    // direction is only ever correct for the device that wrote it.
    if (resolvedMessageType === 'call') {
      const cd = apiMsg?.callDetails || {};
      basePayload.kind = 'call';
      basePayload.media = (basePayload.media || cd.media) === 'video' ? 'video' : 'audio';
      basePayload.outcome = basePayload.outcome || cd.outcome || 'completed';
      basePayload.durationSec = Math.max(0, Number(basePayload.durationSec ?? cd.durationSec) || 0);
    }
    // @mentions ride at the TOP level of the send payload (handleSendText
    // below), never inside `payload` — and this normalizer rebuilds the message
    // field by field, so they have to be carried across explicitly. They are
    // stashed in the payload as well: `messages` has no mentions column, so the
    // payload JSON is what survives a reload. See utils/mentions.
    const incomingMentions = normalizeMentions(apiMsg);
    if (incomingMentions) basePayload.mentions = incomingMentions;
    // Step 35: the server `location` object (kind/name/live fields) — also into
    // the payload JSON so it survives a reload (no column).
    const incomingLocation = rawLocationOf(apiMsg);
    if (incomingLocation) basePayload.location = incomingLocation;

    const normalizedPayload = normalizeMessagePayloadWithDownloadFlag(
      resolvedMessageType,
      {
        ...basePayload,
        isMediaDownloaded: Boolean(
          apiMsg?.payload?.isMediaDownloaded ||
          apiMsg?.isMediaDownloaded ||
          incomingLocalUri
        ),
      }
    );

    // Preserve the original tempId if present — it's the link to the optimistic
    // message. clientMessageId/clientId are the same value under the names the
    // wire contract actually uses (see sendMessageViaSocket's emitPayload), so a
    // server that echoes only clientMessageId still links to the right bubble
    // instead of looking like a brand-new message.
    const originalTempId = normalizeId(
      apiMsg?.tempId || apiMsg?.clientMessageId || apiMsg?.clientId
      || apiMsg?.payload?.tempId || apiMsg?.payload?.clientMessageId
    );

    // Extract reply object from multiple possible locations
    const replyObj = (apiMsg?.replyTo && typeof apiMsg.replyTo === 'object' ? apiMsg.replyTo : null)
      || (apiMsg?.quotedMessage && typeof apiMsg.quotedMessage === 'object' ? apiMsg.quotedMessage : null)
      || (apiMsg?.reply && typeof apiMsg.reply === 'object' ? apiMsg.reply : null)
      || (normalizedPayload?.replyTo && typeof normalizedPayload.replyTo === 'object' ? normalizedPayload.replyTo : null)
      || null;

    // View Once: the flag MUST survive every refetch path (REST list, sync,
    // history, catchup). Losing it re-rendered the row as a NORMAL video/image
    // bubble (with the sender's local uri) under the view-once bubble.
    const resolvedIsViewOnce = Boolean(apiMsg?.isViewOnce || apiMsg?.payload?.isViewOnce);
    const resolvedViewOnce = (apiMsg?.viewOnce && typeof apiMsg.viewOnce === 'object' ? apiMsg.viewOnce : null)
      || (apiMsg?.payload?.viewOnce && typeof apiMsg.payload.viewOnce === 'object' ? apiMsg.payload.viewOnce : null)
      || null;

    return {
      id: serverId,
      serverMessageId: serverId,
      tempId: originalTempId || serverId,
      isViewOnce: resolvedIsViewOnce,
      viewOnce: resolvedViewOnce,
      // Server's "blue only after download" marker (rows since 2026-12-23).
      // Lets a file that is ALREADY on the phone report once (download ticks).
      ...((apiMsg?.downloadGate === true || apiMsg?.payload?.downloadGate === true) ? { downloadGate: true } : {}),
      // Cross-transport idempotency key — lets the SQLite upsert reconcile
      // this row against one stored under a different id form (uuid vs _id)
      // or against the optimistic outbox row.
      clientMessageId: normalizeId(apiMsg?.clientMessageId || apiMsg?.clientId) || null,
      // Alternate id form for the upsert's dedupe bridge (see
      // cleanBeforeUpsert rule 0) — rows persisted under the Mongo _id by
      // older normalizers get replaced instead of duplicated.
      mongoId: normalizeId(apiMsg?._id) || null,
      mediaId: normalizedMediaId,
      type: resolvedMessageType,
      mediaType: apiMsg?.fileCategory || (isMediaMessageType(resolvedMessageType) ? resolvedMessageType : null),
      text: pendingEdit ? pendingEdit.text : (apiMsg?.text || apiMsg?.content || ""),
      time: moment(createdAt).format("hh:mm A"),
      date: moment(createdAt).format("YYYY-MM-DD"),
      senderId: normalizedSenderId,
      senderType: computeSenderType(normalizedSenderId, normalizedCurrentUser),
      receiverId: normalizedReceiverId,
      status: sameId(normalizedSenderId, normalizedCurrentUser)
        ? (normalizeMessageStatus(apiMsg?.status) || "sent")
        : normalizeMessageStatus(apiMsg?.status),
      // View-once rows are metadata-only — never resurrect a URL/local uri for
      // them (the sender's own payload.file.uri used to leak back in here).
      mediaUrl: resolvedIsViewOnce ? null : resolvedMediaUrl,
      mediaThumbnailUrl: resolvedIsViewOnce ? null : resolvedMediaThumbnailUrl,
      previewUrl: resolvedIsViewOnce ? null : (incomingLocalUri || resolvedMediaThumbnailUrl || resolvedMediaUrl),
      // Album fields — N attachments in one bubble (WhatsApp media group)
      mediaGroupId: apiMsg?.mediaGroupId || apiMsg?.payload?.mediaGroupId || null,
      mediaItems: Array.isArray(apiMsg?.mediaItems) && apiMsg.mediaItems.length
        ? apiMsg.mediaItems
        : (Array.isArray(apiMsg?.payload?.mediaItems) && apiMsg.payload.mediaItems.length
          ? apiMsg.payload.mediaItems
          : null),
      // Server-side media availability (V18 columns); {} when not carried.
      ...pickMediaAvailability(apiMsg),
      createdAt,
      timestamp: new Date(createdAt).getTime(),
      // Server-allocated monotonic per-chat sequence. MUST be preserved so the
      // SQLite cursor (MAX(seq)) advances for live + synced messages alike —
      // otherwise the next delta/catchup re-requests already-stored rows.
      seq: (apiMsg?.seq != null && !Number.isNaN(Number(apiMsg?.seq))) ? Number(apiMsg.seq) : null,
      synced: true,
      chatId: apiMsg?.chatId || chatIdRef.current,
      groupId: apiMsg?.groupId || null,
      // Prefer the device-contact-resolved group member name over the backend name.
      senderName: groupMembersMapRef.current?.[normalizedSenderId]?.fullName || apiMsg?.senderName || apiMsg?.sender?.fullName || apiMsg?.sender?.name || null,
      localUri: resolvedIsViewOnce ? null : incomingLocalUri,
      payload: resolvedIsViewOnce
        ? { ...normalizedPayload, isViewOnce: true, ...(resolvedViewOnce ? { viewOnce: resolvedViewOnce } : {}) }
        : normalizedPayload,
      mediaMeta,
      isMediaDownloaded: Boolean(normalizedPayload?.isMediaDownloaded || incomingLocalUri),
      downloadStatus: Boolean(normalizedPayload?.isMediaDownloaded || incomingLocalUri)
        ? MEDIA_DOWNLOAD_STATUS.DOWNLOADED
        : MEDIA_DOWNLOAD_STATUS.NOT_DOWNLOADED,
      // Reaction sync rule: field MISSING (undefined/null) = server said nothing →
      // undefined, so SQLite keeps the local reactions. Field PRESENT but empty
      // ([] / {}) = server says "no reactions" → {} so the stale local copy clears.
      reactions: apiMsg?.reactions == null ? undefined : (sanitizeReactions(apiMsg.reactions) || {}),
      mentions: incomingMentions,
      location: incomingLocation || undefined,
      isEdited: Boolean(apiMsg?.isEdited || apiMsg?.editedAt || apiMsg?.is_edited || pendingEdit),
      editedAt: (pendingEdit ? pendingEdit.editedAt : null) || apiMsg?.editedAt || apiMsg?.edited_at || null,
      isForwarded: Boolean(apiMsg?.isForwarded || apiMsg?.is_forwarded || apiMsg?.forwarded || apiMsg?.forwardedFrom || apiMsg?.forwarded_from || apiMsg?.forwardedMessage || apiMsg?.isForwardedMessage),
      forwardedFrom: apiMsg?.forwardedFrom || apiMsg?.forwarded_from || apiMsg?.originalMessageId || apiMsg?.forwardedMessageId || null,
      isDeleted: resolvedIsDeleted,
      deletedFor: resolvedDeletedFor,
      deletedBy: resolvedDeletedBy,
      placeholderText: resolvedIsDeleted ? resolvedPlaceholderText : null,
      // Reply/Quote fields — support both local field names and server field names
      // Handle replyTo being an object (server populates it) vs a plain ID string
      // Check top-level, payload, and multiple server naming conventions
      // `apiMsg.replyPreview` is the SCHEMA snapshot the server persists (1-1
      // reply + group send/reply now store it) — raw Mongo docs from sync /
      // history / catch-up carry the preview ONLY there, so without these
      // fallbacks a refetched reply rendered as "Unknown / Message".
      replyToMessageId: apiMsg?.replyToMessageId || apiMsg?.quotedMessageId || apiMsg?.reply_to_message_id
        || normalizedPayload?.replyToMessageId || normalizedPayload?._replyToMessageId
        // UUID before Mongo _id: local rows are keyed by the UUID messageId, and
        // a quote pointing at the _id finds no original (no image in the quote).
        || apiMsg?.replyPreview?.messageId
        || (replyObj ? (replyObj.messageId || replyObj._id || replyObj.id) : null)
        || (typeof apiMsg?.replyTo === 'string' ? apiMsg.replyTo : null)
        || null,
      replyPreviewText: apiMsg?.replyPreviewText || apiMsg?.quotedText || apiMsg?.reply_preview_text
        || normalizedPayload?.replyPreviewText || normalizedPayload?._replyPreviewText
        || replyObj?.text || replyObj?.content || replyObj?.message
        || apiMsg?.replyPreview?.text
        || null,
      replyPreviewType: apiMsg?.replyPreviewType || apiMsg?.reply_preview_type
        || normalizedPayload?.replyPreviewType || normalizedPayload?._replyPreviewType
        || replyObj?.messageType || replyObj?.type
        || apiMsg?.replyPreview?.messageType
        || null,
      replySenderName: apiMsg?.replySenderName || apiMsg?.quotedSender || apiMsg?.reply_sender_name
        || normalizedPayload?.replySenderName || normalizedPayload?._replySenderName
        || replyObj?.senderName || replyObj?.sender?.fullName || replyObj?.sender?.name
        || apiMsg?.replyPreview?.senderName
        || null,
      replySenderId: apiMsg?.replySenderId || apiMsg?.reply_sender_id
        || normalizedPayload?.replySenderId || normalizedPayload?._replySenderId
        || replyObj?.senderId || replyObj?.sender?._id || (typeof replyObj?.sender === 'string' ? replyObj.sender : null)
        || (apiMsg?.replyPreview?.senderId != null ? String(apiMsg.replyPreview.senderId) : null)
        || null,
      // Media-quote poster snapshot — renders the thumbnail even when the
      // quoted original isn't in the loaded window.
      replyPreviewThumbnail: apiMsg?.replyPreviewThumbnail
        || normalizedPayload?.replyPreviewThumbnail
        || replyObj?.mediaThumbnailUrl
        || apiMsg?.replyPreview?.mediaThumbnailUrl
        || null,
      // Status reply / share — preserve both the id reference and the preview snapshot
      // so the chat bubble can render the preview pill and link back to the StatusViewer.
      statusRef: apiMsg?.statusRef
        || apiMsg?.statusRefId
        || normalizedPayload?.statusRef
        || (apiMsg?.statusPreview && (apiMsg.statusPreview.statusId || apiMsg.statusPreview._id))
        || (normalizedPayload?.statusPreview && (normalizedPayload.statusPreview.statusId || normalizedPayload.statusPreview._id))
        || null,
      statusPreview: apiMsg?.statusPreview
        || normalizedPayload?.statusPreview
        || null,
      // Business-API template layout (header/body/footer); null for free text.
      templateParts: (apiMsg?.templateParts && typeof apiMsg.templateParts === 'object')
        ? apiMsg.templateParts
        : (normalizedPayload?.templateParts || null),
    };
  }, [normalizeMessageStatus]);

  const mergeMessagesIntoState = useCallback(async (incomingMessages = []) => {
    if (!Array.isArray(incomingMessages) || incomingMessages.length === 0) return;

    // Filter out pending scheduled messages — they belong in scheduledMessages state, not allMessages.
    // A server copy of one of them is let through only when it is the delivery.
    const pendingSched = indexPendingScheduled();
    const deliveredScheduled = [];

    const filtered = incomingMessages.filter(raw => {
      if (raw?.status === 'scheduled') return false;
      if (raw?.status === 'processing') return false;
      if (raw?.status === 'cancelled') return false;
      // Block isScheduled messages meant for receiver — only if scheduleTime is still in the future
      // If scheduleTime has passed, it's a legitimate delivery from the server
      const isSelf = raw?.senderId && sameId(raw.senderId, currentUserIdRef.current);
      const schedTime = raw?.scheduleTime || raw?.schedule_time;
      const st = schedTime ? new Date(schedTime).getTime() : 0;
      const isFuture = Number.isFinite(st) && st > Date.now() + 5000;
      if (!isSelf && raw?.isScheduled && isFuture) return false;
      // Strip schedule flags on receiver side for delivered scheduled messages
      if (!isSelf && raw?.isScheduled && !isFuture) {
        raw.isScheduled = false;
        raw.scheduleTime = null;
        raw.scheduleTimeLabel = null;
        raw.schedule_time = null;
      }
      // Block server echoes of our pending scheduled messages — unless delivered
      const rawId = raw?.messageId || raw?._id || raw?.id || raw?.serverMessageId;
      const pendingRow = rawId ? pendingSched.get(String(rawId)) : null;
      if (pendingRow) {
        if (!isServerDeliveryOf(raw, pendingRow)) return false;
        deliveredScheduled.push({ sm: pendingRow, raw });
        raw.isScheduled = false;
        raw.scheduleTime = null;
        raw.wasScheduled = true;
        raw.scheduleTimeLabel = pendingRow.scheduleTimeLabel || null;
        return true;
      }
      // Block premature messages (scheduleTime in the future)
      return !isFuture;
    });

    // SQLite-first: normalize all incoming, batch write to SQLite, then refresh UI
    const normalized = filtered.map(raw => {
      const msg = normalizeIncomingMessage(raw);
      if (msg.senderId) {
        msg.senderType = computeSenderType(msg.senderId, currentUserIdRef.current) || msg.senderType || null;
      }
      msg.chatId = msg.chatId || chatIdRef.current;
      return msg;
    });

    await promoteDeliveredScheduled(deliveredScheduled);
    await ChatDatabase.upsertMessages(normalized);
    refreshMessagesFromDB();
  }, [normalizeIncomingMessage, refreshMessagesFromDB, indexPendingScheduled, promoteDeliveredScheduled]);

  const replaceMessagesForChat = useCallback(async (incomingMessages = [], targetChatId = null) => {
    const effectiveChatId = targetChatId || chatIdRef.current;
    if (!effectiveChatId) return;

    // Pending scheduled rows are protected from server overwrite — except
    // the server's copy of their delivery (see isServerDeliveryOf).
    const pendingSched = indexPendingScheduled();
    const deliveredScheduled = [];

    const normalizedIncoming = (Array.isArray(incomingMessages) ? incomingMessages : [])
      .filter(raw => {
        const rawId = raw?.messageId || raw?._id || raw?.id || raw?.serverMessageId;
        const pendingRow = rawId ? pendingSched.get(String(rawId)) : null;
        if (pendingRow) {
          if (!isServerDeliveryOf(raw, pendingRow)) return false;
          deliveredScheduled.push({ sm: pendingRow, raw });
          raw.isScheduled = false;
          raw.scheduleTime = null;
          raw.wasScheduled = true;
          raw.scheduleTimeLabel = pendingRow.scheduleTimeLabel || null;
          return true;
        }
        if (raw?.status === 'scheduled') return false;
        if (raw?.status === 'processing') return false;
        if (raw?.status === 'cancelled') return false;
        // Block isScheduled messages on receiver side only if scheduleTime is still in the future
        const isSelf = raw?.senderId && sameId(raw.senderId, currentUserIdRef.current);
        if (!isSelf && raw?.isScheduled) {
          const schedTime = raw?.scheduleTime || raw?.schedule_time;
          const st = schedTime ? new Date(schedTime).getTime() : 0;
          if (Number.isFinite(st) && st > Date.now() + 5000) return false;
          // scheduleTime passed — strip schedule flags, allow through
          raw.isScheduled = false;
          raw.scheduleTime = null;
          raw.scheduleTimeLabel = null;
        }
        return true;
      })
      .map(raw => {
          const msg = normalizeIncomingMessage(raw);
          msg.chatId = msg.chatId || effectiveChatId;
          if (msg.senderId) msg.senderType = computeSenderType(msg.senderId, currentUserIdRef.current) || msg.senderType || null;
          return msg;
        });

    // SQLite-first: batch write then refresh
    await promoteDeliveredScheduled(deliveredScheduled);
    await ChatDatabase.upsertMessages(normalizedIncoming);
    refreshMessagesFromDB(true);
  }, [normalizeIncomingMessage, refreshMessagesFromDB, indexPendingScheduled, promoteDeliveredScheduled]);

  // Trailing chat-level read. Messages read WHILE the chat is open only send
  // per-message receipts (message:read / read:bulk / group:message:read); the
  // server's REST chat list counts unread from a counter that ONLY
  // message:read:all resets (measured 2026-09-30: 3 in-chat reads left REST
  // unreadCount=3 while the socket chat:list said 0; one read:all → 0). That
  // stale count came back on every cold start as a phantom badge ("99+").
  // Debounced so a burst of reads sends one read:all.
  const readAllTimerRef = useRef(null);
  const fireReadAllRef = useRef(null);
  const scheduleTrailingReadAll = useCallback(() => {
    if (readAllTimerRef.current) clearTimeout(readAllTimerRef.current);
    fireReadAllRef.current = () => {
      const cid = chatIdRef.current;
      const uid = currentUserIdRef.current;
      if (!cid || !uid) return;
      const isGrp = chatData?.chatType === 'group' || chatData?.isGroup;
      if (isGrp) {
        emitSocketEvent('group:message:read:all', { groupId: chatData?.groupId || chatData?.group?._id || cid });
      } else {
        // Bound = what this device holds: SQLite's newest seq OR the newest seq
        // of the thread on screen. SQLite is written through a queue, so right
        // after a message arrives it can lag the thread — a lagging bound left
        // the server's read watermark behind and the badge came back on the
        // next app open.
        const memSeq = (allMessagesRef.current || []).reduce((mx, m) => {
          const n = Number(m?.seq);
          return Number.isFinite(n) && n > mx ? n : mx;
        }, 0);
        ChatDatabase.getLatestSeq(cid)
          .then((seq) => emitSocketEvent('message:read:all', { chatId: cid, senderId: uid, upToSeq: Math.max(Number(seq) || 0, memSeq) }))
          .catch(() => emitSocketEvent('message:read:all', { chatId: cid, senderId: uid, ...(memSeq > 0 ? { upToSeq: memSeq } : {}) }));
      }
    };
    readAllTimerRef.current = setTimeout(() => {
      readAllTimerRef.current = null;
      fireReadAllRef.current?.();
    }, 1200);
  }, [chatData]);
  // Leaving the chat inside the debounce window used to CANCEL the pending
  // read-all, so a quick read-then-close never reached the server and the
  // badge returned on the next open. Flush it instead.
  useEffect(() => () => {
    if (readAllTimerRef.current) {
      clearTimeout(readAllTimerRef.current);
      readAllTimerRef.current = null;
      try { fireReadAllRef.current?.(); } catch { /* best-effort */ }
    }
  }, []);

  const markMessagesAsRead = useCallback((messageIds = []) => {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return;

    setAllMessages(prev => {
      const idSet = new Set(messageIds.map(String));
      let changed = false;
      const updated = prev.map(msg => {
        const id = msg.serverMessageId || msg.id || msg.tempId;
        if (!id || !idSet.has(String(id))) return msg;
        if (msg.status === 'seen' || msg.status === 'read') return msg;
        changed = true;
        return { ...msg, status: 'seen' };
      });
      if (changed) saveMessagesToLocal(updated);
      return changed ? updated : prev;
    });

    if (chatIdRef.current) {
      const targetChatId = chatIdRef.current;
      deferRealtimeUpdate(() => {
        if (targetChatId) {
          markChatRead(targetChatId);
        }
      });
    }
  }, [markChatRead, saveMessagesToLocal, deferRealtimeUpdate]);

  const markVisibleIncomingAsRead = useCallback((visibleMessageIds = []) => {
    if (!Array.isArray(visibleMessageIds) || visibleMessageIds.length === 0) return;

    if (visibilityReadTimeoutRef.current) {
      clearTimeout(visibilityReadTimeoutRef.current);
    }

    visibilityReadTimeoutRef.current = setTimeout(() => {
      // T-A-06: re-checked when the timer FIRES (the app may have been
      // backgrounded / covered during the 500 ms): nothing is read off screen.
      if (!canReadNow()) return;
      // Use ref for latest messages to avoid stale closure
      const latestMessages = allMessagesRef.current || [];
      const unreadVisibleIds = latestMessages
        .filter(msg => {
          const id = msg.serverMessageId || msg.id || msg.tempId;
          if (!id || !visibleMessageIds.includes(id)) return false;
          if (msg.chatId !== chatIdRef.current) return false;
          if (!msg.senderId || isOutgoingMessage(msg, currentUserIdRef.current)) return false;
          // Skip scheduled/processing/cancelled/failed — not real messages, don't emit read
          if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return false;
          return msg.status !== 'seen' && msg.status !== 'read';
        })
        .map(msg => msg.serverMessageId || msg.id || msg.tempId)
        .filter(Boolean);

      if (unreadVisibleIds.length === 0) return;

      const socket = socketRef.current || getSocket();
      const isGrpRead = chatData?.chatType === 'group' || chatData?.isGroup;
      if (chatIdRef.current && currentUserIdRef.current) {
        // Rows below flip to 'seen' either way, so a receipt that cannot go out
        // right now must NOT be dropped — that is how a chat opened while the
        // socket was down (the usual state right after a notification tap) left
        // the SENDER on double-grey forever. emitSocketEvent buffers it and
        // flushes once the server confirms `authenticated`.
        const sendOrQueue = (event, payload) => { emitSocketEvent(event, payload); };
        if (isGrpRead) {
          sendOrQueue('group:message:read', {
            groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current,
            messageIds: unreadVisibleIds,
            userId: currentUserIdRef.current,
            readAt: new Date().toISOString(),
          });
        } else {
          // One read receipt per message. `message:seen` used to be emitted
          // alongside `message:read`; the backend now treats both as a read and
          // relayed each one, so the sender got every read TWICE (verified on
          // device). `message:read` is the canonical receipt (backend spec B6).
          unreadVisibleIds.forEach(msgId => {
            sendOrQueue('message:read', {
              messageId: msgId,
              chatId: chatIdRef.current,
              senderId: currentUserIdRef.current,
              timestamp: Date.now(),
            });
          });
        }
        scheduleTrailingReadAll();
      }

      // Update local state to 'seen'
      setAllMessages(prev => {
        const idSet = new Set(unreadVisibleIds);
        let changed = false;
        const updated = prev.map(msg => {
          const id = msg.serverMessageId || msg.id || msg.tempId;
          if (!id || !idSet.has(id)) return msg;
          if (msg.status === 'seen' || msg.status === 'read') return msg;
          changed = true;
          return { ...msg, status: 'seen' };
        });
        if (changed) saveMessagesToLocal(updated);
        return changed ? updated : prev;
      });

      if (chatIdRef.current) {
        deferRealtimeUpdate(() => markChatRead(chatIdRef.current));
      }
    }, 500);
  }, [saveMessagesToLocal, markChatRead, deferRealtimeUpdate, chatData, scheduleTrailingReadAll]);

  const scheduleMarkVisibleUnreadAsRead = useCallback(() => {
    if (readMarkTimeoutRef.current) {
      clearTimeout(readMarkTimeoutRef.current);
    }

    readMarkTimeoutRef.current = setTimeout(() => {
      // T-A-06: re-check at fire time, not only when scheduled.
      if (!canReadNow()) return;
      const latestMessages = allMessagesRef.current || [];
      const unreadIds = latestMessages
        .filter(msg =>
          (msg.chatId === chatIdRef.current) &&
          msg.senderId &&
          !isOutgoingMessage(msg, currentUserIdRef.current) &&
          // Skip scheduled/processing/cancelled/failed — not real messages, don't emit read
          msg.status !== 'scheduled' && msg.status !== 'processing' && msg.status !== 'cancelled' && msg.status !== 'failed' &&
          msg.status !== 'seen' && msg.status !== 'read'
        )
        .map(msg => msg.serverMessageId || msg.id || msg.tempId)
        .filter(Boolean);

      if (unreadIds.length === 0) return;

      // Emit read events to server
      const socket = socketRef.current || getSocket();
      const isGrp = chatData?.chatType === 'group' || chatData?.isGroup;
      if (chatIdRef.current && currentUserIdRef.current) {
        // Queued, not dropped, when the socket is down — same reason as in
        // markVisibleIncomingAsRead above.
        const online = Boolean(socket) && isSocketConnected();
        const sendOrQueue = (event, payload) => { emitSocketEvent(event, payload); };
        if (isGrp) {
          sendOrQueue('group:message:read', {
            groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current,
            messageIds: unreadIds,
            userId: currentUserIdRef.current,
            readAt: new Date().toISOString(),
          });
        } else if (online) {
          socket.emit('message:read:bulk', {
            chatId: chatIdRef.current,
            messageIds: unreadIds,
            senderId: currentUserIdRef.current,
            timestamp: Date.now(),
          });
        } else {
          // Offline: send the PER-MESSAGE receipts, not the bulk one. Only
          // `message:read` makes the server relay a read to the sender —
          // `message:read:bulk` / `message:read:all` mark the messages read in
          // the database but notify nobody (measured on device), so a bulk
          // receipt delivered late left the sender's ticks grey.
          unreadIds.forEach((msgId) => {
            emitSocketEvent('message:read', {
              messageId: msgId,
              chatId: chatIdRef.current,
              senderId: currentUserIdRef.current,
              timestamp: Date.now(),
            });
          });
        }
      }

      markMessagesAsRead(unreadIds);
      scheduleTrailingReadAll();
    }, READ_MARK_DELAY);
  }, [markMessagesAsRead, chatData, scheduleTrailingReadAll]);

  // Re-run the withheld "I read this chat" step when the chat becomes readable
  // again: app returns to foreground, or the screen regains focus. Event-driven
  // (AppState listener / useFocusEffect), no timer. Reads only rows already
  // loaded locally (scheduleMark... walks allMessagesRef).
  foregroundReadRef.current = () => {
    const cid = chatIdRef.current;
    if (!cid || !canReadNow()) return;
    deferRealtimeUpdate(() => {
      Promise.resolve(setActiveChat(cid))
        .then((sent) => { if (sent) markChatRead(cid); })
        .catch(() => {});
    });
    scheduleMarkVisibleUnreadAsRead();
  };
  useFocusEffect(useCallback(() => {
    screenFocusedRef.current = true;
    try { foregroundReadRef.current?.(); } catch { /* best-effort */ }
    return () => { screenFocusedRef.current = false; };
  }, []));

  const deduplicateMessages = useCallback((messagesArray) => {
    const uniqueMap = new Map();
    // Track tempId→serverMessageId links so temp and server versions merge
    const tempToServerMap = new Map();
    // Secondary index: content-based dedup for messages with same sender+text+time
    const contentKeyMap = new Map();

    // Client-minted ids (`temp_…`, the media pipeline's `msg_…`) are not a
    // server identity: a row carrying one is a provisional copy.
    const isProvisionalId = (v) => /^(msg_|temp_)/i.test(String(v || ''));
    const linkTemp = (tempKey, serverKey) => {
      if (!tempKey || !serverKey || tempKey === serverKey) return;
      const prev = tempToServerMap.get(tempKey);
      // A real server id always wins over a provisional one.
      if (!prev || (isProvisionalId(prev) && !isProvisionalId(serverKey))) tempToServerMap.set(tempKey, serverKey);
    };
    messagesArray.forEach(msg => {
      // Build cross-reference: if a message has both tempId and serverMessageId, link them
      if (msg.tempId && msg.serverMessageId && msg.tempId !== msg.serverMessageId) {
        linkTemp(msg.tempId, msg.serverMessageId);
      }
      // A confirmed row names its send's temp id as clientMessageId (SQLite
      // rows carry no temp_id): link it too, or the stale temp copy rendered
      // as a second "Failed • Tap to retry" bubble beside the delivered one.
      const confirmedId = msg.serverMessageId || msg.id;
      if (msg.clientMessageId && confirmedId && !isProvisionalId(confirmedId)) {
        linkTemp(msg.clientMessageId, confirmedId);
      }
    });

    const mergeInto = (key, msg) => {
      if (uniqueMap.has(key)) {
        const existing = uniqueMap.get(key);

        // Real server row vs a provisional copy of the same send: the server
        // row wins (its id is what receipts/edits/deletes address); keep the
        // provisional copy's local file so the sender's preview stays.
        const existingProv = isProvisionalId(existing.serverMessageId || existing.id);
        const msgProv = isProvisionalId(msg.serverMessageId || msg.id);
        if (existingProv !== msgProv) {
          const [real, prov] = msgProv ? [existing, msg] : [msg, existing];
          uniqueMap.set(key, {
            ...real,
            localUri: real.localUri || prov.localUri || null,
            previewUrl: real.previewUrl || prov.previewUrl || null,
          });
          return;
        }

        // Prefer the version with serverMessageId (server-confirmed)
        if (msg.serverMessageId && !existing.serverMessageId) {
          const merged = { ...msg };
          if (existing.localUri && !merged.localUri) merged.localUri = existing.localUri;
          if (existing.previewUrl && !merged.previewUrl) merged.previewUrl = existing.previewUrl;
          if (existing.time && !merged.time) merged.time = existing.time;
          if (existing.date && !merged.date) merged.date = existing.date;
          uniqueMap.set(key, merged);
          return;
        }

        // Prefer version with time/date
        if (msg.time && !existing.time) {
          uniqueMap.set(key, { ...existing, ...msg });
          return;
        }

        if (msg.localUri && !existing.localUri) {
          uniqueMap.set(key, msg);
          return;
        }

        if ((msg.timestamp || 0) > (existing.timestamp || 0)) {
          uniqueMap.set(key, msg);
          return;
        }
      } else {
        uniqueMap.set(key, msg);
      }
    };

    messagesArray.forEach(msg => {
      // Primary key: prefer serverMessageId, then check if tempId maps to a known serverMessageId
      // NOTE: mediaId is deliberately NOT an identity key — the sha256 dedupe
      // gives two different messages the same mediaId when the same file is
      // sent twice, and keying on it collapsed them into one bubble.
      // A provisional row (temp_/msg_ id) whose send is linked to a REAL server
      // id keys on that id, so it merges into the confirmed row.
      const linkedReal = msg.tempId ? tempToServerMap.get(msg.tempId) : null;
      let key =
        (linkedReal && !isProvisionalId(linkedReal) && isProvisionalId(msg.serverMessageId || msg.id) ? linkedReal : null) ||
        msg.serverMessageId ||
        linkedReal ||
        msg.id ||
        msg.tempId ||
        null;

      // Content-based fallback: match by sender + text + ~5s time window.
      // TEXT MESSAGES ONLY — same rule as the SQLite dedupe (#3/#4): media
      // rows are captionless (view-once text is ALWAYS ''), so a content
      // match collapsed two DIFFERENT media/view-once sends from the same
      // sender into one — the "sent bubble disappears until reload" bug.
      // Media dedupes exclusively via the id/tempId/serverMessageId keys.
      const sender = normalizeId(msg?.senderId) || 'unknown';
      const rawTs = Number(msg?.timestamp || 0);
      const textSlice = (msg?.text || '').toString().trim().slice(0, 48);
      const bucketSize = 5000;
      const bucket = rawTs > 0 ? Math.floor(rawTs / bucketSize) : 0;
      const isMediaLike = Boolean(msg?.isViewOnce || msg?.payload?.isViewOnce)
        || ['image', 'video', 'audio', 'file', 'document', 'album', 'location', 'contact']
          .includes(String(msg?.type || msg?.mediaType || '').toLowerCase());
      const contentKeys = (bucket > 0 && !isMediaLike && textSlice)
        ? [`content_${sender}_${bucket}_${textSlice}`, `content_${sender}_${bucket - 1}_${textSlice}`, `content_${sender}_${bucket + 1}_${textSlice}`]
        : [];

      if (!key) {
        // No ID-based key — use content key or generate a truly unique one
        key = (contentKeys.length > 0 ? contentKeys[0] : null) || `fallback_${sender}_${Date.now()}_${Math.random()}`;
      }

      // Check if this message already exists under a different key via content matching
      let matchedExistingKey = null;
      for (const ck of contentKeys) {
        if (contentKeyMap.has(ck)) {
          const existingKey = contentKeyMap.get(ck);
          if (existingKey !== key && uniqueMap.has(existingKey)) {
            matchedExistingKey = existingKey;
            break;
          }
        }
      }
      if (matchedExistingKey) {
        mergeInto(matchedExistingKey, msg);
        return;
      }

      for (const ck of contentKeys) {
        contentKeyMap.set(ck, key);
      }

      mergeInto(key, msg);
    });

    return Array.from(uniqueMap.values());
  }, []);

  const refreshTimerRef = useRef(null);

  /**
   * CORE: Reload messages from SQLite → UI. This is the ONLY path to update displayed messages.
   * Debounced to collapse rapid writes (e.g., multiple socket events in quick succession).
   */
  const refreshMessagesFromDB = useCallback((immediate = false) => {
    const doRefresh = async () => {
      try {
        const cid = chatIdRef.current;
        if (!cid) return;
        // COLD-START FIX: never block the FIRST paint on the writer queue. On a
        // cold restart the SqliteWriter queue is loaded with the reconnect
        // catch-up write storm (plus history backfill), so awaiting a full drain
        // here — together with the inline cleanup WRITE inside loadMessages — was
        // the 5–7s blank chat screen. WAL readers never block on the writer, so
        // we read the already-persisted messages immediately and paint them;
        // messages still being written are additive (they arrived while the app
        // was killed) and land via the follow-up refresh each incoming write
        // triggers. Subsequent refreshes keep the drain so a just-landed realtime
        // upsert is included (the queue is shallow by then).
        const isFirstRender = !initialLoadDoneRef.current;
        if (!isFirstRender) {
          try { await SqliteWriter.awaitDrain(); } catch {}
        }
        // Prefer the memoized value: this read gates the message query, so an
        // await here is a SERIAL round-trip in front of the one that actually
        // produces bubbles. The prewarm (and any prior open) has already
        // populated it, so on the path that matters this costs nothing.
        // `null` means "never read" — 0 is a real value, so don't conflate them.
        const clearedAtMemo = ChatDatabase.getClearedAtSync(cid);
        const clearedAt = clearedAtMemo !== null
          ? clearedAtMemo
          : ((await ChatDatabase.getClearedAt(cid)) || 0);
        // First paint reads one small screenful (INITIAL_PAGE_SIZE) for the
        // fastest possible render. Once the user has scrolled up and grown the
        // window, read AT LEAST that many rows so this re-read preserves the
        // loaded window instead of snapping back to page one — which is what
        // made the screen re-trigger pagination ("load again and again") on
        // every incoming message, receipt or reaction.
        const fullLimit = Math.max(
          INITIAL_PAGE_SIZE,
          loadedLimitRef.current || 0,
          allMessagesRef.current?.length || 0,
        );
        // Very first paint: read ONE screenful (FIRST_PAINT_PAGE_SIZE) so the
        // chat opens with whatever exists — even a handful of rows — instantly;
        // the full window is re-read in a background follow-up right after
        // (scheduled at the bottom). Never smaller than what's already on
        // screen (a warm cache may have painted a grown window).
        const isFirstPaint = isFirstRender && !firstPaintDoneRef.current;
        if (isFirstPaint) firstPaintDoneRef.current = true;
        const pageLimit = isFirstPaint
          ? Math.max(FIRST_PAINT_PAGE_SIZE, allMessagesRef.current?.length || 0)
          : fullLimit;
        const dbMessages = await ChatDatabase.loadMessagesWithReplies(cid, {
          limit: pageLimit,
          afterTimestamp: clearedAt,
          // Always skip the inline temp-row cleanup WRITE on the read path — it
          // queues behind the cold-start storm and stalls the first paint. The
          // deferred deduplicateChat() in loadMessagesFromLocal performs the
          // equivalent (broader) maintenance after the screen is on-screen.
          skipCleanup: true,
        });

        const currentUser = currentUserIdRef.current;

        // DIAG: which sending/optimistic MEDIA temp rows did this SQLite read
        // return? If a bubble "disappears" on reopen, this shows whether the
        // temp album row is present in the DB (persist ok, render bug) or absent
        // (something deleted it, or it never committed).
        try {
          const _sm = (dbMessages || []).filter((m) => {
            const _id = String(m.id || m.tempId || '');
            const _t = String(m.type || m.mediaType || '');
            return _id.startsWith('temp_') && ['image', 'video', 'audio', 'file', 'album'].includes(_t);
          });
          console.log('[DIAG] refreshDB sending-media temp rows in SQLite read:', _sm.length,
            _sm.map((m) => ({ id: m.id, type: m.type, status: m.status, mg: m.mediaGroupId })));

          // RECONCILE ORPHANED 'sending' ROWS.
          //
          // A media row is only allowed to stay 'sending' while something can
          // still finish it: an in-flight upload, a persisted retry-queue row, or
          // a paused/cancelled upload the user can resume. Anything else is
          // orphaned — the app was killed mid-upload, or the upload was
          // permanently rejected (400 "file type is blocked") and its queue row
          // was dropped. Those rows used to repaint a stuck spinner on every
          // reopen, forever, with no way for the user to tell it was dead.
          //
          // Flip them to 'failed' so the existing failed-bubble UI (with retry)
          // renders instead. Sender-only: a peer's row is never ours to judge.
          //
          // A BRAND-NEW row is never orphaned, so it is never judged here.
          // sendMedia commits the optimistic row to SQLite (awaited) BEFORE it
          // claims the tempId in the retry queue and the in-flight sets — so a
          // refresh landing inside that window read a row that legitimately had
          // no owner yet and flipped a perfectly healthy upload to 'failed',
          // showing the sender a Retry on media the receiver got fine. It hit the
          // SHARE path hardest: the send starts exactly when the freshly-opened
          // thread is running its first-paint refreshes. Every genuinely orphaned
          // row (app killed mid-upload, permanently rejected) is far older than
          // this grace and is still reconciled — one refresh later at worst.
          const ORPHAN_GRACE_MS = 60 * 1000;
          const _queuedIds = new Set(
            (queuedMediaUploadsRef.current || []).map((q) => String(q?.tempId || '')),
          );
          for (const m of _sm) {
            const id = String(m.id || m.tempId || '');
            if (!id || m.status !== 'sending') continue;
            if (!sameId(m.senderId, currentUser)) continue;
            // Cancelled by the user, but SQLite still says 'sending' (older
            // builds could not persist the cancel): show it as cancelled — the
            // ↻ retry — instead of a dead upload ring. Nothing is sent.
            if (
              (queuedMediaUploadsRef.current || []).some((q) => String(q?.tempId || '') === id && q?.cancelled === true)
              && !activeMediaUploadTempIdsRef.current.has(id)
              && !globalActiveMediaUploads.has(id)
            ) {
              m.status = 'cancelled';
              SqliteWriter.enqueue('updateMessageStatus', { id, status: 'cancelled' }).catch(() => {});
              continue;
            }
            // Unknown/garbled age falls through to the old behaviour (age → huge).
            const rowAgeMs = Date.now()
              - (Number(m.timestamp) || Date.parse(m.createdAt) || 0);
            if (rowAgeMs < ORPHAN_GRACE_MS) continue;                  // still being sent
            if (activeMediaUploadTempIdsRef.current.has(id)) continue; // uploading right now
            if (globalActiveMediaUploads.has(id)) continue;            // uploading in another mount
            if (_queuedIds.has(id)) continue;                          // queued for retry
            if (isUploadPaused(id) || isUploadCancelled(id)) continue;  // user parked it
            console.warn('[DIAG] orphaned sending media row → failed', { id, type: m.type });
            markMediaFailed(id);
          }
        } catch {}

        // Separate still-pending scheduled messages from DB — they go to scheduledMessages state
        // Only status==='scheduled' means pending. Delivered messages (status sent/delivered) go to allMessages.
        const isPendingScheduled = (m) => m.status === 'scheduled' || m.status === 'processing';
        // Cancelled/failed messages from OTHER users should never be shown to receiver
        const isOtherUserCancelledOrFailed = (m) =>
          (m.status === 'cancelled' || m.status === 'failed') && !sameId(m.senderId, currentUser);
        const dbScheduled = dbMessages.filter(isPendingScheduled);
        const otherCancelled = dbMessages.filter(isOtherUserCancelledOrFailed);
        const dbRegular = dbMessages.filter(m => !isPendingScheduled(m) && !isOtherUserCancelledOrFailed(m));

        // Clean up: delete cancelled messages from other users from DB so they don't come back
        if (otherCancelled.length > 0) {
          for (const m of otherCancelled) {
            const delId = m.serverMessageId || m.id || m.tempId;
            if (delId) SqliteWriter.enqueue('deleteMessageForMe', { messageId: delId }).catch(() => {});
          }
        }

        if (dbScheduled.length > 0) {
          const enrichedScheduled = dbScheduled
            .filter(m => sameId(m.senderId, currentUser)) // sender-only
            .map(m => ({ ...m, senderType: computeSenderType(m.senderId, currentUser) || m.senderType || null }));
          if (enrichedScheduled.length > 0) {
            setScheduledMessages(prev => {
              // Collect ALL known IDs from existing scheduled messages
              const existingIds = new Set();
              for (const p of prev) {
                if (p.id) existingIds.add(String(p.id));
                if (p.tempId) existingIds.add(String(p.tempId));
                if (p.serverMessageId) existingIds.add(String(p.serverMessageId));
              }
              const newOnes = enrichedScheduled.filter(m => {
                const ids = [m.id, m.tempId, m.serverMessageId].filter(Boolean).map(String);
                return !ids.some(id => existingIds.has(id));
              });
              return newOnes.length > 0 ? [...prev, ...newOnes] : prev;
            });
          }
        }

        // Batch-load reply data for messages that have replyToMessageId but missing preview
        const replyDataCache = {};
        const replyMsgKeys = dbRegular
          .filter(m => m.replyToMessageId && !m.replyPreviewText)
          .map(m => m.serverMessageId || m.id || m.tempId)
          .filter(Boolean);
        if (replyMsgKeys.length > 0) {
          for (const key of replyMsgKeys) {
            try {
              const rd = await ChatDatabase.getReplyData(key);
              if (rd) replyDataCache[key] = rd;
            } catch {}
          }
        }

        const enrichedRaw = dbRegular.map(msg => {
          let status = msg.status;
          // Only a SERVER id proves the server stored it. The media pipeline
          // stamps its own client-minted `msg_…` id (and synced) before the ack,
          // which turned a refused or unacked send into a lying ✓ on every
          // refresh — and the delivery watchdog then skipped its re-emit.
          const sid = String(msg.serverMessageId || '');
          const serverProof = Boolean(sid) && !/^(msg_|temp_)/i.test(sid);
          if ((status === 'sending' || status === 'uploaded') && msg.synced && (serverProof || Number(msg.seq) > 0)) {
            status = 'sent';
          }

          // Resolve missing reply data from permanent reply table or group members
          let { replySenderName, replyPreviewText, replyPreviewType, replySenderId } = msg;
          if (msg.replyToMessageId) {
            // If reply preview text is missing, try the permanent reply table
            if (!replyPreviewText) {
              const msgKey = msg.serverMessageId || msg.id || msg.tempId;
              if (msgKey && replyDataCache[msgKey]) {
                const rd = replyDataCache[msgKey];
                replyPreviewText = rd.replyPreviewText || replyPreviewText;
                replyPreviewType = rd.replyPreviewType || replyPreviewType;
                replySenderId = rd.replySenderId || replySenderId;
                replySenderName = rd.replySenderName || replySenderName;
              }
            }
            // Resolve sender name from context
            if (!replySenderName && replySenderId) {
              if (sameId(replySenderId, currentUser)) {
                replySenderName = currentUserNameRef.current || 'You';
              } else if (chatData?.peerUser?.fullName && !isGroupChat) {
                replySenderName = chatData.peerUser.fullName;
              } else if (groupMembersMapRef.current?.[replySenderId]?.fullName) {
                replySenderName = groupMembersMapRef.current[replySenderId].fullName;
              }
            }
          }

          return {
            ...msg,
            status,
            // Re-derived on every read, so a row that was written before the
            // viewer id was known stops being stuck on the wrong side.
            senderType: computeSenderType(msg.senderId, currentUser) || msg.senderType || null,
            ...(replyPreviewText && !msg.replyPreviewText ? { replyPreviewText } : {}),
            ...(replyPreviewType && !msg.replyPreviewType ? { replyPreviewType } : {}),
            ...(replySenderId && !msg.replySenderId ? { replySenderId } : {}),
            ...(replySenderName && !msg.replySenderName ? { replySenderName } : {}),
            ...(msg.localUri && msg.type !== 'text' ? {
              previewUrl: msg.previewUrl || msg.localUri,
              mediaUrl: msg.mediaUrl || msg.localUri,
            } : {}),
          };
        });

        // Identity is monotonic too. A row SQLite still holds as `temp_…` (the
        // ack's id swap hasn't landed yet) must not replace the on-screen copy
        // that already carries the server id: keep that id and the higher tick.
        // Applied before both the screen merge and the ChatCache sync below, so
        // reopening the chat doesn't flash the stale spinner either.
        const liveByTemp = new Map();
        for (const m of allMessagesRef.current || []) {
          if (!m?.serverMessageId) continue;
          if (m.tempId) liveByTemp.set(String(m.tempId), m);
        }
        const enriched = liveByTemp.size === 0 ? enrichedRaw : enrichedRaw.map((m) => {
          if (m.serverMessageId) return m;
          const live = liveByTemp.get(String(m.tempId || m.id || ''));
          if (!live) return m;
          const status = (m.status && getMessageStatusPriority(m.status) > getMessageStatusPriority(live.status))
            ? m.status : live.status;
          return {
            ...m,
            id: live.serverMessageId,
            serverMessageId: live.serverMessageId,
            synced: true,
            status,
            ...(m.seq == null && live.seq != null ? { seq: live.seq } : {}),
          };
        });

        // MERGE strategy: keep optimistic messages that aren't in SQLite yet,
        // and preserve in-memory reply/sender data that SQLite may not have yet.
        setAllMessages(prev => {
          // Build a lookup of previous in-memory messages by ID for data recovery
          const prevById = new Map();
          for (const m of prev) {
            if (m.id) prevById.set(String(m.id), m);
            if (m.serverMessageId) prevById.set(String(m.serverMessageId), m);
            if (m.tempId) prevById.set(String(m.tempId), m);
          }

          // Preserve reply data and senderName from in-memory state onto enriched messages
          // when SQLite didn't have them (race condition with async writes)
          const patchedEnriched = enriched.map(m => {
            const prevMsg = prevById.get(String(m.id)) || prevById.get(String(m.serverMessageId)) || prevById.get(String(m.tempId));
            if (!prevMsg) return m;
            let patch = null;
            if (m.replyToMessageId && !m.replyPreviewText && prevMsg.replyPreviewText) {
              patch = {
                replyPreviewText: prevMsg.replyPreviewText,
                replyPreviewType: prevMsg.replyPreviewType || m.replyPreviewType,
                replySenderName: prevMsg.replySenderName || m.replySenderName,
                replySenderId: prevMsg.replySenderId || m.replySenderId,
              };
            }
            if (!m.senderName && prevMsg.senderName) {
              patch = { ...(patch || {}), senderName: prevMsg.senderName };
            }
            // Ticks are MONOTONIC across a refresh too. updateMessageStatus already
            // refuses a downgrade, but this merge replaced the live row with the
            // SQLite snapshot wholesale — when the 'seen' write hadn't landed yet
            // the snapshot still said 'delivered', and the sender's blue tick went
            // back to grey and STAYED grey until the chat was reopened (verified
            // on device: screen 'delivered', SQLite 'seen'). Keep whichever side is
            // further along; handler-owned states and a real 'failed' are left to
            // their own paths.
            if (prevMsg.status && m.status && prevMsg.status !== m.status
              && !['scheduled', 'processing', 'cancelled', 'failed'].includes(m.status)
              && !['scheduled', 'processing', 'cancelled', 'failed'].includes(prevMsg.status)
              && getMessageStatusPriority(prevMsg.status) > getMessageStatusPriority(m.status)) {
              patch = { ...(patch || {}), status: prevMsg.status };
            }
            // Delete-for-everyone is MONOTONIC too. A refresh whose SQLite read
            // raced the delete's UPDATE (the row was still being inserted when
            // the delete event arrived) returned the original row and replaced
            // the on-screen tombstone — the open chat showed the message again
            // until reopened. A rejected delete is rolled back in memory first
            // (restoreDeletedMessage), so prevMsg is no longer deleted then.
            if (prevMsg.isDeleted && prevMsg.deletedFor === 'everyone' && !m.isDeleted) {
              patch = {
                ...(patch || {}),
                isDeleted: true,
                deletedFor: 'everyone',
                deletedBy: prevMsg.deletedBy,
                placeholderText: prevMsg.placeholderText,
                text: prevMsg.text,
                mediaUrl: null,
                mediaThumbnailUrl: null,
                previewUrl: null,
                localUri: null,
              };
            }
            // Prefer in-memory reactions when the SQLite row has NONE stored (NULL) —
            // optimistic updates are more recent. A stored '{}' (read back as {}) is
            // the server saying "no reactions" and wins (reaction sync rule).
            if (prevMsg.reactions && typeof prevMsg.reactions === 'object' && Object.keys(prevMsg.reactions).length > 0) {
              if (m.reactions == null) {
                patch = { ...(patch || {}), reactions: prevMsg.reactions };
              }
            }

            // NEVER demote an already-uploaded media message with a stale DB
            // row. The post-upload permanent row is written through the async
            // writer queue — a refresh racing that write reads the OLD
            // optimistic row (no mediaId / items still 'uploading') and the
            // upload ring + cancel icon flashed back onto a sent bubble for a
            // moment. Media progress is monotonic: keep the in-memory fields
            // whenever they are further along than what SQLite returned.
            const prevMediaId = String(prevMsg.mediaId || '');
            const dbMediaId = String(m.mediaId || '');
            if (prevMediaId && !/^temp_/i.test(prevMediaId) && (!dbMediaId || /^temp_/i.test(dbMediaId))) {
              patch = {
                ...(patch || {}),
                mediaId: prevMsg.mediaId,
                mediaUrl: prevMsg.mediaUrl || m.mediaUrl,
                previewUrl: prevMsg.previewUrl || m.previewUrl,
                mediaThumbnailUrl: prevMsg.mediaThumbnailUrl || m.mediaThumbnailUrl,
                ...(prevMsg.localThumbUri ? { localThumbUri: prevMsg.localThumbUri } : {}),
              };
            }
            if (Array.isArray(prevMsg.mediaItems) && prevMsg.mediaItems.length
                && Array.isArray(m.mediaItems) && m.mediaItems.length) {
              const uploadedCount = (items) => items.filter((it) => {
                const id = String(it?.mediaId || '');
                return id && !/^temp_/i.test(id);
              }).length;
              if (uploadedCount(prevMsg.mediaItems) > uploadedCount(m.mediaItems)) {
                patch = { ...(patch || {}), mediaItems: prevMsg.mediaItems };
              }
            }
            const next = patch ? { ...m, ...patch } : m;
            // Keep the in-memory OBJECT when SQLite returned the same content.
            // This refresh runs on every status/ack event and rebuilt all ~78
            // rows as new objects each time, so the memoized MessageRow saw
            // every row as changed and re-rendered the whole list (measured:
            // 76 of 78 identities replaced per send). Identity now changes only
            // for a row whose content actually changed.
            return isSameRowContent(prevMsg, next) ? prevMsg : next;
          });

          // Build a set of ALL IDs from DB messages
          const dbIdSet = new Set();
          for (const m of patchedEnriched) {
            if (m.id) dbIdSet.add(m.id);
            if (m.serverMessageId) dbIdSet.add(m.serverMessageId);
            if (m.tempId) dbIdSet.add(m.tempId);
          }

          // Confirmed (server) album mediaGroupIds present in this DB load. A
          // temp album whose group already arrived as a delivered server row must
          // NOT be preserved as optimistic — otherwise the stuck "0/N sending"
          // temp lingers in memory right next to its sent copy (the visible
          // duplicate) until a remount. The DB-side cleanBeforeUpsert rule #6
          // deletes the temp row from SQLite; this mirrors it in memory.
          const confirmedGroupIds = new Set();
          for (const m of patchedEnriched) {
            const gid = m.mediaGroupId;
            const isTemp = String(m.id || m.tempId || '').startsWith('temp_');
            if (gid && !isTemp) confirmedGroupIds.add(String(gid));
          }

          // Find locally-originated messages not yet reflected in the DB load and
          // preserve them so a just-sent message never blinks out of the thread.
          const optimistic = prev.filter(m => {
            const id = m.id || m.tempId;
            if (!id) return false;
            const inDB = dbIdSet.has(m.id) || dbIdSet.has(m.tempId) || dbIdSet.has(m.serverMessageId);
            if (inDB) return false;
            // A temp album whose mediaGroupId already landed as a confirmed server
            // row is a reconciled duplicate — drop it (see confirmedGroupIds above).
            if (m.mediaGroupId && confirmedGroupIds.has(String(m.mediaGroupId))) return false;
            // Keep ANY message we created locally (it carries a tempId) that the DB
            // load doesn't yet contain. This covers BOTH a pre-ack temp row AND a
            // just-acked row whose `id` was already swapped to the serverMessageId
            // before its DB write landed — the latter no longer starts with
            // 'temp_', so the old `id`-prefix check dropped it and the sent
            // message disappeared. A locally-created row is only kept while it's
            // absent from the DB; the moment its write lands it's in dbIdSet and
            // renders from the DB instead (no duplicate, no resurrection).
            if (m.tempId || String(id).startsWith('temp_')) return true;
            return false;
          });

          if (optimistic.length === 0) return patchedEnriched;

          // Merge: optimistic messages first (newest), then DB messages
          // Dedup by ID to prevent any doubles
          const seenIds = new Set();
          const merged = [];
          for (const m of [...optimistic, ...patchedEnriched]) {
            const ids = [m.id, m.serverMessageId, m.tempId].filter(Boolean);
            if (ids.some(id => seenIds.has(id))) continue;
            for (const id of ids) seenIds.add(id);
            merged.push(m);
          }

          // Sort by timestamp descending (newest first)
          merged.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
          return merged;
        });

        // Sync memory cache with the latest enriched messages from SQLite.
        // Skip empty reads: merging [] on a cold start creates a hydrated-but-
        // empty cache entry for a chat whose rows simply haven't landed yet,
        // and later opens would trust that empty entry instead of re-reading.
        if (cid && enriched.length > 0) ChatCache.mergeMessages(cid, enriched);

        // Clean up: remove sent/delivered messages from scheduledMessages
        // (they're now in allMessages via DB, no longer need the in-memory copy)
        // Also drop a pending entry whose row SQLite already holds as
        // delivered (its ack/sync was handled elsewhere, e.g. the app-wide
        // sent-ack while this screen's listeners were detached) — otherwise
        // the stale copy keeps blocking Delete with "Cancel the schedule first".
        const deliveredIds = new Set();
        for (const m of enriched) {
          if (!['sent', 'delivered', 'read', 'seen'].includes(String(m?.status || '').toLowerCase())) continue;
          [m.id, m.serverMessageId].filter(Boolean).forEach((i) => deliveredIds.add(String(i)));
        }
        setScheduledMessages(prev => {
          const cleaned = prev.filter(m => (m.status === 'scheduled' || m.status === 'processing' || m.status === 'failed')
            && ![m.id, m.serverMessageId].some((i) => i && deliveredIds.has(String(i))));
          return cleaned.length !== prev.length ? cleaned : prev;
        });

        if (isFirstPaint) {
          // ANY rows painted → drop the loader NOW. Don't wait for the rest of
          // the open sequence (AsyncStorage restore, message count, socket
          // join) — those continue in the background behind visible messages.
          if (enriched.length > 0) {
            setIsLoadingInitial(false);
            setIsLoadingFromLocal(false);
          }
          // Grow the small first page to the full window off the critical
          // path. firstPaintDoneRef is already set, so this re-read uses
          // fullLimit and can never recurse back into the small page.
          if (pageLimit < fullLimit) {
            setTimeout(() => { try { refreshMessagesFromDB(true); } catch {} }, 80);
          }
        }
      } catch (err) {
        console.warn('[ChatDB] refreshMessagesFromDB error:', err);
      }
    };

    if (immediate) {
      if (refreshTimerRef.current) { clearTimeout(refreshTimerRef.current); refreshTimerRef.current = null; }
      // Return the promise so first-paint callers can await the ACTUAL paint —
      // clearing the loading flag before this resolved flashed the empty state
      // between skeleton-hide and the messages landing in state.
      return doRefresh();
    } else {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(doRefresh, 50);
    }
  }, []);

  // ── LOADER-STUCK BACKSTOP ──────────────────────────────────────────────────
  // "First open shows a loader; back-and-reopen shows the messages." Several
  // cold-start races can leave the loader up even though rows exist (or have
  // just landed) in SQLite: the first read racing DB init / the background
  // warm's write lock, or history fetched+persisted while this screen's paint
  // path missed it. Whatever the variant, the contract is simple — WHILE the
  // initial loader is visible, poll SQLite; the moment rows exist, paint them
  // and drop the loader. Re-open needs no poll (cache path paints instantly).
  useEffect(() => {
    if (!isLoadingInitial) return undefined;
    let alive = true;
    let timer = null;
    const startedAt = Date.now();
    // The loader must NEVER be able to stay up forever. Two exits:
    //  1. rows appear in SQLite → paint them, drop the loader (any time);
    //  2. absolute deadline → drop the loader regardless. A chat that truly
    //     has no rows shows the empty state; a DB stuck behind the first-sync
    //     write lock longer than the deadline recovers on the next poll-driven
    //     refresh instead of pinning a spinner. The old version capped the
    //     POLLING at 15 tries and then gave up with the loader still up —
    //     exactly the "loader never goes away" report.
    // Short, hard ceiling — the screen must become usable fast even when the
    // DB/socket are wedged; the empty-screen recovery poll below keeps looking
    // for late-landing rows after the loader is gone.
    const DEADLINE_MS = 4000;

    const tick = async () => {
      if (!alive) return;
      const cid = chatIdRef.current;
      if (cid) {
        try {
          const count = await ChatDatabase.getMessageCount(cid);
          if (!alive) return;
          if (Number(count) > 0) {
            try { await refreshMessagesFromDB(true); } catch { /* retried below */ }
            if (!alive) return;
            setIsLoadingInitial(false);
            setIsLoadingFromLocal(false);
            return;
          }
        } catch { /* DB still initializing — keep polling */ }
      }
      if (Date.now() - startedAt >= DEADLINE_MS) {
        // Hard stop: whatever is wedged (DB lock, init race, empty chat with a
        // dead socket), stop showing a spinner. The screen falls through to
        // the honest state (messages if a later refresh lands, else empty/
        // retry UI) and every later write still repaints via the normal path.
        setIsLoadingInitial(false);
        setIsLoadingFromLocal(false);
        return;
      }
      timer = setTimeout(tick, 700);
    };

    // First check immediately — don't make an already-ready DB wait 800ms.
    tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [isLoadingInitial, refreshMessagesFromDB]);

  // ── LOADER INVARIANT ──────────────────────────────────────────────────────
  // The initial loader may exist only while there is truly nothing loaded.
  // Any path that lands rows in allMessages ends it — unconditionally. This is
  // the last line of defense against every "loader stays up though the data
  // arrived" race, past and future.
  useEffect(() => {
    if (allMessages.length > 0 && (isLoadingInitial || isLoadingFromLocal)) {
      setIsLoadingInitial(false);
      setIsLoadingFromLocal(false);
    }
  }, [allMessages.length, isLoadingInitial, isLoadingFromLocal]);

  // ── EMPTY-SCREEN RECOVERY ─────────────────────────────────────────────────
  // The deadline above can drop the loader while the screen still has ZERO
  // rows (first-sync write lock outliving the deadline, or history landing in
  // SQLite moments later with no repaint event). Without this, the user sat on
  // "No messages yet" and had to back-and-reopen — the exact reported bug.
  // While the list is empty (loader already down), keep a slow poll going for
  // up to a minute; the moment rows exist in SQLite, paint them.
  const hasNoMessages = allMessages.length === 0;
  useEffect(() => {
    if (isLoadingInitial || !hasNoMessages) return undefined;
    let alive = true;
    let timer = null;
    let tries = 0;
    const MAX_TRIES = 30; // 30 × 2s = 60s of quiet recovery
    const tick = async () => {
      if (!alive || tries++ >= MAX_TRIES) return;
      const cid = chatIdRef.current;
      if (cid) {
        try {
          const count = await ChatDatabase.getMessageCount(cid);
          if (!alive) return;
          if (Number(count) > 0) {
            try { await refreshMessagesFromDB(true); } catch { /* next tick retries */ }
            return; // refresh fills allMessages → this effect re-arms only if still empty
          }
        } catch { /* DB busy — try again */ }
      }
      timer = setTimeout(tick, 2000);
    };
    timer = setTimeout(tick, 2000);
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [isLoadingInitial, hasNoMessages, refreshMessagesFromDB]);

  // A call ended → the calling layer wrote an in-thread "call" entry to SQLite.
  // Refresh if it belongs to the chat currently open.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener('call:thread:update', (payload) => {
      const cid = payload?.chatId;
      if (cid && chatIdRef.current && String(cid) === String(chatIdRef.current)) {
        refreshMessagesFromDB(true);
      }
    });
    return () => sub.remove();
  }, [refreshMessagesFromDB]);

  // Safety-net bridge: RealtimeChatContext persists EVERY incoming message to
  // SQLite (it powers the chat list, and is not gated on the active chat). The
  // open chat screen has its own message:new listener, but that can drop a
  // message via the active-chatId filter or a handler race — leaving it visible
  // in the chat LIST but missing from the open SCREEN. When the context signals a
  // message landed in this chat's thread, re-read from the DB so the open screen
  // always reflects what was actually persisted. Debounced refresh coalesces
  // bursts and dedupes, so a message the screen already rendered is a no-op.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener('chat:thread:update', (payload) => {
      const cid = payload?.chatId;
      if (cid && chatIdRef.current && String(cid) === String(chatIdRef.current)) {
        refreshMessagesFromDB();
      }
    });
    return () => sub.remove();
  }, [refreshMessagesFromDB]);

  // Step 37/38: a live share moved or stopped (services/liveLocationShare).
  // SQLite is already patched; patch the rendered rows too so the bubble moves
  // without a full DB re-read every few seconds.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(LOCATION_PATCHED_EVENT, (evt) => {
      const ids = new Set((evt?.ids || []).map(String));
      (evt?.rows || []).forEach((r) => r?.id && ids.add(String(r.id)));
      const patch = evt?.patch;
      if (!ids.size || !patch) return;
      setAllMessages((prev) => {
        let hit = false;
        const next = prev.map((m) => {
          if (!m || (m.type || m.mediaType) !== 'location') return m;
          const own = [m.id, m.tempId, m.serverMessageId, m.messageId, m._id, m.clientMessageId, m.payload?.tempId];
          if (!own.some((i) => i && ids.has(String(i)))) return m;
          const base = rawLocationOf(m) || {};
          const location = mergeLocationField(base, { ...base, ...patch });
          hit = true;
          return { ...m, location, payload: m.payload ? { ...m.payload, location } : m.payload };
        });
        return hit ? next : prev;
      });
    });
    return () => sub.remove();
  }, []);

  // Step 38: opening a chat whose live share still looks live → one
  // message:search catch-up (moves/stops missed while closed). No-op otherwise.
  useEffect(() => {
    if (!chatId) return undefined;
    const t = setTimeout(() => { catchUpLiveLocations(chatId).catch(() => {}); }, 1200);
    return () => clearTimeout(t);
  }, [chatId]);

  // Server pending-schedule list reconciled SQLite (utils/scheduledListSync):
  // rows restored after a reinstall, or cancelled on another device. Restored
  // rows reach scheduledMessages through refreshMessagesFromDB; cancelled ones
  // must also leave the in-memory pending list (the refresh only ADDS there).
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(SCHEDULED_SYNC_EVENT, (payload) => {
      const cid = payload?.chatId;
      if (!cid || !chatIdRef.current || String(cid) !== String(chatIdRef.current)) return;
      const cancelledIds = (payload?.cancelled || []).map(String);
      cancelledIds.forEach((id) => cancelledMsgIdsRef.current.add(id));
      // Failed schedules leave the pending list too, but stay in the thread.
      const gone = new Set([...cancelledIds, ...(payload?.failed || []).map(String)]);
      if (gone.size) {
        setScheduledMessages((prev) => {
          const next = prev.filter((m) => ![m.id, m.serverMessageId, m.tempId].some((i) => i && gone.has(String(i))));
          return next.length !== prev.length ? next : prev;
        });
      }
      refreshMessagesFromDB();
    });
    return () => sub.remove();
  }, [refreshMessagesFromDB]);

  /**
   * Legacy-compatible wrapper — writes to SQLite then refreshes UI.
   * Used by code paths that still pass message arrays (e.g., reactions, status updates).
   * Skips stale temp-ID messages whose server-confirmed version already exists in SQLite.
   */
  const saveMessagesToLocal = useCallback(async (msgs) => {
    try {
      if (!chatIdRef.current || !msgs) return;
      // Filter out stale temp messages: if a message only has a temp ID but SQLite
      // already has a server-acknowledged version (via acknowledgeMessage), skip it.
      // This prevents the race where state has a stale temp version while SQLite has
      // the server version, and writing the temp version back creates a duplicate.
      const toWrite = [];
      for (const msg of msgs) {
        const msgId = msg.id || msg.tempId;
        if (msgId && String(msgId).startsWith('temp_') && !msg.serverMessageId) {
          // Check if this temp message was already acknowledged in SQLite
          const acknowledged = await ChatDatabase.messageExists(msgId);
          if (acknowledged) {
            // The temp ID exists in SQLite — check if it was already converted to a server row
            const existing = await ChatDatabase.getMessage(msgId);
            if (existing && existing.serverMessageId && existing.id !== msgId) {
              // Already acknowledged — skip this stale temp version
              continue;
            }
          }
        }
        toWrite.push({
          ...msg,
          chatId: msg.chatId || chatIdRef.current,
          senderType: computeSenderType(msg.senderId, currentUserIdRef.current) || msg.senderType || null,
        });
      }
      if (toWrite.length > 0) {
        await ChatDatabase.upsertMessages(toWrite);
      }
      refreshMessagesFromDB();
    } catch (err) {
      console.warn('[ChatDB] saveMessagesToLocal error:', err);
    }
  }, [refreshMessagesFromDB]);

  const applyDeleteToLocalStorage = useCallback(async (messageId, isDeletedForEveryone, options = {}) => {
    try {
      if (!chatIdRef.current || !messageId) return;
      const localKey = getChatMessagesKey(chatIdRef.current);
      if (!localKey) return;
      const savedMessages = await AsyncStorage.getItem(localKey);
      if (!savedMessages) return;

      const parsed = JSON.parse(savedMessages);
      if (!Array.isArray(parsed) || parsed.length === 0) return;

      const deletedBy = normalizeId(options?.deletedBy) || null;
      const isDeletedBySelf = deletedBy ? sameId(deletedBy, currentUserIdRef.current) : false;

      const updated = isDeletedForEveryone
        ? parsed.map((msg) => {
            const isMatch = sameId(msg?.id, messageId) || sameId(msg?.serverMessageId, messageId) || sameId(msg?.tempId, messageId);
            if (!isMatch) return msg;
            return {
              ...msg,
              type: 'system',
              text: 'This message was deleted',
              isDeleted: true,
              deletedFor: 'everyone',
              deletedBy,
              placeholderText: buildDeletePlaceholderText(isDeletedBySelf),
              mediaUrl: null,
              previewUrl: null,
              localUri: null,
            };
          })
        : parsed.filter((msg) => !(
            sameId(msg?.id, messageId) ||
            sameId(msg?.serverMessageId, messageId) ||
            sameId(msg?.tempId, messageId)
          ));

      const deduped = deduplicateMessages(updated).slice(0, MAX_LOCAL_SAVE);
      await AsyncStorage.setItem(localKey, JSON.stringify(deduped));
    } catch (err) {
      console.error('Failed to apply delete in local storage:', err);
    }
  }, [deduplicateMessages]);

  const applyDeleteEveryoneToChatStorage = useCallback(async (chatIdParam, messageId, options = {}) => {
    try {
      const normalizedChatId = normalizeId(chatIdParam);
      const normalizedMessageId = normalizeId(messageId);
      if (!normalizedChatId || !normalizedMessageId) {
        return { ok: false, updated: false, reason: 'missing-required-fields' };
      }

      const localKey = getChatMessagesKey(normalizedChatId);
      if (!localKey) {
        return { ok: false, updated: false, reason: 'invalid-local-key' };
      }
      const savedMessages = await AsyncStorage.getItem(localKey);
      if (!savedMessages) {
        return { ok: true, updated: false, reason: 'chat-not-found', localKey };
      }

      let parsed = [];
      try {
        parsed = JSON.parse(savedMessages);
      } catch {
        return { ok: false, updated: false, reason: 'invalid-json', localKey };
      }

      if (!Array.isArray(parsed) || parsed.length === 0) {
        return { ok: true, updated: false, reason: 'no-messages', localKey };
      }

      console.log('🧪 [B:LOCAL:BEFORE]', {
        chatId: normalizedChatId,
        messageId: normalizedMessageId,
        count: parsed.length,
        matched: parsed.some((m) =>
          String(m?.id) === String(normalizedMessageId) ||
          String(m?.serverMessageId) === String(normalizedMessageId) ||
          String(m?.tempId) === String(normalizedMessageId)
        ),
      });

      const deletedBy = normalizeId(options?.deletedBy) || null;
      const isDeletedBySelf = deletedBy ? sameId(deletedBy, currentUserIdRef.current) : false;

      let didUpdate = false;
      const updated = parsed.map((msg) => {
        const isMatch =
          sameId(msg?.id, normalizedMessageId) ||
          sameId(msg?.serverMessageId, normalizedMessageId) ||
          sameId(msg?.tempId, normalizedMessageId);

        if (!isMatch) return msg;
        didUpdate = true;

        return {
          ...msg,
          type: 'system',
          text: 'This message was deleted',
          isDeleted: true,
          deletedFor: 'everyone',
          deletedBy,
          placeholderText: buildDeletePlaceholderText(isDeletedBySelf),
          mediaUrl: null,
          previewUrl: null,
          localUri: null,
        };
      });

      if (!didUpdate) {
        return { ok: true, updated: false, reason: 'message-not-found', localKey };
      }

      const deduped = deduplicateMessages(updated).slice(0, MAX_LOCAL_SAVE);
      await AsyncStorage.setItem(localKey, JSON.stringify(deduped));

      console.log('🧪 [B:LOCAL:AFTER]', {
        chatId: normalizedChatId,
        messageId: normalizedMessageId,
        updated: didUpdate,
        count: deduped.length,
      });

      return { ok: true, updated: true, localKey, messages: deduped };
    } catch (error) {
      console.error('applyDeleteEveryoneToChatStorage error', error);
      return { ok: false, updated: false, reason: 'storage-error', error };
    }
  }, [deduplicateMessages]);

  const updateChatListLastMessagePreview = useCallback((messagesArray) => {
    if (!chatIdRef.current) return;
    const sameChatMessages = (messagesArray || [])
      .filter((msg) => {
        if (msg?.chatId && msg.chatId === chatIdRef.current) return true;
        const peerId = normalizeId(chatData?.peerUser?._id);
        const myId = normalizeId(currentUserIdRef.current);
        if (!peerId || !myId) return false;
        return (
          (sameId(msg?.senderId, myId) && sameId(msg?.receiverId, peerId)) ||
          (sameId(msg?.senderId, peerId) && sameId(msg?.receiverId, myId))
        );
      })
      .sort((a, b) => Number(b?.timestamp || 0) - Number(a?.timestamp || 0));

    // Get the most recent message (could be deleted)
    const latestMsg = sameChatMessages[0];

    if (latestMsg) {
      const isMsgDeleted = latestMsg.isDeleted || isDeletedForUser(latestMsg.deletedFor, currentUserIdRef.current);
      const isSystem = latestMsg.type === 'system' && !isMsgDeleted;

      if (isMsgDeleted) {
        // Show WhatsApp-style deleted placeholder in chat list
        const deletedBySelf = sameId(latestMsg.deletedBy, currentUserIdRef.current) ||
          sameId(latestMsg.senderId, currentUserIdRef.current);
        const deletedText = latestMsg.placeholderText ||
          (deletedBySelf ? 'You deleted this message' : 'This message was deleted');
        updateLocalLastMessagePreview({
          chatId: chatIdRef.current,
          lastMessage: {
            text: deletedText,
            placeholderText: deletedText,
            type: 'text',
            senderId: latestMsg.senderId || null,
            // Every id the message is known by, so the chat list can tell this is the
            // SAME message its server row describes (and keep the highest tick).
            serverMessageId: latestMsg.serverMessageId || null,
            messageId: latestMsg.serverMessageId || latestMsg.messageId || null,
            tempId: latestMsg.tempId || null,
            id: latestMsg.id || null,
            status: latestMsg.status || null,
            createdAt: latestMsg.createdAt || new Date(latestMsg.timestamp || Date.now()).toISOString(),
            isDeleted: true,
            deletedFor: 'everyone',
          },
          lastMessageAt: latestMsg.createdAt || new Date(latestMsg.timestamp || Date.now()).toISOString(),
          lastMessageType: 'text',
          lastMessageSender: latestMsg.senderId || null,
        });
        return;
      }

      if (!isSystem) {
        updateLocalLastMessagePreview({
          chatId: chatIdRef.current,
          lastMessage: {
            text: latestMsg.text || '',
            type: latestMsg.type || 'text',
            senderId: latestMsg.senderId || null,
            // Every id the message is known by, so the chat list can tell this is the
            // SAME message its server row describes (and keep the highest tick).
            serverMessageId: latestMsg.serverMessageId || null,
            messageId: latestMsg.serverMessageId || latestMsg.messageId || null,
            tempId: latestMsg.tempId || null,
            id: latestMsg.id || null,
            status: latestMsg.status || null,
            createdAt: latestMsg.createdAt || new Date(latestMsg.timestamp || Date.now()).toISOString(),
            isDeleted: false,
            isEdited: Boolean(latestMsg.isEdited),
            editedAt: latestMsg.editedAt || null,
          },
          lastMessageAt: latestMsg.createdAt || new Date(latestMsg.timestamp || Date.now()).toISOString(),
          lastMessageType: latestMsg.type || 'text',
          lastMessageSender: latestMsg.senderId || null,
          lastMessageEdited: Boolean(latestMsg.isEdited),
        });
        return;
      }

      // Latest is a system message — find the next non-system message
      const nextVisible = sameChatMessages.find((msg) => msg.type !== 'system');
      if (nextVisible) {
        updateLocalLastMessagePreview({
          chatId: chatIdRef.current,
          lastMessage: {
            text: nextVisible.text || '',
            type: nextVisible.type || 'text',
            senderId: nextVisible.senderId || null,
            // Every id the message is known by, so the chat list can tell this is the
            // SAME message its server row describes (and keep the highest tick).
            serverMessageId: nextVisible.serverMessageId || null,
            messageId: nextVisible.serverMessageId || nextVisible.messageId || null,
            tempId: nextVisible.tempId || null,
            id: nextVisible.id || null,
            status: nextVisible.status || null,
            createdAt: nextVisible.createdAt || new Date(nextVisible.timestamp || Date.now()).toISOString(),
            isDeleted: false,
          },
          lastMessageAt: nextVisible.createdAt || new Date(nextVisible.timestamp || Date.now()).toISOString(),
          lastMessageType: nextVisible.type || 'text',
          lastMessageSender: nextVisible.senderId || null,
        });
        return;
      }
    }

    updateLocalLastMessagePreview({
      chatId: chatIdRef.current,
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
    });
  }, [updateLocalLastMessagePreview, chatData?.peerUser?._id]);

  const applyChatClearedLocally = useCallback(async (targetChatId, scope = 'me') => {
    const normalizedChatId = normalizeId(targetChatId || chatIdRef.current);
    if (!normalizedChatId) return;

    // Re-entrancy guard — a concurrent call for the same chat (REST resolution
    // + socket echo arriving in the same tick) would race two transactions
    // against the same SQLite db and surface as "database is locked".
    const inFlightKey = `${normalizedChatId}::${scope}`;
    if (clearInFlightRef.current.has(inFlightKey)) return;
    clearInFlightRef.current.add(inFlightKey);

    const isCurrentChat = sameId(normalizedChatId, chatIdRef.current);
    deferRealtimeUpdate(() => markChatRead(normalizedChatId));

    if (isCurrentChat) {
      if (localSaveTimeoutRef.current) {
        clearTimeout(localSaveTimeoutRef.current);
        localSaveTimeoutRef.current = null;
      }
      setMessages([]);
      setAllMessages([]);
      lastMessagesFingerprintRef.current = '';
      setHasMoreMessages(false);
      setCurrentPage(1);
    }

    try {
      await AsyncStorage.removeItem(deletedKeyForChat(normalizedChatId));
      // Durable cleanup (AsyncStorage tombstone + SQLite messages wipe +
      // chat_meta.cleared_at stamp + in-memory ChatCache messages) runs
      // through the shared module-level helper. That helper dedupes across
      // every code path that can request a clear (REST resolution, the
      // global socket echo handler in RealtimeChatContext, and this hook),
      // so we never race the SQLite "database is locked" error.
      await performDurableChatClear(normalizedChatId);

      if (isCurrentChat) {
        deletedTombstonesRef.current = {};
      }

      // Both scopes reset the preview to "No messages yet" — the chat row
      // stays in the list. 'everyone' just means the peer also sees this
      // reset (driven by the backend ChatSummary update and the matching
      // `chat:cleared:everyone` socket event on the peer's device).
      updateLocalLastMessagePreview({
        chatId: normalizedChatId,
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
      });
    } catch (error) {
      console.error('applyChatClearedLocally storage cleanup error', error);
    } finally {
      clearInFlightRef.current.delete(inFlightKey);
    }
  }, [deletedKeyForChat, markChatRead, updateLocalLastMessagePreview, deferRealtimeUpdate, removeChat]);

  const clearChatForMe = useCallback(async () => {
    const targetChatId = normalizeId(chatIdRef.current);
    const userId = normalizeId(currentUserIdRef.current);
    if (!targetChatId || !userId) {
      throw new Error('Missing chat or user id');
    }

    try {
      const response = await apiCall('POST', 'user/chat/clear/me', {
        chatId: targetChatId,
        userId,
      });

      const hasFailure = response && (
        response.success === false ||
        response.status === false ||
        response.ok === false ||
        response.error
      );
      if (hasFailure) {
        throw new Error(response?.message || 'clear/me failed');
      }
      const clearType = String(response?.clearType || response?.data?.clearType || '').toLowerCase();
      if (clearType && clearType !== 'me') {
        throw new Error(`Unexpected clearType: ${clearType}`);
      }

      await removeMessagesByChatId(targetChatId);
      await applyChatClearedLocally(targetChatId, 'me');
      return { success: true };
    } catch (error) {
      console.error('clearChatForMe API error', error);
      throw error;
    }
  }, [applyChatClearedLocally]);

  const clearChatForEveryone = useCallback(async () => {
    const targetChatId = normalizeId(chatIdRef.current);
    const userId = normalizeId(currentUserIdRef.current);
    if (!targetChatId || !userId) {
      throw new Error('Missing chat or user id');
    }

    try {
      const response = await apiCall('POST', 'user/chat/clear/everyone', {
        chatId: targetChatId,
        userId,
      });

      const hasFailure = response && (
        response.success === false ||
        response.status === false ||
        response.ok === false ||
        response.error
      );
      if (hasFailure) {
        throw new Error(response?.message || 'clear/everyone failed');
      }
      const clearType = String(response?.clearType || response?.data?.clearType || '').toLowerCase();
      if (clearType && clearType !== 'everyone') {
        throw new Error(`Unexpected clearType: ${clearType}`);
      }

      await removeMessagesByChatId(targetChatId);
      await applyChatClearedLocally(targetChatId, 'everyone');
      return { success: true };
    } catch (error) {
      console.error('clearChatForEveryone API error', error);
      throw error;
    }
  }, [applyChatClearedLocally]);

  /* ========== API fetch handler ========= */
  const fetchMessagesFromAPI = async (chatIdParam) => {
    try {
      dispatch(chatMessage({ chatId: chatIdParam, search: '', page: 1, limit: 50 }));
    } catch (err) {
      console.error("fetchMessagesFromAPI error", err);
    }
  };

  // Returns true when a sync/fetch request was actually emitted, false when it
  // bailed (socket down). Callers use this to avoid arming throttles/cursors on
  // a request that never left the device.
  const syncBurstRef = useRef(null); // last non-forced socket sync, to coalesce open-time bursts
  const fetchAndSyncMessagesViaSocket = useCallback((chatIdParam, options = {}) => {
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected() || !chatIdParam) {
      return false;
    }

    const { before = null, limit = SOCKET_FETCH_LIMIT } = options;
    const force = options?.force === true;
    const syncOnly = options?.syncOnly === true;

    // Coalesce the burst: opening a chat reaches this from mount, focus and the
    // reconnect/foreground paths within the same second, and each one emitted a
    // full sync (verified: group:message:sync ×3 on one group open). The server
    // answer is the same, so collapse identical non-forced, non-paged requests
    // for one chat inside a short window. `force` and older-page loads
    // (`before`) always go through.
    if (!force && !before) {
      const nowMs = Date.now();
      const last = syncBurstRef.current;
      if (last && last.chatId === String(chatIdParam) && last.syncOnly === syncOnly && nowMs - last.at < 1500) {
        return true;
      }
      syncBurstRef.current = { chatId: String(chatIdParam), syncOnly, at: nowMs };
    }

    const isGrpSync = chatData?.chatType === 'group' || chatData?.isGroup;

    cslog('📡 message sync via SOCKET', {
      chatId: chatIdParam,
      mode: force ? 'force-full' : syncOnly ? 'delta-syncOnly' : 'full-fetch',
      isGroup: isGrpSync,
      transport: 'socket.io (server) — refreshes/fills SQLite, then UI re-reads SQLite',
    });

    if (force) {
      forceReloadPendingRef.current = true;
      isHardReloadingRef.current = true;
      lastMessageSyncAtRef.current = 0;

      // Force reload — single full fetch
      if (isGrpSync) {
        socket.emit('group:message:sync', {
          groupId: chatData?.groupId || chatData?.group?._id || chatIdParam,
          lastMessageId: null,
          limit,
        });
      } else {
        socket.emit('message:fetch', {
          chatId: chatIdParam,
          page: 1,
          limit,
          before,
          force: true,
        });
      }
      return true;
    }

    if (syncOnly) {
      // Delta sync only — fetch messages NEWER than what SQLite already has.
      const currentMessages = allMessagesRef.current || [];
      const latestMessage = currentMessages.reduce((candidate, msg) => {
        const ts = Number(msg?.timestamp || new Date(msg?.createdAt || 0).getTime() || 0);
        if (!candidate) return { msg, ts };
        return ts > candidate.ts ? { msg, ts } : candidate;
      }, null);

      const lastMessageId = String(
        latestMessage?.msg?.serverMessageId ||
        latestMessage?.msg?.id ||
        latestMessage?.msg?.tempId ||
        ''
      ) || null;

      if (isGrpSync) {
        // Group sync is a correct forward delta server-side (createdAt > cursor);
        // it still keys on lastMessageId.
        socket.emit('group:message:sync', {
          groupId: chatData?.groupId || chatData?.group?._id || chatIdParam,
          lastMessageId,
          limit: Number(limit) > 0 ? Number(limit) : 50,
        });
      } else {
        // 1-1 delta is keyed on the per-chat seq cursor so opening a chat only
        // pulls messages with seq > MAX(seq) — never re-downloads stored rows.
        // Fall back to the in-memory max seq, then to lastMessageId for safety.
        (async () => {
          let sinceSeq = 0;
          try {
            sinceSeq = await ChatDatabase.getLatestSeq(chatIdParam);
          } catch {
            sinceSeq = 0;
          }
          if (!sinceSeq) {
            const memMax = currentMessages.reduce((mx, m) => {
              const s = Number(m?.seq || 0);
              return s > mx ? s : mx;
            }, 0);
            sinceSeq = memMax;
          }
          // Mutation-delta cursor: pull edits/deletes applied to already-stored
          // messages since we last synced. With no stored cursor, seed from the
          // OLDEST stored message time (minus a skew margin): a held message can't
          // be mutated before it existed. Seeding from the NEWEST row (the old
          // behaviour) skipped any edit/delete that predates the newest message.
          let mutatedSince = await getMutationCursor(chatIdParam);
          if (!mutatedSince) {
            let oldestTs = await ChatDatabase.getOldestMessageTimestamp(chatIdParam);
            if (!oldestTs) {
              oldestTs = currentMessages.reduce((mn, m) => {
                const t = Number(m?.timestamp || new Date(m?.createdAt || 0).getTime() || 0);
                return t > 0 && (mn === 0 || t < mn) ? t : mn;
              }, 0);
            }
            mutatedSince = deriveMutationSeed({ oldestLocalTs: oldestTs });
          }
          const liveSocket = socketRef.current || getSocket();
          if (!liveSocket || !isSocketConnected()) return;
          // Pre-auth window: an emit before the server binds socket.userId is
          // rejected NOT_AUTHENTICATED and silently lost — wait briefly for
          // the auth bind so an on-open sync right after reconnect isn't eaten.
          if (!isSocketAuthed()) {
            const start = Date.now();
            while (Date.now() - start < 8000 && isSocketConnected() && !isSocketAuthed()) {
              await new Promise((r) => setTimeout(r, 250));
            }
            if (!isSocketAuthed()) return;
          }
          onOpenSyncReqRef.current = { chatId: chatIdParam, sinceSeq, rounds: 0 };
          liveSocket.emit('message:sync', {
            chatId: chatIdParam,
            sinceSeq,
            lastMessageId, // legacy fallback (server resolves it to its own seq)
            ...(mutatedSince > 0 ? { mutatedSince } : {}),
            limit: Number(limit) > 0 ? Number(limit) : 50,
          });
        })();
      }
      return true;
    }

    // Full fetch (no local messages) — single request only
    if (isGrpSync) {
      socket.emit('group:message:sync', {
        groupId: chatData?.groupId || chatData?.group?._id || chatIdParam,
        lastMessageId: null,
        limit,
      });
    } else {
      socket.emit('message:fetch', {
        chatId: chatIdParam,
        page: 1,
        limit,
        before,
      });
    }
    return true;
  }, [chatData, getMutationCursor]);

  // Phase 10 Step 1 — an admin restored the chat that is open. The local clear
  // was already undone (RealtimeChatContext → performChatRestoreLocal), so drop
  // what is on screen and rebuild the history from page 1 (same as a
  // pull-to-refresh). If the socket is down, the connect handler owes the
  // full fetch.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(CHAT_RESTORED_EVENT, (evt) => {
      const ids = Array.isArray(evt?.chatIds) ? evt.chatIds : [];
      const cid = chatIdRef.current;
      if (!cid || !ids.some((id) => sameId(id, cid))) return;
      if (localSaveTimeoutRef.current) {
        clearTimeout(localSaveTimeoutRef.current);
        localSaveTimeoutRef.current = null;
      }
      deletedTombstonesRef.current = {};
      lastMessagesFingerprintRef.current = '';
      loadMoreInFlightRef.current = false;
      fetchOlderCursorRef.current = null;
      setMessages([]);
      setAllMessages([]);
      setCurrentPage(1);
      setHasMoreMessages(true);
      const emitted = fetchAndSyncMessagesViaSocket(cid, { limit: SOCKET_FETCH_LIMIT, force: true });
      if (!emitted) pendingInitialFetchRef.current = true;
    });
    return () => sub.remove();
  }, [fetchAndSyncMessagesViaSocket]);

  useEffect(() => {
    const docs = chatMessagesData?.data?.docs || chatMessagesData?.docs || null;
    const hasNext = chatMessagesData?.data?.hasNextPage || chatMessagesData?.hasNextPage || false;
    if (isHardReloadingRef.current) return;
    if (Array.isArray(docs) && currentUserId && chatId && !hasLoadedFromAPI && currentPage === 1 && !isLoadingMore && docs.length > 0) {
      processAPIResponse(docs);
      setHasLoadedFromAPI(true);
      setHasMoreMessages(!!hasNext);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessagesData, currentUserId, chatId, hasLoadedFromAPI, currentPage, isLoadingMore]);

  const processAPIResponse = useCallback(async (apiMessages) => {
    // Build set of pending scheduled IDs to protect from server overwrite
    const pendingSchedIds = new Set();
    for (const sm of (scheduledMessagesRef.current || [])) {
      if (sm.status === 'scheduled' || sm.status === 'processing') {
        if (sm.id) pendingSchedIds.add(String(sm.id));
        if (sm.tempId) pendingSchedIds.add(String(sm.tempId));
        if (sm.serverMessageId) pendingSchedIds.add(String(sm.serverMessageId));
      }
    }

    // SQLite-first: normalize, batch write, refresh — skip pending scheduled messages
    const normalized = apiMessages
      .filter(raw => {
        if (raw?.status === 'scheduled') return false;
        if (raw?.status === 'processing') return false;
        if (raw?.status === 'cancelled') return false;
        // Block isScheduled messages on receiver side only if scheduleTime is still in the future
        const isSelf = raw?.senderId && sameId(raw.senderId, currentUserIdRef.current);
        if (!isSelf && raw?.isScheduled) {
          const schedTime = raw?.scheduleTime || raw?.schedule_time;
          const st = schedTime ? new Date(schedTime).getTime() : 0;
          if (Number.isFinite(st) && st > Date.now() + 5000) return false;
          // scheduleTime passed — strip schedule flags, allow through
          raw.isScheduled = false;
          raw.scheduleTime = null;
          raw.scheduleTimeLabel = null;
        }
        const rawId = raw?.messageId || raw?._id || raw?.id || raw?.serverMessageId;
        return !(rawId && pendingSchedIds.has(String(rawId)));
      })
      .map(raw => {
        const msg = normalizeIncomingMessage(raw);
        msg.chatId = msg.chatId || chatIdRef.current;
        if (msg.senderId) msg.senderType = computeSenderType(msg.senderId, currentUserIdRef.current) || msg.senderType || null;
        return msg;
      });
    await ChatDatabase.upsertMessages(normalized);
    refreshMessagesFromDB();
  }, [normalizeIncomingMessage, refreshMessagesFromDB]);

  const syncMessagesToAPI = async () => {
    try {
      if (!chatIdRef.current) return;
      const localKey = getChatMessagesKey(chatIdRef.current);
      if (!localKey) return;
      const savedMessages = await AsyncStorage.getItem(localKey);
      if (!savedMessages) return;
      const parsedMessages = JSON.parse(savedMessages);
      const unsyncedMessages = parsedMessages.filter(msg => msg.senderId === currentUserIdRef.current && !msg.synced && msg.status !== "sending" && msg.status !== "failed");
      if (unsyncedMessages.length > 0) {
        for (const msg of unsyncedMessages) {
          if (msg.payload) msg.synced = true;
        }
        const updatedMessages = parsedMessages.map(msg => unsyncedMessages.find(um => um.id === msg.id) ? { ...msg, synced: true } : msg);
        await AsyncStorage.setItem(localKey, JSON.stringify(updatedMessages));
      }
    } catch (err) {
      console.error("syncMessagesToAPI error", err);
    }
  };

  /* ========== Presence & typing helpers ========== */
  const applyPresenceState = useCallback((rawPayload) => {
    const normalized = normalizePresencePayload(rawPayload);
    if (!normalized) return;

    const incomingVersion = Number(rawPayload?.version || rawPayload?.data?.version || 0);
    if (incomingVersion && incomingVersion < presenceUpdateVersionRef.current) {
      return;
    }
    if (incomingVersion > presenceUpdateVersionRef.current) {
      presenceUpdateVersionRef.current = incomingVersion;
    }

    setPresenceDetails(normalized);
    setUserStatus(normalized.status || PRESENCE_STATUS.OFFLINE);
    setLastSeen(normalized.lastSeen || null);
    setCustomStatus(normalized.customStatus || "");
  }, []);

  const emitPresenceActivity = useCallback(({ reason = "interaction", metadata = {} } = {}) => {
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected() || !currentUserIdRef.current) return;

    socket.emit("presence:activity", {
      userId: currentUserIdRef.current,
      chatId: chatIdRef.current,
      reason,
      appState: appState.current,
      networkType,
      timestamp: Date.now(),
      metadata,
    });
  }, [networkType]);

  const updatePresenceStatus = useCallback((status, options = {}) => {
    const socket = socketRef.current || getSocket();
    const normalizedStatus = normalizeStatus(status);

    if (!socket || !isSocketConnected() || !currentUserIdRef.current) {
      return;
    }

    const payload = {
      userId: currentUserIdRef.current,
      status: normalizedStatus,
      chatId: chatIdRef.current,
      source: options.source || "system",
      reason: options.reason || "state-update",
      networkType,
      timestamp: Date.now(),
    };

    socket.emit("user:status", payload);
    socket.emit("presence:update:self", payload);
  }, [networkType]);

  const startHeartbeat = useCallback(() => {
    if (heartbeatIntervalRef.current) return;
    heartbeatIntervalRef.current = setInterval(() => {
      const socket = socketRef.current || getSocket();
      if (!socket || !isSocketConnected() || !currentUserIdRef.current) return;
      socket.emit("presence:heartbeat", {
        userId: currentUserIdRef.current,
        chatId: chatIdRef.current,
        appState: appState.current,
        networkType,
        timestamp: Date.now(),
      });
    }, PRESENCE_HEARTBEAT_INTERVAL);
  }, [networkType]);

  const stopHeartbeat = useCallback(() => {
    if (heartbeatIntervalRef.current) {
      clearInterval(heartbeatIntervalRef.current);
      heartbeatIntervalRef.current = null;
    }
  }, []);

  const resetIdleTimer = useCallback(() => {
    lastInteractionAtRef.current = Date.now();
    if (idleTimeoutRef.current) {
      clearTimeout(idleTimeoutRef.current);
    }

    idleTimeoutRef.current = setTimeout(() => {
      if (appState.current !== "active") return;
      updatePresenceStatus(PRESENCE_STATUS.AWAY, { reason: "idle-timeout" });
    }, PRESENCE_IDLE_TIMEOUT);
  }, [updatePresenceStatus]);

  const markUserOnline = useCallback((reason = "active") => {
    updatePresenceStatus(PRESENCE_STATUS.ONLINE, { reason });
    emitPresenceActivity({ reason });
    resetIdleTimer();
  }, [emitPresenceActivity, resetIdleTimer, updatePresenceStatus]);

  const queueManualPresence = useCallback(async (payload) => {
    try {
      const existing = queuedManualPresenceRef.current || [];
      const updated = [...existing, payload];
      queuedManualPresenceRef.current = updated;
      await AsyncStorage.setItem(
        `${MANUAL_PRESENCE_QUEUE_KEY}_${currentUserIdRef.current || "anon"}`,
        JSON.stringify(updated)
      );
      setManualPresencePending(true);
    } catch (error) {
      console.error("queueManualPresence error", error);
    }
  }, []);

  const flushQueuedManualPresence = useCallback(async () => {
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected()) return;
    if (!queuedManualPresenceRef.current.length) {
      setManualPresencePending(false);
      return;
    }

    const queue = [...queuedManualPresenceRef.current];
    const failed = [];

    for (const queued of queue) {
      await new Promise((resolve) => {
        socket.emit("presence:manual", queued, (response) => {
          if (!(response?.status === true || response?.success === true || response?.data)) {
            failed.push(queued);
          } else {
            applyPresenceState(response);
          }
          resolve();
        });
      });
    }

    queuedManualPresenceRef.current = failed;
    setManualPresencePending(failed.length > 0);

    try {
      await AsyncStorage.setItem(
        `${MANUAL_PRESENCE_QUEUE_KEY}_${currentUserIdRef.current || "anon"}`,
        JSON.stringify(failed)
      );
    } catch (error) {
      console.error("flushQueuedManualPresence error", error);
    }
  }, [applyPresenceState]);

  const loadQueuedManualPresence = useCallback(async () => {
    try {
      const saved = await AsyncStorage.getItem(
        `${MANUAL_PRESENCE_QUEUE_KEY}_${currentUserIdRef.current || "anon"}`
      );
      const parsed = saved ? JSON.parse(saved) : [];
      queuedManualPresenceRef.current = Array.isArray(parsed) ? parsed : [];
      setManualPresencePending(queuedManualPresenceRef.current.length > 0);
    } catch (error) {
      console.error("loadQueuedManualPresence error", error);
    }
  }, []);

  // Thin wrappers over services/mediaDownloadReport (same names/shape as the
  // old in-hook queue so call sites and the hook's return value are unchanged).
  const flushQueuedMediaStatusUpdates = useCallback(() => flushMediaDownloadReports(), []);

  const queueMediaStatusUpdate = useCallback(async ({ messageId, chatId: targetChatId, deviceId, isMediaDownloaded = true }) => {
    await reportMediaDownloaded({
      messageId,
      chatId: targetChatId || chatIdRef.current,
      deviceId,
      isMediaDownloaded,
    });
  }, []);

  // A received file that is ALREADY on this phone (a forward, a download whose
  // report was lost, an album tile fetched by another path) on a server row
  // marked `downloadGate` — the sender's tick waits for a report that would
  // otherwise never come (APP_HANDOFF_MEDIA_DOWNLOAD_TICKS §2). Report once;
  // reportMediaDownloaded dedupes across restarts, `gateChecked` keeps this
  // effect from re-reading the album records on every render.
  const gateChecked = useRef(new Set());
  useEffect(() => {
    const me = currentUserIdRef.current;
    if (!me || !Array.isArray(allMessages) || allMessages.length === 0) return;
    const candidates = allMessages.slice(0, 80).filter((m) => m?.downloadGate === true
      && !sameId(m?.senderId, me)
      && !m?.isDeleted
      && !(m?.isViewOnce || m?.payload?.isViewOnce)
      && isMediaMessageType(String(m?.type || m?.messageType || '').toLowerCase()));
    candidates.forEach((m) => {
      const messageId = normalizeId(m?.serverMessageId || m?.id);
      const chatId = normalizeId(m?.chatId || m?.groupId || chatIdRef.current);
      if (!messageId || !chatId) return;
      const items = Array.isArray(m?.mediaItems) && m.mediaItems.length
        ? m.mediaItems
        : (Array.isArray(m?.payload?.mediaItems) ? m.payload.mediaItems : null);
      if (items && items.length) {
        items.forEach((it) => {
          const raw = it?.mediaId;
          const fid = normalizeId(raw && typeof raw === 'object' ? (raw.$oid || raw._id || raw.id) : raw);
          if (!fid) return;
          const k = `${chatId}:${messageId}:${fid}`;
          if (gateChecked.current.has(k)) return;
          gateChecked.current.add(k);
          if (isMediaDownloadReported(chatId, messageId, fid)) return;
          localStorageService.getMediaFile(fid).then((rec) => {
            if (rec?.localPath) reportMediaDownloaded({ messageId, chatId, mediaId: fid }).catch(() => {});
          }).catch(() => {});
        });
        return;
      }
      const k = `${chatId}:${messageId}`;
      if (gateChecked.current.has(k)) return;
      const mid = normalizeId(m?.mediaId);
      const local = Boolean(m?.isMediaDownloaded || m?.payload?.isMediaDownloaded
        || (mid && downloadedMedia?.[mid]));
      if (!local) return; // re-checked when the row/download state changes
      gateChecked.current.add(k);
      if (isMediaDownloadReported(chatId, messageId)) return;
      reportMediaDownloaded({ messageId, chatId }).catch(() => {});
    });
  }, [allMessages, downloadedMedia]); // eslint-disable-line react-hooks/exhaustive-deps

  const retryMediaStatusUpdate = useCallback(async ({ messageId, chatId: targetChatId }) => {
    const deviceId = await getOrCreateDeviceId();
    await retryMediaDownloadReport({ messageId, chatId: targetChatId || chatIdRef.current, deviceId });
  }, [getOrCreateDeviceId]);

  const retryAllFailedMediaStatusUpdates = useCallback(() => retryAllMediaDownloadReports(), []);

  // While this chat is open, drop queued reports for messages it shows as
  // deleted/system (what the old in-hook flush did with allMessages).
  useEffect(() => registerMediaDownloadReportDropCheck((item) => {
    if (!sameId(item?.chatId, chatIdRef.current)) return false;
    return (allMessagesRef.current || []).some((msg) => {
      const msgId = normalizeId(msg?.serverMessageId || msg?.id || msg?.tempId || msg?.mediaId);
      if (!sameId(msgId, item?.messageId)) return false;
      return msg?.isDeleted || isDeletedForUser(msg?.deletedFor, currentUserIdRef.current) || msg?.type === 'system';
    });
  }), []);

  const requestUserPresence = useCallback(() => {
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected() || !chatData.peerUser?._id) {
      setUserStatus(PRESENCE_STATUS.OFFLINE);
      return;
    }

    socket.emit("presence:get", { userId: chatData.peerUser._id }, (response) => {
      if (response?.status === false) {
        setUserStatus(PRESENCE_STATUS.OFFLINE);
        return;
      }
      applyPresenceState(response?.data ? response.data : response);
    });
  }, [chatData.peerUser?._id, applyPresenceState]);

  const setManualPresence = useCallback(async ({ status, customStatus: custom = "", expiresAt = null, metadata = {} }) => {
    const normalizedStatus = normalizeStatus(status);
    const payload = {
      status: normalizedStatus,
      customStatus: custom,
      expiresAt,
      metadata,
      manualOverride: true,
      deviceId: await AsyncStorage.getItem("deviceId"),
      userId: currentUserIdRef.current,
      chatId: chatIdRef.current,
    };

    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected()) {
      await queueManualPresence(payload);
      return { queued: true };
    }

    return new Promise((resolve) => {
      socket.emit("presence:manual", payload, async (response) => {
        if (response?.status === true || response?.success === true || response?.data) {
          resolve({ queued: false, success: true, response });
          return;
        }
        await queueManualPresence(payload);
        resolve({ queued: true, success: false, response });
      });
    });
  }, [queueManualPresence]);

  const clearManualPresence = useCallback(async () => {
    return setManualPresence({
      status: PRESENCE_STATUS.ONLINE,
      customStatus: "",
      expiresAt: null,
      metadata: { clearManual: true },
    });
  }, [setManualPresence]);

  // FIXED: Send typing status with proper error handling
  const sendTypingStatus = useCallback((isTypingNow) => {
    const socket = socketRef.current || getSocket();
    
    if (!socket || !isSocketConnected()) {
      console.warn("⚠️ Cannot send typing status - socket not connected");
      return;
    }
    
    const isGroupChat = chatData.chatType === 'group' || chatData.isGroup;
    if (!chatIdRef.current || !currentUserIdRef.current || (!isGroupChat && !chatData.peerUser?._id)) {
      console.warn("⚠️ Cannot send typing status - missing data", {
        chatId: chatIdRef.current,
        userId: currentUserIdRef.current,
        peerId: chatData.peerUser?._id
      });
      return;
    }

    const payload = {
      chatId: chatIdRef.current,
      chatType: chatData.chatType || 'private',
      senderId: currentUserIdRef.current,
      receiverId: chatData.peerUser?._id || null,
      isTyping: isTypingNow,
      ...(isGroupChat && { groupId: chatData.groupId || chatData.group?._id || chatIdRef.current }),
    };

    // Emit appropriate event based on typing state and chat type
    if (isGroupChat) {
      socket.emit(isTypingNow ? 'group:typing:start' : 'group:typing:stop', payload);
    } else {
      socket.emit(isTypingNow ? 'typing:start' : 'typing:stop', payload);
    }
  }, [chatData.peerUser, chatData.chatType, chatData.isGroup, chatData.groupId, chatData.group]);

  /* ========== Socket listeners setup ========== */
  const removeSocketListeners = useCallback((socket) => {
    if (!socket) return;

    socketHandlerRegistryRef.current.forEach((handlers, eventName) => {
      handlers.forEach((handler) => {
        socket.off(eventName, handler);
      });
    });

    socketHandlerRegistryRef.current.clear();
  }, []);

  // FIXED: Setup socket listeners with proper typing handlers
  const setupSocketListeners = useCallback((socket, currentChatId) => {
    removeSocketListeners(socket);

    const registerSocketHandler = (eventName, handler) => {
      if (!eventName || typeof handler !== 'function') return;
      socket.on(eventName, handler);
      const existing = socketHandlerRegistryRef.current.get(eventName) || new Set();
      existing.add(handler);
      socketHandlerRegistryRef.current.set(eventName, existing);
    };

    const onMessageSentAck = (data) => {
      // Skip scheduled message acks — handled by onScheduledSentAck below
      if (data?.isScheduled || data?.data?.isScheduled) return;
      const source = data?.data || data || {};
      const messageId = source.messageId || source._id;
      // Server now echoes both clientMessageId AND tempId; older builds may
      // only send one. Use whichever is present — both refer to the same row.
      const tempId =
        source.clientMessageId ||
        source.tempId ||
        data.tempId ||
        null;
      if (data.persistenceConfirmed === true || data.status === true || messageId) {
        if (tempId) {
          updateMessageStatus(tempId, 'sent', { messageId, ...source });
        }
        if (tempId && messageId) {
          // Swap the optimistic temp_xxx PK for the canonical server id so any
          // subsequent action that takes `messageId` (reply / read / edit /
          // delete / reaction) uses the value the server recognizes.
          ChatDatabase.acknowledgeMessage(tempId, messageId).catch(() => {});
        }
      }
    };
    registerSocketHandler('message:sent:ack', onMessageSentAck);
    // Group send: matching ack event — same reconciliation logic.
    registerSocketHandler('group:message:sent', onMessageSentAck);

    // Handle message:quote:response and message:reply:response — ACK for quoted/reply messages
    const onQuoteResponse = (data) => {
      const source = data?.data || data;
      const serverMessageId = source?.messageId || source?._id;
      // Server responses for reply/quote don't include tempId — use our pending tracker
      const tempId = source?.tempId || pendingReplyTempIdRef.current;
      if (tempId) pendingReplyTempIdRef.current = null; // consume it
      if (serverMessageId) {
        updateMessageStatus(tempId || serverMessageId, 'sent', { messageId: serverMessageId, ...source });
        if (tempId && serverMessageId && tempId !== serverMessageId) {
          ChatDatabase.acknowledgeMessage(tempId, serverMessageId).catch(() => {});
        }
        // Update chat list preview with the reply text
        updateLocalLastMessagePreview({
          chatId: chatIdRef.current,
          text: source?.text || '',
          senderId: currentUserIdRef.current,
          messageId: serverMessageId,
          createdAt: source?.createdAt || new Date().toISOString(),
        });
      }
    };
    registerSocketHandler('message:quote:response', onQuoteResponse);
    registerSocketHandler('message:reply:response', onQuoteResponse);

    // Track forwarded message IDs — when these arrive via message:new, mark as forwarded
    const onForwardedMessage = (data) => {
      const source = data?.data || data;
      // Collect all forwarded message IDs so we can tag them when they arrive
      const msgs = source?.forwardedMessages || [];
      for (const fwd of msgs) {
        const fwdId = fwd?.messageId || fwd?._id;
        if (fwdId) forwardedMsgIdsRef.current.add(String(fwdId));
      }
      // Update chat list with the forwarded message preview
      const firstFwd = msgs[0];
      if (firstFwd) {
        onLocalOutgoingMessage({
          chatId: firstFwd?.chatId || chatIdRef.current,
          senderId: currentUserIdRef.current,
          text: firstFwd?.text || source?.text || 'Forwarded message',
          messageId: firstFwd?.messageId || firstFwd?._id,
          // Carry the real type so a forwarded photo/video previews as
          // "📷 Photo" instead of empty text (lastMessageType drives the preview).
          messageType: firstFwd?.messageType || firstFwd?.type || 'text',
          createdAt: firstFwd?.createdAt || new Date().toISOString(),
          ...(chatData?.chatType === 'group' || chatData?.isGroup
            ? { groupId: chatData.groupId || chatData.group?._id || chatIdRef.current }
            : { peerUser: chatData?.peerUser ? { ...chatData.peerUser, _id: chatData.peerUser._id || chatData.peerUser.userId || null } : null }),
        });
      }
      // Trigger an immediate sync to pick up forwarded messages.
      // The previous 500ms artificial delay made forwards appear sluggish;
      // refreshMessagesFromDB already has its own internal debounce.
      refreshMessagesFromDB(true);
    };
    registerSocketHandler('message:forward:response', onForwardedMessage);
    registerSocketHandler('message:forward:multiple:response', onForwardedMessage);

    // ─── SCHEDULED MESSAGE LISTENERS ───
    // ─── SCHEDULED MESSAGE LISTENERS ───

    // Server confirms schedule was created → bind tempId to the real messageId.
    // The ack callback in scheduleMessage does the same; bindScheduledToServer
    // is idempotent. Match on the scheduleTime the server echoes back (it is the
    // exact ISO string we sent) — "the most recent temp row" mis-bound two
    // schedules sent in quick succession.
    const onScheduleResponse = (data) => {
      const source = data?.data || data;
      if (data?.status === false) return; // error — the ack callback handles it
      const serverId = source?.messageId;
      const schedTime = source?.scheduleTime;
      if (!serverId) return;
      const pending = (scheduledMessagesRef.current || []).filter((m) =>
        String(m.id || '').startsWith('temp_sched_') && !boundScheduledRef.current.has(m.tempId));
      if (!pending.length) return;
      const exact = schedTime ? pending.filter((m) => m.scheduleTime === schedTime) : [];
      // Oldest first: prev is newest-first and the server answers in order.
      const match = exact.length === 1 ? exact[0] : (exact[exact.length - 1] || pending[pending.length - 1]);
      bindScheduledToServer(match.tempId, serverId, schedTime);
    };
    registerSocketHandler('message:schedule:response', onScheduleResponse);
    registerSocketHandler('group:message:schedule:response', onScheduleResponse);

    // Server confirms cancel — promote to allMessages as cancelled, remove from scheduled
    const onScheduleCancelResponse = (data) => {
      const source = data?.data || data;
      const msgId = source?.messageId;
      if (msgId && source?.cancelled) {
        setScheduledMessages(prev => {
          const match = prev.find(m => m.id === msgId || m.serverMessageId === msgId);
          if (match) {
            const cancelledMsg = {
              ...match,
              status: 'cancelled',
              isScheduled: false,
              scheduleTimeLabel: null,
              scheduleTime: null,
            };
            setAllMessages(all => {
              const exists = all.some(m => m.id === msgId || m.serverMessageId === msgId);
              return exists ? all : [cancelledMsg, ...all];
            });
          }
          return prev.filter(m => m.id !== msgId && m.serverMessageId !== msgId);
        });
        ChatDatabase.clearScheduleData(msgId, 'cancelled').then(() => {
          refreshMessagesFromDB();
        }).catch(() => {});
      }
    };
    registerSocketHandler('message:cancel:scheduled:response', onScheduleCancelResponse);
    registerSocketHandler('group:message:cancel:scheduled:response', onScheduleCancelResponse);

    // Receiver-side: server notifies that a scheduled message was cancelled by the sender
    // Remove the message from receiver's UI and DB if it somehow got through
    const onScheduledCancelledReceiver = (data) => {
      const source = data?.data || data;
      const msgId = source?.messageId || source?._id || source?.id;
      if (!msgId) return;
      console.log('[Schedule] Receiver got cancel notification for:', msgId);
      // Remove from allMessages immediately
      setAllMessages(prev => {
        const filtered = prev.filter(m =>
          m.id !== msgId && m.serverMessageId !== msgId && m.tempId !== msgId
        );
        return filtered.length !== prev.length ? filtered : prev;
      });
      // Remove from DB through the writer queue (avoids racing other writes);
      // refresh once the queue drains so we see the post-delete state.
      SqliteWriter.enqueue('deleteMessageForMe', { messageId: msgId }).then(() => {
        refreshMessagesFromDB(true);
      }).catch(() => {});
    };
    registerSocketHandler('message:scheduled:cancelled', onScheduledCancelledReceiver);
    registerSocketHandler('message:cancel:scheduled', onScheduledCancelledReceiver);
    registerSocketHandler('group:message:scheduled:cancelled', onScheduledCancelledReceiver);
    registerSocketHandler('group:message:cancel:scheduled', onScheduledCancelledReceiver);

    // Server sent the scheduled message at the scheduled time → sender gets this
    // message:sent:ack with isScheduled: true
    // Update in-place: clock → tick, no array swap to avoid UI revert
    const onScheduledSentAck = (data) => {
      const source = data?.data || data;
      if (!source?.isScheduled) return;
      const msgId = source?.messageId || source?._id;
      if (!msgId) return;

      // Move from scheduledMessages → allMessages with status 'sent'
      setScheduledMessages(prev => {
        const match = prev.find(m => m.id === msgId || m.serverMessageId === msgId || m.tempId === msgId);
        if (!match) {
          // Fallback: not in scheduledMessages (e.g. app restarted) — add to allMessages
          setAllMessages(all => {
            const exists = all.some(m => m.id === msgId || m.serverMessageId === msgId);
            if (exists) return all;
            return [{
              id: msgId, serverMessageId: msgId, status: 'sent',
              isScheduled: false, scheduleTimeLabel: null, scheduleTime: null,
              chatId: currentChatId, senderType: 'self', ...source,
            }, ...all];
          });
          return prev;
        }
        // Build the sent message and move to allMessages
        const sentMsg = {
          ...match,
          ...source,
          id: msgId,
          serverMessageId: msgId,
          status: 'sent',
          isScheduled: false,
          wasScheduled: true,
          scheduleTimeLabel: match.scheduleTimeLabel || null,
          scheduleTime: null,
          chatId: match.chatId || currentChatId,
          senderType: 'self',
        };
        setAllMessages(all => {
          const filtered = all.filter(m =>
            m.id !== msgId && m.serverMessageId !== msgId &&
            m.tempId !== (match.tempId || '__none__')
          );
          return [sentMsg, ...filtered];
        });
        // Remove from scheduledMessages
        return prev.filter(m => m.id !== msgId && m.serverMessageId !== msgId && m.tempId !== msgId);
      });

      // Update DB: status + clear schedule data from payload so reload is clean
      ChatDatabase.clearScheduleData(msgId, 'sent').then(() => {
        refreshMessagesFromDB();
      }).catch(() => {});
    };
    registerSocketHandler('message:sent:ack', onScheduledSentAck);
    registerSocketHandler('group:message:sent:ack', onScheduledSentAck);
    registerSocketHandler('group:message:sent', onScheduledSentAck);
    registerSocketHandler('group:message:send:response', onScheduledSentAck);

    // If server fails to deliver after 3 retries
    const onScheduleFailed = (data) => {
      const source = data?.data || data;
      const msgId = source?.messageId || source?._id;
      if (msgId) {
        setScheduledMessages(prev => prev.map(m => {
          if (m.id === msgId || m.serverMessageId === msgId) {
            return { ...m, status: 'failed', isScheduled: false, scheduleTimeLabel: null, scheduleTime: null };
          }
          return m;
        }));
        ChatDatabase.clearScheduleData(msgId, 'failed').then(() => {
          refreshMessagesFromDB();
        }).catch(() => {});
      }
    };
    registerSocketHandler('message:schedule:failed', onScheduleFailed);
    registerSocketHandler('group:message:schedule:failed', onScheduleFailed);

    const onMessageSent = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId || source?._id;
      const tempId = source?.tempId;
      if (tempId || messageId) {
        updateMessageStatus(tempId || messageId, 'sent', { messageId, ...source });
        if (tempId && messageId) {
          ChatDatabase.acknowledgeMessage(tempId, messageId).catch(() => {});
        }
      }
    };
    registerSocketHandler('message:sent', onMessageSent);

    // Track which messageIds we've already processed to prevent duplicates
    // from message:new + message:received firing for the same message
    const handledMsgIds = new Set();

    // Block scheduled messages that arrive before their time (server bug safety net)
    const isScheduledAndPremature = (source) => {
      const schedTime = source?.scheduleTime || source?.schedule_time;
      if (!schedTime) return false;
      const st = new Date(schedTime).getTime();
      // If scheduleTime is in the future (more than 5s from now), block it
      return Number.isFinite(st) && st > Date.now() + 5000;
    };

    // Check if a message is already tracked in scheduledMessages (sender-only)
    const isInScheduledMessages = (msgId) => {
      if (!msgId) return false;
      const id = String(msgId);
      return scheduledMessagesRef.current.some(m =>
        String(m.id || '') === id || String(m.serverMessageId || '') === id || String(m.tempId || '') === id
      );
    };

    const onMessageNew = (data) => {
      const source = data?.data || data;
      const chatInPayload = source?.chatId || source?.chat || source?.roomId;
      // Use sameChatId (set-equality on participants) so a private chatId in the
      // payload doesn't drop the message when ordering differs from the local key.
      if (chatInPayload && !sameChatId(chatInPayload, currentChatId) && !sameChatId(chatInPayload, chatIdRef.current)) return;
      // Normalize chatId on the payload to whatever this client uses, so the message
      // is stored under the same chat row both sides see.
      if (chatInPayload && (currentChatId || chatIdRef.current)) {
        source.chatId = currentChatId || chatIdRef.current;
      }

      const isSelfMsg = source?.senderId && sameId(source.senderId, currentUserIdRef.current);

      // Determine if this is a scheduled message being delivered now (scheduleTime has passed)
      const isScheduledDelivery = source?.isScheduled && !isScheduledAndPremature(source);

      // Block still-pending scheduled/processing messages — UNLESS it's a delivery (scheduleTime passed)
      if ((source?.status === 'scheduled' || source?.status === 'processing') && !isScheduledDelivery) {
        console.log('[Schedule] Blocked pending scheduled message:new:', source?.messageId || source?._id);
        return;
      }

      // Block cancelled/failed messages — they should never appear in chat
      if (source?.status === 'cancelled' || source?.status === 'failed') {
        console.log('[Schedule] Blocked cancelled/failed message:new:', source?.messageId || source?._id);
        return;
      }

      // For receiver: if isScheduled but scheduleTime has NOT passed → block premature
      if (!isSelfMsg && source?.isScheduled && isScheduledAndPremature(source)) {
        console.log('[Schedule] Blocked premature scheduled message on receiver side:new:', source?.messageId || source?._id);
        return;
      }

      // If it's a delivered scheduled message on receiver side, strip active schedule flags but mark as wasScheduled
      if (!isSelfMsg && source?.isScheduled) {
        source.wasScheduled = true;
        source.isScheduled = false;
        source.scheduleTime = null;
        source.schedule_time = null;
        // Keep scheduleTimeLabel for display — shows "Scheduled Mar 26, 11:55 AM" on receiver side
        if (source?.status === 'scheduled' || source?.status === 'processing') {
          source.status = 'sent';
        }
      }

      // Block premature scheduled messages (sender side safety net)
      if (isSelfMsg && isScheduledAndPremature(source)) {
        console.log('[Schedule] Blocked premature message:new:', source?.messageId || source?._id);
        return;
      }

      const msgId = source?.messageId || source?._id || source?.id;

      // Block cancelled scheduled messages — server may still deliver after cancel
      if (msgId && cancelledMsgIdsRef.current.has(String(msgId))) {
        console.log('[Schedule] Blocked cancelled message:new:', msgId);
        return;
      }

      // Block if this message is already in scheduledMessages (server echo for sender)
      if (isInScheduledMessages(msgId)) {
        console.log('[Schedule] Blocked echo for scheduled message:new:', msgId);
        return;
      }

      if (msgId) handledMsgIds.add(String(msgId));

      // Check if this message was forwarded (tagged by forward response handler)
      if (msgId && forwardedMsgIdsRef.current.has(String(msgId))) {
        source.isForwarded = true;
        forwardedMsgIdsRef.current.delete(String(msgId));
      }

      handleReceivedMessage(source);
    };
    registerSocketHandler('message:new', onMessageNew);

    const onMessageReceived = (data) => {
      const source = data?.data || data;

      const isSelfMsg = source?.senderId && sameId(source.senderId, currentUserIdRef.current);
      const isScheduledDelivery = source?.isScheduled && !isScheduledAndPremature(source);

      // Block still-pending scheduled/processing messages — UNLESS it's a delivery (scheduleTime passed)
      if ((source?.status === 'scheduled' || source?.status === 'processing') && !isScheduledDelivery) {
        console.log('[Schedule] Blocked pending scheduled message:received:', source?.messageId || source?._id);
        return;
      }

      // Block cancelled/failed messages — they should never appear in chat
      if (source?.status === 'cancelled' || source?.status === 'failed') {
        console.log('[Schedule] Blocked cancelled/failed message:received:', source?.messageId || source?._id);
        return;
      }

      // For receiver: if isScheduled but scheduleTime has NOT passed → block premature
      if (!isSelfMsg && source?.isScheduled && isScheduledAndPremature(source)) {
        console.log('[Schedule] Blocked premature scheduled message on receiver side:received:', source?.messageId || source?._id);
        return;
      }

      // If it's a delivered scheduled message on receiver side, mark as wasScheduled for visual indicator
      if (!isSelfMsg && source?.isScheduled) {
        source.wasScheduled = true;
        source.isScheduled = false;
        source.scheduleTime = null;
        source.schedule_time = null;
        if (source?.status === 'scheduled' || source?.status === 'processing') {
          source.status = 'sent';
        }
      }

      // Block premature scheduled messages (sender side safety net)
      if (isSelfMsg && isScheduledAndPremature(source)) {
        console.log('[Schedule] Blocked premature message:received:', source?.messageId || source?._id);
        return;
      }

      const msgId = source?.messageId || source?._id || source?.id;

      // Block cancelled scheduled messages — server may still deliver after cancel
      if (msgId && cancelledMsgIdsRef.current.has(String(msgId))) {
        console.log('[Schedule] Blocked cancelled message:received:', msgId);
        return;
      }

      // Block if this message is already in scheduledMessages (server echo for sender)
      if (isInScheduledMessages(msgId)) {
        console.log('[Schedule] Blocked echo for scheduled message:received:', msgId);
        return;
      }

      // Skip if already handled by message:new
      if (msgId && handledMsgIds.has(String(msgId))) return;
      if (msgId) handledMsgIds.add(String(msgId));
      handleReceivedMessage(source);
    };
    const onMessageDelivered = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId || source?._id;
      if (!messageId) return;
      // Do NOT emit delivered for scheduled/processing/cancelled/failed messages
      if (isInScheduledMessages(messageId)) return;
      updateMessageStatus(messageId, 'delivered', source);
    };
    const onMessageRead = (data) => {
      const source = data?.data || data;
      // Determine WHO triggered the read — must be the PEER, not ourselves
      // Backend sends field as `readerId`; also check legacy aliases
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;

      // If readerId is us, ignore (we triggered this via message:read:all on chat open)
      if (readerId && String(readerId) === String(currentUserIdRef.current)) return;

      // If no readerId at all, we can't confirm a peer read — ignore to prevent false blue ticks
      if (!readerId) return;

      // Single message read — only mark if it's our outgoing message being read by the peer
      if (source?.messageId) {
        updateMessageStatus(source.messageId, 'seen', source);
        return;
      }

      // Bulk read by chatId — peer has read all messages in this chat
      const sourceChatId = source?.chatId || source?.chat;
      if (sourceChatId && sourceChatId === currentChatId) {
        const readBound = readBoundOf(source);
        // Persist bounded (rows too, even if the thread unmounts mid-flight).
        ChatDatabase.updateAllSentMessagesInChatToSeen(sourceChatId, currentUserIdRef.current, {
          upToSeq: readBound?.seq, upToTimestamp: readBound?.ts,
        }).catch(() => {});
        if (!readBound) return;
        setAllMessages(prev => {
          let changed = false;
          const updated = prev.map(msg => {
            const isMine = msg.senderId === currentUserIdRef.current;
            if (!isMine) return msg;
            if (!msgWithinReadBound(msg, readBound)) return msg;
            // Skip scheduled/processing/cancelled/failed — not real messages yet
            if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
            if (msg.status === 'sent' || msg.status === 'delivered') {
              changed = true;
              return { ...msg, status: 'seen' };
            }
            return msg;
          });
          if (changed) {
            saveMessagesToLocal(updated);
            updateChatListLastMessagePreview(updated);
            return updated;
          }
          return prev;
        });
      }
    };
    registerSocketHandler('message:received', onMessageReceived);
    registerSocketHandler('message:delivered', onMessageDelivered);
    registerSocketHandler('message:read', onMessageRead);

    const onMessageReadBulk = (data) => {
      const source = data?.data || data;
      // Must have a readerId that is NOT us — only peer reads should turn ticks blue
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;
      const messageIds = Array.isArray(source?.messageIds) ? source.messageIds : [];
      if (messageIds.length > 0) {
        setAllMessages(prev => {
          const idSet = new Set(messageIds.map((id) => String(id)));
          let changed = false;
          const updated = prev.map(msg => {
            const id = String(msg.serverMessageId || msg.id || msg.tempId || '');
            if (!idSet.has(id)) return msg;
            // Skip scheduled/processing/cancelled/failed — not real messages yet
            if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
            if (msg.status === 'seen' || msg.status === 'read') return msg;
            changed = true;
            return { ...msg, status: 'seen' };
          });
          if (changed) {
            saveMessagesToLocal(updated);
            updateChatListLastMessagePreview(updated);
            return updated;
          }
          return prev;
        });
      }
    };
    registerSocketHandler('message:read:bulk', onMessageReadBulk);

    // message:read:bulk:ack → sent by server to the ORIGINAL MESSAGE SENDER when the
    // peer calls message:read:bulk. This is what turns OUR outgoing ticks blue.
    const onMessageReadBulkAck = (data) => {
      const source = data?.data || data;
      // readerId = the person who read (the peer) — must NOT be us
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;

      const messageIds = Array.isArray(source?.messageIds) ? source.messageIds : [];
      const bulkChatId = source?.chatId;
      if (messageIds.length === 0 && !bulkChatId) return;

      setAllMessages(prev => {
        const idSet = new Set(messageIds.map(id => String(id)));
        let changed = false;
        const updated = prev.map(msg => {
          // Match by messageId list OR by chatId (bulk-all case)
          const msgId = String(msg.serverMessageId || msg.id || msg.tempId || '');
          const matchById = idSet.size > 0 && idSet.has(msgId);
          // A chat-wide match is only valid when the ack names NO ids AND carries
          // the reader's synced seq: matching every own message in the chat (what
          // this did) blued messages the peer never received or had not read.
          const matchByChat = !matchById && idSet.size === 0 && bulkChatId
            && sameId(msg.chatId, bulkChatId) && sameId(msg.senderId, currentUserIdRef.current)
            && msgWithinReadBound(msg, readBoundOf(source));
          if (!matchById && !matchByChat) return msg;
          if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
          if (msg.status === 'seen' || msg.status === 'read') return msg;
          changed = true;
          return { ...msg, status: 'seen' };
        });
        if (changed) {
          saveMessagesToLocal(updated);
          updateChatListLastMessagePreview(updated);
          // Persist 'seen' to SQLite for each matched message
          messageIds.forEach(msgId => {
            SqliteWriter.enqueue('updateMessageStatus', { id: String(msgId), status: 'seen' }).catch(() => {});
          });
          // The chat-list tick in SQLite follows the LAST MESSAGE ROW (written per
          // matched id above and by the global receipt handler) — never a blanket
          // "seen" for the whole chat, which persisted a blue tick for a last
          // message that was not among the ones read.
        }
        return changed ? updated : prev;
      });
    };
    registerSocketHandler('message:read:bulk:ack', onMessageReadBulkAck);

    const onMessageStatus = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId;
      const status = source?.status;
      if (!messageId || !status) return;
      // Do NOT update status for messages that are in scheduledMessages
      if (isInScheduledMessages(messageId)) return;
      updateMessageStatus(messageId, status, source);
    };
    registerSocketHandler('message:status', onMessageStatus);

    // ─── RESPONSE LISTENERS for delivery/read/seen events ───

    const onDeliveredResponse = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId;
      if (!messageId) return;
      // Do NOT update delivery for scheduled/processing/cancelled/failed messages
      if (isInScheduledMessages(messageId)) return;
      updateMessageStatus(messageId, 'delivered', source);
    };
    registerSocketHandler('message:delivered:response', onDeliveredResponse);

    const onReadResponse = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId;
      if (!messageId) return;
      // Only mark as 'seen' if the reader is the peer, not ourselves
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (readerId && String(readerId) === String(currentUserIdRef.current)) return;
      // Do NOT update read for scheduled/processing/cancelled/failed messages
      if (isInScheduledMessages(messageId)) return;
      updateMessageStatus(messageId, 'seen', source);
    };
    registerSocketHandler('message:read:response', onReadResponse);

    const onReadBulkResponse = (data) => {
      const source = data?.data || data;
      // This is a response to our own message:read:bulk — we marked incoming messages as read.
      // These confirmed IDs are incoming messages we read, so just update those specific messages
      // (not our outgoing ones). Only incoming messages should be set to 'seen' here.
      const results = Array.isArray(source?.results) ? source.results : [];
      const successIds = results.filter(r => r?.success).map(r => String(r?.messageId)).filter(Boolean);
      if (successIds.length === 0) return;

      setAllMessages(prev => {
        const idSet = new Set(successIds);
        let changed = false;
        const updated = prev.map(msg => {
          const id = String(msg.serverMessageId || msg.id || msg.tempId || '');
          if (!idSet.has(id)) return msg;
          // Only update incoming messages (from peer), not our own outgoing messages
          if (msg.senderId === currentUserIdRef.current) return msg;
          // Skip scheduled/processing/cancelled/failed — not real messages yet
          if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
          if (msg.status === 'seen' || msg.status === 'read') return msg;
          changed = true;
          return { ...msg, status: 'seen' };
        });
        if (changed) {
          saveMessagesToLocal(updated);
          updateChatListLastMessagePreview(updated);
        }
        return changed ? updated : prev;
      });
    };
    registerSocketHandler('message:read:bulk:response', onReadBulkResponse);

    // onReadAllResponse: fires on the SENDER when the peer calls message:read:all
    // (i.e. the peer opened our chat → all our messages are now read → turn ticks blue)
    const onReadAllResponse = (data) => {
      const source = data?.data || data;
      const responseChatId = source?.chatId;
      if (!responseChatId) return;

      // readerId = the person who READ (the peer), must NOT be ourselves
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (!readerId || String(readerId) === String(currentUserIdRef.current)) return;

      // Always update SQLite (even when this chat is not currently open)
      // Bounded (M-09): only messages that existed when the peer read. The
      // chat-list last-message tick is synced inside the same SQLite txn, and
      // only when the last message itself was covered.
      const readBound = readBoundOf(source);
      ChatDatabase.updateAllSentMessagesInChatToSeen(responseChatId, currentUserIdRef.current, {
        upToSeq: readBound?.seq, upToTimestamp: readBound?.ts,
      }).catch(() => {});

      // Update in-memory state only for the currently open chat
      if (!sameId(responseChatId, currentChatId)) return;
      if (!readBound) return;

      setAllMessages(prev => {
        let changed = false;
        const updated = prev.map(msg => {
          // Only update OUR outgoing messages — not messages from the peer
          if (!sameId(msg.senderId, currentUserIdRef.current)) return msg;
          if (!msgWithinReadBound(msg, readBound)) return msg;
          // Skip scheduled/processing/cancelled/failed — not real messages yet
          if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
          if (msg.status === 'seen' || msg.status === 'read') return msg;
          changed = true;
          return { ...msg, status: 'seen' };
        });
        if (changed) {
          saveMessagesToLocal(updated);
          updateChatListLastMessagePreview(updated);
        }
        return changed ? updated : prev;
      });
    };
    // Backend sends this event name to the SENDER when the peer bulk-reads all messages
    registerSocketHandler('message:read:all:ack', onReadAllResponse);
    // Also listen on legacy response event for backwards-compat
    registerSocketHandler('message:read:all:response', onReadAllResponse);

    const onSeenResponse = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId;
      if (!messageId) return;
      // Only mark as 'seen' if the reader is the peer, not ourselves
      const readerId = source?.readerId || source?.senderId || source?.readBy || source?.userId;
      if (readerId && String(readerId) === String(currentUserIdRef.current)) return;
      // Do NOT update seen for scheduled/processing/cancelled/failed messages
      if (isInScheduledMessages(messageId)) return;
      updateMessageStatus(messageId, 'seen', source);
    };
    registerSocketHandler('message:seen:response', onSeenResponse);
    registerSocketHandler('message:seen', onSeenResponse);

    // ─── MESSAGE EDIT (sender confirmation + receiver broadcast) ───
    const onEditResponse = async (data) => {
      const source = data?.data || data || {};
      if (source?.status === false || data?.status === false) return;

      const messageId = source?.messageId || source?.id || source?._id;
      const newText = source?.text || source?.newText || source?.message;
      const editedChatId = source?.chatId || source?.chat;
      const editedAt = source?.editedAt || source?.updatedAt || new Date().toISOString();
      const editVersion = source?.editVersion;
      if (!messageId) return;

      if (editedChatId && !sameId(editedChatId, currentChatId)) return;

      // OUT-OF-ORDER: if the message isn't in local state yet, stash the edit so
      // normalizeIncomingMessage applies it when the message later syncs in.
      if (newText) {
        const existing = await ChatDatabase.getMessage(messageId);
        if (!existing) {
          registerPendingEdit(messageId, newText, editedAt);
          return;
        }
        // Version/ordering guarded (E-A-07): a replayed older edit is a no-op.
        await ChatDatabase.updateMessageEdit(messageId, newText, editedAt, { editVersion });
        removePendingEdit(messageId);
      }
      refreshMessagesFromDB();
    };
    // Sender gets: message:edit:response
    registerSocketHandler('message:edit:response', onEditResponse);
    // Receiver gets: message:edited (broadcast from server)
    registerSocketHandler('message:edited', onEditResponse);
    // ...and the current backend broadcasts the edit to the receiver as
    // `message:edit` (same name as the request). Without this the receiver
    // ignored every edit: the sender saw the new text (optimistic update), the
    // peer kept the old one until a reopen (verified on device).
    registerSocketHandler('message:edit', onEditResponse);

    const handleMediaDownloadedUpdate = (data) => {
      const source = data?.data || data || {};
      const updatedMessageId = String(source?.messageId || source?.id || source?._id || '');
      const sourceChatId = source?.chatId || source?.chat || source?.roomId;
      const isMediaDownloaded = Boolean(source?.isMediaDownloaded);

      if (!updatedMessageId || !sameId(sourceChatId, currentChatId)) {
        return;
      }
      // `message:media:downloaded` tells the SENDER that someone else (userId)
      // downloaded a file I sent. It says nothing about the file on THIS phone
      // and carries no isMediaDownloaded — applying it wrote `false` onto my
      // own message. Never touch the row; the tick comes from the read events,
      // and an open Message info screen refreshes on its own.
      const actorId = normalizeId(source?.userId || source?.downloadedBy);
      if (actorId && !sameId(actorId, currentUserIdRef.current)) {
        return;
      }
      if (source?.isMediaDownloaded === undefined && !source?.localUri && !source?.path) {
        return;
      }

      applyMediaDownloadedStateLocally({
        messageId: updatedMessageId,
        chatId: sourceChatId,
        isMediaDownloaded,
        localUri: source?.localUri || source?.path || null,
      });
    };

    const handleMediaUpdateResponse = async (data) => {
      const source = data?.data || data || {};
      const responseMessageId = source?.messageId || source?.id || source?._id;
      const responseChatId = source?.chatId || source?.chat || source?.roomId;
      if (!responseMessageId || !responseChatId) {
        return;
      }

      if (source?.status === false || source?.success === false || data?.status === false) {
        const deviceId = await getOrCreateDeviceId();
        await queueMediaStatusUpdate({
          messageId: responseMessageId,
          chatId: responseChatId,
          deviceId,
          isMediaDownloaded: true,
        });
        return;
      }

      if (sameId(responseChatId, currentChatId)) {
        handleMediaDownloadedUpdate(source);
      }
    };

    registerSocketHandler('message:media:update', handleMediaDownloadedUpdate);
    registerSocketHandler('message:media:update:response', handleMediaUpdateResponse);
    registerSocketHandler('message:media:downloaded:update', handleMediaDownloadedUpdate);
    registerSocketHandler('message:media:downloaded:response', handleMediaUpdateResponse);
    registerSocketHandler('message:media:downloaded', handleMediaDownloadedUpdate);

    // ─── View Once realtime flips ─────────────────────────────────────────
    // Patch the OPEN thread's in-memory state the moment the event lands so
    // the sender's bubble shows "Opened" instantly — the RealtimeChatContext
    // handler persists the same flip to SQLite (durable / closed-chat case).
    const applyViewOnceRealtime = (payload, expired) => {
      const src = payload?.data || payload || {};
      const mid = normalizeId(src?.messageId);
      // The event ships clientMessageId too — the sender's optimistic row may
      // still be keyed by it (the server mints its own messageId, so before
      // the ack lands `id` never equals the server id).
      const cid = normalizeId(src?.clientMessageId);
      if (!mid && !cid) return;
      if (src?.chatId && currentChatId && !sameId(src.chatId, currentChatId)) return;
      const selfId = normalizeId(currentUserIdRef.current);
      setAllMessages((prev) => prev.map((m) => {
        const isMatch = (mid && (sameId(m?.serverMessageId, mid) || sameId(m?.id, mid) || sameId(m?.tempId, mid)))
          || (cid && (sameId(m?.clientMessageId, cid) || sameId(m?.id, cid) || sameId(m?.tempId, cid)));
        if (!isMatch) return m;
        const prevVO = m.viewOnce || m.payload?.viewOnce || {};
        const nextVO = expired
          ? {
              ...prevVO,
              mediaDeleted: true,
              myStatus: prevVO.myStatus === 'opened' ? 'opened' : 'expired',
            }
          : {
              ...prevVO,
              ...(src.openedCount != null ? { openedCount: Number(src.openedCount) } : {}),
              ...(src.totalRecipients != null ? { totalRecipients: Number(src.totalRecipients) } : {}),
              ...(selfId && sameId(src.userId, selfId)
                ? { myStatus: 'opened', openedAt: src.openedAt || new Date().toISOString() }
                : {}),
            };
        return {
          ...m,
          isViewOnce: true,
          viewOnce: nextVO,
          payload: { ...(m.payload || {}), isViewOnce: true, viewOnce: nextVO },
        };
      }));
    };
    registerSocketHandler('viewonce:opened', (d) => applyViewOnceRealtime(d, false));
    registerSocketHandler('viewonce:expired', (d) => applyViewOnceRealtime(d, true));

    const onMessageFetchResponse = (data) => {
      const source = data?.data || data;
      const rows = source?.messages || source?.docs || [];
      if (Array.isArray(rows) && rows.length > 0) {
        if (forceReloadPendingRef.current) {
          replaceMessagesForChat(rows, currentChatId);
          forceReloadPendingRef.current = false;
        } else {
          mergeMessagesIntoState(rows);
        }
      } else if (forceReloadPendingRef.current) {
        replaceMessagesForChat([], currentChatId);
        forceReloadPendingRef.current = false;
      }
      if (typeof source?.hasMore === 'boolean') {
        setHasMoreMessages(source.hasMore);
      }
      setIsLoadingMore(false);
      setIsRefreshing(false);
      setIsManualReloading(false);
      loadMoreInFlightRef.current = false;
      fetchOlderCursorRef.current = null;
      isHardReloadingRef.current = false;
      // The on-open fetch for an empty-local chat keeps the initial loading
      // state on until this response (initializeChat leaves it armed) — clear
      // it now whether history arrived or the chat is genuinely empty.
      setIsLoadingInitial(false);
      setIsLoadingFromLocal(false);
    };
    registerSocketHandler('message:fetch:response', onMessageFetchResponse);

    const onMessageSyncResponse = (data) => {
      if (isHardReloadingRef.current) {
        isHardReloadingRef.current = false;
        setIsLoadingMore(false);
        loadMoreInFlightRef.current = false;
        return;
      }

      const source = data?.data || data;
      const rows = source?.messages || [];
      if (Array.isArray(rows) && rows.length > 0) {
        const merged = mergeMessagesIntoState(rows);
        // A-07: forward delta flagged hasMore -> keep pulling from the LOCAL
        // committed max (bounded; skipped when sinceSeq was 0, where the server
        // returns the newest page and hasMore means "older exists").
        const req = onOpenSyncReqRef.current;
        if (source?.hasMore === true && req && req.sinceSeq > 0 && req.rounds < 10
            && sameId(source?.chatId, req.chatId) && sameId(req.chatId, currentChatId)) {
          Promise.resolve(merged).then(async () => {
            const next = await ChatDatabase.getLatestSeq(req.chatId);
            const liveSocket = socketRef.current || getSocket();
            if (!(next > req.sinceSeq) || !liveSocket || !isSocketConnected() || !isSocketAuthed()) return;
            req.sinceSeq = next;
            req.rounds += 1;
            liveSocket.emit('message:sync', { chatId: req.chatId, sinceSeq: next, limit: 50 });
          }).catch(() => {});
        }
        const latestTs = rows.reduce((acc, msg) => {
          const ts = new Date(msg?.createdAt || msg?.timestamp || 0).getTime();
          return Math.max(acc, Number.isNaN(ts) ? 0 : ts);
        }, 0);
        if (latestTs > 0) {
          lastMessageSyncAtRef.current = Math.max(lastMessageSyncAtRef.current, latestTs);
        }
      }

      // Apply the mutation delta (edits/deletes done while away) to stored rows,
      // then advance the per-chat mutation cursor.
      const mutated = source?.mutatedMessages;
      if (Array.isArray(mutated) && mutated.length > 0) {
        applyMutatedMessagesRef.current?.(mutated, currentChatId, source?.latestMutationAt);
      } else if (Number(source?.latestMutationAt) > 0) {
        setMutationCursor(currentChatId, source.latestMutationAt);
      }

      // Do NOT touch hasMoreMessages here. `message:sync` is the on-open
      // FORWARD delta (messages newer than our seq cursor) — its hasMore /
      // emptiness says "no more NEWER messages", while hasMoreMessages gates
      // OLDER-history scroll-up. Writing it here made pagination die on any
      // already-caught-up chat (delta returns 0 rows → flag false → scroll-up
      // no-ops). Older-history exhaustion is owned by loadMoreMessages via
      // the `message:history` response + the persisted hist_done marker.

      // Reset loading states — critical for stopping the spinner
      setIsLoadingMore(false);
      setIsRefreshing(false);
      loadMoreInFlightRef.current = false;
      // Same contract as message:fetch:response: an empty-local on-open fetch
      // leaves the initial loading state armed until the server answers.
      setIsLoadingInitial(false);
      setIsLoadingFromLocal(false);
    };
    registerSocketHandler('message:sync:response', onMessageSyncResponse);
    // Also handle group sync response with the same logic
    registerSocketHandler('group:message:sync:response', onMessageSyncResponse);

    // ─── GROUP-SPECIFIC MESSAGE LISTENERS ───
    const groupOwnId = chatData?.groupId || chatData?.group?._id;
    const isGroupEvent = (source) => {
      const gid = source?.groupId || source?.group?._id || source?.group;
      const cid = source?.chatId || source?.chat;
      return sameId(gid, currentChatId) || sameId(cid, currentChatId) || sameId(gid, groupOwnId) || sameId(cid, groupOwnId);
    };

    const onGroupMessageNew = (data) => {
      const source = data?.data || data;
      if (!isGroupEvent(source)) return;
      // This screen's group was left / removed — don't show incoming messages.
      if (amNotGroupMemberRef.current) return;

      // Block cancelled/failed
      if (source?.status === 'cancelled' || source?.status === 'failed') return;
      // Block scheduled/processing ONLY if scheduleTime is still in the future
      if (source?.status === 'scheduled' || source?.status === 'processing') {
        const st = source?.scheduleTime || source?.schedule_time;
        const stMs = st ? new Date(st).getTime() : 0;
        const isDeliveryNow = source?.isScheduled === false || !st || !Number.isFinite(stMs) || stMs <= Date.now() + 5000;
        if (!isDeliveryNow) return;
      }

      const msgId = source?.messageId || source?._id || source?.id;
      if (msgId && handledMsgIds.has(String(msgId))) return;
      if (msgId) handledMsgIds.add(String(msgId));

      // If this is our own scheduled message being delivered by the server,
      // transition it from scheduledMessages → allMessages (same as onScheduledSentAck)
      const isSelf = source?.senderId && sameId(source.senderId, currentUserIdRef.current);
      if (isSelf && msgId) {
        const inScheduled = scheduledMessagesRef.current.some(m =>
          m.id === msgId || m.serverMessageId === msgId || m.tempId === msgId
        );
        if (inScheduled) {
          // Transition: remove from scheduledMessages, add as sent
          setScheduledMessages(prev => {
            const match = prev.find(m => m.id === msgId || m.serverMessageId === msgId || m.tempId === msgId);
            if (match) {
              const sentMsg = {
                ...match,
                ...source,
                id: msgId,
                serverMessageId: msgId,
                status: 'sent',
                isScheduled: false,
                wasScheduled: true,
                scheduleTimeLabel: match.scheduleTimeLabel || null,
                scheduleTime: null,
                chatId: currentChatId,
                senderType: 'self',
              };
              setAllMessages(all => [sentMsg, ...all.filter(m =>
                m.id !== msgId && m.serverMessageId !== msgId && m.tempId !== (match.tempId || '__none__')
              )]);
            }
            return prev.filter(m => m.id !== msgId && m.serverMessageId !== msgId && m.tempId !== msgId);
          });
          ChatDatabase.clearScheduleData(msgId, 'sent').catch(() => {});
          return; // handled — don't pass to handleReceivedMessage
        }
      }

      // For receiver side: strip isScheduled if scheduleTime has passed, mark wasScheduled
      if (!isSelf && source?.isScheduled) {
        const schedTime = source?.scheduleTime || source?.schedule_time;
        const st = schedTime ? new Date(schedTime).getTime() : 0;
        if (Number.isFinite(st) && st > Date.now() + 5000) return; // premature, block
        source.wasScheduled = true;
        source.isScheduled = false;
        source.scheduleTime = null;
      }

      handleReceivedMessage({
        ...source,
        chatId: currentChatId,
      });
    };
    registerSocketHandler('group:message:new', onGroupMessageNew);
    registerSocketHandler('group:message:received', onGroupMessageNew);

    // ── group:joined — insert "X created this group" system message into chat ──
    const onGroupJoinedForChat = (data) => {
      const source = data?.data || data;
      const gid = source?.groupId || source?.group?._id;
      if (!gid) return;
      // Only handle if this group is the currently open chat
      if (!sameId(gid, currentChatId) && !sameId(gid, groupOwnId)) return;

      const creatorName = source?.createdByName || source?.creatorName || source?.username || source?.fullName || '';
      const groupName = source?.groupName || source?.name || '';
      const sysText = creatorName
        ? `${creatorName} created group "${groupName || 'this group'}"`
        : `Group "${groupName || ''}" created`;
      const sysId = source?.messageId || `sys_created_${gid}_${Date.now()}`;

      // Avoid duplicating if already in messages
      const alreadyExists = allMessagesRef.current?.some(m =>
        (m.id === sysId || m.text === sysText) && m.type === 'system'
      );
      if (alreadyExists) return;

      const systemMsg = {
        id: sysId,
        tempId: sysId,
        type: 'system',
        messageType: 'system',
        text: sysText,
        senderId: null,
        senderType: 'system',
        status: 'sent',
        chatId: currentChatId,
        createdAt: source?.joinedAt ? new Date(source.joinedAt).toISOString() : new Date().toISOString(),
        timestamp: source?.joinedAt || Date.now(),
      };

      setAllMessages(prev => [...prev, systemMsg]);
      ChatDatabase.upsertMessage({ ...systemMsg, chatId: currentChatId }).catch(() => {});
    };
    registerSocketHandler('group:joined', onGroupJoinedForChat);
    // NOTE: `group:member:joined` deliberately writes NOTHING into the thread.
    //
    // It is a MEMBERSHIP broadcast (roster / member count), not a chat event,
    // and the server re-emits it on reconnect and group sync — so injecting a
    // line here printed "X joined" again on every re-delivery. Worse, the row
    // was keyed `sys_joined_<uid>_<Date.now()>`, a NEW id each time, so each
    // copy persisted as its own SQLite row; the only guard was a text scan of
    // the loaded window, which misses as soon as the earlier copy scrolls out
    // of it or the screen is reopened.
    //
    // Real membership changes already arrive as DURABLE, seq-ordered system
    // messages from the server (`members_added` / `member_removed` /
    // `member_left` / `group_created` — see utils/systemMessage.js), which
    // survive reload and read correctly for every viewer. `group:member:left`
    // was already fixed this way; this is the same rule.
    //
    // The roster still updates: RealtimeChatContext handles GROUP_MEMBER_JOINED,
    // and GroupInfo listens for its own member-list refresh.
    registerSocketHandler('group:member:left', (data) => {
      const source = data?.data || data;
      const gid = source?.groupId || source?.group?._id;
      if (!gid || (!sameId(gid, currentChatId) && !sameId(gid, groupOwnId))) return;
      const memberName = source?.username || source?.fullName || source?.name || '';
      const sysId = source?.messageId || `sys_left_${source?.userId || ''}_${Date.now()}`;
      const sysText = memberName ? `${memberName} left` : 'A member left';

      const systemMsg = {
        id: sysId,
        tempId: sysId,
        type: 'system',
        messageType: 'system',
        text: sysText,
        senderId: null,
        senderType: 'system',
        status: 'sent',
        chatId: currentChatId,
        createdAt: source?.timestamp ? new Date(source.timestamp).toISOString() : new Date().toISOString(),
        timestamp: source?.timestamp || Date.now(),
      };

      setAllMessages(prev => [...prev, systemMsg]);
      ChatDatabase.upsertMessage({ ...systemMsg, chatId: currentChatId }).catch(() => {});
    });

    // ─── GROUP PROFILE (name / avatar / description) LIVE HEADER UPDATES ───
    // When an admin/owner changes the group while this chat is open, update the
    // header instantly via the liveGroupMeta overlay (keyed by groupId).
    const applyGroupMeta = (source, patch) => {
      const gid = source?.groupId || source?.group?._id;
      if (!gid || (!sameId(gid, currentChatId) && !sameId(gid, groupOwnId))) return;
      setLiveGroupMeta(prev => ({ ...(prev?.groupId === String(gid) ? prev : {}), groupId: String(gid), ...patch }));
    };
    registerSocketHandler('group:name:updated', (data) => {
      const s = data?.data || data; if (s?.name != null) applyGroupMeta(s, { name: s.name });
    });
    registerSocketHandler('group:avatar:updated', (data) => {
      const s = data?.data || data; const av = s?.avatarUrl || s?.avatar; if (av != null) applyGroupMeta(s, { avatar: av });
    });
    registerSocketHandler('group:description:updated', (data) => {
      const s = data?.data || data; if (s?.description != null) applyGroupMeta(s, { description: s.description });
    });

    const onGroupMessageEdited = async (data) => {
      const source = data?.data || data;
      if (!isGroupEvent(source)) return;
      const messageId = source?.messageId || source?._id;
      if (!messageId) return;
      // SQLite-first: update in DB then refresh UI
      const gEditedAt = source?.editedAt || new Date().toISOString();
      if (source?.text) {
        // Row not synced yet: stash like 1:1 so the edit lands with the message.
        const existing = await ChatDatabase.getMessage(messageId);
        if (!existing) {
          registerPendingEdit(messageId, source.text, gEditedAt);
          return;
        }
      }
      await ChatDatabase.updateMessageEdit(messageId, source?.text, gEditedAt, { editVersion: source?.editVersion });
      refreshMessagesFromDB();
    };
    registerSocketHandler('group:message:edited', onGroupMessageEdited);
    // Same backend naming as 1:1 — accept the request-named broadcast too.
    registerSocketHandler('group:message:edit', onGroupMessageEdited);

    // ─── GROUP MESSAGE DELETE HANDLERS ───

    // group:message:deleted — broadcast to ALL group members (including sender).
    // This is the ONLY event that should trigger UI/DB updates.
    const onGroupMessageDeleted = (data) => {
      const source = data?.data || data;
      console.log('[DELETE:GROUP:BROADCAST]', JSON.stringify(source));

      if (!isGroupEvent(source)) return;

      const messageId = normalizeId(source?.messageId || source?._id || source?.id);
      if (!messageId) return;

      const isEveryoneDel = Boolean(source?.deleteForEveryone);
      const deletedBy = normalizeId(source?.deletedBy || source?.senderId || source?.userId);

      if (isEveryoneDel) {
        // Delete for everyone — update for all members
        handleDeleteMessage(messageId, true, { deletedBy });
      } else {
        // Delete for me — only the user who deleted sees the removal.
        // Ours (this device's optimistic delete, or ANOTHER device of ours):
        // drop the row now — idempotent. refreshMessagesFromDB alone raced the
        // app-wide SQLite delete and could keep the row on screen.
        // If another user deleted for themselves, we should NOT see any change.
        if (sameId(deletedBy, currentUserIdRef.current)) {
          handleDeleteMessage(messageId, false, { deletedBy });
        }
      }
    };
    registerSocketHandler('group:message:deleted', onGroupMessageDeleted);

    // group:message:delete:success — confirmation to the SENDER only.
    // Used only for logging / hiding pending indicator.
    // Do NOT re-trigger UI update here — optimistic update already handled it.
    const onGroupMessageDeleteSuccess = (data) => {
      const source = data?.data || data;
      console.log('[DELETE:GROUP:SUCCESS]', source?.messageId);
      // No-op: optimistic update + broadcast handler already cover everything.
    };
    registerSocketHandler('group:message:delete:success', onGroupMessageDeleteSuccess);

    // WhatsApp group-tick semantics: a single member's receipt must NOT flip
    // the bubble — 'delivered' only when ALL recipients have it, blue only
    // when ALL read. The backend recomputes that aggregate and ships it as
    // `aggregate` (single receipt) or `aggregateStatuses` (bulk read map:
    // messageId → status). Per-user receipt maps are still tracked locally for
    // the message-info breakdown. Without aggregate info the status is left
    // untouched — never blind-advance off one receipt.
    const GROUP_TICK_RANK = { sent: 1, delivered: 2, seen: 3, read: 4 };
    const resolveAggregateStatus = (msg, mid, source) => {
      const fromBulk = source?.aggregateStatuses?.[String(mid)];
      const agg = source?.aggregate;
      const candidate = fromBulk
        || (agg?.allRead ? 'read' : (agg?.allDelivered ? 'delivered' : null));
      if (!candidate) return msg.status;
      const currentRank = GROUP_TICK_RANK[msg.status] || 0;
      const nextRank = GROUP_TICK_RANK[candidate] || 0;
      return nextRank > currentRank ? candidate : msg.status;
    };

    const onGroupMessageDelivered = (data) => {
      const source = data?.data || data;
      if (!isGroupEvent(source)) return;
      const messageIds = source?.messageIds || [source?.messageId].filter(Boolean);
      const userId = source?.userId || (typeof source?.deliveredTo === 'string' ? source.deliveredTo : null);
      const deliveredAt = source?.deliveredAt || new Date().toISOString();
      setAllMessages((prev) => {
        let changed = false;
        const updated = prev.map((msg) => {
          const id = msg.serverMessageId || msg.id || msg.tempId;
          if (!messageIds.some(mid => sameId(mid, id))) return msg;
          // Skip scheduled/processing/cancelled/failed — not real messages yet
          if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
          // Track per-user delivery
          let rowChanged = false;
          const deliveredTo = { ...(msg.deliveredTo || {}) };
          if (userId && !deliveredTo[userId]) {
            deliveredTo[userId] = deliveredAt;
            rowChanged = true;
          }
          // Tick advances only on the backend's all-recipients aggregate
          const newStatus = resolveAggregateStatus(msg, msg.serverMessageId || msg.id, source);
          if (newStatus !== msg.status) rowChanged = true;
          if (!rowChanged) return msg;
          changed = true;
          return { ...msg, status: newStatus, deliveredTo };
        });
        if (changed) {
          saveMessagesToLocal(updated);
          updateChatListLastMessagePreview(updated);
        }
        return changed ? updated : prev;
      });
    };
    registerSocketHandler('group:message:delivered:update', onGroupMessageDelivered);
    registerSocketHandler('group:message:delivered', onGroupMessageDelivered);
    registerSocketHandler('group:message:delivered:receipt', onGroupMessageDelivered);

    const onGroupMessageRead = (data) => {
      const source = data?.data || data;
      if (!isGroupEvent(source)) return;
      const messageIds = source?.messageIds || [source?.messageId].filter(Boolean);
      // Per-member room broadcasts carry the reader as `readBy` (scalar),
      // sender-directed updates carry `userId`.
      const userId = source?.userId || (typeof source?.readBy === 'string' ? source.readBy : null);
      const readAt = source?.readAt || new Date().toISOString();
      // Ignore our own read events
      if (userId && sameId(userId, currentUserIdRef.current)) return;
      setAllMessages((prev) => {
        let changed = false;
        const updated = prev.map((msg) => {
          const id = msg.serverMessageId || msg.id || msg.tempId;
          if (!messageIds.some(mid => sameId(mid, id))) return msg;
          // Skip scheduled/processing/cancelled/failed — not real messages yet
          if (msg.status === 'scheduled' || msg.status === 'processing' || msg.status === 'cancelled' || msg.status === 'failed') return msg;
          // Track per-user read
          let rowChanged = false;
          const readBy = { ...(msg.readBy || {}) };
          if (userId && !readBy[userId]) {
            readBy[userId] = readAt;
            rowChanged = true;
          }
          // Tick advances only on the backend's all-recipients aggregate —
          // one reader must not turn the whole group bubble blue.
          const newStatus = resolveAggregateStatus(msg, msg.serverMessageId || msg.id, source);
          if (newStatus !== msg.status) rowChanged = true;
          if (!rowChanged) return msg;
          changed = true;
          return { ...msg, status: newStatus, readBy };
        });
        if (changed) {
          saveMessagesToLocal(updated);
          updateChatListLastMessagePreview(updated);
        }
        return changed ? updated : prev;
      });
    };
    registerSocketHandler('group:message:read:update', onGroupMessageRead);
    registerSocketHandler('group:message:read', onGroupMessageRead);

    // Helper: apply a reaction change to allMessages in-memory + persist to SQLite (no full reload)
    const applyReactionUpdate = (messageId, updater) => {
      if (!messageId) return;
      // Accept either a single id or an array of candidate ids
      // (canonical messageId, Mongo _id, clientMessageId) — match any.
      const candidates = (Array.isArray(messageId) ? messageId : [messageId])
        .filter(Boolean)
        .map(String);
      if (candidates.length === 0) return;
      const mid = candidates[0];
      const idSet = new Set(candidates);
      setAllMessages(prev => {
        let changed = false;
        const updated = prev.map(m => {
          const isMatch =
            idSet.has(String(m.id || '')) ||
            idSet.has(String(m.serverMessageId || '')) ||
            idSet.has(String(m.tempId || ''));
          if (!isMatch) return m;
          changed = true;
          // Deep-copy each emoji entry, skip invalid keys (numeric "0","1", etc.)
          const copy = {};
          if (m.reactions && typeof m.reactions === 'object' && !Array.isArray(m.reactions)) {
            for (const [k, v] of Object.entries(m.reactions)) {
              if (/^\d+$/.test(k) || !k || k === 'undefined' || k === 'null') continue;
              if (v && Array.isArray(v.users)) {
                copy[k] = { count: v.users.length, users: [...v.users] };
              }
            }
          }
          const newReactions = updater(copy);
          // Sanitize output — only keep valid emoji keys with valid users
          const sanitized = {};
          if (newReactions && typeof newReactions === 'object') {
            for (const [k, v] of Object.entries(newReactions)) {
              if (/^\d+$/.test(k) || !k || k === 'undefined' || k === 'null') continue;
              if (v && Array.isArray(v.users) && v.users.length > 0) {
                sanitized[k] = { count: v.users.length, users: v.users };
              }
            }
          }
          const finalReactions = Object.keys(sanitized).length > 0 ? sanitized : undefined;
          // Persist to SQLite + memory cache
          SqliteWriter.enqueue('updateReactions', { messageId: mid, reactions: finalReactions || null }).catch(() => {});
          ChatCache.updateMessage(chatIdRef.current, mid, { reactions: finalReactions });
          return { ...m, reactions: finalReactions };
        });
        if (!changed) {
          console.log('[Reaction] ⚠️ NO message found for id:', mid, '| total msgs:', prev.length, '| sample ids:', prev.slice(0, 3).map(m => ({ id: m.id, sid: m.serverMessageId, tid: m.tempId })));
        }
        return changed ? updated : prev;
      });
    };

    // Group reaction handler — processes broadcasts from server to all group members.
    // An event whose userId is ME is applied too (it may come from my web
    // browser / another device); it is skipped only while this phone waits for
    // the answer to its own tap. `reactions: []` clears. See utils/reactionSync.
    const onGroupReactionUpdate = (data) => {
      const source = data?.data || data;
      if (!isGroupEvent(source) && !isGroupEvent(data)) return;
      const evt = parseReactionEvent(data);
      const decision = resolveReactionEvent(evt, currentUserIdRef.current);
      if (decision.skip) return;
      if (decision.reactions) {
        applyReactionUpdate(evt.ids, () => decision.reactions);
        return;
      }
      applyReactionUpdate(evt.ids, (reactions) => applyIncrementalReaction(reactions, decision.incremental));
    };
    registerSocketHandler('group:message:reaction:success', onGroupReactionUpdate);
    registerSocketHandler('group:message:reaction:update', onGroupReactionUpdate);
    registerSocketHandler('group:message:reaction', onGroupReactionUpdate);
    registerSocketHandler('group:message:reacted', onGroupReactionUpdate);
    registerSocketHandler('group:message:reaction:response', onGroupReactionUpdate);
    registerSocketHandler('group:reaction', onGroupReactionUpdate);
    registerSocketHandler('group:reaction:update', onGroupReactionUpdate);

    // ── group:message:media:updated — media download status broadcast ──
    const onGroupMessageMediaUpdated = (data) => {
      const source = data?.data || data;
      if (!isGroupEvent(source)) return;
      const messageId = source?.messageId || source?._id;
      if (!messageId) return;
      setAllMessages(prev => {
        const idx = prev.findIndex(m => m.id === messageId || m.serverMessageId === messageId);
        if (idx === -1) return prev;
        const updated = [...prev];
        updated[idx] = {
          ...updated[idx],
          isMediaDownloaded: source?.isMediaDownloaded ?? updated[idx].isMediaDownloaded,
          messageType: source?.messageType || updated[idx].messageType || updated[idx].type,
        };
        return updated;
      });
      // Also persist to SQLite
      ChatDatabase.upsertMessage({
        id: messageId,
        chatId: currentChatId,
        isMediaDownloaded: source?.isMediaDownloaded,
      }).catch(() => {});
    };
    registerSocketHandler('group:message:media:updated', onGroupMessageMediaUpdated);

    // ── 1-on-1 reaction: apply server's authoritative reaction state ──
    // Server emits canonical messageId + _id (and echoes clientMessageId); all
    // are tried. Own events from another device apply; only this phone's own
    // in-flight tap is skipped. `reactions: []` clears. See utils/reactionSync.
    const applyServerReactions = (source) => {
      const chatId = source?.chatId || source?.chat;
      if (chatId && !sameId(chatId, currentChatId)) return;
      const evt = parseReactionEvent(source, source?.action || null);
      if (!evt.ids.length) {
        console.log('[Reaction] ⚠️ No messageId in source:', source);
        return;
      }
      const decision = resolveReactionEvent(evt, currentUserIdRef.current);
      if (decision.skip) return;
      if (decision.reactions) {
        console.log('[Reaction] Applying server reactions for', evt.ids[0], JSON.stringify(decision.reactions));
        applyReactionUpdate(evt.ids, () => decision.reactions);
        return;
      }
      console.log('[Reaction] Applying incremental:', decision.incremental.action, decision.incremental.emoji, 'by', decision.incremental.userId, 'on', evt.ids[0]);
      applyReactionUpdate(evt.ids, (reactions) => applyIncrementalReaction(reactions, decision.incremental));
    };

    // Dedup guard — broadcast and :response fire for the same reaction, only process once
    const reactionDedup = new Map();
    // The action is part of the key: an add followed by a remove within 2s
    // (react, then take it back on the web) is two events, not a duplicate.
    const isReactionDuplicate = (messageId, emoji, userId, action) => {
      const key = `${messageId}|${emoji}|${userId}|${action}`;
      const now = Date.now();
      if (reactionDedup.has(key) && now - reactionDedup.get(key) < 2000) return true;
      reactionDedup.set(key, now);
      // Cleanup old entries
      if (reactionDedup.size > 100) {
        for (const [k, t] of reactionDedup) { if (now - t > 5000) reactionDedup.delete(k); }
      }
      return false;
    };

    // ── Broadcast: message:reaction:added (server sends to ALL users in chat) ──
    const onMessageReactionAdded = (data) => {
      console.log('[Reaction] broadcast added received:', JSON.stringify(data));
      const source = data?.data || data;
      const chatId = source?.chatId || source?.chat;
      if (chatId && !sameId(chatId, currentChatId)) return;
      const mid = source?.messageId || source?.message || source?._id || source?.id;
      const emoji = source?.emoji;
      const uid = source?.userId || source?.user || source?.reactedBy || source?.senderId;
      if (mid && emoji && uid && isReactionDuplicate(mid, emoji, uid, 'add')) return;
      applyServerReactions({ ...source, action: 'add' });
    };
    registerSocketHandler('message:reaction:added', onMessageReactionAdded);
    registerSocketHandler('message:reaction', onMessageReactionAdded);
    registerSocketHandler('message:reaction:update', onMessageReactionAdded);

    // ── Broadcast: message:reaction:removed (server sends to ALL users in chat) ──
    const onMessageReactionRemoved = (data) => {
      console.log('[Reaction] broadcast removed received:', JSON.stringify(data));
      const source = data?.data || data;
      const chatId = source?.chatId || source?.chat;
      if (chatId && !sameId(chatId, currentChatId)) return;
      const mid = source?.messageId || source?.message || source?._id || source?.id;
      const emoji = source?.emoji;
      const uid = source?.userId || source?.user || source?.reactedBy || source?.senderId;
      if (mid && emoji && uid && isReactionDuplicate(mid, emoji, uid, 'remove')) return;
      applyServerReactions({ ...source, action: 'remove' });
    };
    registerSocketHandler('message:reaction:removed', onMessageReactionRemoved);

    // ── :response events — also handled with dedup guard ──
    const onReactionAddResponse = (data) => {
      console.log('[Reaction] add:response received:', JSON.stringify(data));
      const source = data?.data || data;
      const mid = source?.messageId || source?._id || source?.id;
      const emoji = source?.emoji;
      const uid = source?.userId || source?.user || source?.senderId;
      if (mid && emoji && uid && isReactionDuplicate(mid, emoji, uid, 'add')) return;
      applyServerReactions({ ...source, action: 'add' });
    };
    registerSocketHandler('message:reaction:add:response', onReactionAddResponse);

    const onReactionRemoveResponse = (data) => {
      console.log('[Reaction] remove:response received:', JSON.stringify(data));
      const source = data?.data || data;
      const mid = source?.messageId || source?._id || source?.id;
      const emoji = source?.emoji;
      const uid = source?.userId || source?.user || source?.senderId;
      if (mid && emoji && uid && isReactionDuplicate(mid, emoji, uid, 'remove')) return;
      applyServerReactions({ ...source, action: 'remove' });
    };
    registerSocketHandler('message:reaction:remove:response', onReactionRemoveResponse);

    const onMessageDeleteEveryone = (data) => {
      console.log('🧪 [B:SOCKET:DELETE:RECV]', {
        event: 'message:delete:everyone',
        raw: data,
      });
      const source = data?.data || data;
      const messageId = source?.messageId || source?._id || source?.id;
      const chatId = source?.chatId || source?.chat || source?.roomId;
      const gid = source?.groupId || source?.group?._id || source?.group;
      // Match by chatId OR groupId (group deletes may arrive on generic events)
      if (!sameId(chatId, currentChatId) && !sameId(gid, currentChatId) && !sameId(gid, groupOwnId)) return;
      handleDeleteMessage(messageId, true, { deletedBy: source?.deletedBy || source?.senderId || source?.userId });
    };
    registerSocketHandler('message:delete:everyone', onMessageDeleteEveryone);

    const onMessageDeleteMe = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId || source?._id || source?.id;
      const chatId = source?.chatId || source?.chat || source?.roomId;
      const deletedBy = source?.deletedBy;
      const isDeleteForEveryone = (
        source?.deleteForEveryone === true ||
        source?.deleted === true ||
        source?.deleteFor === 'everyone' ||
        source?.delete_type === 'everyone'
      );
      if (isDeleteForEveryone) return;
      if (!sameId(chatId, currentChatId)) return;
      if (!deletedBy || sameId(deletedBy, currentUserIdRef.current)) {
        handleDeleteMessage(messageId, false, { deletedBy });
      }
    };
    registerSocketHandler('message:delete:me', onMessageDeleteMe);

    // "Delete for me" done on another device of this user. SQLite + chat-list
    // preview are handled app-wide (RealtimeChatContext → utils/hiddenMessageSync);
    // here the open chat just drops the row.
    const onMessageHidden = (data) => {
      const source = data?.data || data;
      if (!source || source.status === false || source.success === false) return;
      const messageId = source?.messageId || source?._id || source?.id;
      const chatId = source?.chatId || source?.groupId || source?.chat || source?.roomId;
      const deletedBy = source?.deletedBy || source?.userId || null;
      if (!messageId) return;
      if (deletedBy && !sameId(deletedBy, currentUserIdRef.current)) return;
      if (chatId && !sameId(chatId, currentChatId) && !sameId(chatId, groupOwnId)) return;
      handleDeleteMessage(messageId, false, { deletedBy: deletedBy || currentUserIdRef.current });
    };
    registerSocketHandler('message:hidden', onMessageHidden);

    const onMessageDeleted = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId || source?._id || source?.id;
      const chatIdInPayload = source?.chatId || source?.chat || source?.roomId;
      const gidInPayload = source?.groupId || source?.group?._id || source?.group;
      const deleteFor = source?.deleteFor || source?.delete_type || (source?.isDeletedForEveryone ? 'everyone' : 'me') || 'everyone';
      // Match by chatId OR groupId
      const matchesChat = chatIdInPayload ? sameId(chatIdInPayload, currentChatId) : false;
      const matchesGroup = gidInPayload ? (sameId(gidInPayload, currentChatId) || sameId(gidInPayload, groupOwnId)) : false;
      if (!messageId || (!matchesChat && !matchesGroup && chatIdInPayload)) return;
      handleDeleteMessage(messageId, deleteFor === 'everyone', { deletedBy: source?.deletedBy || source?.senderId || source?.userId });
    };
    registerSocketHandler('message:deleted', onMessageDeleted);

    const onMessageDeleteSync = (data) => {
      const source = data?.data || data;
      const messageId = source?.messageId || source?._id || source?.id;
      const chatIdInPayload = source?.chatId || source?.chat || source?.roomId;
      if (!messageId || (chatIdInPayload && !sameId(chatIdInPayload, currentChatId))) return;
      handleDeleteMessage(messageId, false, { deletedBy: source?.deletedBy || source?.senderId || source?.userId });
    };
    registerSocketHandler('message:delete:sync', onMessageDeleteSync);

    const onMessageDeleteEveryoneResponse = async (data) => {
      const source = data?.data || data || {};

      if (source?.status === false || source?.success === false) {
        // ROLLBACK (CANNOT_DELETE_FOR_EVERYONE / DELETE_TIMEOUT): restore the
        // optimistically-deleted message from its snapshot + drop the tombstone.
        const failedId = source?.messageId || source?._id || source?.id;
        const snapKey = failedId != null ? String(failedId) : null;
        const snapshot = snapKey ? pendingDeleteSnapshotsRef.current[snapKey] : null;
        if (snapshot) {
          delete pendingDeleteSnapshotsRef.current[snapKey];
          await removeDeletedTombstone(failedId);
          const restored = { ...snapshot, isDeleted: false, deletedFor: null, deletedBy: null, placeholderText: null };
          // Directly un-delete in SQLite (upsert can only RAISE is_deleted).
          ChatDatabase.restoreDeletedMessage(failedId, restored).catch(() => {});
          setAllMessages(prev => {
            const exists = prev.some(m =>
              sameId(m.serverMessageId, failedId) || sameId(m.id, failedId) || sameId(m.tempId, failedId)
            );
            if (exists) {
              return prev.map(m => {
                const isMatch = sameId(m.serverMessageId, failedId) || sameId(m.id, failedId) || sameId(m.tempId, failedId);
                return isMatch ? restored : m;
              });
            }
            return [...prev, restored];
          });
        }
        const code = source?.code || source?.error;
        Alert.alert('Delete failed', source?.message || (code ? String(code) : 'Failed to delete message for everyone'));
        return;
      }
      const messageId = source?.messageId || source?._id || source?.id;
      if (messageId) delete pendingDeleteSnapshotsRef.current[String(messageId)];
      const responseChatId = source?.chatId || source?.chat || source?.roomId;
      const isDeleteForEveryone = (
        source?.deleteForEveryone === true ||
        source?.deleted === true ||
        source?.deleteFor === 'everyone' ||
        source?.delete_type === 'everyone'
      );
      if (!messageId || !responseChatId || !isDeleteForEveryone) {
        console.warn('message:delete:everyone:response invalid payload', source);
        return;
      }
      const deletedBy = source?.deletedBy || source?.senderId || source?.userId || currentUserIdRef.current;
      const normalizedResponseChatId = normalizeId(responseChatId);
      if (sameId(normalizedResponseChatId, currentChatId)) {
        handleDeleteMessage(messageId, true, { deletedBy });
        return;
      }
      const result = await applyDeleteEveryoneToChatStorage(normalizedResponseChatId, messageId, { deletedBy });
      if (!result?.ok) {
        console.warn('message:delete:everyone:response local storage update failed', {
          chatId: normalizedResponseChatId,
          messageId,
          reason: result?.reason,
        });
      }
    };
    registerSocketHandler('message:delete:everyone:response', onMessageDeleteEveryoneResponse);

    const onMessageDeleteResponse = async (data) => {
      console.log('🧪 [B:SOCKET:DELETE:RECV]', {
        event: 'message:delete:response',
        raw: data,
      });

      const source = data?.data || data || {};
      const messageId = source?.messageId || source?._id || source?.id;
      const responseChatId = source?.chatId || source?.chat || source?.roomId;
      const isDeleteForEveryone = (
        source?.deleteForEveryone === true ||
        source?.deleted === true ||
        source?.deleteFor === 'everyone' ||
        source?.delete_type === 'everyone'
      );

      if (!messageId || !responseChatId || !isDeleteForEveryone) {
        return;
      }

      const deletedBy = source?.deletedBy || source?.senderId || source?.userId || currentUserIdRef.current;
      const normalizedResponseChatId = normalizeId(responseChatId);

      if (sameId(normalizedResponseChatId, currentChatId)) {
        handleDeleteMessage(messageId, true, { deletedBy });
        return;
      }

      await applyDeleteEveryoneToChatStorage(normalizedResponseChatId, messageId, { deletedBy });
    };
    registerSocketHandler('message:delete:response', onMessageDeleteResponse);

    const onMessageDeleteMeResponse = (data) => {
      if (data.status === false) Alert.alert("Error", data.message || "Failed to delete message");
    };
    registerSocketHandler('message:delete:me:response', onMessageDeleteMeResponse);

    const onPresenceUpdate = (data) => {
      if (data.userId === chatData.peerUser._id || data?.data?.userId === chatData.peerUser._id) {
        applyPresenceState(data);
      }
    };
    registerSocketHandler('presence:update', onPresenceUpdate);

    const onPresenceGetResponse = (data) => {
      if (data.userId === chatData.peerUser._id || data?.data?.userId === chatData.peerUser._id) {
        applyPresenceState(data);
      }
    };
    registerSocketHandler('presence:get:response', onPresenceGetResponse);

    const onPresenceStatusResponse = (data) => {
      if (data.userId === chatData.peerUser._id || data?.data?.userId === chatData.peerUser._id) {
        applyPresenceState(data);
      }
    };
    registerSocketHandler('presence:status:response', onPresenceStatusResponse);

    const onPresenceManualUpdated = (data) => {
      const sourceUserId = data.userId || data?.data?.userId;
      if (sourceUserId === chatData.peerUser._id) {
        applyPresenceState(data);
      }
    };
    registerSocketHandler('presence:manual:updated', onPresenceManualUpdated);

    const onUserOnline = (data) => {
      console.log("user:online", data);
      if (data.userId === chatData.peerUser._id) { 
        setUserStatus(PRESENCE_STATUS.ONLINE);
        setLastSeen(null); 
      }
    };
    registerSocketHandler('user:online', onUserOnline);

    const onUserOffline = (data) => {
      console.log("user:offline", data);
      if (data.userId === chatData.peerUser._id) {
        setUserStatus(PRESENCE_STATUS.OFFLINE);
        // No fabricated "now": without a real timestamp keep the previous
        // lastSeen (the presence:get/mirror path supplies the true one).
        const ls = data.lastSeen || data?.data?.lastSeen || null;
        if (ls) setLastSeen(ls);
      }
    };
    registerSocketHandler('user:offline', onUserOffline);

    // Typing event handlers — support both 1:1 and group chats
    const isGroupChat = chatData.chatType === 'group' || chatData.isGroup;
    const matchesTypingSender = (senderId, chatIdInPayload) => {
      if (!senderId || String(senderId) === String(currentUserIdRef.current)) return false;
      const chatIdMatch = chatIdInPayload && (
        chatIdInPayload === currentChatId ||
        chatIdInPayload === chatData.groupId ||
        chatIdInPayload === chatData.group?._id
      );
      if (isGroupChat) {
        // For groups: any other member typing in this group chat
        return chatIdMatch;
      }
      // For 1:1: match peer user
      return chatData.peerUser?._id && senderId === chatData.peerUser._id &&
        (!chatIdInPayload || chatIdInPayload === currentChatId);
    };

    const startPeerTyping = () => {
      setIsPeerTyping(true);
      if (peerTypingTimeoutRef.current) clearTimeout(peerTypingTimeoutRef.current);
      peerTypingTimeoutRef.current = setTimeout(() => {
        setIsPeerTyping(false);
        peerTypingTimeoutRef.current = null;
      }, TYPING_TIMEOUT);
    };

    const stopPeerTyping = () => {
      setIsPeerTyping(false);
      if (peerTypingTimeoutRef.current) {
        clearTimeout(peerTypingTimeoutRef.current);
        peerTypingTimeoutRef.current = null;
      }
    };

    const onTypingStart = (data) => {
      const senderId = data.userId || data.senderId || data.from;
      const chatIdInPayload = data.chatId || data.groupId || data.roomId;
      if (matchesTypingSender(senderId, chatIdInPayload)) startPeerTyping();
    };
    registerSocketHandler('typing:start', onTypingStart);
    if (isGroupChat) {
      registerSocketHandler('group:typing:started', onTypingStart);
      registerSocketHandler('group:typing:start', onTypingStart);
    }

    const onTypingStop = (data) => {
      const chatIdInPayload = data.chatId || data.groupId || data.roomId;
      if (chatIdInPayload && (chatIdInPayload === currentChatId || chatIdInPayload === chatData.groupId || chatIdInPayload === chatData.group?._id)) {
        stopPeerTyping();
      }
    };
    registerSocketHandler('typing:stop', onTypingStop);
    if (isGroupChat) {
      registerSocketHandler('group:typing:stopped', onTypingStop);
      registerSocketHandler('group:typing:stop', onTypingStop);
    }

    // Handle recording as typing
    const onTypingRecording = (data) => {
      const senderId = data.userId || data.senderId || data.from;
      const chatIdInPayload = data.chatId || data.groupId || data.roomId;
      if (matchesTypingSender(senderId, chatIdInPayload)) startPeerTyping();
    };
    registerSocketHandler('typing:recording', onTypingRecording);

    const onTypingRecordingUpdate = (data) => {
      const senderId = data.userId || data.senderId || data.from;
      const chatIdInPayload = data.chatId || data.groupId || data.roomId;
      if (matchesTypingSender(senderId, chatIdInPayload)) startPeerTyping();
    };
    registerSocketHandler('typing:recording:update', onTypingRecordingUpdate);

    const onDisconnect = () => {
      setUserStatus(PRESENCE_STATUS.OFFLINE);
      setIsPeerTyping(false); // Reset typing state on disconnect
      stopHeartbeat();
      setTimeout(() => { if (isComponentMounted.current) checkAndReconnectSocket(); }, 2000);
    };
    registerSocketHandler('disconnect', onDisconnect);

    const onConnect = () => {
      reconnectAttempts.current = 0;
      requestUserPresence();
      flushQueuedManualPresence();
      flushQueuedMediaStatusUpdates();
      startHeartbeat();
      markUserOnline("socket-connect");
      socket.emit('chat:join', { chatId: currentChatId, userId: currentUserIdRef.current });
      socket.emit('user:status', { userId: currentUserIdRef.current, status: 'online', chatId: currentChatId });
      // pendingInitialFetch = the on-open fetch for an EMPTY local chat never
      // emitted (cold start, socket was still connecting). It must be the FULL
      // fetch here — initializeChat may have already finished (setting
      // initialLoadDoneRef), and a seq-delta over an empty local store is not
      // guaranteed to backfill history.
      const owesInitialFetch = pendingInitialFetchRef.current;
      if (owesInitialFetch || !initialLoadDoneRef.current) {
        const emitted = fetchAndSyncMessagesViaSocket(currentChatId, { limit: SOCKET_FETCH_LIMIT });
        if (emitted) {
          pendingInitialFetchRef.current = false;
          _lastChatSyncAt.set(currentChatId, Date.now());
        }
      } else {
        fetchAndSyncMessagesViaSocket(currentChatId, { limit: SOCKET_FETCH_LIMIT, syncOnly: true });
      }
    };
    registerSocketHandler('connect', onConnect);

    const onChatClearedMe = (data) => {
      const source = data?.data || data || {};
      const targetChatId = source?.chatId || source?.chat || source?.roomId;
      if (!targetChatId) return;
      applyChatClearedLocally(targetChatId, 'me');
    };
    registerSocketHandler('chat:cleared:me', onChatClearedMe);

    const onChatClearedEveryone = (data) => {
      const source = data?.data || data || {};
      const targetChatId = source?.chatId || source?.chat || source?.roomId;
      if (!targetChatId) return;
      applyChatClearedLocally(targetChatId, 'everyone');
    };
    registerSocketHandler('chat:cleared:everyone', onChatClearedEveryone);
  }, [
    chatData.peerUser,
    removeSocketListeners,
    requestUserPresence,
    checkAndReconnectSocket,
    applyPresenceState,
    flushQueuedManualPresence,
    flushQueuedMediaStatusUpdates,
    startHeartbeat,
    stopHeartbeat,
    markUserOnline,
    updateMessageStatus,
    mergeMessagesIntoState,
    replaceMessagesForChat,
    applyDeleteEveryoneToChatStorage,
    applyMediaDownloadedStateLocally,
    getOrCreateDeviceId,
    queueMediaStatusUpdate,
    saveMessagesToLocal,
    applyChatClearedLocally,
    setMutationCursor,
    removeDeletedTombstone,
  ]);

  const removeDuplicateMessages = useCallback((messagesArr) => {
    const seen = new Set();
    return messagesArr.filter((msg) => {
      const ids = [msg.serverMessageId, msg.id, msg.tempId].filter(Boolean).map(String);
      if (ids.length === 0) return true; // no IDs → keep (can't dedup)
      if (ids.some(id => seen.has(id))) return false;
      ids.forEach(id => seen.add(id));
      return true;
    });
  }, []);

  const updateMessageStatus = useCallback(async (tempId, status, serverData = null) => {
    const normalizedStatus = normalizeMessageStatus(status) || status;
    // A terminal server refusal is authoritative for this clientMessageId: it
    // overrides the T-A-12 "already accepted" guard (fooled by the media
    // pipeline's client-minted msg_ id); only a real server seq still wins.
    const forceFailed = normalizedStatus === 'failed' && serverData?.refused === true;
    if (normalizedStatus === 'failed') console.warn('[FAILED-TRACE] updateMessageStatus', { tempId, forced: forceFailed });
    const serverMessageId = forceFailed ? null : (serverData?.messageId || serverData?._id);
    // Server-allocated per-chat seq from the send ack — kept on the row so this
    // device's own messages are never seq-less (see acknowledgeMessage).
    const serverSeq = Number(serverData?.seq ?? serverData?.data?.seq);
    const hasServerSeq = Number.isFinite(serverSeq) && serverSeq > 0;
    // T-A-01: a delivered/seen receipt that beat this ack matched no row (the row
    // had no server id). ChatDatabase remembers it for 60 s; lift the ack's
    // 'sent' with it so the bubble does not sit on one tick (forward-only).
    let effectiveStatus = normalizedStatus;
    if (serverMessageId && normalizedStatus === 'sent') {
      try {
        const early = ChatDatabase.peekEarlyReceipt([serverMessageId, tempId]);
        if (early) effectiveStatus = mergeStatus('sent', early);
      } catch { /* best-effort */ }
    }

    // Do NOT update status for messages that are scheduled/processing/cancelled/failed
    // These statuses are managed by their own dedicated handlers
    const PROTECTED_STATUSES = new Set(['scheduled', 'processing', 'cancelled', 'failed']);

    // Check if this message is in scheduledMessages (protected from delivery/read updates)
    const checkId = serverMessageId || tempId;
    if (checkId) {
      const scheduled = scheduledMessagesRef.current || [];
      const isProtected = scheduled.some(m =>
        PROTECTED_STATUSES.has(m.status) &&
        (m.id === checkId || m.serverMessageId === checkId || m.tempId === checkId)
      );
      if (isProtected && (normalizedStatus === 'delivered' || normalizedStatus === 'seen' || normalizedStatus === 'read')) {
        return; // Block delivery/read/seen for scheduled/processing/cancelled/failed messages
      }
    }

    // INSTANT UI: update status in state immediately (no flicker)
    // Mirrors the SQLite guard in ChatDatabase.updateMessageStatus so the live
    // ticks and the persisted truth agree.
    const STATUS_OWNED_BY_HANDLERS = new Set(['scheduled', 'processing', 'cancelled']);
    setAllMessages(prev => {
      let changed = false;
      const updated = prev.map(m => {
        const isMatch = (tempId && (m.id === tempId || m.tempId === tempId)) ||
                        (serverMessageId && (m.id === serverMessageId || m.serverMessageId === serverMessageId));
        if (!isMatch) return m;

        // Never downgrade a live message: a late 'delivered' must not undo 'seen',
        // a stale 'sent' must not undo 'delivered', etc. 'failed' is the one
        // exception (an error state may replace a higher one), and scheduled/
        // processing/cancelled are owned by their dedicated handlers.
        let nextStatus = effectiveStatus;
        if (effectiveStatus !== 'failed') {
          if (STATUS_OWNED_BY_HANDLERS.has(m.status)) {
            nextStatus = m.status;
          } else if (getMessageStatusPriority(effectiveStatus) < getMessageStatusPriority(m.status)) {
            nextStatus = m.status;
          }
        } else if (forceFailed && !STATUS_OWNED_BY_HANDLERS.has(m.status)) {
          // Only real server proof outranks a refusal: a seq, or a server id
          // (the media pipeline's own `msg_…` id proves nothing).
          const sidF = String(m.serverMessageId || '');
          const realIdF = m.synced && sidF && !/^(msg_|temp_)/i.test(sidF);
          nextStatus = (Number(m.seq) > 0 || realIdF) ? m.status : 'failed';
        } else if (!STATUS_OWNED_BY_HANDLERS.has(m.status)) {
          // T-A-12: a late 'failed' (duplicate path, rejected socket ack while the
          // REST outbox succeeded) must not downgrade a row the server accepted.
          const sidP = String(m.serverMessageId || '');
          const hasProof = Boolean((sidP && !/^(msg_|temp_)/i.test(sidP) && m.synced) || Number(m.seq) > 0);
          nextStatus = mergeStatus(m.status, 'failed', { hasServerProof: hasProof });
        }

        const needsIdSync = !!serverMessageId &&
          (m.serverMessageId !== serverMessageId || m.id !== serverMessageId || !m.synced);
        const needsSeq = hasServerSeq && !(Number(m.seq) > 0);
        if (nextStatus === m.status && !needsIdSync && !needsSeq) return m;

        changed = true;
        return {
          ...m,
          status: nextStatus,
          ...(serverMessageId ? { serverMessageId, id: serverMessageId, synced: true } : {}),
          ...(needsSeq ? { seq: serverSeq } : {}),
        };
      });
      return changed ? updated : prev;
    });

    // Same forward-only tick (and id swap) into the in-memory ChatCache, which
    // paints the thread first when it is reopened — a tick applied only to state
    // came back as a stale spinner / single tick on reopen.
    try {
      const cid = chatIdRef.current;
      const keys = [serverMessageId, tempId].filter(Boolean).map(String);
      const cached = cid ? (ChatCache.getMessages(cid) || []).find((m) => keys.some((k) => (
        String(m.id || '') === k || String(m.serverMessageId || '') === k || String(m.tempId || '') === k
      ))) : null;
      const cachedSid = String(cached?.serverMessageId || '');
      const cachedRealId = Boolean(cached?.synced && cachedSid && !/^(msg_|temp_)/i.test(cachedSid));
      if (cached && forceFailed && !(Number(cached.seq) > 0) && !cachedRealId) {
        ChatCache.updateMessage(cid, cached.id, { status: 'failed' });
      } else if (cached && effectiveStatus !== 'failed' && !STATUS_OWNED_BY_HANDLERS.has(cached.status)
        && getMessageStatusPriority(effectiveStatus) >= getMessageStatusPriority(cached.status)) {
        ChatCache.updateMessage(cid, cached.id, {
          status: effectiveStatus,
          ...(serverMessageId ? { serverMessageId, id: serverMessageId, synced: true } : {}),
        });
      }
    } catch { /* cache is a paint accelerator only */ }

    // Background: persist to SQLite
    if (serverMessageId && tempId && serverMessageId !== tempId) {
      // AWAITED: the refresh below must read the swapped row. Fired and
      // forgotten, it queued behind the chat-open sync writes, the refresh read
      // the stale `temp_… / sent` row and put it back on screen — the bubble
      // then sat on a spinner / one tick for good, because every later receipt
      // is addressed to the server id that row no longer carried.
      try {
        await ChatDatabase.acknowledgeMessage(tempId, serverMessageId, hasServerSeq ? serverSeq : null);
      } catch { /* the merge in refreshMessagesFromDB still keeps the live id */ }
      const tempReply = await ChatDatabase.getReplyData(tempId);
      if (tempReply) {
        ChatDatabase.saveReplyData(serverMessageId, tempReply).catch(() => {});
      }
    }

    const targetId = serverMessageId || tempId;
    if (forceFailed && tempId) {
      ChatDatabase.markSendRefused(tempId).catch(() => {});
    } else if (targetId) {
      SqliteWriter.enqueue('updateMessageStatus', { id: targetId, status: effectiveStatus }).catch(() => {});
    }

    // Re-read SQLite only when the row's IDENTITY changed (the ack swapped the
    // temp id for the server id — the DB is where the two rows reconcile). A
    // plain tick change (sent → delivered → seen) is already applied to state
    // above and persisted through SqliteWriter; re-reading and re-enriching the
    // whole window on each of those was the largest remaining JS-thread cost
    // after a send (SQLite round trips on every receipt, measured on device).
    if (serverMessageId && tempId && serverMessageId !== tempId) {
      refreshMessagesFromDB();
    }

    // Update chat list preview
    const currentMsgs = allMessagesRef.current || [];
    if (currentMsgs.length > 0) {
      updateChatListLastMessagePreview(currentMsgs);
    }
  }, [
    normalizeMessageStatus,
    getMessageStatusPriority,
    refreshMessagesFromDB,
    updateChatListLastMessagePreview,
  ]);

  // T-A-21: the OutboxWorker (REST drain) acks in the provider, which cannot reach
  // this hook's in-memory rows. It announces the ack; if the row is on screen
  // here, apply the same update the socket ack path does (id swap + 'sent' + seq).
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener('chat:outbox:acked', (evt) => {
      const clientId = evt?.clientMessageId;
      const serverId = evt?.serverMessageId;
      if (!clientId || !serverId) return;
      const rows = allMessagesRef.current || [];
      if (!rows.some((m) => m.id === clientId || m.tempId === clientId)) return;
      updateMessageStatus(clientId, 'sent', { messageId: serverId, seq: evt?.seq });
    });
    return () => sub.remove();
  }, [updateMessageStatus]);

  const sendMessageViaSocket = useCallback((payload, tempId) => {
    return new Promise(async (resolve, reject) => {
      try {
        // SAFETY NET (backend VALIDATION_ERROR fix): never emit a media
        // message whose upload didn't complete. A "temp_*" mediaId is the
        // optimistic placeholder — the real mediaId only exists after a
        // successful upload. Blocks EVERY emit path (send, resend, offline
        // replay) — the message stays local as 'failed' instead.
        // The server's rule: a 24-hex mediaId, or for an album a 24-hex
        // mediaId on EVERY item. A locally minted "msg_…" id, a temp_ id or a
        // message UUID is not a media reference (and `document` is media too).
        const refProblem = mediaRefProblem(payload);
        if (refProblem) {
          console.warn('[send:media:blocked]', { messageType: payload?.messageType, tempId, reason: refProblem });
          updateMessageStatus(tempId, 'failed');
          return reject(new Error('media upload incomplete — message kept local'));
        }

        const isGroupPayload = payload?.chatType === 'group' || payload?.groupId;
        const isReplyPayload = Boolean(payload?.replyToMessageId);
        const isQuotePayload = Boolean(payload?.quotedMessageId && payload?.quotedText);
        // message:reply for 1-on-1 replies, message:quote for 1-on-1 quotes with embedded text,
        // group:message:send for groups (reply/quote data embedded in payload)
        const sendEvent = isGroupPayload
          ? 'group:message:send'
          : isQuotePayload
            ? 'message:quote'
            : isReplyPayload
              ? 'message:reply'
              : 'message:send';

        // Track tempId for reply/quote response handlers (server responses lack tempId)
        if (sendEvent === 'message:reply' || sendEvent === 'message:quote') {
          pendingReplyTempIdRef.current = tempId;
        }

        // The server now echoes both the canonical messageId AND the
        // clientMessageId (== our tempId) in the ack. Match on
        // clientMessageId to be 100% certain we're updating the right
        // optimistic row, then write `server_message_id` to SQLite.
        const reconcile = (ack) => {
          const ackData = ack?.data || ack || {};
          const serverMessageId =
            ackData.messageId || ackData._id || ack?.messageId || ack?._id;
          const ackClientId =
            ackData.clientMessageId || ack?.clientMessageId ||
            ackData.tempId          || ack?.tempId          || null;
          // Trust the echo when present; otherwise fall back to our own
          // tempId (server may be older and not echoing yet).
          const targetTempId = ackClientId || tempId;
          if (!serverMessageId || !targetTempId) return;
          updateMessageStatus(targetTempId, 'sent', { messageId: serverMessageId, ...ackData });
          // Step 37: a live share needs the server id for location:live:update.
          if (payload?.location?.kind === 'live') onLiveShareAcked(targetTempId, serverMessageId, ack);
          // SQLite — swap `id = temp_xxx` for the canonical `server_message_id`
          // so all future actions (reply / react / read / edit / delete) use
          // the server-recognized id, not the temp one.
          ChatDatabase.acknowledgeMessage(targetTempId, serverMessageId, ackData?.seq ?? null).catch(() => {});
          // Socket delivered it — drop the durable outbox row so the REST drain
          // worker never re-sends. (Server dedupes on (chatId, clientMessageId)
          // anyway, but removing it keeps the happy path socket-only.)
          ChatDatabase.outboxRemove(targetTempId).catch(() => {});
        };

        // Shared ack handler — runs for both the live emit and the queued
        // (offline) replay that flushPendingEmitQueue fires on reconnect.
        const onAck = (response) => {
          // Refusal FIRST: the server's refusal ack is {status:false, data:{code,…}}
          // — it carries `data`, so a data-first success test swallowed every
          // refusal and left the bubble on a lying single tick.
          const refused = Boolean(response) && (response.status === false || response.success === false);
          if (!refused && response && (response.status === true || response.success === true || response.data)) {
            reconcile(response);
            return resolve(response);
          } else if (refused) {
            // The server's reason used to die inside the reject() — and because
            // the online path resolves optimistically before the ack lands,
            // nothing was ever attached to catch it. A rejected send left a red
            // retry icon with no way to find out why.
            const refusal = readSendRefusal(response);
            console.warn('[send:ack:rejected]', sendEvent, {
              messageType: payload?.messageType,
              tempId,
              code: refusal?.code || null,
              message: refusal?.message || null,
              retryable: refusal?.retryable ?? null,
              errors: response?.errors || response?.data?.errors || null,
            });
            // Terminal (e.g. MEDIA_REF_REQUIRED): replaying the same payload
            // can never succeed — drop any durable outbox copy too.
            if (refusal?.terminal) {
              ChatDatabase.outboxRemove(tempId, { acked: false }).catch(() => {});
              // The delivery watchdog must not silently re-emit a refused media send.
              delete pendingMediaEmitRef.current[tempId];
              mediaReemitTriedRef.current.add(tempId);
            }
            // A RETRYABLE refusal is not a failure yet when something resends it
            // on its own: the media delivery watchdog re-emits once, a text's
            // outbox row is replayed. Showing "Failed • Tap to retry" there
            // flashed a Retry that turned into a tick a moment later (share
            // into a chat). Only a terminal refusal, or one with no automatic
            // retry left, goes red.
            const autoRetry = !refusal?.terminal && (
              (Boolean(pendingMediaEmitRef.current[tempId]) && !mediaReemitTriedRef.current.has(tempId))
              || outboxBackedRef.current.has(tempId)
            );
            if (autoRetry) {
              updateMessageStatus(tempId, 'sending');
            } else {
              // The server said no to THIS emit and nothing will resend it: that
              // is final, even when the row already looks uploaded/✓ locally.
              updateMessageStatus(tempId, 'failed', { refused: true });
              if (payload?.location?.kind === 'live') onLiveShareFailed(tempId);
            }
            const refusedErr = new Error(response.message || 'send failed');
            refusedErr.autoRetry = autoRetry; // callers must not paint it failed
            return reject(refusedErr);
          } else {
            reconcile(response);
            const serverMessageId = response?.messageId || response?._id;
            if (serverMessageId) return resolve(response);
            return resolve({ status: true, noAck: true });
          }
        };

        // clientMessageId is the explicit idempotency key the server stores on the
        // doc and echoes back. `tempId` is kept as a legacy alias. Because it
        // dedupes server-side, replaying a queued message after reconnect can
        // never create a duplicate.
        const emitPayload = {
          ...payload,
          clientMessageId: tempId,
          tempId,
          // Local-first contract aliases (additive, non-breaking). The backend
          // accepts either spelling; emitting both keeps the wire self-describing
          // across all three packages. See repo-root MESSAGING_CONTRACT.md.
          clientId: tempId,
          content: payload?.text ?? '',
          type: payload?.messageType,
        };

        const socket = socketRef.current || getSocket();
        if (!socket || !isSocketConnected()) {
          // OFFLINE — do NOT drop the message (the old behaviour: it was marked
          // 'failed' and lost, the root cause of "messages I sent never reached
          // the other device"). Instead QUEUE it: emitSocketEvent buffers it in
          // pendingEmitQueue and replays it — WITH this same ack — the instant the
          // socket reconnects. Keep it visibly 'sending' (clock); it flips to
          // 'sent' once the queued emit flushes and the ack returns.
          console.warn('⚠️ sendMessageViaSocket: socket offline → queued for reconnect');
          updateMessageStatus(tempId, 'sending');
          emitSocketEvent(sendEvent, emitPayload, onAck);
          return resolve({ status: true, queued: true });
        }

        // ONLINE — keep the honest 'sending' clock until the server confirms.
        // The single tick comes from the ack (inline callback or the global
        // message:sent:ack / group:message:sent event handlers); a pre-ack
        // 'sent' lied whenever the server never stored the message, and for
        // groups there was no retry path behind it.
        updateMessageStatus(tempId, 'sending');
        socket.emit(sendEvent, emitPayload, onAck);
        resolve({ status: true, optimistic: true });
      } catch (err) {
        console.error("❌ sendMessageViaSocket error:", err);
        updateMessageStatus(tempId, 'failed');
        return reject(err);
      }
    });
  }, [updateMessageStatus]);

  /* ========== Text send flow ========== */
  const handleSendText = useCallback(async (mentions) => {
    if (!text.trim()) return;
    if (amNotGroupMemberRef.current) return; // left / removed from group — can't send

    const tempId = `temp_${Date.now()}_${Math.random()}`;
    const timestamp = new Date().toISOString();
    sentTempIdsRef.current.add(tempId);

    const isGrpSend = chatData.chatType === 'group' || chatData.isGroup;
    const mentionsArray = Array.isArray(mentions) && mentions.length > 0 ? mentions : undefined;

    // Build reply metadata if replying
    const currentReply = replyTarget;
    const replyToMsgId = currentReply
      ? (currentReply.serverMessageId || currentReply.id || currentReply.tempId)
      : null;
    // Resolve reply sender name — in 1-on-1 chats, senderName may be missing
    let resolvedReplySenderName = currentReply?.senderName || null;
    if (!resolvedReplySenderName && currentReply?.senderId) {
      if (sameId(currentReply.senderId, currentUserIdRef.current)) {
        resolvedReplySenderName = currentUserNameRef.current || 'You';
      } else if (chatData?.peerUser?.fullName) {
        resolvedReplySenderName = chatData.peerUser.fullName;
      } else if (groupMembersMapRef.current?.[currentReply.senderId]?.fullName) {
        resolvedReplySenderName = groupMembersMapRef.current[currentReply.senderId].fullName;
      }
    }
    const quotedText = currentReply
      ? (currentReply.isDeleted ? 'This message was deleted' : (currentReply.text || ''))
      : null;
    // Media quote thumbnail: pick a SERVER http(s) poster (receivers can't
    // load our local file:// paths, and a raw video URL paints black in
    // <Image>). Albums are represented by their first item.
    const replyThumbUrl = (() => {
      if (!currentReply) return null;
      const isVideoFileUrl = (u) =>
        /\.(mp4|mov|m4v|webm|mkv|avi|3gp)(\?|$)/i.test(String(u || '')) ||
        /\/uploads\/chat\/video\//i.test(String(u || ''));
      const first = Array.isArray(currentReply.mediaItems) && currentReply.mediaItems.length
        ? currentReply.mediaItems[0]
        : null;
      const cands = first
        ? [first.mediaThumbnailUrl, first.mediaUrl]
        : [currentReply.mediaThumbnailUrl, currentReply.previewUrl, currentReply.mediaUrl];
      return cands.find((u) => u && /^https?:\/\//i.test(String(u)) && !isVideoFileUrl(u)) || null;
    })();
    const replyMeta = currentReply ? {
      replyToMessageId: replyToMsgId,
      replyPreviewText: quotedText,
      replyPreviewType: currentReply.type || 'text',
      replySenderName: resolvedReplySenderName,
      replySenderId: currentReply.senderId || null,
      ...(replyThumbUrl ? { replyPreviewThumbnail: replyThumbUrl } : {}),
    } : {};

    const payload = {
      receiverId: isGrpSend ? null : (chatData.peerUser?._id || null),
      messageType: "text",
      chatType: chatData.chatType || 'private',
      text: text.trim(),
      mediaUrl: '',
      mediaMeta: {},
      forwardedFrom: null,
      chatId: chatIdRef.current,
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      tempId,
      createdAt: timestamp,
      ...(isGrpSend && { groupId: chatData.groupId || chatData.group?._id || chatIdRef.current }),
      ...(mentionsArray && { mentions: mentionsArray }),
      // Reply data — include full preview so receivers can display it without lookup
      ...(replyToMsgId && {
        replyToMessageId: replyToMsgId,
        replyTo: {
          _id: replyToMsgId,
          text: quotedText || '',
          messageType: currentReply?.type || 'text',
          senderId: currentReply?.senderId || null,
          senderName: resolvedReplySenderName || null,
          mediaThumbnailUrl: replyThumbUrl || null,
        },
        replyPreviewText: quotedText || '',
        replyPreviewType: currentReply?.type || 'text',
        replySenderName: resolvedReplySenderName || null,
        replySenderId: currentReply?.senderId || null,
        ...(replyThumbUrl ? { replyPreviewThumbnail: replyThumbUrl } : {}),
      }),
    };

    onLocalOutgoingMessage({
      chatId: chatIdRef.current,
      senderId: currentUserIdRef.current,
      text: text.trim(),
      createdAt: timestamp,
      ...(isGrpSend
        ? { groupId: chatData.groupId || chatData.group?._id || chatIdRef.current }
        : {
            peerUser: chatData?.peerUser
              ? {
                  ...chatData.peerUser,
                  _id: chatData.peerUser._id || chatData.peerUser.userId || chatData.peerUser.id || null,
                }
              : null,
          }),
    });

    const newMessage = {
      id: tempId,
      tempId,
      type: "text",
      text: text.trim(),
      time: moment(timestamp).format("hh:mm A"),
      date: moment(timestamp).format("YYYY-MM-DD"),
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      senderType: 'self',
      receiverId: isGrpSend ? null : (chatData.peerUser?._id || null),
      chatType: chatData.chatType || 'private',
      // WhatsApp semantics: clock icon until the SERVER confirms via
      // message:sent:ack / group:message:sent — never a pre-ack single tick.
      status: "sending",
      createdAt: timestamp,
      timestamp: new Date(timestamp).getTime(),
      payload,
      synced: false,
      chatId: chatIdRef.current,
      ...(isGrpSend && { groupId: chatData.groupId || chatData.group?._id || chatIdRef.current }),
      ...(mentionsArray && { mentions: mentionsArray }),
      ...replyMeta,
    };

    setText("");
    if (currentReply) setReplyTarget(null);
    markUserOnline("send-message");

    if (isLocalTyping) {
      sendTypingStatus(false);
      setIsLocalTyping(false);
    }
    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }

    // Save reply data to permanent reply table (never overwritten)
    if (newMessage.replyToMessageId) {
      ChatDatabase.saveReplyData(tempId, {
        replyToMessageId: newMessage.replyToMessageId,
        replyPreviewText: newMessage.replyPreviewText,
        replyPreviewType: newMessage.replyPreviewType,
        replySenderName: newMessage.replySenderName,
        replySenderId: newMessage.replySenderId,
      }).catch(() => {});
    }

    // INSTANT UI: Add message to state immediately (WhatsApp-style optimistic update)
    // Don't wait for SQLite — show it NOW, persist in background
    ChatCache.addMessage(chatIdRef.current, newMessage);
    setAllMessages(prev => {
      const updated = [newMessage, ...prev];
      return updated;
    });

    // Write to SQLite in background (non-blocking)
    ChatDatabase.upsertMessage({ ...newMessage, chatId: chatIdRef.current }).catch(err => {
      console.warn('[handleSendText] SQLite write failed:', err?.message);
    });

    // Durable outbox for BOTH 1-1 and group sends: persist the send so it
    // survives an app kill while offline. The OutboxWorker drains 1-1 rows via
    // REST and group rows via a socket re-emit (the REST send endpoint requires
    // a receiverId, which is why groups used to be excluded — and a group
    // message composed offline was silently LOST on app kill). The socket
    // fast-path below races the worker and removes the row on ack, so on the
    // happy path the worker never fires (4s grace window). The server dedupes
    // on (chatId, clientMessageId), so a race can't duplicate.
    if (isGrpSend || chatData.peerUser?._id) {
      // REST createMessage expects replyTo as an id + replyPreview as an object;
      // the socket payload carries replyTo as an embedded object, so remap for
      // the REST-based outbox worker (1-1 only — group rows replay the socket
      // payload verbatim). clientMessageId is the cross-transport dedupe key,
      // so a socket+REST race can't duplicate.
      const outboxPayload = isGrpSend
        ? { ...payload, clientMessageId: tempId, clientId: tempId, tempId }
        : {
            ...payload,
            clientMessageId: tempId,
            ...(replyToMsgId
              ? {
                  replyTo: replyToMsgId,
                  replyPreview: {
                    text: quotedText || '',
                    messageType: currentReply?.type || 'text',
                    senderName: resolvedReplySenderName || null,
                    senderId: currentReply?.senderId || null,
                  },
                }
              : {}),
          };
      outboxBackedRef.current.add(tempId);
      ChatDatabase.outboxEnqueue({
        clientMessageId: tempId,
        chatId: chatIdRef.current,
        payload: outboxPayload,
        notBefore: Date.now() + 4000,
      }).then(() => OutboxWorker.wake()).catch(() => {});
    }

    // Fire-and-forget socket send — message is already in UI via optimistic update.
    // If the socket is down, kick a reconnect but DON'T drop the message:
    // sendMessageViaSocket buffers it in the in-memory queue (replayed with its
    // ack on reconnect), and the durable outbox above is the app-kill safety net.
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected()) {
      checkAndReconnectSocket();
    }

    sendMessageViaSocket(payload, tempId).catch((error) => {
      console.error("Send message failed:", error);
      if (!error?.autoRetry) updateMessageStatus(tempId, 'failed');
    });
  }, [text, replyTarget, chatData.peerUser, sendTypingStatus, updateMessageStatus, checkAndReconnectSocket, isLocalTyping, markUserOnline, onLocalOutgoingMessage, sendMessageViaSocket, refreshMessagesFromDB]);

  /* ========== Schedule message flow ========== */
  // Server contract (checked live 2026-12-16):
  //   message:schedule {receiverId,text,messageType,scheduleTime}
  //   group:message:schedule {groupId,text,messageType,scheduleTime}
  //     ack ok    → { status:true,  data:{ messageId, chatId, scheduleTime } }
  //     ack error → { status:false, data:{ code, message } }  (e.g. VALIDATION_ERROR
  //                 "scheduleTime must be in the future"). There is NO ack.error.
  //   Pending scheduled messages are NOT in message:history / message:sync, so
  //   the sender's local row is the only copy on this device.
  //   At scheduleTime: sender gets message:sent:ack {isScheduled:true}, receiver
  //   message:new {isScheduled:true, scheduleTime}.
  //   (group:)message:cancel:scheduled {messageId[,groupId]} → {status:true,
  //   data:{cancelled:true}}; after delivery → status:false, code INVALID_STATUS.
  const SCHEDULE_ACK_TIMEOUT_MS = 15000;

  const scheduleMessage = useCallback(async (scheduleTime) => {
    if (!text.trim() || !scheduleTime) return;
    if (amNotGroupMemberRef.current) return; // left / removed from group — can't send
    const scheduledMs = Date.parse(scheduleTime);
    if (!Number.isFinite(scheduledMs) || scheduledMs <= Date.now()) {
      Alert.alert("Couldn't schedule message", 'Pick a time in the future.');
      return;
    }

    // The server holds a scheduled message; with no socket nothing would reach
    // it, and a local-only "scheduled" row would never be delivered.
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected()) {
      Alert.alert("You're offline", 'Connect to the internet to schedule this message.');
      return;
    }

    const msgText = text.trim();
    const tempId = `temp_sched_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const timestamp = new Date().toISOString();
    const isGrpSend = chatData.chatType === 'group' || chatData.isGroup;

    const scheduledDate = new Date(scheduleTime);
    const schedTimeStr = scheduledDate.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
    const schedDateStr = scheduledDate.toLocaleDateString('en', { month: 'short', day: 'numeric' });

    const receiverId = isGrpSend ? null : (chatData.peerUser?._id || null);
    const groupId = isGrpSend ? (chatData.groupId || chatData.group?._id || chatIdRef.current) : null;
    if (!isGrpSend && !receiverId) {
      Alert.alert("Couldn't schedule message", 'This chat is not ready yet. Please try again.');
      return;
    }

    const newMessage = {
      id: tempId,
      tempId,
      type: 'text',
      text: msgText,
      time: moment(timestamp).format('hh:mm A'),
      date: moment(timestamp).format('YYYY-MM-DD'),
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      senderType: 'self',
      receiverId,
      chatType: chatData.chatType || 'private',
      status: 'scheduled',
      createdAt: timestamp,
      timestamp: new Date(timestamp).getTime(),
      synced: false,
      chatId: chatIdRef.current,
      isScheduled: true,
      scheduleTime: scheduleTime,
      scheduleTimeLabel: `${schedDateStr}, ${schedTimeStr}`,
      ...(isGrpSend && { groupId }),
    };

    setText('');

    // Instant UI — show with clock icon on sender side only (separate state)
    setScheduledMessages(prev => [newMessage, ...prev]);

    // Persist locally
    ChatDatabase.upsertMessage({ ...newMessage, chatId: chatIdRef.current }).catch(() => {});

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (boundScheduledRef.current.has(tempId)) return; // the response event bound it
      rollbackScheduled(tempId, msgText, "The server didn't confirm the schedule. Check your connection and try again.");
    }, SCHEDULE_ACK_TIMEOUT_MS);
    const onAck = (ack) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const serverId = ack?.data?.messageId;
      if (ack && ack.status !== false && !ack.error && serverId) {
        bindScheduledToServer(tempId, serverId, ack?.data?.scheduleTime || scheduleTime);
        return;
      }
      if (boundScheduledRef.current.has(tempId)) return;
      const reason = ack?.data?.message || ack?.error?.message || (typeof ack?.error === 'string' ? ack.error : null);
      console.warn('[Schedule] server refused schedule:', ack?.data?.code || ack?.error || 'no id');
      rollbackScheduled(tempId, msgText, reason);
    };

    if (isGrpSend) {
      socket.emit('group:message:schedule', {
        groupId,
        text: msgText,
        messageType: 'text',
        scheduleTime: scheduleTime,
      }, onAck);
    } else {
      socket.emit('message:schedule', {
        receiverId,
        text: msgText,
        messageType: 'text',
        scheduleTime: scheduleTime,
      }, onAck);
    }
  }, [text, chatData, bindScheduledToServer, rollbackScheduled]);

  // Put a cancelled-locally row back the way it was (cancel refused by server).
  const restoreAfterFailedCancel = useCallback((match, allIds, alreadySent, reason) => {
    allIds.forEach((id) => cancelledMsgIdsRef.current.delete(String(id)));
    const ids = new Set(allIds.map(String));
    const sameRow = (m) => ids.has(String(m.id)) || ids.has(String(m.serverMessageId)) || ids.has(String(m.tempId));
    const serverId = match?.serverMessageId || match?.id;
    if (alreadySent) {
      // Delivered before the cancel landed: show what the receiver has.
      setAllMessages((all) => all.map((m) => (sameRow(m)
        ? { ...m, status: 'sent', isScheduled: false, wasScheduled: true, scheduleTime: null, scheduleTimeLabel: match?.scheduleTimeLabel || null }
        : m)));
      if (serverId) ChatDatabase.clearScheduleData(serverId, 'sent').then(() => refreshMessagesFromDB()).catch(() => {});
      Alert.alert('Already sent', 'This message was already delivered, so it could not be cancelled.');
      return;
    }
    if (match) {
      setAllMessages((all) => all.filter((m) => !sameRow(m)));
      setScheduledMessages((prev) => (prev.some(sameRow) ? prev : [match, ...prev]));
      ChatDatabase.upsertMessage({ ...match, status: 'scheduled', isScheduled: true })
        .then(() => refreshMessagesFromDB()).catch(() => {});
    }
    Alert.alert("Couldn't cancel", reason || 'Please try again.');
  }, [refreshMessagesFromDB]);

  const cancelScheduledMessage = useCallback(async (messageId) => {
    if (!messageId) return;

    const scheduled = scheduledMessagesRef.current || [];
    const match = scheduled.find(m =>
      m.id === messageId || m.serverMessageId === messageId || m.tempId === messageId
    );
    // Too late: the server has (or is about to have) delivered it.
    const dueMs = Date.parse(match?.scheduleTime || '');
    if (Number.isFinite(dueMs) && dueMs <= Date.now()) {
      Alert.alert('Already sent', 'The scheduled time has passed, so this message can no longer be cancelled.');
      return;
    }
    // A cancel only exists on the server; offline it would be local-only and
    // the server would still deliver the message.
    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected()) {
      Alert.alert("You're offline", 'Connect to the internet to cancel this scheduled message.');
      return;
    }

    const allIds = match
      ? [...new Set([match.id, match.serverMessageId, match.tempId].filter(Boolean))]
      : [messageId];
    // Track cancelled IDs — block this message from reaching the list even if
    // the server delivers it in a race.
    allIds.forEach(id => cancelledMsgIdsRef.current.add(String(id)));

    // Clear group schedule timer if exists
    for (const id of allIds) {
      const timer = groupScheduleTimersRef.current.get(id);
      if (timer) {
        clearTimeout(timer);
        groupScheduleTimersRef.current.delete(id);
      }
    }

    const isGrpCancel = chatData?.chatType === 'group' || chatData?.isGroup;
    const grpId = chatData?.groupId || chatData?.group?._id || chatIdRef.current;

    // Move from scheduledMessages → allMessages with status 'cancelled' (in-place, no flicker)
    setScheduledMessages(prev => {
      const found = prev.find(m =>
        m.id === messageId || m.serverMessageId === messageId || m.tempId === messageId
      );
      if (found) {
        const cancelledMsg = {
          ...found,
          status: 'cancelled',
          isScheduled: false,
          scheduleTimeLabel: null,
          scheduleTime: null,
        };
        setAllMessages(all => [cancelledMsg, ...all.filter(m =>
          m.id !== messageId && m.serverMessageId !== messageId && m.tempId !== messageId
        )]);
      }
      return prev.filter(m =>
        m.id !== messageId && m.serverMessageId !== messageId && m.tempId !== messageId
      );
    });

    // Persist: clear schedule data, set status cancelled — persist ALL known IDs
    Promise.all(allIds.map(id => ChatDatabase.clearScheduleData(id, 'cancelled').catch(() => {})))
      .then(() => refreshMessagesFromDB());

    const emitCancel = (serverMsgId, tempIdForPayload) => {
      const s = socketRef.current || getSocket();
      if (!s) { restoreAfterFailedCancel(match, allIds, false, 'Not connected.'); return; }
      const onAck = (ack) => {
        if (ack && ack.status !== false && !ack.error) return; // cancelled
        const code = ack?.data?.code || '';
        console.warn('[Schedule] cancel refused:', code || ack?.error || 'no ack');
        restoreAfterFailedCancel(match, allIds, code === 'INVALID_STATUS', ack?.data?.message);
      };
      if (isGrpCancel) {
        s.emit('group:message:cancel:scheduled', { messageId: serverMsgId, groupId: grpId }, onAck);
      } else {
        s.emit('message:cancel:scheduled', { messageId: serverMsgId, tempId: tempIdForPayload || null }, onAck);
      }
    };

    // Not acked yet → the server only knows the real id; send once it is bound.
    const serverMsgId = match?.serverMessageId
      || (match && !String(match.id || '').startsWith('temp_sched_') ? match.id : null)
      || (String(messageId).startsWith('temp_sched_') ? null : messageId);
    if (!serverMsgId && match?.tempId) {
      pendingScheduleCancelRef.current.set(match.tempId, emitCancel);
      return;
    }
    emitCancel(serverMsgId, match?.tempId);
  }, [chatData, refreshMessagesFromDB, restoreAfterFailedCancel]);

  const sendLocationMessage = useCallback(async ({
    latitude, longitude, address = '', mapPreviewUrl = '', kind = 'current', name = '', durationSec,
  } = {}) => {
    if (amNotGroupMemberRef.current) return; // left / removed from group — can't send
    const lat = Number(latitude);
    const lng = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new Error('invalid location coordinates');
    }
    // Step 35: the server's `location` object (APP_HANDOFF §6). mediaUrl +
    // mediaMeta keep going out too: old builds draw the location from them.
    const locationField = buildLocationField({ lat, lng, kind, name, address, durationSec });
    if (!locationField) throw new Error('invalid location coordinates');

    const tempId = `temp_location_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = new Date().toISOString();

    const isGrpLoc = chatData?.chatType === 'group' || chatData?.isGroup;
    const payload = {
      receiverId: isGrpLoc ? null : (chatData.peerUser?._id || null),
      chatType: chatData?.chatType || 'private',
      ...(isGrpLoc && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
      messageType: 'location',
      text: locationField.kind === 'live' ? 'Live location' : (address || 'Shared location'),
      mediaUrl: mapPreviewUrl || `https://maps.google.com/?q=${lat},${lng}`,
      mediaMeta: {
        latitude: lat,
        longitude: lng,
        address: address || '',
        mapPreviewUrl: mapPreviewUrl || `https://maps.google.com/?q=${lat},${lng}`,
      },
      location: locationField,
      replyTo: null,
      forwardedFrom: null,
      chatId: chatIdRef.current,
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      tempId,
      createdAt: timestamp,
    };

    onLocalOutgoingMessage({
      chatId: chatIdRef.current,
      senderId: currentUserIdRef.current,
      text: locationField.kind === 'live' ? 'Live location' : 'Location',
      createdAt: timestamp,
      peerUser: chatData?.peerUser ? {
        ...chatData.peerUser,
        _id: chatData.peerUser._id || chatData.peerUser.userId || chatData.peerUser.id || null,
      } : null,
    });

    // Live: draw it live straight away (liveUntil is the server's; the ack
    // replaces this guess) and hand it to the app-wide share runner.
    const localLocation = locationField.kind === 'live'
      ? { ...locationField, liveUntil: new Date(Date.now() + locationField.durationSec * 1000).toISOString() }
      : locationField;
    if (locationField.kind === 'live') {
      registerLiveShare({ tempId, chatId: chatIdRef.current, durationSec: locationField.durationSec, lat, lng });
    }

    const localMsg = {
      id: tempId,
      tempId,
      type: 'location',
      mediaType: 'location',
      text: payload.text,
      mediaUrl: payload.mediaUrl,
      previewUrl: payload.mediaUrl,
      mediaMeta: payload.mediaMeta,
      location: localLocation,
      time: moment(timestamp).format('hh:mm A'),
      date: moment(timestamp).format('YYYY-MM-DD'),
      senderId: currentUserIdRef.current,
      senderType: 'self',
      receiverId: chatData.peerUser?._id || null,
      status: 'sent',
      createdAt: timestamp,
      timestamp: new Date(timestamp).getTime(),
      payload,
      chatId: chatIdRef.current,
    };

    // INSTANT UI: show message immediately
    setAllMessages((prev) => [localMsg, ...prev]);

    // Write to SQLite in background (non-blocking)
    ChatDatabase.upsertMessage({ ...localMsg, chatId: chatIdRef.current }).catch(() => {});

    // Fire-and-forget socket send
    sendMessageViaSocket(payload, tempId).catch(() => {
      updateMessageStatus(tempId, 'failed');
    });
    return { success: true, tempId };
  }, [chatData.peerUser, deduplicateMessages, onLocalOutgoingMessage, saveMessagesToLocal, sendMessageViaSocket, updateMessageStatus]);

  const sendContactMessage = useCallback(async ({
    fullName, countryCode = '', mobileNumber,
    userId = null, profileImage = '', isRegistered = false,
  } = {}) => {
    if (amNotGroupMemberRef.current) return; // left / removed from group — can't send
    const name = String(fullName || '').trim();
    const phone = String(mobileNumber || '').trim();
    if (!name || !phone) {
      throw new Error('missing contact details');
    }

    const tempId = `temp_contact_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const timestamp = new Date().toISOString();
    const senderDeviceId = await getOrCreateDeviceId();

    // The server validates this object with Joi, and its optional string fields
    // are plain `string` — NOT `.allow(null)` / `.allow('')`. Sending
    // `userId: null` for an unregistered contact (i.e. most of them) failed the
    // whole emit with:
    //   VALIDATION_ERROR  "contact.userId" must be a string  (type string.base)
    // Joi aborts on the first error, so a falsy placeholder in ANY of these
    // would have done the same. Omit an absent optional field rather than
    // filling it with null/''. Every reader here already treats a missing key
    // and an empty one identically (renderContactMessage's `contact.userId ||
    // null` / `contact.profileImage || …` chains).
    const contactData = {
      fullName: name,
      mobileNumber: phone,
      isRegistered: !!isRegistered,
      ...(countryCode ? { countryCode } : {}),
      ...(userId ? { userId: String(userId) } : {}),
      ...(profileImage ? { profileImage: String(profileImage) } : {}),
    };

    const isGrpContact = chatData?.chatType === 'group' || chatData?.isGroup;
    // Wire shape must match handleSendText / sendLocationMessage EXACTLY, minus
    // the type-specific body. This payload used to carry a client-generated
    // `messageId` (no other sender does — the server assigns the id and echoes
    // it, `clientMessageId`/`tempId` is the idempotency key) plus `mediaId` and
    // null-valued media fields, and the server rejected the whole emit. The
    // rejection was then swallowed (see the catch below), so the card sat in
    // the thread looking sent while nothing had left the device.
    const payload = {
      receiverId: isGrpContact ? null : (chatData.peerUser?._id || null),
      messageType: 'contact',
      chatType: chatData?.chatType || 'private',
      text: name,
      mediaUrl: profileImage || '',
      // The card rides in mediaMeta — the ONE field every message type already
      // round-trips through the backend and SQLite. A top-level `contact` key
      // is kept alongside for servers that read it, but it is not load-bearing:
      // an unknown key is silently dropped on the way through, which is why the
      // peer had nothing to render. normalizeIncomingMessage (useChatLogic.js
      // :2382) already accepts either spelling.
      mediaMeta: contactData,
      contact: contactData,
      replyTo: null,
      forwardedFrom: null,
      chatId: chatIdRef.current,
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      senderDeviceId,
      tempId,
      createdAt: timestamp,
      ...(isGrpContact && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
    };

    onLocalOutgoingMessage({
      chatId: chatIdRef.current,
      senderId: currentUserIdRef.current,
      text: `Contact: ${name}`,
      createdAt: timestamp,
      peerUser: chatData?.peerUser ? {
        ...chatData.peerUser,
        _id: chatData.peerUser._id || chatData.peerUser.userId || chatData.peerUser.id || null,
      } : null,
    });

    const localMsg = {
      id: tempId,
      tempId,
      // No fabricated serverMessageId. Stamping a client `msg_*` id here made
      // every later action (reply / react / delete / info) address the message
      // by an id the server has never seen. It is filled in by the ack.
      type: 'contact',
      mediaType: 'contact',
      text: name,
      mediaUrl: profileImage || '',
      previewUrl: profileImage || '',
      mediaMeta: contactData,
      payload: { contact: contactData, isMediaDownloaded: false },
      time: moment(timestamp).format('hh:mm A'),
      date: moment(timestamp).format('YYYY-MM-DD'),
      senderId: currentUserIdRef.current,
      senderType: 'self',
      receiverId: chatData.peerUser?._id || null,
      // Clock until the server confirms, same as text/media/location. A pre-ack
      // 'sent' is the tick that lied here.
      status: 'sending',
      createdAt: timestamp,
      timestamp: new Date(timestamp).getTime(),
      synced: false,
      chatId: chatIdRef.current,
    };

    // INSTANT UI: show message immediately
    setAllMessages((prev) => [localMsg, ...prev]);

    // Write to SQLite in background (non-blocking)
    ChatDatabase.upsertMessage({ ...localMsg, chatId: chatIdRef.current }).catch(() => {});

    // Fire-and-forget socket send — message already shown via optimistic UI.
    // NO offline pre-check here on purpose. This used to bail out with
    // 'failed' whenever the socket was momentarily down, dropping the contact
    // for good — the exact behaviour sendMessageViaSocket was changed to stop
    // doing. It buffers an offline emit in pendingEmitQueue and replays it with
    // the same ack on reconnect, so let it own that decision, like every other
    // sender does.
    // A rejected send is a FAILED send. This used to flip the row to 'sent' on
    // rejection, which is precisely why a contact that never reached the server
    // still showed a tick.
    sendMessageViaSocket(payload, tempId).catch((err) => {
      console.warn('[sendContactMessage] send failed:', err?.message || err);
      updateMessageStatus(tempId, 'failed');
    });

    return { success: true, tempId };
  }, [chatData.peerUser, deduplicateMessages, onLocalOutgoingMessage, saveMessagesToLocal, sendMessageViaSocket, getOrCreateDeviceId, updateMessageStatus]);

  /* ========== FIXED: Text input change handler with proper typing ========== */
  const handleTextChange = useCallback((value) => {
    setText(value);
    resetIdleTimer();
    emitPresenceActivity({ reason: "typing" });

    if (value.length > 0) {
      // If we weren't typing before, send typing:start
      if (!isLocalTyping) {
        sendTypingStatus(true);
        setIsLocalTyping(true);
      }
      
      // Clear existing timeout
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
      }
      
      // Set new timeout to stop typing after inactivity
      typingTimeoutRef.current = setTimeout(() => {
        if (isLocalTyping) {
          sendTypingStatus(false);
          setIsLocalTyping(false);
        }
        typingTimeoutRef.current = null;
      }, TYPING_TIMEOUT);
      
    } else {
      // Text is empty, stop typing
      if (isLocalTyping) {
        sendTypingStatus(false);
        setIsLocalTyping(false);
      }
      
      if (typingTimeoutRef.current) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
    }
  }, [sendTypingStatus, isLocalTyping, resetIdleTimer, emitPresenceActivity]);

  // AUTO-DOWNLOAD MATRIX: when an incoming media message lands, download it
  // automatically if the user's per-network settings allow that media type
  // (autoDownloadSettings: wifi/cellular × image/video/audio/document).
  // Albums queue each tile through DownloadQueue (same pipeline the tile UI
  // subscribes to); single media goes through MediaDownloadManager so the
  // bubble's download state updates live. Fire-and-forget — a failure just
  // leaves the manual tap-to-download affordance in place.
  const maybeAutoDownloadIncomingMedia = useCallback((message) => {
    // One shared path for single media and album tiles (services/autoDownloadRunner):
    // settings + the never-automatic gate. Fire-and-forget, silent on failure.
    autoDownloadMessage(message, {
      myUserId: currentUserIdRef.current,
      chatId: normalizeId(message?.chatId) || chatIdRef.current,
    });
  }, []);

  const handleReceivedMessage = useCallback(async (msg) => {
    resetIdleTimer();

    const isSelfMsg = msg?.senderId && sameId(msg.senderId, currentUserIdRef.current);
    const schedTimeVal = msg?.scheduleTime || msg?.schedule_time;
    const schedMs = schedTimeVal ? new Date(schedTimeVal).getTime() : 0;
    const isScheduledDelivery = msg?.isScheduled && (!schedTimeVal || !Number.isFinite(schedMs) || schedMs <= Date.now() + 5000);

    // Block still-pending scheduled/processing messages — UNLESS it's a delivery (scheduleTime passed)
    if ((msg?.status === 'scheduled' || msg?.status === 'processing') && !isScheduledDelivery) {
      console.log('[Schedule] Blocking pending scheduled message from handleReceivedMessage:', msg?.messageId || msg?._id);
      return;
    }
    // Block cancelled/failed messages
    if (msg?.status === 'cancelled' || msg?.status === 'failed') {
      console.log('[Schedule] Blocking cancelled/failed message from handleReceivedMessage:', msg?.messageId || msg?._id);
      return;
    }
    // For receiver: if isScheduled but scheduleTime has NOT passed → block premature
    if (!isSelfMsg && msg?.isScheduled) {
      if (Number.isFinite(schedMs) && schedMs > Date.now() + 5000) {
        console.log('[Schedule] Blocking premature isScheduled message on receiver side:', msg?.messageId || msg?._id);
        return;
      }
      // scheduleTime has passed — strip active schedule flags, keep label for display
      msg.wasScheduled = true;
      msg.isScheduled = false;
      msg.scheduleTime = null;
      msg.schedule_time = null;
      // Keep scheduleTimeLabel for visual indicator
      if (msg?.status === 'scheduled' || msg?.status === 'processing') {
        msg.status = 'sent';
      }
    }
    // Block messages with future scheduleTime on sender side (safety net)
    if (isSelfMsg && msg?.scheduleTime) {
      const schedTime = new Date(msg.scheduleTime).getTime();
      if (Number.isFinite(schedTime) && schedTime > Date.now() + 5000) {
        console.log('[Schedule] Ignoring premature scheduled message:', msg?.messageId || msg?._id);
        return;
      }
    }

    // A real message from the peer means they are no longer typing — clear the
    // "typing…" indicator the instant the bubble lands instead of waiting up to
    // TYPING_TIMEOUT for it to auto-expire (otherwise it lingers AFTER the
    // message is already visible, which reads as "typing when not typing").
    if (!isSelfMsg) {
      setIsPeerTyping(false);
      if (peerTypingTimeoutRef.current) {
        clearTimeout(peerTypingTimeoutRef.current);
        peerTypingTimeoutRef.current = null;
      }
    }

    // Debug: log forwarded message fields from server
    if (msg?.isForwarded || msg?.forwarded || msg?.forwardedFrom || msg?.forwardedMessage) {
      console.log('[FWD_DEBUG] Received forwarded message:', JSON.stringify({
        messageId: msg?.messageId || msg?._id,
        isForwarded: msg?.isForwarded,
        forwarded: msg?.forwarded,
        forwardedFrom: msg?.forwardedFrom,
        forwardedMessage: msg?.forwardedMessage,
        is_forwarded: msg?.is_forwarded,
        text: msg?.text?.slice(0, 30),
      }));
    }

    const messageId = normalizeId(msg.messageId || msg._id);
    // The optimistic row's id, as echoed back by the server. `sendMessageViaSocket`
    // emits it as clientMessageId (the documented idempotency key) AND as the
    // legacy `tempId`/`clientId` aliases — so reading only `tempId` here missed
    // the link whenever the server echoed just clientMessageId, and the send fell
    // through to the content-matching fallback below. For MEDIA that fallback is
    // text-only by design (see ChatDatabase.findTempRowByContent), so the echo was
    // inserted as a SECOND row: the uploading bubble and the sent bubble side by
    // side until the next reconcile removed one. This is the deterministic link;
    // the fallbacks below cover a broadcast that carries none of these names.
    const incomingTempId = normalizeId(
      msg.tempId || msg.clientMessageId || msg.clientId
      || msg?.payload?.tempId || msg?.payload?.clientMessageId
    );
    const incomingSenderId = msg?.senderId;
    const isSelfMessage = incomingSenderId && sameId(incomingSenderId, currentUserIdRef.current);

    // Self-echo: if we sent this message, the ACK handler already wrote it to SQLite.
    // Just update the temp row with the server ID if needed.
    if (isSelfMessage && incomingTempId && messageId && incomingTempId !== messageId) {
      await ChatDatabase.acknowledgeMessage(incomingTempId, messageId);
      // Copy reply data to server ID in permanent table
      const rd = await ChatDatabase.getReplyData(incomingTempId);
      if (rd) ChatDatabase.saveReplyData(messageId, rd).catch(() => {});
      refreshMessagesFromDB();
      return;
    }
    // Self-echo without tempId: check if we recently sent a message with matching tempId
    if (isSelfMessage && messageId && !incomingTempId) {
      // Check sentTempIdsRef — if any pending temp matches, do the ACK
      const echoText = String(msg.text ?? msg.message ?? '');
      const echoMediaId = normalizeId(msg?.mediaId || msg?.mediaMeta?.mediaId || msg?.payload?.mediaId);
      const echoType = normalizeOutboundMessageType(msg?.messageType || msg?.type || 'text');
      for (const pendingTempId of sentTempIdsRef.current) {
        const tempExists = await ChatDatabase.messageExists(pendingTempId);
        if (tempExists) {
          const tempMsg = await ChatDatabase.getMessage(pendingTempId);
          // Match by content + close timestamp (within 10s). Media is matched on
          // its mediaId, never on text: a captionless photo has text='' (as does
          // every other captionless photo in flight), so an empty-text match would
          // acknowledge the WRONG upload. `?? ''` because the server echoes a
          // missing caption as null/undefined while our row holds '' — comparing
          // those with || made every captionless send miss its own echo.
          const tempMediaId = normalizeId(tempMsg?.mediaId || tempMsg?.mediaMeta?.mediaId || tempMsg?.payload?.mediaId);
          const tempType = normalizeOutboundMessageType(tempMsg?.type || tempMsg?.mediaType || 'text');
          const contentMatches = echoMediaId || tempMediaId
            // One of them is media → they must be the SAME media. This also stops
            // a text echo from acknowledging a media upload and vice versa.
            ? Boolean(echoMediaId && tempMediaId && sameId(echoMediaId, tempMediaId))
            // Neither carries a mediaId (a text message, or a view-once send whose
            // mediaId is null by contract) → same type AND same text.
            : tempType === echoType && String(tempMsg?.text ?? '') === echoText;
          if (tempMsg && contentMatches &&
              Math.abs((tempMsg.timestamp || 0) - new Date(msg.createdAt || msg.timestamp || 0).getTime()) < 10000) {
            await ChatDatabase.acknowledgeMessage(pendingTempId, messageId);
            const rd = await ChatDatabase.getReplyData(pendingTempId);
            if (rd) ChatDatabase.saveReplyData(messageId, rd).catch(() => {});
            sentTempIdsRef.current.delete(pendingTempId);
            refreshMessagesFromDB();
            return;
          }
        }
      }
      // Fallback: search SQLite directly for the pending row of this message.
      // Media is matched on its mediaId (findTempRowByContent is text-only —
      // a captionless photo has nothing to match on), which also covers the case
      // sentTempIdsRef above cannot: that set is in-memory, so an app restart
      // between the send and the echo leaves it empty.
      const echoTs = new Date(msg.createdAt || msg.timestamp || 0).getTime();
      const matchingTemp = echoMediaId
        ? await ChatDatabase.findPendingRowByMediaId(
            chatIdRef.current, currentUserIdRef.current, echoMediaId, echoTs, messageId,
          )
        : await ChatDatabase.findTempRowByContent(
            chatIdRef.current,
            currentUserIdRef.current,
            msg.text || msg.message || '',
            echoTs,
          );
      if (matchingTemp) {
        await ChatDatabase.acknowledgeMessage(matchingTemp.id, messageId);
        const rd = await ChatDatabase.getReplyData(matchingTemp.id);
        if (rd) ChatDatabase.saveReplyData(messageId, rd).catch(() => {});
        sentTempIdsRef.current.delete(matchingTemp.id);
        refreshMessagesFromDB();
        return;
      }
    }
    if (isSelfMessage && messageId) {
      // Check if already in SQLite (from our optimistic insert)
      const exists = await ChatDatabase.messageExists(messageId);
      if (exists) return; // Already have it — skip
      // Also check by tempId
      if (incomingTempId) {
        const existsByTemp = await ChatDatabase.messageExists(incomingTempId);
        if (existsByTemp) {
          // We have the temp version — upgrade it
          await ChatDatabase.acknowledgeMessage(incomingTempId, messageId);
          refreshMessagesFromDB();
          return;
        }
      }
    }

    // Detect forwarded messages:
    // 1. Server explicitly marks it (isForwarded, forwarded, forwardedFrom, etc.)
    // 2. Message ID is in our forwardedMsgIds set (from forward:response)
    // 3. Message arrived within the forward time window (set by ForwardMessageScreen)
    const isKnownForwarded = Boolean(msg.isForwarded || msg.forwarded || msg.forwardedFrom || msg.is_forwarded || msg.forwardedMessage);
    const isTrackedForward = messageId && forwardedMsgIdsRef.current.has(String(messageId));
    const isWindowForward = isInForwardWindow(15000) && isSelfMessage;
    const shouldMarkForwarded = isKnownForwarded || isTrackedForward || isWindowForward;

    if (isTrackedForward) forwardedMsgIdsRef.current.delete(String(messageId));
    if (isWindowForward && shouldMarkForwarded) clearForwardTimestamp();

    // Normalize the incoming message
    const receivedMessage = normalizeIncomingMessage({
      ...msg,
      ...(shouldMarkForwarded ? { isForwarded: true } : {}),
      messageId,
      chatId: msg?.chatId || chatIdRef.current,
    });
    if (receivedMessage.senderId) {
      // computeSenderType, not a bare ternary: with the viewer id not yet
      // resolved a ternary stamps a permanent 'other' onto our own echo.
      receivedMessage.senderType = computeSenderType(receivedMessage.senderId, currentUserIdRef.current)
        || receivedMessage.senderType || null;
    }

    // Anti-resurrection: a message the user delete-for-me'd must not come back via
    // a realtime re-delivery / echo. The registry is warm after any load or the
    // delete itself; ensure it's loaded before the sync check.
    await ChatDatabase.ensureDeletedForMeLoaded();
    if (ChatDatabase.isDeletedForMe(receivedMessage.serverMessageId, receivedMessage.id, receivedMessage.tempId)) {
      return;
    }

    // If this message is a reply but missing preview data, try multiple sources
    if (receivedMessage.replyToMessageId && !receivedMessage.replyPreviewText) {
      // Source 1: Check permanent reply table first (fastest)
      const savedReply = await ChatDatabase.getReplyData(receivedMessage.serverMessageId || receivedMessage.id);
      if (savedReply?.replyPreviewText) {
        receivedMessage.replyPreviewText = savedReply.replyPreviewText;
        receivedMessage.replyPreviewType = savedReply.replyPreviewType || receivedMessage.replyPreviewType;
        receivedMessage.replySenderId = savedReply.replySenderId || receivedMessage.replySenderId;
        receivedMessage.replySenderName = savedReply.replySenderName || receivedMessage.replySenderName;
      }

      // Source 2: Look up the original message from SQLite
      if (!receivedMessage.replyPreviewText) {
        const originalMsg = await ChatDatabase.getMessage(receivedMessage.replyToMessageId);
        if (originalMsg) {
          receivedMessage.replyPreviewText = originalMsg.isDeleted ? 'This message was deleted' : (originalMsg.text || '');
          receivedMessage.replyPreviewType = originalMsg.type || 'text';
          receivedMessage.replySenderId = receivedMessage.replySenderId || originalMsg.senderId || null;
          // Resolve sender name
          let rSenderName = originalMsg.senderName || null;
          if (!rSenderName && originalMsg.senderId) {
            if (sameId(originalMsg.senderId, currentUserIdRef.current)) {
              rSenderName = currentUserNameRef.current || 'You';
            } else if (chatData?.peerUser?.fullName) {
              rSenderName = chatData.peerUser.fullName;
            } else if (groupMembersMapRef.current?.[originalMsg.senderId]?.fullName) {
              rSenderName = groupMembersMapRef.current[originalMsg.senderId].fullName;
            }
          }
          receivedMessage.replySenderName = receivedMessage.replySenderName || rSenderName;
        }
      }

      // Source 3: Try to extract from the raw replyTo / quotedMessage / payload in socket data
      if (!receivedMessage.replyPreviewText) {
        const rawReplyTo = msg?.replyTo || msg?.quotedMessage || msg?.reply || msg?.payload?.replyTo;
        if (rawReplyTo && typeof rawReplyTo === 'object') {
          receivedMessage.replyPreviewText = rawReplyTo.text || rawReplyTo.content || rawReplyTo.message || null;
          receivedMessage.replyPreviewType = rawReplyTo.messageType || rawReplyTo.type || 'text';
          receivedMessage.replySenderId = receivedMessage.replySenderId || rawReplyTo.senderId || rawReplyTo.sender?._id || (typeof rawReplyTo.sender === 'string' ? rawReplyTo.sender : null) || null;
          receivedMessage.replySenderName = receivedMessage.replySenderName || rawReplyTo.senderName || rawReplyTo.sender?.fullName || rawReplyTo.sender?.name || null;
        }
        // Also check flat fields on the raw msg that normalizeIncomingMessage might have missed
        if (!receivedMessage.replyPreviewText) {
          receivedMessage.replyPreviewText = msg?.replyPreviewText || msg?.quotedText || msg?.payload?.replyPreviewText || msg?.payload?._replyPreviewText || null;
        }
        if (!receivedMessage.replySenderName) {
          receivedMessage.replySenderName = msg?.replySenderName || msg?.quotedSender || msg?.payload?.replySenderName || msg?.payload?._replySenderName || null;
        }
        if (!receivedMessage.replySenderId) {
          receivedMessage.replySenderId = msg?.replySenderId || msg?.payload?.replySenderId || msg?.payload?._replySenderId || null;
        }
      }

      // Final fallback
      if (!receivedMessage.replyPreviewText) {
        receivedMessage.replyPreviewText = 'Message';
        receivedMessage.replyPreviewType = 'text';
      }

      // Resolve sender name from group members if still missing
      if (!receivedMessage.replySenderName && receivedMessage.replySenderId) {
        if (sameId(receivedMessage.replySenderId, currentUserIdRef.current)) {
          receivedMessage.replySenderName = currentUserNameRef.current || 'You';
        } else if (groupMembersMapRef.current?.[receivedMessage.replySenderId]?.fullName) {
          receivedMessage.replySenderName = groupMembersMapRef.current[receivedMessage.replySenderId].fullName;
        }
      }
    }

    // Save reply data to permanent reply table (never overwritten)
    // MUST complete BEFORE delivery receipt can trigger refreshMessagesFromDB
    if (receivedMessage.replyToMessageId) {
      const rKey = receivedMessage.serverMessageId || receivedMessage.id || receivedMessage.tempId;
      if (rKey) {
        await ChatDatabase.saveReplyData(rKey, {
          replyToMessageId: receivedMessage.replyToMessageId,
          replyPreviewText: receivedMessage.replyPreviewText,
          replyPreviewType: receivedMessage.replyPreviewType,
          replySenderName: receivedMessage.replySenderName,
          replySenderId: receivedMessage.replySenderId,
        }).catch(() => {});
      }
    }

    // Resolve senderName from group members if missing
    if (!receivedMessage.senderName && receivedMessage.senderId && !sameId(receivedMessage.senderId, currentUserIdRef.current)) {
      // Device-contact-resolved map name wins; keep any existing name as fallback.
      receivedMessage.senderName = groupMembersMapRef.current?.[receivedMessage.senderId]?.fullName || receivedMessage.senderName || null;
    }

    // RENDER FIRST — never block the React render on SQLite. expo-sqlite
    // upsert can take 500ms-2s on slow Android devices; awaiting it before
    // state update is what caused the perceived "few seconds delay" the
    // user reported. State + ChatCache update synchronously here; the
    // SQLite write is queued through SqliteWriter (single-writer FIFO).
    // `refreshMessagesFromDB` calls awaitDrain() before reading, so it
    // still sees this row when it runs.
    const persistChatId = receivedMessage.chatId || chatIdRef.current;
    ChatCache.addMessage(persistChatId, receivedMessage);
    SqliteWriter.enqueue('upsertMessage', { ...receivedMessage, chatId: persistChatId }).catch(() => {});

    // INSTANT UI: merge into state — update existing if reply/sender data was missing
    setAllMessages(prev => {
      // Dedup chain — clientMessageId is the most reliable handle (echoed by
      // server on every reconnect retry); serverMessageId/id/tempId as fallback.
      const ids = [
        receivedMessage.clientMessageId,
        receivedMessage.serverMessageId,
        receivedMessage.id,
        receivedMessage.tempId,
      ].filter(Boolean);
      const existingIdx = prev.findIndex(m =>
        ids.some(id =>
          sameId(id, m.clientMessageId) ||
          sameId(id, m.serverMessageId) ||
          sameId(id, m.id) ||
          sameId(id, m.tempId)
        )
      );

      if (existingIdx !== -1) {
        // Message already in state — patch it with reply/sender data if it was missing
        const existing = prev[existingIdx];
        let patch = null;
        if (receivedMessage.replyToMessageId) {
          if (!existing.replyPreviewText && receivedMessage.replyPreviewText) {
            patch = {
              ...(patch || {}),
              replyPreviewText: receivedMessage.replyPreviewText,
              replyPreviewType: receivedMessage.replyPreviewType,
              replySenderName: receivedMessage.replySenderName,
              replySenderId: receivedMessage.replySenderId,
              replyToMessageId: receivedMessage.replyToMessageId,
            };
          }
        }
        if (!existing.senderName && receivedMessage.senderName) {
          patch = { ...(patch || {}), senderName: receivedMessage.senderName };
        }
        if (!patch) return prev; // Nothing to patch
        const updated = [...prev];
        updated[existingIdx] = { ...existing, ...patch };
        return updated;
      }

      // New message — insert. Sort by server-assigned `seq` (monotonic per
      // chat — never lies about ordering even when two messages share a
      // millisecond timestamp), falling back to timestamp for legacy rows
      // that don't have seq yet.
      const merged = [receivedMessage, ...prev];
      merged.sort((a, b) => {
        const aSeq = typeof a.seq === 'number' ? a.seq : null;
        const bSeq = typeof b.seq === 'number' ? b.seq : null;
        if (aSeq != null && bSeq != null) return bSeq - aSeq;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });
      return merged;
    });

    // Auto-download incoming media per the user's per-network matrix.
    if (!isSelfMessage) {
      maybeAutoDownloadIncomingMedia(receivedMessage);
    }

    // Emit delivery receipt for incoming messages from others
    // Do NOT emit delivery for scheduled/processing/cancelled/failed messages
    const msgStatus = (msg?.status || receivedMessage?.status || '').toLowerCase();
    const isProtectedStatus = msgStatus === 'scheduled' || msgStatus === 'processing' || msgStatus === 'cancelled' || msgStatus === 'failed';
    const senderId = msg?.senderId;
    if (senderId && !sameId(senderId, currentUserIdRef.current) && messageId && !isProtectedStatus) {
      const socket = socketRef.current || getSocket();
      // claimDeliveryReceipt: the same message arrives as message:received AND
      // message:new, and RealtimeChatContext acks it app-wide — one receipt only.
      if (socket && isSocketConnected() && chatIdRef.current && claimDeliveryReceipt(messageId)) {
        const isGrpDel = chatData?.chatType === 'group' || chatData?.isGroup;
        // Queued until the socket is authenticated (see RealtimeChatContext
        // emitDeliveryReceipt) — a pre-auth receipt is dropped by the server.
        if (isGrpDel) {
          emitSocketEvent('group:message:delivered', {
            groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current,
            messageIds: [messageId],
            userId: currentUserIdRef.current,
            deliveredAt: new Date().toISOString(),
          });
        } else {
          emitSocketEvent('message:delivered', {
            messageId,
            chatId: chatIdRef.current,
            senderId,
          });
        }
      }

      // Mark as 'delivered' in SQLite
      const changed = await ChatDatabase.updateMessageStatus(messageId, 'delivered');
      if (changed) refreshMessagesFromDB();
    }
  }, [refreshMessagesFromDB, resetIdleTimer, maybeAutoDownloadIncomingMedia]);

  const handleDeleteMessage = useCallback(async (messageId, isDeletedForEveryone, options = {}) => {
    const normalizedMsgId = normalizeId(messageId);
    if (!normalizedMsgId) return;

    const deletedBy = normalizeId(options?.deletedBy) || null;
    const isDeletedBySelf = deletedBy
      ? sameId(deletedBy, currentUserIdRef.current)
      : Boolean(options?._initiatedLocally);

    // GENUINE upload-queue cleanup: deleting the message is now the ONLY way
    // a parked (paused/cancelled) upload row and its server chunk session get
    // discarded — cancel keeps both for resume-from-offset. Optimistic media
    // rows use their tempId as the message id, so match on tempId.
    try {
      const uploadRows = [...(queuedMediaUploadsRef.current || [])];
      const uploadRow = uploadRows.find((q) => q?.tempId && sameId(q.tempId, normalizedMsgId));
      if (uploadRow) {
        // Keep the registry cancelled flag set (no clear) so an in-flight
        // sendMedia for this row settles quietly instead of re-queueing.
        registryCancelUpload(uploadRow.tempId);
        if (uploadRow?.chunkSession?.sessionId) {
          abortChunkSession(uploadRow.chunkSession.sessionId).catch(() => {});
        }
        const remainingRows = uploadRows.filter((q) => q?.tempId !== uploadRow.tempId);
        queuedMediaUploadsRef.current = remainingRows;
        await persistMediaUploadQueue(remainingRows);
        setPausedUploads((prev) => {
          if (!prev[uploadRow.tempId]) return prev;
          const next = { ...prev };
          delete next[uploadRow.tempId];
          return next;
        });
        setUploadProgress((prev) => {
          if (!(uploadRow.tempId in prev)) return prev;
          const next = { ...prev };
          delete next[uploadRow.tempId];
          return next;
        });
      }
    } catch { /* cleanup is best-effort — never blocks the delete */ }

    // 1. Update in-memory state FIRST (instant UI update). This used to run only
    // after the SQLite lookup below, so a message still being written (a slow
    // insert of a message deleted seconds after it arrived) took the
    // OUT-OF-ORDER branch and the open chat kept showing the original text.
    setAllMessages(prev => prev.map(msg => {
      const msgId = msg.serverMessageId || msg.id || msg.tempId;
      if (!sameId(msgId, normalizedMsgId)) return msg;

      if (!isDeletedForEveryone) {
        // Delete for me: filter out in the next step
        return { ...msg, _removedForMe: true };
      }

      // Delete for everyone: mark as deleted in-place
      return {
        ...msg,
        isDeleted: true,
        deletedFor: 'everyone',
        deletedBy,
        placeholderText: buildDeletePlaceholderText(isDeletedBySelf),
        text: buildDeletePlaceholderText(isDeletedBySelf),
        mediaUrl: null,
        mediaThumbnailUrl: null,
        previewUrl: null,
        localUri: null,
      };
    }).filter(msg => !msg._removedForMe));

    const existing = await ChatDatabase.getMessage(normalizedMsgId);
    if (!existing) {
      // OUT-OF-ORDER: the delete arrived before the message row exists (not
      // synced yet, or its insert is still queued). Persist the intent so it's
      // re-applied when the row is written.
      if (isDeletedForEveryone) {
        registerDeletedTombstone(normalizedMsgId, {
          deletedBy,
          placeholderText: buildDeletePlaceholderText(isDeletedBySelf),
        });
        // Records a pending delete that _runInsert applies to the late row.
        ChatDatabase.markMessageDeleted(normalizedMsgId, deletedBy, buildDeletePlaceholderText(isDeletedBySelf)).catch(() => {});
      } else {
        // Delete-for-me before arrival: register so upsert/load never inserts it.
        ChatDatabase.registerDeletedForMe(normalizedMsgId).catch(() => {});
      }
      return;
    }
    // Already deleted in SQLite (the app-wide handler, utils/privateDeleteSync,
    // usually writes it first) — skip the duplicate write.
    const alreadyDeletedInDb = Boolean(existing.isDeleted && isDeletedForEveryone);

    // 2. Persist to SQLite (source of truth for next load)
    if (isDeletedForEveryone) {
      registerDeletedTombstone(normalizedMsgId, {
        deletedBy,
        placeholderText: buildDeletePlaceholderText(isDeletedBySelf),
      });
      if (!alreadyDeletedInDb) {
        await ChatDatabase.markMessageDeleted(normalizedMsgId, deletedBy, buildDeletePlaceholderText(isDeletedBySelf));
      }
    } else {
      removeDeletedTombstone(normalizedMsgId);
      await ChatDatabase.deleteMessageForMe(normalizedMsgId);
    }

    // 3. Sync chat list preview
    pendingPreviewSyncRef.current = true;
  }, [
    refreshMessagesFromDB,
    registerDeletedTombstone,
    removeDeletedTombstone,
    persistMediaUploadQueue,
  ]);

  // ─── RECONNECT MUTATION DELTA ───
  // Apply the server's mutation delta (edits / deletes that happened while we
  // were away) to already-stored messages. Reuses the SAME handlers as the live
  // edit/delete socket events so there is no parallel apply path. Each apply is
  // idempotent (absolute values), so replaying the same mutation is a no-op.
  const applyMutatedMessages = useCallback(async (mutatedMessages, chatIdParam, latestMutationAt) => {
    try {
      const list = Array.isArray(mutatedMessages) ? mutatedMessages : [];
      const myId = normalizeId(currentUserIdRef.current);
      for (const doc of list) {
        // UUID messageId FIRST: local rows are keyed by it; `_id` is the Mongo
        // id and matched no row, so every catch-up delete/edit was a no-op.
        const mid = normalizeId(doc?.messageId || doc?._id || doc?.id);
        if (!mid) continue;

        if (doc?.isDeleted === true) {
          // Server-side tombstone (edit-then-delete or delete-for-everyone).
          await handleDeleteMessage(mid, true, {
            deletedBy: doc?.deletedBy || doc?.senderId || doc?.userId,
          });
          continue;
        }

        const deletedForArr = doc?.deletedFor;
        const isDeletedForMe = Array.isArray(deletedForArr)
          ? deletedForArr.some((u) => sameId(u, myId))
          : false;
        if (isDeletedForMe) {
          await handleDeleteMessage(mid, false, { deletedBy: myId, _initiatedLocally: true });
          continue;
        }

        if (doc?.isEdited === true) {
          const newText = doc?.text || doc?.content;
          const editedAt = doc?.editedAt || doc?.updatedAt || new Date().toISOString();
          if (newText) {
            const existing = await ChatDatabase.getMessage(mid);
            if (!existing) {
              await registerPendingEdit(mid, newText, editedAt);
            } else {
              await ChatDatabase.updateMessageEdit(mid, newText, editedAt, { editVersion: doc?.editVersion });
              await removePendingEdit(mid);
            }
          }
        }
      }
      if (list.length > 0) refreshMessagesFromDB();
    } catch (err) {
      console.warn('[Mutation] applyMutatedMessages error:', err?.message);
    } finally {
      if (chatIdParam && Number(latestMutationAt) > 0) {
        setMutationCursor(chatIdParam, latestMutationAt);
      }
    }
  }, [handleDeleteMessage, registerPendingEdit, removePendingEdit, refreshMessagesFromDB, setMutationCursor]);

  useEffect(() => {
    applyMutatedMessagesRef.current = applyMutatedMessages;
  }, [applyMutatedMessages]);

  useEffect(() => {
    if (!pendingPreviewSyncRef.current) return;
    pendingPreviewSyncRef.current = false;
    saveMessagesToLocal(allMessages);
    updateChatListLastMessagePreview(allMessages);
  }, [allMessages, saveMessagesToLocal, updateChatListLastMessagePreview]);

  const handleToggleSelectMessages = useCallback((messageId) => {
    console.log("messageId === ", messageId)
    setSelectedMessages((prevSelected) => prevSelected.includes(messageId) ? prevSelected.filter((id) => id !== messageId) : [...prevSelected, messageId]);
  }, []);

  // Stable reference so it can safely sit in renderChatsItem's dependency array
  // without forcing the whole message list to re-render every render.
  const clearSelectedMessages = useCallback(() => setSelectedMessages([]), []);

  // Delete an explicit set of message ids (used by both the multi-select flow and
  // the long-press action sheet, which deletes a single message WITHOUT ever
  // entering selection mode — so no header selection toolbar appears).
  const deleteMessagesByIds = useCallback(async (ids, deleteForEveryone) => {
    // A pending scheduled message lives on the server until its time: deleting
    // the local row would NOT stop the delivery (the receiver still gets it,
    // the sender no longer sees it). Cancel first, then delete the cancelled row.
    const pendingSched = indexPendingScheduled();
    const stillPending = (id) => {
      const sm = pendingSched.get(String(id));
      if (!sm) return false;
      const dueMs = Date.parse(sm.scheduleTime || sm.payload?.scheduleTime || '');
      return !(Number.isFinite(dueMs) && dueMs <= Date.now()); // past due = already sent
    };
    if ((ids || []).some(stillPending)) {
      Alert.alert('Scheduled message', 'Cancel the schedule first, then delete the message.');
      return;
    }
    try {
      const socket = getSocket();
      const latestMessages = allMessagesRef.current || [];
      const isGroupDel = chatData?.chatType === 'group' || chatData?.isGroup;
      const groupId = isGroupDel ? (chatData?.groupId || chatData?.group?._id || chatIdRef.current) : null;

      const selectedResolved = (ids || [])
        .map((messageId) => {
          const found = latestMessages.find(m =>
            sameId(m.id, messageId) ||
            sameId(m.serverMessageId, messageId) ||
            sameId(m.tempId, messageId)
          );
          const resolvedId = found?.serverMessageId || found?.id || found?.tempId || messageId;
          return { found, resolvedId };
        })
        .filter(entry => {
          if (!entry.resolvedId) return false;
          // Skip messages already marked as deleted locally
          if (entry.found?.isDeleted) return false;
          return true;
        });

      if (selectedResolved.length === 0) {
        setSelectedMessages([]);
        return;
      }

      // A-09: a delete is only meaningful to the server. Offline it used to
      // change the local copy and never reach the server (the peer kept
      // reading it; a reinstall brought it back). Same contract as edit: block
      // with an alert, change nothing. Never-sent local rows (temp ids) can
      // still be removed offline.
      if ((!socket || !isSocketConnected())
          && selectedResolved.some(({ resolvedId }) => !String(resolvedId).startsWith('temp_'))) {
        Alert.alert('Error', 'Not connected. Please try again.');
        return;
      }

      // 1. Optimistic local update — instant UI change.
      // For delete-for-everyone, snapshot the original row first so a server
      // rejection can restore it (the optimistic delete wipes local content).
      for (const { resolvedId, found } of selectedResolved) {
        if (deleteForEveryone && found) {
          pendingDeleteSnapshotsRef.current[String(resolvedId)] = { ...found };
        }
        await handleDeleteMessage(resolvedId, deleteForEveryone, {
          deletedBy: currentUserIdRef.current,
          _initiatedLocally: true,
        });
      }

      // 2. Emit to server
      if (socket && isSocketConnected()) {
        for (const { resolvedId, found } of selectedResolved) {
          if (isGroupDel) {
            // Group: emit { groupId, messageId, deleteForEveryone }
            // "Delete for everyone" only allowed for own messages
            const canDeleteForEveryone = deleteForEveryone && found && sameId(found.senderId, currentUserIdRef.current);
            const payload = {
              groupId,
              messageId: resolvedId,
              deleteForEveryone: Boolean(canDeleteForEveryone),
            };
            socket.emit('group:message:delete', payload);
            console.log('[DELETE:GROUP:EMIT]', payload);
          } else {
            // Private chat
            if (deleteForEveryone && found && sameId(found.senderId, currentUserIdRef.current)) {
              socket.emit('message:delete', { messageId: resolvedId, chatId: chatIdRef.current, deleteFor: 'everyone', senderId: currentUserIdRef.current });
              socket.emit('message:delete:everyone', { messageId: resolvedId, chatId: chatIdRef.current, senderId: currentUserIdRef.current });
            } else {
              socket.emit('message:delete', { messageId: resolvedId, chatId: chatIdRef.current, deleteFor: 'me' });
              socket.emit('message:delete:me', { messageId: resolvedId, chatId: chatIdRef.current });
            }
          }
        }
      }

      setSelectedMessages([]);
    } catch (error) {
      Alert.alert("Error", "Failed to delete messages");
    }
  }, [handleDeleteMessage, chatData, indexPendingScheduled]);

  // Backward-compatible wrapper: delete the currently multi-selected messages.
  const deleteSelectedMessages = useCallback(
    (deleteForEveryone) => deleteMessagesByIds(selectedMessage, deleteForEveryone),
    [deleteMessagesByIds, selectedMessage]
  );

  // Prompt (me / everyone) + delete a SINGLE message by id — for the action sheet.
  // `msg` is used only to decide whether "Delete for everyone" is offered.
  const promptDeleteSingleMessage = useCallback((msg) => {
    if (!msg) return;
    const resolvedId = msg.serverMessageId || msg.id || msg.tempId;
    if (!resolvedId) return;
    const isMine = sameId(msg.senderId, currentUserIdRef.current);
    const options = [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete for me', onPress: () => deleteMessagesByIds([resolvedId], false) },
    ];
    if (isMine) options.push({ text: 'Delete for everyone', style: 'destructive', onPress: () => deleteMessagesByIds([resolvedId], true) });
    Alert.alert('Delete Message', 'Delete this message?', options);
  }, [deleteMessagesByIds]);

  // ─── MESSAGE EDITING ───

  // Live stored row for an id-bearing message copy (menu snapshot, composer
  // copy, toolbar selection). allMessagesRef mirrors the SQLite-fed list.
  const findLiveMessageRow = useCallback((msg) => {
    if (!msg) return null;
    const ids = [msg.serverMessageId, msg.id, msg.messageId, msg.tempId].filter(Boolean);
    if (!ids.length) return null;
    const list = allMessagesRef.current || [];
    return list.find((m) => ids.some((i) => sameId(m.serverMessageId, i) || sameId(m.id, i) || sameId(m.tempId, i))) || null;
  }, []);

  const editChatRef = useRef(chatData);
  editChatRef.current = chatData;

  // One notice path for edit problems: Android toast; iOS has no toast
  // primitive in this app, so a title-only Alert is used there.
  const notifyEdit = useCallback((msg) => {
    if (!msg) return;
    if (Platform.OS === 'android') ToastAndroid.show(msg, ToastAndroid.SHORT);
    else Alert.alert(msg);
  }, []);

  const startEditMessage = useCallback((msg) => {
    if (!msg) return;
    // Decide from the LIVE stored row, never from the copy the menu captured.
    const live = findLiveMessageRow(msg) || msg;
    const serverId = serverIdOf(live) || serverIdOf(msg);
    const candidate = { ...live, serverMessageId: serverId };
    const reason = getEditBlockReason(candidate, {
      chat: editChatRef.current,
      myUserId: currentUserIdRef.current,
      isOwn: sameId(live.senderId, currentUserIdRef.current),
    });
    if (reason) {
      const note = blockReasonMessage(reason);
      if (note) notifyEdit(note);
      return;
    }
    setEditingMessage(candidate);
    setSelectedMessages([]);
  }, [findLiveMessageRow, notifyEdit]);

  const cancelEditMessage = useCallback(() => {
    setEditingMessage(null);
  }, []);

  // ─── REPLY ───
  const startReply = useCallback((msg) => {
    if (!msg || msg.isDeleted) return;
    // Resolve sender name if missing
    let enriched = msg;
    if (!msg.senderName && msg.senderId) {
      let name = null;
      if (sameId(msg.senderId, currentUserIdRef.current)) {
        name = currentUserNameRef.current || 'You';
      } else if (chatData?.peerUser?.fullName) {
        name = chatData.peerUser.fullName;
      } else if (groupMembersMapRef.current?.[msg.senderId]?.fullName) {
        name = groupMembersMapRef.current[msg.senderId].fullName;
      }
      if (name) enriched = { ...msg, senderName: name };
    }
    setReplyTarget(enriched);
    setEditingMessage(null);
    setSelectedMessages([]);
  }, [chatData?.peerUser?.fullName]);

  const cancelReply = useCallback(() => {
    setReplyTarget(null);
  }, []);

  // The chat list shows only the LAST message, so an edit touches the preview
  // (Redux + SQLite chats.last_message*) only when the edited message is it.
  const applyEditPreview = useCallback((row, serverMsgId, text, isEdited, editedAt) => {
    const cId = chatIdRef.current;
    if (!cId || !row) return;
    const list = allMessagesRef.current || [];
    let latest = null;
    for (const m of list) {
      if (m.isDeleted || m.systemEvent) continue;
      const t = Number(m.timestamp) || Date.parse(m.createdAt) || 0;
      if (!latest || t >= latest.t) latest = { m, t };
    }
    const lm = latest?.m;
    if (!lm || !(sameId(lm.serverMessageId, serverMsgId) || sameId(lm.id, serverMsgId))) return;
    const preview = {
      text,
      type: row.type || 'text',
      senderId: row.senderId || currentUserIdRef.current,
      status: row.status || 'sent',
      createdAt: row.createdAt || editedAt,
      isEdited,
      editedAt: isEdited ? editedAt : null,
      serverMessageId: serverMsgId,
      messageId: serverMsgId,
    };
    updateLocalLastMessagePreview({
      chatId: cId,
      lastMessage: preview,
      lastMessageAt: row.createdAt || editedAt,
      lastMessageType: row.type || 'text',
      lastMessageSender: row.senderId || currentUserIdRef.current,
      lastMessageEdited: isEdited,
    });
    ChatDatabase.updateChatLastMessage(cId, preview).catch(() => {});
  }, [updateLocalLastMessagePreview]);

  const submitEditMessage = useCallback(async (newText) => {
    if (!editingMessage) return;
    const checked = checkEditText(newText);
    if (!checked.ok) {
      if (checked.reason === 'too_long') { notifyEdit('Message is too long'); return false; }
      return;
    }

    const cId = chatIdRef.current;
    // Re-evaluate against the LIVE stored row at send time: a composer that
    // outlived a read receipt (or a deletion) must not send.
    const liveRow = findLiveMessageRow(editingMessage) || editingMessage;
    const serverMsgId = serverIdOf(liveRow) || serverIdOf(editingMessage);
    if (!serverMsgId || !cId) return;
    const reason = getEditBlockReason({ ...liveRow, serverMessageId: serverMsgId }, {
      chat: editChatRef.current,
      myUserId: currentUserIdRef.current,
      isOwn: sameId(liveRow.senderId, currentUserIdRef.current),
    });
    if (reason) {
      notifyEdit(blockReasonMessage(reason) || "Can't edit this message");
      setEditingMessage(null);
      setText('');
      return;
    }

    const socket = socketRef.current || getSocket();
    if (!socket || !isSocketConnected()) {
      // Offline edit is blocked on purpose (no queue). Returning false tells the
      // caller to keep the composer so the typed text is not lost.
      Alert.alert('Not connected', MSG_OFFLINE);
      return false;
    }

    try {
      const trimmedText = checked.text;
      const editedAt = new Date().toISOString();

      // Server text = what the stored row holds RIGHT NOW (before our optimistic
      // write), not the snapshot taken when the menu opened.
      const preEdit = {
        text: liveRow.text,
        isEdited: Boolean(liveRow.isEdited),
        editedAt: liveRow.editedAt || null,
        editVersion: liveRow.editVersion || 0,
      };

      // Optimistic UI: update state immediately
      setAllMessages(prev => prev.map(m => {
        const isMatch = sameId(m.serverMessageId, serverMsgId) || sameId(m.id, serverMsgId);
        if (!isMatch) return m;
        return { ...m, text: trimmedText, isEdited: true, editedAt };
      }));

      // Persist to SQLite (local write: bypasses the version guard)
      await ChatDatabase.updateMessageEdit(serverMsgId, trimmedText, editedAt, { force: true });

      // Update chat list preview (only when this is the chat's last message)
      applyEditPreview(liveRow, serverMsgId, trimmedText, true, editedAt);

      // Emit to server with the SERVER message ID
      const isGroupEdit = chatData?.chatType === 'group' || chatData?.isGroup;
      const editEvent = isGroupEdit ? 'group:message:edit' : 'message:edit';
      const editPayload = {
        messageId: serverMsgId,
        chatId: cId,
        ...(isGroupEdit && { groupId: chatData?.groupId || chatData?.group?._id || cId }),
        text: trimmedText,
      };
      socket.emit(editEvent, editPayload, (ack) => {
        if (!isEditRejected(ack)) return;
        // Rejected (ALREADY_READ / NOT_EDITABLE / EDIT_TIMEOUT / ...). Roll the
        // optimistic edit back to the pre-edit text in state, SQLite and the
        // chat list - unless a newer edit already replaced our text.
        const current = (allMessagesRef.current || []).find(
          (m) => sameId(m.serverMessageId, serverMsgId) || sameId(m.id, serverMsgId));
        if (!shouldRevertEdit({ optimisticText: trimmedText, currentText: current ? current.text : null })) {
          notifyEdit(editErrorMessage(ack));
          return;
        }
        setAllMessages(prev => prev.map(m => {
          const isMatch = sameId(m.serverMessageId, serverMsgId) || sameId(m.id, serverMsgId);
          if (!isMatch) return m;
          return {
            ...m,
            text: preEdit.text,
            isEdited: preEdit.isEdited,
            editedAt: preEdit.editedAt,
          };
        }));
        if (preEdit.text) {
          ChatDatabase.updateMessageEdit(serverMsgId, preEdit.text, preEdit.editedAt, {
            force: true,
            isEdited: preEdit.isEdited,
          }).then(() => refreshMessagesFromDB()).catch(() => {});
        }
        applyEditPreview(liveRow, serverMsgId, preEdit.text, preEdit.isEdited, preEdit.editedAt);
        notifyEdit(editErrorMessage(ack));
        if (__DEV__) console.warn('[EDIT] rejected', editErrorCode(ack));
      });
    } catch (err) {
      if (__DEV__) console.warn('[EDIT] submitEditMessage error:', err);
    } finally {
      setEditingMessage(null);
    }
  }, [editingMessage, applyEditPreview, findLiveMessageRow, notifyEdit, refreshMessagesFromDB, chatData]);

  // Live watcher (E-A-02): the edit composer follows the stored row. When a read
  // receipt (or delete) makes the message non-editable, leave edit mode with a
  // short notice. Event-driven off allMessages, no timers.
  useEffect(() => {
    if (!editingMessage) return;
    const live = findLiveMessageRow(editingMessage);
    if (!live) return;
    const d = editExitDecision({ ...live, serverMessageId: serverIdOf(live) }, {
      chat: editChatRef.current,
      myUserId: currentUserIdRef.current,
      isOwn: sameId(live.senderId, currentUserIdRef.current),
    });
    if (d.exit) {
      setEditingMessage(null);
      setText('');
      notifyEdit(d.message);
    }
  }, [allMessages, editingMessage, findLiveMessageRow, notifyEdit]);

  const handleDeleteSelected = useCallback(() => {
    if (selectedMessage.length === 0) return;
    const latestMessages = allMessagesRef.current || [];
    const allMyMessages = selectedMessage.every(msgId => {
      const msg = latestMessages.find(m =>
        sameId(m.id, msgId) || sameId(m.serverMessageId, msgId) || sameId(m.tempId, msgId)
      );
      return msg && sameId(msg.senderId, currentUserIdRef.current);
    });
    const options = [{ text: "Cancel", style: "cancel" }, { text: "Delete for me", onPress: () => deleteSelectedMessages(false) }];
    if (allMyMessages) options.push({ text: "Delete for everyone", style: "destructive", onPress: () => deleteSelectedMessages(true) });
    Alert.alert("Delete Messages", `Delete ${selectedMessage.length} message(s)?`, options);
  }, [selectedMessage, deleteSelectedMessages]);

  const handleSearch = useCallback((searchText) => {
    if (searchTimeoutRef.current) clearTimeout(searchTimeoutRef.current);
    setSearch(searchText);
    if (!searchText || searchText.trim() === '') { 
      setIsSearching(false); 
      setSearchResults([]); 
      setCurrentSearchIndex(-1); 
      setMessages(allMessages.filter(msg => msg.chatId === chatIdRef.current)); 
      return; 
    }
    setIsSearching(true);
    searchTimeoutRef.current = setTimeout(() => {
      const searchQuery = searchText.trim().toLowerCase();
      const results = allMessages.filter(msg => 
        msg.chatId === chatIdRef.current && 
        msg.type === 'text' && 
        msg.text && 
        msg.text.toLowerCase().includes(searchQuery)
      );
      const sortedResults = results.sort((a,b) => (b.timestamp || new Date(b.createdAt).getTime()) - (a.timestamp || new Date(a.createdAt).getTime()));
      setSearchResults(sortedResults);
      setMessages(sortedResults);
      setCurrentSearchIndex(sortedResults.length > 0 ? 0 : -1);
    }, 300);
  }, [allMessages]);

  const clearSearch = useCallback(() => { 
    setSearch(''); 
    setIsSearching(false); 
    setSearchResults([]); 
    setCurrentSearchIndex(-1); 
    setMessages(allMessages.filter(msg => msg.chatId === chatIdRef.current)); 
  }, [allMessages]);

  const goToNextResult = useCallback(() => {
    if (searchResults.length === 0) return;
    const nextIndex = (currentSearchIndex + 1) % searchResults.length;
    setCurrentSearchIndex(nextIndex);
    if (flatListRef.current && searchResults[nextIndex]) {
      const messageIndex = messages.findIndex(m => m.id === searchResults[nextIndex].id);
      if (messageIndex !== -1) flatListRef.current.scrollToIndex({ index: messageIndex, animated: true, viewPosition: 0.5 });
    }
  }, [searchResults, currentSearchIndex, messages]);

  const goToPreviousResult = useCallback(() => {
    if (searchResults.length === 0) return;
    const prevIndex = currentSearchIndex === 0 ? searchResults.length - 1 : currentSearchIndex - 1;
    setCurrentSearchIndex(prevIndex);
    if (flatListRef.current && searchResults[prevIndex]) {
      const messageIndex = messages.findIndex(m => m.id === searchResults[prevIndex].id);
      if (messageIndex !== -1) flatListRef.current.scrollToIndex({ index: messageIndex, animated: true, viewPosition: 0.5 });
    }
  }, [searchResults, currentSearchIndex, messages]);

  const handleDownloadMedia = async (msg, downloadOpts = {}) => {
    // Resolved id hoisted so the catch marks FAILED under the SAME key the
    // manager and the bubble use (it used to fall back to the raw message id).
    let resolvedMediaIdForCatch = null;
    try {
      if (!msg) return;

      if (msg?.isDeleted || isDeletedForUser(msg?.deletedFor, currentUserIdRef.current) || msg?.type === 'system') {
        return;
      }
  
      const messageType = String(msg?.type || msg?.mediaType || msg?.messageType || '').toLowerCase();
      if (!isMediaMessageType(messageType)) {
        return;
      }

      // The server already said this file can never be served (SQLite V18
      // media_status). Show why instead of spinning a download that can't
      // succeed; message:media:attached clears the state if it gets repaired.
      if (String(msg?.mediaStatus || '') === 'unavailable') {
        if (!downloadOpts?.auto) {
          showMediaUnavailable({ reason: 'server-unavailable', unavailableReason: msg?.mediaUnavailableReason || null });
        }
        return null;
      }

      const resolvedIdentity = resolveMediaIdentity(msg);
      const mediaId = String(resolvedIdentity?.mediaId || msg?.mediaId || msg?.serverMessageId || msg?.id || msg?.messageId || '');
      resolvedMediaIdForCatch = mediaId || null;
      const serverMsgId = String(resolvedIdentity?.messageId || msg?.serverMessageId || msg?.id || msg?.messageId || '');

      // Resolve groupId: explicit field, or from chat data, or from chatIdRef for group chats
      const isGroup = Boolean(chatData?.chatType === 'group' || chatData?.isGroup);
      const resolvedGroupId = normalizeId(
        msg?.groupId || resolvedIdentity?.groupId || chatData?.groupId || chatData?.group?._id || (isGroup ? chatIdRef.current : null)
      );

      console.log('=== DOWNLOAD MSG DATA ===', redactUrls({
        mediaId,
        serverMsgId,
        isGroup,
        resolvedGroupId,
        mediaUrl: msg?.mediaUrl,
        previewUrl: msg?.previewUrl,
        chatId: msg?.chatId,
        groupId: msg?.groupId,
        mediaMeta: msg?.mediaMeta ? Object.keys(msg.mediaMeta) : null,
        resolvedMediaId: resolvedIdentity?.mediaId,
        resolvedMediaUrl: resolvedIdentity?.mediaUrl,
      }));
      if (!mediaId) {
        showMediaUnavailable({ reason: 'no-media-id' });
        return;
      }

      if (!resolvedIdentity?.mediaUrl && !msg?.mediaUrl && !msg?.previewUrl && !msg?.url) {
        // The row carries no link (cleared / never shipped) but the server may
        // still have the file — ask for a fresh one before giving up.
        let freshUrl = null;
        try {
          const resolved = await mediaResolve([mediaId]);
          const r = resolved?.[mediaId] || null;
          freshUrl = r?.mediaUrl || r?.previewUrl || null;
        } catch { /* fall through to the dialog */ }
        if (!freshUrl) {
          // Offline the resolve simply couldn't run — that is not "the server
          // lost it". Keep the retry icon and try again on reconnect.
          if (!isConnected) {
            networkFailedDownloadsRef.current.set(mediaId, msg);
            setMediaDownloadStates((prev) => ({
              ...prev,
              [mediaId]: {
                ...(prev[mediaId] || { mediaId }),
                status: MEDIA_DOWNLOAD_STATUS.FAILED,
                error: 'offline',
                updatedAt: Date.now(),
              },
            }));
            return null;
          }
          showMediaUnavailable({ reason: 'no-media-url' });
          return;
        }
        msg = { ...msg, mediaUrl: freshUrl };
      }

      const effectiveChatId = normalizeId(msg?.chatId || msg?.groupId || chatIdRef.current);
      const eventKey = buildMediaStatusEventKey(effectiveChatId, mediaId);

      // Keep any prior progress — resuming a paused download continues from
      // its partial bytes, so the ring must not visually reset to 0.
      setMediaDownloadStates((prev) => ({
        ...prev,
        [mediaId]: {
          ...(prev[mediaId] || { mediaId }),
          status: MEDIA_DOWNLOAD_STATUS.DOWNLOADING,
          progress: Number(prev[mediaId]?.progress || 0),
          error: null,
          updatedAt: Date.now(),
        },
      }));

      // Drop any stale transient entry — resolveMediaProgress then falls back
      // to the media state's (preserved) progress until fresh bytes arrive.
      setDownloadProgress(prev => {
        if (!(mediaId in prev)) return prev;
        const copy = { ...prev };
        delete copy[mediaId];
        return copy;
      });

      const localUri = await mediaDownloadManager.download(
        {
          ...msg,
          mediaId,
          messageId: serverMsgId || mediaId,
          mediaUrl: resolvedIdentity?.mediaUrl || msg?.mediaUrl || msg?.previewUrl || msg?.url,
          mediaThumbnailUrl: resolvedIdentity?.mediaThumbnailUrl || msg?.mediaThumbnailUrl || msg?.thumbnailUrl || msg?.previewUrl,
          mediaMeta: resolvedIdentity?.mediaMeta || msg?.mediaMeta || msg?.payload?.mediaMeta || {},
          messageType: messageType,
          fileCategory: msg?.fileCategory || resolvedIdentity?.messageType || messageType,
          chatId: effectiveChatId || chatIdRef.current,
          groupId: resolvedGroupId,
        },
        {
          chatId: effectiveChatId || chatIdRef.current,
          // Original upload name first — caption text as the cache filename
          // leaked into every later share/save of the file.
          filename: msg?.mediaMeta?.fileName || msg?.payload?.mediaMeta?.fileName || msg.fileName || msg.text || `${mediaId}`,
          onProgress: (progressPct) => {
            const normalized = Math.max(0, Math.min(100, Number(progressPct || 0)));
            setDownloadProgress(prev => ({
              ...prev,
              [mediaId]: normalized / 100,
            }));
          },
        }
      );

      if (!localUri) throw new Error("Download failed");
      networkFailedDownloadsRef.current.delete(mediaId);

      await localStorageService.upsertMediaFile({
        mediaId,
        id: mediaId,
        serverMessageId: serverMsgId || mediaId,
        chatId: msg.chatId || chatIdRef.current,
        localPath: localUri,
        messageType: resolvedIdentity?.messageType || msg.type || msg.mediaType || 'file',
        serverUrl: resolvedIdentity?.mediaUrl || msg.mediaUrl || msg.previewUrl || null,
        thumbnailUrl: resolvedIdentity?.mediaThumbnailUrl || msg?.mediaThumbnailUrl || msg?.thumbnailUrl || msg.previewUrl || null,
        metadata: resolvedIdentity?.mediaMeta || msg?.mediaMeta || msg?.payload?.mediaMeta || {},
        downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
        downloadProgress: 100,
        downloadedAt: Date.now(),
        lastError: null,
        createdAtTs: Number(msg?.timestamp || Date.now()),
      });

      setDownloadedMedia((prev) => ({ ...prev, [mediaId]: localUri }));
      setMediaDownloadStates((prev) => ({
        ...prev,
        [mediaId]: {
          ...(prev[mediaId] || { mediaId }),
          status: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
          progress: 100,
          localPath: localUri,
          error: null,
          updatedAt: Date.now(),
        },
      }));

      await applyMediaDownloadedStateLocally({
        messageId: serverMsgId || mediaId,
        chatId: effectiveChatId,
        isMediaDownloaded: true,
        localUri,
      });

      if (eventKey && !isMediaDownloadReported(effectiveChatId, serverMsgId || mediaId)) {
        const deviceId = await getOrCreateDeviceId();
        await queueMediaStatusUpdate({
          messageId: serverMsgId || mediaId,
          chatId: effectiveChatId,
          deviceId,
          isMediaDownloaded: true,
        });
      }

      setDownloadProgress(prev => {
        const copy = { ...prev };
        delete copy[mediaId];
        return copy;
      });

      return localUri;
  
    } catch (error) {
      const stoppedId = String(resolvedMediaIdForCatch || msg?.mediaId || msg?.serverMessageId || msg?.id || '');
      const errText = String(error?.message || '');

      // User pressed pause/cancel — not a failure. MediaDownloadManager
      // already moved the item to PAUSED / NOT_DOWNLOADED and its state event
      // updates mediaDownloadStates; just clear the transient progress entry.
      if (/download paused|download cancelled/i.test(errText)) {
        setDownloadProgress(prev => {
          if (!stoppedId || !(stoppedId in prev)) return prev;
          const copy = { ...prev };
          delete copy[stoppedId];
          return copy;
        });
        return null;
      }

      console.log("❌ handleDownloadMedia error:", error);
      // Storage full is the user's to fix — say so. Only a GENUINE server
      // refusal (404/410, or still refused after a fresh link, no link at all)
      // shows "Couldn't download — ask to resend". A network drop / timeout /
      // stall is transient (WhatsApp): the bubble keeps its retry icon and the
      // download re-runs by itself when the connection comes back.
      if (/storage full/i.test(errText)) {
        Alert.alert("Download failed", errText);
      } else if (isMediaUnavailableError(error)) {
        // Background auto-retry never pops a dialog the user didn't ask for.
        // A typed server answer (MEDIA_DELETED / LOST / NOT_UPLOADED /
        // EXPIRED, or /resolve unavailable) names the reason; MediaService has
        // already stored it on the row so the bubble shows it too.
        if (!downloadOpts?.auto) {
          showMediaUnavailable(error?.isMediaUnavailable
            ? { reason: 'server-unavailable', unavailableReason: error.mediaUnavailableReason || null }
            : { reason: 'download-failed', detail: errText });
        }
      } else if (stoppedId) {
        networkFailedDownloadsRef.current.set(stoppedId, msg);
      }

      const failedId = stoppedId;
      if (failedId) {
        setMediaDownloadStates((prev) => ({
          ...prev,
          [failedId]: {
            ...(prev[failedId] || { mediaId: failedId }),
            status: MEDIA_DOWNLOAD_STATUS.FAILED,
            progress: Number((prev[failedId]?.progress || 0)),
            localPath: prev[failedId]?.localPath || null,
            error: error?.message || 'download failed',
            updatedAt: Date.now(),
          },
        }));
      }
  
      setDownloadProgress(prev => {
        const copy = { ...prev };
        delete copy[stoppedId];
        return copy;
      });

      return null;
    }
  };
  handleDownloadMediaRef.current = handleDownloadMedia;

  const cleanupTempMediaUri = useCallback(async (uri) => {
    try {
      if (!uri) return;
      const normalized = normalizeUri(uri);
      const cacheDir = normalizeUri(FileSystem.cacheDirectory || '');
      if (!normalized || !cacheDir || !normalized.startsWith(cacheDir)) return;
      const info = await FileSystem.getInfoAsync(normalized);
      if (info?.exists) {
        await FileSystem.deleteAsync(normalized, { idempotent: true });
      }
    } catch (error) {
      console.warn('cleanupTempMediaUri failed', error);
    }
  }, []);

  const sendMedia = useCallback(async (mediaObj, options = {}) => {
    if (!mediaObj || !mediaObj.file) return { success: false, error: 'invalid media payload' };
    if (amNotGroupMemberRef.current) return { success: false, error: 'not a group member' }; // left / removed

    const { file, type } = mediaObj;
    const normalizedType = type === 'document' ? 'file' : type;
    // WhatsApp-style View Once: single image/video only. The bubble is
    // metadata-only — no local preview, no thumbnail, no caption.
    const isViewOnceSend = Boolean(mediaObj.viewOnce || options?.viewOnce)
      && ['image', 'video'].includes(normalizedType);
    // A caption the user typed next to the staged photo/video. It used to be
    // dropped here (the composer passed nothing and `text` was overwritten with
    // the file name), so typing with a single image lost the text. View-once
    // bubbles stay captionless by contract.
    const caption = isViewOnceSend
      ? ''
      : String(options?.caption || mediaObj?.caption || '').trim();
    const tempId = options?.tempId || `temp_media_${Date.now()}_${Math.random()}`;
    globalPreparingMediaSends.set(tempId, Date.now());
    const timestamp = options?.createdAt || new Date().toISOString();
    const localSourceUri = normalizeUri(file.uri);
    const shouldInsertLocal = !options?.skipLocalInsert;

    const isGrpMedia = chatData?.chatType === 'group' || chatData?.isGroup;
    // Lock the bubble's shape from the picked file's OWN dimensions so it never
    // resizes when the server's mediaMeta arrives after upload. Missing image
    // dims are back-filled via Image.getSize right after insert (below).
    const localMediaMeta = {
      fileName: file.name || undefined,
      fileSize: Number(file.size) || undefined,
      mimeType: file.type || undefined,
      width: Number(file.width || file.mediaWidth || mediaObj.width) || undefined,
      height: Number(file.height || file.mediaHeight || mediaObj.height) || undefined,
    };
    // Videos must never use the video FILE uri as their "thumbnail" — an .mp4
    // fed into <Image> paints a black box. A real poster frame is extracted
    // locally right after insert (below) so the bubble shows it instantly.
    let localVideoThumb = normalizedType === 'video'
      ? (file.thumbnailUri || file.previewUri || null)
      : null;
    const localMsg = {
      id: tempId,
      tempId,
      // Durable idempotency key — joins this row to the server copy refetched
      // later under its canonical UUID (SQLite client_message_id column).
      clientMessageId: tempId,
      type: normalizedType,
      mediaType: normalizedType,
      // No file-name caption on a photo/video — see createMediaMessagePayload.
      text: isViewOnceSend ? '' : (isVisualMediaType(normalizedType) ? caption : (file.name || '')),
      mediaUrl: '',
      mediaThumbnailUrl: isViewOnceSend ? null : (normalizedType === 'video' ? localVideoThumb : localSourceUri),
      previewUrl: isViewOnceSend ? null : (normalizedType === 'video' ? localVideoThumb : localSourceUri),
      isViewOnce: isViewOnceSend,
      ...(isViewOnceSend
        ? {
            viewOnce: {
              mediaType: normalizedType === 'video' ? 'video' : 'image',
              byteSize: Number(file.size) || null,
              myStatus: 'unopened',
              openedCount: 0,
              totalRecipients: 0,
            },
          }
        : {}),
      localThumbUri: localVideoThumb,
      localUri: localSourceUri,
      mediaMeta: localMediaMeta,
      mediaWidth: localMediaMeta.width,
      mediaHeight: localMediaMeta.height,
      time: moment(timestamp).format("hh:mm A"),
      date: moment(timestamp).format("YYYY-MM-DD"),
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      senderType: 'self',
      receiverId: isGrpMedia ? null : (chatData.peerUser?._id || null),
      chatType: chatData?.chatType || 'private',
      status: 'sending',
      createdAt: timestamp,
      timestamp: new Date(timestamp).getTime(),
      payload: {
        chatId: chatIdRef.current,
        file: { ...file, uri: localSourceUri },
        tempId,
        ...(localVideoThumb ? { localThumbUri: localVideoThumb } : {}),
        isMediaDownloaded: true,
        uploadQueued: false,
      },
      downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
      isMediaDownloaded: true,
      synced: false,
      chatId: chatIdRef.current,
      ...(isGrpMedia && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
      useLocalForSender: true,
    };

    if (shouldInsertLocal) {
      // INSTANT UI: show message immediately with local preview
      setAllMessages((prev) => [localMsg, ...prev]);
      // Seed the in-memory ChatCache so a reopen's instant cache-paint already
      // includes this sending media (prevents the one-frame flicker-out).
      try { ChatCache.addMessage(chatIdRef.current, localMsg); } catch {}

      // Persist the optimistic row to SQLite and AWAIT it (was fire-and-forget with
      // a swallowed error). The heavy file hashing/base64 below saturates the JS
      // thread for hundreds of ms; if this write hadn't committed before the user
      // navigated away + reopened the chat, the reopen's loadMessages read a
      // snapshot WITHOUT the sending bubble ("uploading media disappears on
      // reopen"). Committing it first — and logging any failure instead of
      // swallowing it — guarantees the sending message survives navigation.
      try {
        await ChatDatabase.upsertMessage({ ...localMsg, chatId: chatIdRef.current });
      } catch (persistErr) {
        console.warn('[sendMedia] optimistic persist failed:', persistErr?.message || persistErr);
      }

      // Back-fill intrinsic image dimensions when the picker didn't provide them,
      // so the bubble locks its final shape immediately (no resize on upload).
      if (normalizedType === 'image' && (!localMediaMeta.width || !localMediaMeta.height) && localSourceUri) {
        Image.getSize(
          localSourceUri,
          (w, h) => {
            if (!w || !h) return;
            setAllMessages((prev) => prev.map((m) => (
              m.tempId === tempId
                ? { ...m, mediaWidth: w, mediaHeight: h, mediaMeta: { ...(m.mediaMeta || {}), width: w, height: h } }
                : m
            )));
          },
          () => { /* getSize failed — keep the fallback aspect */ },
        );
      }
    }

    // INSTANT VIDEO POSTER: extract a local frame so the bubble shows a real
    // thumbnail from the first paint (not a videocam placeholder) — the server
    // poster replaces/joins it after upload. Fire-and-forget; runs even for
    // queue replays (shouldInsertLocal=false) since the bubble already exists.
    if (normalizedType === 'video' && !localVideoThumb && localSourceUri && !isViewOnceSend) {
      generateLocalVideoThumbnail(localSourceUri)
        .then((thumbUri) => {
          if (!thumbUri) return;
          localVideoThumb = thumbUri;
          setAllMessages((prev) => prev.map((m) => (
            m.tempId === tempId
              ? {
                  ...m,
                  localThumbUri: thumbUri,
                  mediaThumbnailUrl: m.mediaThumbnailUrl || thumbUri,
                  previewUrl: m.previewUrl || thumbUri,
                  payload: { ...(m.payload || {}), localThumbUri: thumbUri },
                }
              : m
          )));
        })
        .catch(() => {});
    }

    // KILL-SAFE: persist the upload intent BEFORE starting the upload — an app
    // kill mid-upload used to lose the media entirely (rows were only enqueued
    // on a CAUGHT network error). The row keeps the same tempId used for the
    // optimistic bubble and as the socket clientMessageId, so the server's
    // (chatId, clientMessageId) idempotency + local dedupe make replays safe.
    if (!options?.fromQueue) {
      const preQueue = [...(queuedMediaUploadsRef.current || [])];
      const preIdx = preQueue.findIndex((item) => item?.tempId === tempId);
      const preTask = {
        tempId,
        chatId: chatIdRef.current,
        // `caption` folded in: the flush calls sendMedia(row.mediaObj) with no
        // options, so a caption passed by the composer would otherwise be lost.
        mediaObj: { ...mediaObj, caption, file: { ...file, uri: localSourceUri } },
        createdAt: timestamp,
        retries: Number(preQueue[preIdx]?.retries || 0),
        chunkSession: preQueue[preIdx]?.chunkSession || null,
        ...(preQueue[preIdx]?.paused === true ? { paused: true } : {}),
      };
      if (preIdx >= 0) preQueue[preIdx] = preTask;
      else preQueue.push(preTask);
      queuedMediaUploadsRef.current = preQueue;
      await persistMediaUploadQueue(preQueue);
    }

    if (!isConnected) {
      const queue = [...(queuedMediaUploadsRef.current || [])];
      const existingIndex = queue.findIndex((item) => item?.tempId === tempId);
      const queuedTask = {
        tempId,
        chatId: chatIdRef.current,
        mediaObj: {
          ...mediaObj,
          caption,
          file: { ...file, uri: localSourceUri },
        },
        createdAt: timestamp,
        retries: Number(queue[existingIndex]?.retries || 0),
        chunkSession: queue[existingIndex]?.chunkSession || null,
      };
      if (existingIndex >= 0) queue[existingIndex] = queuedTask;
      else queue.push(queuedTask);
      queuedMediaUploadsRef.current = queue;
      await persistMediaUploadQueue(queue);

      // QUEUED IS NOT FAILED. The row is now in the kill-safe upload queue and
      // flushQueuedMediaUploads re-sends it automatically the moment connectivity
      // returns — nothing here needs a user tap. Painting it 'failed' put the
      // Retry overlay on a perfectly healthy send (the failed/cancelled branch in
      // the media bubbles is what renders it), so keep it 'sending': the upload
      // ring stays up until the flush completes, exactly like an in-app send.
      //
      // This is what the SHARE path hit every time. NetworkContext seeds
      // isConnected = true but NetInfo's first emission on a cold start can report
      // false for a beat, and a share send fires in precisely that window — so the
      // bubble flashed Retry and then quietly sent itself once the flush ran.
      setAllMessages((prev) => prev.map((m) => (
        m.tempId === tempId
          ? {
              ...m,
              status: 'sending',
              payload: {
                ...(m.payload || {}),
                uploadQueued: true,
              },
            }
          : m
      )));

      return { success: false, queued: true, error: 'offline queued' };
    }

    // Never start bytes for an upload the user paused — the kill-safe queue
    // row stays parked (paused: true) until an explicit resume.
    if (isUploadPaused(tempId)) {
      return { success: false, paused: true };
    }

    // Continue the ring from the kept percent on cancel→retry / pause→resume
    // (the chunked path reports the real server offset moments later anyway).
    setUploadProgress((prev) => ({ ...prev, [tempId]: Math.max(0.02, Number(prev[tempId] || 0)) }));
    // App-wide double-run guard (see globalActiveMediaUploads): a remounted
    // instance's flush must never re-run a send that is still uploading.
    if (globalActiveMediaUploads.has(tempId)) {
      return { success: false, inFlight: true };
    }
    activeMediaUploadTempIdsRef.current.add(tempId);
    globalActiveMediaUploads.add(tempId);
    globalPreparingMediaSends.delete(tempId); // the upload tracker owns it now

    // Pause/cancel support: aborting this controller kills the direct XHR
    // upload; the chunked path polls the registry between chunks instead.
    const uploadAbortController = new AbortController();
    const unregisterUploadAbort = registerUploadAbort(tempId, () => {
      try { uploadAbortController.abort(); } catch { /* best-effort */ }
    });
    // Chunk offset this attempt starts from: an attempt that moved the server
    // offset forward before the network dropped made real progress, so it
    // must not count against the retry budget (a flaky link that keeps
    // advancing would otherwise end in "Failed" after 4 drops).
    const chunkOffsetAtStart = Number(
      (options?.chunkSession
        || (queuedMediaUploadsRef.current || []).find((q) => q?.tempId === tempId)?.chunkSession
        || {})?.offset || 0,
    );

    try {
      // Compress images (re-encode strips EXIF) + hash the final bytes for
      // server-side dedupe. `hd` on the media object/options skips compression.
      const prep = await prepareOutgoingMediaFile(
        { ...file, uri: localSourceUri },
        normalizedType,
        { hd: Boolean(mediaObj?.hd || options?.hd) }
      );
      const uploadFile = { ...prep.file, uri: normalizeUri(prep.file.uri) };
      const sourceHash = prep.sourceHash;

      const uploadTimeoutMs = uploadTimeoutForSize(uploadFile.size);

      let lastSingleProgressAt = 0; // fed by onUploadProgress → stall watchdog below
      const uploadPromise = uploadMediaFile({
        file: uploadFile,
        chatId: chatIdRef.current,
        dispatch,
        mediaUploadAction: mediaUpload,
        sourceHash,
        sourceHashPromise: prep.sourceHashPromise || null,
        timeoutMs: uploadTimeoutMs,
        // Chunked-session resume state (files > CHUNKED_UPLOAD_THRESHOLD): the
        // queue row carries {sessionId, uri, offset} so an app restart resumes
        // the session instead of restarting from byte 0.
        chunkSession: options?.chunkSession
          || (queuedMediaUploadsRef.current || []).find((q) => q?.tempId === tempId)?.chunkSession
          || null,
        // Pause/cancel: abort the direct XHR; stop the chunk loop cleanly
        // between chunks (server session keeps receivedBytes for resume).
        signal: uploadAbortController.signal,
        isPaused: () => isUploadPaused(tempId) || isUploadCancelled(tempId),
        onChunkSession: (sessionInfo) => {
          const rows = [...(queuedMediaUploadsRef.current || [])];
          const rowIdx = rows.findIndex((q) => q?.tempId === tempId);
          if (rowIdx >= 0) {
            rows[rowIdx] = { ...rows[rowIdx], chunkSession: sessionInfo };
            queuedMediaUploadsRef.current = rows;
            persistMediaUploadQueue(rows).catch(() => {});
          }
        },
        // REAL byte-level progress (XHR upload / chunk offsets) — replaces the
        // old fake setInterval ticker.
        onUploadProgress: ({ loaded, total }) => {
          lastSingleProgressAt = Date.now();
          if (!total) return;
          const fraction = Math.max(0.02, Math.min(0.98, loaded / total));
          setUploadProgress((prev) => ({ ...prev, [tempId]: fraction }));
        },
      });

      // STALL watchdog (same rationale as the album tiles): a fixed
      // size-scaled timeout false-failed huge files on slow links even while
      // bytes were still flowing. Fail only when NO progress event arrives for
      // STALL_MS; the absolute cap is a runaway backstop. The initial stall
      // window also covers the pre-upload steps (Sent/ copy + dedup RTT).
      const SINGLE_STALL_MS = 90000;
      const singleStartedAt = Date.now();
      const singleCapMs = Math.max(uploadTimeoutMs * 4, 30 * 60 * 1000);
      let watchdogTimer = null;
      const timeoutPromise = new Promise((_, reject) => {
        const tick = () => {
          const idleFor = Date.now() - (lastSingleProgressAt || singleStartedAt);
          if (Date.now() - singleStartedAt > singleCapMs) {
            reject(new Error(`upload timeout after ${singleCapMs}ms`));
            return;
          }
          if (idleFor > SINGLE_STALL_MS) {
            // Stop the losing upload loop too — Promise.race does not cancel
            // it, and an orphan loop waking up later raced the retry's PUTs
            // (409 storms) on the same chunk session.
            try { uploadAbortController.abort(); } catch { /* best-effort */ }
            reject(new Error(`upload stalled — no progress for ${Math.round(idleFor / 1000)}s`));
            return;
          }
          watchdogTimer = setTimeout(tick, 5000);
        };
        watchdogTimer = setTimeout(tick, 5000);
      });

      let action;
      try {
        action = await Promise.race([uploadPromise, timeoutPromise]);
      } finally {
        if (watchdogTimer) clearTimeout(watchdogTimer); // the losing timer used to leak
      }
      const uploadedLocalUri = normalizeUri(action?.localUri || uploadFile.uri || localSourceUri);
      const payloadData = action?.payload || action;
      const success = payloadData && (payloadData.status === true || payloadData.statusCode === 200 || payloadData.success === true);

      if (!success) {
        // An aborted direct XHR surfaces as a rejected thunk action (not a
        // throw) — pause/cancel must not flip the bubble to 'failed'.
        if (isUploadCancelled(tempId)) {
          return { success: false, cancelled: true };
        }
        if (isUploadPaused(tempId)) {
          const pausedQueue = [...(queuedMediaUploadsRef.current || [])];
          const pausedIdx = pausedQueue.findIndex((item) => item?.tempId === tempId);
          if (pausedIdx >= 0 && pausedQueue[pausedIdx]?.paused !== true) {
            pausedQueue[pausedIdx] = { ...pausedQueue[pausedIdx], paused: true };
            queuedMediaUploadsRef.current = pausedQueue;
            await persistMediaUploadQueue(pausedQueue);
          }
          return { success: false, paused: true };
        }
        // THROW instead of failing the bubble here.
        //
        // The upload is dispatched as a Redux `createAsyncThunk`, and a thunk
        // that calls rejectWithValue RESOLVES with a rejected action — it never
        // throws. So a plain network failure landed on this branch, not in the
        // catch below, and skipped every bit of the retry machinery: the bubble
        // went straight to "Failed — tap to retry" while the kill-safe queue row
        // (persisted before the upload) quietly re-sent it on the next flush.
        // That is the "Retry dikhta hai, phir back aane par sent" report.
        // Routing it through the catch gives it the same classification,
        // re-queue and backoff every other failure gets.
        const uploadFailure = new Error(
          (typeof payloadData === 'string'
            ? payloadData
            : (payloadData?.message || payloadData?.error)) || 'upload failed',
        );
        // Keep the HTTP status so a genuine 4xx is still treated as permanent.
        // `status` on this payload is sometimes the boolean success flag, so only
        // a plausible HTTP code counts — Number(true) would otherwise arrive as
        // "status 1" and make every failure look like a server verdict.
        const rawStatus = Number(payloadData?.statusCode || payloadData?.status || 0);
        if (rawStatus >= 100 && rawStatus <= 599) uploadFailure.statusCode = rawStatus;
        throw uploadFailure;
      }

      setUploadProgress((prev) => ({ ...prev, [tempId]: 1 }));

      const uploadResponse = payloadData;
      const responseData = uploadResponse.data || uploadResponse;
      const deviceId = await getOrCreateDeviceId();
      // Cancel tapped while the last bytes / the upload "complete" call were in
      // flight: the file is on the server, but the user said "don't send".
      // cancelMediaUpload already parked the queue row and marked the bubble
      // 'cancelled' — do NOT overwrite it with 'uploaded' and emit. A retry
      // re-runs the upload, which the server dedupes by sourceHash.
      if (isUploadCancelled(tempId)) {
        return { success: false, cancelled: true };
      }
      const messagePayload = createMediaMessagePayload({
        uploadResponse: responseData,
        file: { ...uploadFile, sourceHash },
        messageType: type,
        chatType: chatData?.chatType || 'private',
        senderId: currentUserIdRef.current,
        senderDeviceId: deviceId,
        receiverId: chatData.peerUser?._id || null,
        chatId: chatIdRef.current,
        caption,
        // NEVER pass responseData.messageId here — for a deduped upload it is
        // the FIRST message's id (shared media doc) and collides two sends.
      });
      if (isViewOnceSend) {
        // Server contract: viewOnce=true → the row persists with NO media URLs
        // and a frozen recipients list; the wire payload mirrors that.
        messagePayload.viewOnce = true;
        messagePayload.text = '';
        messagePayload.mediaThumbnailUrl = null;
      }

      const payloadValidation = validateMediaMessagePayload(messagePayload);
      if (!payloadValidation.isValid) {
        markMediaFailed(tempId);
        return { success: false, error: `missing fields: ${payloadValidation.missing.join(',')}` };
      }

      const uploadedPreviewUrl = messagePayload.mediaUrl || '';
      const uploadedThumbnailUrl = messagePayload.mediaThumbnailUrl || '';
      const serverMessageId = messagePayload.messageId;
      const mediaId = messagePayload.mediaId;
      const normalizedCategory = messagePayload.messageType;
      const mediaMeta = messagePayload.mediaMeta;

      // For sender, always ensure mediaUrl/previewUrl are usable — fall back to localUri
      const resolvedMediaUrl = uploadedPreviewUrl || uploadedLocalUri;
      // Videos: the preview/thumbnail must be an IMAGE — server poster first,
      // then the locally extracted frame; never the video file itself.
      const resolvedPreviewUrl = normalizedCategory === 'video'
        ? (uploadedThumbnailUrl || localVideoThumb || null)
        : (uploadedThumbnailUrl || uploadedPreviewUrl || uploadedLocalUri);

      // Local thumbnail cache (images only — video thumbs need
      // expo-video-thumbnails, which is not installed). Fire-and-forget.
      if (!isViewOnceSend) {
        generateThumbnail({ file: uploadFile, messageType: normalizedCategory })
          .then((thumbUri) => (thumbUri ? localStorageService.saveThumbnail(mediaId, thumbUri) : null))
          .catch(() => {});
      }

      setAllMessages((prevMessages) => {
        const withoutTemp = prevMessages.filter((m) => m.tempId !== tempId && m.id !== tempId);
        const permanentMsg = {
          id: serverMessageId,
          serverMessageId,
          tempId,
          clientMessageId: tempId,
          type: normalizedCategory,
          mediaType: normalizedCategory,
          text: isViewOnceSend
            ? ''
            : (isVisualMediaType(normalizedCategory)
                ? caption
                : (uploadFile.name || file.name || '')),
          mediaUrl: isViewOnceSend ? '' : resolvedMediaUrl,
          mediaThumbnailUrl: isViewOnceSend ? null : resolvedPreviewUrl,
          previewUrl: isViewOnceSend ? null : resolvedPreviewUrl,
          isViewOnce: isViewOnceSend,
          ...(isViewOnceSend
            ? {
                viewOnce: {
                  mediaType: normalizedCategory === 'video' ? 'video' : 'image',
                  byteSize: Number(mediaMeta?.fileSize || uploadFile.size) || null,
                  myStatus: 'unopened',
                  openedCount: 0,
                  totalRecipients: 0,
                },
              }
            : {}),
          localThumbUri: localVideoThumb || null,
          localUri: uploadedLocalUri,
          serverMediaUrl: uploadedPreviewUrl,
          serverPreviewUrl: uploadedThumbnailUrl,
          time: moment(timestamp).format("hh:mm A"),
          date: moment(timestamp).format("YYYY-MM-DD"),
          senderId: currentUserIdRef.current,
          senderName: currentUserNameRef.current || '',
          senderType: 'self',
          receiverId: isGrpMedia ? null : (chatData.peerUser?._id || null),
          chatType: chatData?.chatType || 'private',
          status: 'uploaded',
          createdAt: timestamp,
          timestamp: new Date(timestamp).getTime(),
          synced: true,
          payload: {
            ...messagePayload,
            file: { ...uploadFile, uri: uploadedLocalUri },
            ...(localVideoThumb ? { localThumbUri: localVideoThumb } : {}),
            isMediaDownloaded: true,
            uploadQueued: false,
          },
          mediaMeta,
          downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
          isMediaDownloaded: true,
          chatId: chatIdRef.current,
          ...(isGrpMedia && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
          useLocalForSender: true,
          mediaId,
        };

        const updated = [permanentMsg, ...withoutTemp];
        const uniqueMessages = deduplicateMessages(updated);
        const sorted = uniqueMessages.sort((a, b) => b.timestamp - a.timestamp);
        saveMessagesToLocal(sorted);
        return sorted;
      });

      // Stash the emit payload so the delivery watchdog can silently re-emit if
      // this first ack is lost — the media is already uploaded, so the user must
      // never see a Retry just because the realtime hop dropped.
      pendingMediaEmitRef.current[tempId] = { ...messagePayload, tempId };
      mediaReemitTriedRef.current.delete(tempId);
      await sendMessageViaSocket({ ...messagePayload, tempId }, tempId).catch((err) => {
        console.warn('media socket ack failed', err?.message || err);
      });
      // The server now holds this file. Multi-chat Share (services/shareFanout)
      // waits for this to send the SAME mediaId to the other chosen chats —
      // whichever path finished the upload (first try, queue, retry).
      if (!isViewOnceSend) {
        DeviceEventEmitter.emit('chat:media:uploaded', {
          tempId,
          chatId: chatIdRef.current,
          messageType: normalizedCategory,
          text: isVisualMediaType(normalizedCategory) ? caption : (uploadFile.name || file.name || ''),
          mediaId,
          mediaUrl: uploadedPreviewUrl,
          mediaThumbnailUrl: uploadedThumbnailUrl,
          mediaMeta,
          localUri: uploadedLocalUri || null,
        });
      }

      const queue = [...(queuedMediaUploadsRef.current || [])].filter((item) => item?.tempId !== tempId);
      queuedMediaUploadsRef.current = queue;
      await persistMediaUploadQueue(queue);
      registryClearUploadFlags(tempId);
      setPausedUploads((prev) => {
        if (!prev[tempId]) return prev;
        const next = { ...prev };
        delete next[tempId];
        return next;
      });
      return { success: true, tempId, messageId: serverMessageId };
    } catch (err) {
      const message = String(err?.message || err || 'upload failed');

      // Cancelled mid-flight: cancelMediaUpload already parked the queue row
      // (cancelled: true, chunkSession kept for a later resume-from-offset)
      // and marked the message 'cancelled' — swallow the abort quietly.
      if (isUploadCancelled(tempId)) {
        return { success: false, cancelled: true };
      }

      // Paused: NOT a failure. The bubble stays 'sending' with a paused ring,
      // and the kill-safe queue row (persisted before upload started) gets a
      // durable paused flag so a relaunch keeps it parked.
      if (isUploadPaused(tempId)) {
        const queue = [...(queuedMediaUploadsRef.current || [])];
        const idx = queue.findIndex((item) => item?.tempId === tempId);
        if (idx >= 0 && queue[idx]?.paused !== true) {
          queue[idx] = { ...queue[idx], paused: true };
          queuedMediaUploadsRef.current = queue;
          await persistMediaUploadQueue(queue);
        }
        return { success: false, paused: true };
      }

      const httpStatus = Number(
        err?.statusCode || err?.status || err?.response?.status || 0,
      );
      // NOTE the exact strings. Our own uploader (Config/Https.js `xhrUpload`)
      // rejects a transport failure with "Network error" and a timeout with
      // "Request timed out", and a rejected upload thunk that carried no message
      // of its own surfaces the generic "upload failed" — none of which matched
      // the old "network request failed" pattern, so the app's most common
      // upload failures were not classified as retryable at all.
      //
      // A status of 0 means the request never got an answer (transport). 408 and
      // 429 are the server telling us to come back later. Anything else with a
      // real status is the server's verdict, not a blip.
      let isNetworkFailure =
        /network request failed|network error|failed to fetch|request timed out|timeout|aborted|socket not connected|upload failed/i
          .test(message)
        && (!httpStatus || httpStatus === 408 || httpStatus === 429 || httpStatus >= 500);
      // A source file that no longer exists (cleared cache, deleted from the
      // gallery) ALSO surfaces as "Network error" from the RN uploader — it
      // was retried forever as a network blip with a spinner that never
      // ends. It can never succeed: fail it like WhatsApp does.
      let sourceMissing = false;
      if (isNetworkFailure && /^file:\/\//i.test(String(localSourceUri || ''))) {
        try {
          const srcInfo = await FileSystem.getInfoAsync(localSourceUri);
          if (srcInfo && srcInfo.exists === false) {
            isNetworkFailure = false;
            sourceMissing = true;
            console.warn('[SEND MEDIA] source file missing — not retrying', { fileName: file?.name });
          }
        } catch { /* unknown — keep the network classification */ }
      }

      // A 4xx is the server saying this upload will NEVER succeed — blocked file
      // type, too large, malformed. The kill-safe queue row was persisted BEFORE
      // the upload started, and nothing below removes it on a non-network
      // failure, so every flush replayed a hopeless upload (up to
      // MEDIA_UPLOAD_MAX_RETRIES) and re-hit the server each time. Treat it as
      // terminal: drop the row, leave the bubble 'failed' for the user to act on.
      // 401 is excluded (the interceptor refreshes and retries), as are the
      // genuinely transient 408/429.
      const rejectionStatus = Number(
        err?.statusCode || err?.status || err?.response?.status || 0,
      );
      const isPermanentRejection = sourceMissing || (
        rejectionStatus >= 400 &&
        rejectionStatus < 500 &&
        ![401, 408, 429].includes(rejectionStatus));

      // Retryable transport failures are re-queued below — warn, don't raise
      // the red dev overlay ("Network Error" here is a blip, not a dead end).
      if (isNetworkFailure) {
        // Network drop: the row stays queued and resumes by itself — an info
        // line, not a ❌ (WhatsApp/Telegram never surface this as an error).
        console.log('[SEND MEDIA] network interrupted — will resume automatically', {
          message,
          isConnected,
          networkType,
          fileName: file?.name,
        });
      } else {
        console.error('❌ [SEND MEDIA] Error:', {
          message,
          isConnected,
          networkType,
          fileUri: localSourceUri,
          fileType: file?.type,
          fileName: file?.name,
        });
      }

      // A TRANSIENT transport error is not something the user has to act on —
      // the block below re-queues the task and it is retried automatically (and
      // usually succeeds on the next attempt; the receiver gets the media fine).
      // Painting "Failed — tap to retry" here regardless is what made a shared
      // photo/file look broken the moment it was sent, only to show as sent
      // once the user left the chat and came back (reopening the chat repaints
      // every still-queued row as 'sending' — see rehydratePendingUploadBubbles).
      // Keep the sending spinner while a retry is still coming; the bubble only
      // goes red once the retry budget is spent or the server refused the file
      // outright.
      const queueSnapshot = [...(queuedMediaUploadsRef.current || [])];
      const existingIndex = queueSnapshot.findIndex((item) => item?.tempId === tempId);
      const chunkOffsetNow = Number(
        (existingIndex >= 0 ? queueSnapshot[existingIndex]?.chunkSession?.offset : 0) || 0,
      );
      const progressed = isNetworkFailure && chunkOffsetNow > chunkOffsetAtStart;
      const nextRetries = progressed
        ? 0
        : Number((existingIndex >= 0 ? queueSnapshot[existingIndex]?.retries : 0) || 0);
      const willAutoRetry = isNetworkFailure && nextRetries < MEDIA_UPLOAD_MAX_RETRIES;
      if (!willAutoRetry) markMediaFailed(tempId);

      // The queue row was persisted BEFORE the upload started (kill-safe), so
      // any failure — network or otherwise — leaves it in place for the
      // reconnect flush / manual retry. Keep the chunk session on the row so a
      // large upload resumes instead of restarting.
      if (isNetworkFailure) {
        const queue = queueSnapshot;
        const task = {
          tempId,
          chatId: chatIdRef.current,
          mediaObj: {
            ...mediaObj,
            caption,
            file: { ...file, uri: localSourceUri },
          },
          createdAt: timestamp,
          retries: nextRetries,
          chunkSession: (existingIndex >= 0 ? queue[existingIndex]?.chunkSession : null) || null,
        };
        if (existingIndex >= 0) queue[existingIndex] = task;
        else queue.push(task);
        queuedMediaUploadsRef.current = queue;
        await persistMediaUploadQueue(queue);
        if (willAutoRetry) scheduleMediaRetry(tempId, nextRetries);
      } else if (isPermanentRejection) {
        console.warn('[SEND MEDIA] permanent rejection — not retrying', {
          status: rejectionStatus,
          message,
          fileName: file?.name,
          fileType: file?.type,
        });
        const queue = [...(queuedMediaUploadsRef.current || [])].filter(
          (item) => item?.tempId !== tempId,
        );
        queuedMediaUploadsRef.current = queue;
        await persistMediaUploadQueue(queue);
        registryClearUploadFlags(tempId);
      }

      return { success: false, error: message, permanent: isPermanentRejection, progressed };
    } finally {
      unregisterUploadAbort();
      activeMediaUploadTempIdsRef.current.delete(tempId);
      globalActiveMediaUploads.delete(tempId);
      if (!options?.fromQueue) {
        setPendingMedia(null);
      }
      setDownloadProgress((prev) => {
        const p = { ...prev };
        delete p[tempId];
        return p;
      });
      setTimeout(() => {
        setUploadProgress((prev) => {
          // Keep the frozen percent on a paused/cancelled ring — the retry
          // continues from it. Same for a row still queued for an automatic
          // retry (network drop): the chunked session resumes from the
          // server's offset, so dropping the ring to 2% while offline read as
          // "restarting from zero".
          if (isUploadPaused(tempId) || isUploadCancelled(tempId)) return prev;
          if ((queuedMediaUploadsRef.current || []).some((q) => q?.tempId === tempId)) return prev;
          const next = { ...prev };
          delete next[tempId];
          return next;
        });
      }, 900);

      // Delivery watchdog (replaces the old optimistic 'sent' promotion, which
      // faked a double-tick off the HTTP upload's messageId even when the socket
      // emit never reached the server/receiver — the "sender shows sent but the
      // receiver never gets it" bug). The HONEST 'sent' comes ONLY from the
      // socket ack (onAck → reconcile in sendMessageViaSocket): an ack means the
      // server stored+relayed the message, so the receiver will get it.
      //
      // Here we handle the OPPOSITE case: if the socket is CONNECTED but no ack
      // arrived, the emit was lost → mark 'failed' so the user gets a manual
      // Retry (which re-emits the already-uploaded media; the server dedupes on
      // clientMessageId, so no duplicate). If we're OFFLINE, leave it 'sending' —
      // the pending-emit queue replays it on reconnect. 'sent' outranks 'failed'
      // in getMessageStatusPriority, so a late ack self-heals the bubble.
      setTimeout(() => {
        setAllMessages((prev) => {
          let changed = false;
          const updated = prev.map((m) => {
            if (m.tempId !== tempId) return m;
            // Acked ('sent') or offline → nothing to do here (a late ack
            // self-heals; reconnect replay handles the offline case).
            if (m.status === 'sent' || !isSocketConnected()) return m;
            // The user paused / cancelled it: parked on purpose, not a lost
            // emit. This watchdog used to flip a ⏸ upload to "Failed" 12s later.
            if (isUploadPaused(tempId) || isUploadCancelled(tempId) || m.status === 'cancelled') return m;
            // Did the FILE upload actually finish? A stashed emit payload is set
            // only after a successful upload; a real (non-temp) mediaId is the
            // durable signal. NOTE sendMessageViaSocket flips the row back to
            // 'sending' post-upload for the delivery clock, so status alone can't
            // tell "still uploading" from "uploaded, awaiting ack".
            const realMediaId = String(m.mediaId || '');
            const uploadDone = Boolean(pendingMediaEmitRef.current[tempId])
              || (realMediaId && !/^temp_/i.test(realMediaId));
            if (uploadDone) {
              // Uploaded but no ack yet → the realtime emit was likely lost.
              // Re-emit ONCE silently (server dedupes on clientMessageId) instead
              // of showing a Retry for media that is already safely on the server.
              const stashed = pendingMediaEmitRef.current[tempId];
              if (stashed && !mediaReemitTriedRef.current.has(tempId)) {
                mediaReemitTriedRef.current.add(tempId);
                sendMessageViaSocket(stashed, tempId).catch(() => {});
              }
              return m;
            }
            // Upload never completed while online → a real failure the user
            // should be able to retry — UNLESS the task is still sitting in the
            // upload queue with retries left. This watchdog runs from `finally`,
            // so it fires 12s after a transient transport error too, and would
            // otherwise undo the whole point of keeping the bubble on 'sending'
            // while the automatic re-send is still coming.
            const stillQueued = (queuedMediaUploadsRef.current || []).some(
              (q) => q?.tempId === tempId
                && Number(q?.retries || 0) < MEDIA_UPLOAD_MAX_RETRIES
                && q?.paused !== true && q?.cancelled !== true,
            );
            if (stillQueued) return m;
            if (m.status === 'sending' || m.status === 'uploading') {
              console.warn('[FAILED-TRACE] media watchdog', { tempId, status: m.status, mediaId: String(m.mediaId || ''), stashed: Boolean(pendingMediaEmitRef.current[tempId]) });
              changed = true;
              return { ...m, status: 'failed' };
            }
            return m;
          });
          // Watchdog fired — drop the stash/guard regardless (bounded memory).
          delete pendingMediaEmitRef.current[tempId];
          mediaReemitTriedRef.current.delete(tempId);
          if (changed) {
            saveMessagesToLocal(updated);
            return updated;
          }
          return prev;
        });
      }, 12000);
    }
  }, [
    isConnected,
    networkType,
    dispatch,
    chatData.peerUser,
    deduplicateMessages,
    saveMessagesToLocal,
    getOrCreateDeviceId,
    createMediaMessagePayload,
    validateMediaMessagePayload,
    sendMessageViaSocket,
    persistMediaUploadQueue,
    scheduleMediaRetry,
  ]);

  /* ========== WhatsApp-style media album send ==========
     One message bubble carries every file picked together:
       1. Optimistic 'album' row with local previews (per-tile upload state).
       2. Files upload in parallel (3 at a time, per-file retry + timeout).
       3. A single message:send / group:message:send goes out with
          mediaItems[] + mediaGroupId; ack reconciles via tempId as usual.
     Offline / network failure re-queues the WHOLE album (same queue as
     single media — flushQueuedMediaUploads branches on `albumObj`). */
  const ALBUM_UPLOAD_CONCURRENCY = 3;

  const albumFileCategory = (mime) => {
    const m = String(mime || '').toLowerCase();
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    return 'document';
  };

  const sendMediaGroup = useCallback(async (albumObj, options = {}) => {
    const files = (albumObj?.files || []).filter((f) => f?.uri);
    if (!files.length) return { success: false, error: 'invalid album payload' };
    if (amNotGroupMemberRef.current) return { success: false, error: 'not a group member' };

    const caption = albumObj?.caption || '';
    const tempId = options?.tempId || `temp_album_${Date.now()}_${Math.random()}`;
    // Another instance (pre-remount) is ALREADY running this exact send —
    // never start a second concurrent run of the same tempId (that race is
    // what duplicated albums across chat-list reloads).
    if (globalActiveMediaUploads.has(tempId)) {
      return { success: false, inFlight: true };
    }
    const timestamp = options?.createdAt || new Date().toISOString();
    const mediaGroupId = albumObj?.mediaGroupId || `mg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const isGrpMedia = chatData?.chatType === 'group' || chatData?.isGroup;
    const shouldInsertLocal = !options?.skipLocalInsert;

    // REPLAY FAST-PATH: a reconnect/boot flush re-running an album whose files
    // ALL uploaded already (only the socket ack was lost) must not re-run the
    // upload pipeline — that reset every tile to 'uploading' and flashed the
    // progress ring back onto an already-sent bubble. Just re-emit the send
    // (server dedupes on clientMessageId) and clear the queue row.
    if (options?.fromQueue) {
      const existing = (allMessagesRef.current || []).find((m) => m?.tempId === tempId);
      const doneItems = Array.isArray(existing?.mediaItems) ? existing.mediaItems : [];
      const allUploaded = doneItems.length > 0 && doneItems.every((it) => {
        const id = String(it?.mediaId || '');
        return id && !/^temp_/i.test(id);
      });
      if (allUploaded) {
        const clean = doneItems.map((it) => ({
          mediaId: String(it.mediaId),
          fileCategory: it.fileCategory || 'image',
          mediaUrl: it.mediaUrl || '',
          mediaThumbnailUrl: it.mediaThumbnailUrl || '',
          mediaMeta: it.mediaMeta || {},
        }));
        const deviceId = await getOrCreateDeviceId();
        const first = clean[0];
        const replayPayload = {
          chatId: chatIdRef.current,
          chatType: chatData?.chatType || 'private',
          senderId: currentUserIdRef.current,
          senderDeviceId: deviceId,
          receiverId: isGrpMedia ? null : (chatData.peerUser?._id || null),
          ...(isGrpMedia && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
          messageType: clean.length > 1 ? 'album' : (first.fileCategory === 'document' ? 'file' : first.fileCategory),
          text: caption,
          mediaGroupId,
          mediaItems: clean,
          mediaId: first.mediaId,
          mediaUrl: first.mediaUrl,
          mediaThumbnailUrl: first.mediaThumbnailUrl || first.mediaUrl,
          mediaMeta: first.mediaMeta,
          status: 'sent',
          createdAt: timestamp,
        };
        await sendMessageViaSocket({ ...replayPayload, tempId }, tempId).catch(() => {});
        const queue = [...(queuedMediaUploadsRef.current || [])].filter((q) => q?.tempId !== tempId);
        queuedMediaUploadsRef.current = queue;
        await persistMediaUploadQueue(queue);
        return { success: true, tempId, failedCount: 0 };
      }
    }

    const normFiles = files.map((f) => ({ ...f, uri: normalizeUri(f.uri) }));
    let liveItems = normFiles.map((f) => ({
      mediaId: null,
      fileCategory: albumFileCategory(f.type),
      mediaUrl: null,
      mediaThumbnailUrl: null,
      localUri: f.uri,
      // Local poster for video tiles — extracted below; tiles never feed the
      // video file into <Image> (black box), so without this they'd show a
      // videocam placeholder for the whole upload.
      localThumbUri: f.thumbnailUri || f.previewUri || null,
      mediaMeta: { fileName: f.name, fileSize: f.size || null, mimeType: f.type },
      uploadStatus: 'pending',
      uploadProgress: 0,
    }));

    // INSTANT VIDEO POSTERS: extract a local frame per video tile right away
    // (fire-and-forget), patching both the live snapshot and the bubble.
    liveItems.forEach((it, index) => {
      if (it.fileCategory !== 'video' || it.localThumbUri || !it.localUri) return;
      generateLocalVideoThumbnail(it.localUri)
        .then((thumbUri) => {
          if (!thumbUri) return;
          liveItems = liveItems.map((item, i) => (i === index ? { ...item, localThumbUri: thumbUri } : item));
          const snapshot = liveItems;
          setAllMessages((prev) => prev.map((m) => (
            m.tempId === tempId ? { ...m, mediaItems: snapshot } : m
          )));
        })
        .catch(() => {});
    });

    const localMsg = {
      id: tempId,
      tempId,
      type: 'album',
      mediaType: 'album',
      text: caption,
      mediaGroupId,
      mediaItems: liveItems,
      mediaUrl: '',
      mediaThumbnailUrl: liveItems[0]?.localUri || '',
      previewUrl: liveItems[0]?.localUri || '',
      localUri: liveItems[0]?.localUri || '',
      time: moment(timestamp).format("hh:mm A"),
      date: moment(timestamp).format("YYYY-MM-DD"),
      senderId: currentUserIdRef.current,
      senderName: currentUserNameRef.current || '',
      senderType: 'self',
      receiverId: isGrpMedia ? null : (chatData.peerUser?._id || null),
      chatType: chatData?.chatType || 'private',
      status: 'sending',
      createdAt: timestamp,
      timestamp: new Date(timestamp).getTime(),
      payload: {
        chatId: chatIdRef.current,
        albumFiles: normFiles,
        caption,
        mediaGroupId,
        tempId,
        isMediaDownloaded: true,
        uploadQueued: false,
      },
      downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
      isMediaDownloaded: true,
      synced: false,
      chatId: chatIdRef.current,
      ...(isGrpMedia && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
      useLocalForSender: true,
    };

    if (shouldInsertLocal) {
      setAllMessages((prev) => [localMsg, ...prev]);
      // Seed the in-memory ChatCache too, so a reopen's INSTANT cache-paint
      // already shows the sending album (without this the stale cache paints
      // first WITHOUT it → the bubble flickers out for a frame until the SQLite
      // read / queue rehydrate fills it back in).
      try { ChatCache.addMessage(chatIdRef.current, localMsg); } catch {}
      // Persist the optimistic album row and AWAIT it (was fire-and-forget with a
      // swallowed error — the same bug the single-media sendMedia path already
      // fixed). The chunked upload + per-file hashing below saturates the JS
      // thread for a long time; if this write hadn't committed before the user
      // navigated away + reopened the chat, the reopen's loadMessages read a
      // snapshot WITHOUT the sending album bubble ("uploading album disappears on
      // reopen, reappears only after upload completes"). Committing it first —
      // and logging any failure instead of swallowing it — guarantees the sending
      // album survives navigation.
      try {
        await ChatDatabase.upsertMessage({ ...localMsg, chatId: chatIdRef.current });
        // DIAG: confirm the sending album row actually committed to SQLite.
        try {
          const _back = await ChatDatabase.messageExists(tempId);
          console.log('[DIAG] album optimistic persisted?', { tempId, mediaGroupId, existsInSQLite: _back, chatId: chatIdRef.current });
        } catch {}
      } catch (persistErr) {
        console.warn('[sendMediaGroup] optimistic persist failed:', persistErr?.message || persistErr);
      }
    }

    const queueAlbumTask = async () => {
      const queue = [...(queuedMediaUploadsRef.current || [])];
      const existingIndex = queue.findIndex((item) => item?.tempId === tempId);
      const task = {
        tempId,
        chatId: chatIdRef.current,
        albumObj: { files: normFiles, caption, mediaGroupId },
        createdAt: timestamp,
        retries: Number((existingIndex >= 0 ? queue[existingIndex]?.retries : 0) || 0),
        ...(existingIndex >= 0 && queue[existingIndex]?.paused === true ? { paused: true } : {}),
      };
      if (existingIndex >= 0) queue[existingIndex] = task;
      else queue.push(task);
      queuedMediaUploadsRef.current = queue;
      await persistMediaUploadQueue(queue);
    };

    // KILL-SAFE: persist the album task BEFORE uploading so an app kill
    // mid-upload replays it on next boot (same tempId → same clientMessageId →
    // server + local dedupe stop duplicates).
    if (!options?.fromQueue) {
      await queueAlbumTask();
    }

    if (!isConnected) {
      // Queued, not failed — the single-media path already keeps the sending
      // ring here (NetInfo reports false for a beat on a cold start, which is
      // exactly when a share sends), and an album must behave the same.
      await queueAlbumTask();
      setAllMessages((prev) => prev.map((m) => (
        m.tempId === tempId
          ? { ...m, status: 'sending', payload: { ...(m.payload || {}), uploadQueued: true } }
          : m
      )));
      return { success: false, queued: true, error: 'offline queued' };
    }

    const patchItem = (index, patch) => {
      liveItems = liveItems.map((item, i) => (i === index ? { ...item, ...patch } : item));
      const snapshot = liveItems;
      setAllMessages((prev) => prev.map((m) => (
        m.tempId === tempId ? { ...m, mediaItems: snapshot } : m
      )));
    };

    setUploadProgress((prev) => ({ ...prev, [tempId]: 0.05 }));
    // Overall = mean of per-tile REAL byte progress (done tiles count as 1).
    const refreshOverallProgress = () => {
      const total = liveItems.length || 1;
      const sum = liveItems.reduce((acc, i) => (
        acc + (i.uploadStatus === 'done'
          ? 1
          : Math.max(0, Math.min(1, Number(i.uploadProgress || 0) / 100)))
      ), 0);
      setUploadProgress((prev) => ({ ...prev, [tempId]: Math.max(0.05, Math.min(0.98, sum / total)) }));
    };

    const lastItemProgressAt = {};
    // Stall detection: updated on EVERY progress event (the patch throttle map
    // above deliberately isn't — it only tracks painted frames).
    const lastProgressEventAt = {};
    const uploadOne = async (index) => {
      const file = normFiles[index];
      const attempt = async () => {
        // Compress images (EXIF strip) + hash final bytes for server dedupe.
        const prep = await prepareOutgoingMediaFile(
          file,
          albumFileCategory(file.type),
          { hd: Boolean(albumObj?.hd) }
        );
        const uploadTimeoutMs = uploadTimeoutForSize(prep.file?.size || file.size);
        // Album pause/cancel is message-level (keyed by the album tempId) —
        // every tile registers its own abort so one pause stops them all.
        const tileAbortController = new AbortController();
        const unregisterTileAbort = registerUploadAbort(tempId, () => {
          try { tileAbortController.abort(); } catch { /* best-effort */ }
        });
        let action;
        try {
          const uploadPromise = uploadMediaFile({
            file: prep.file,
            chatId: chatIdRef.current,
            dispatch,
            mediaUploadAction: mediaUpload,
            sourceHash: prep.sourceHash,
            sourceHashPromise: prep.sourceHashPromise || null,
            timeoutMs: uploadTimeoutMs,
            signal: tileAbortController.signal,
            isPaused: () => isUploadPaused(tempId) || isUploadCancelled(tempId),
            // REAL byte progress per tile (throttled — patchItem re-renders the bubble).
            onUploadProgress: ({ loaded, total }) => {
              lastProgressEventAt[index] = Date.now();
              if (!total) return;
              const now = Date.now();
              if (loaded < total && now - (lastItemProgressAt[index] || 0) < 150) return;
              lastItemProgressAt[index] = now;
              patchItem(index, { uploadProgress: Math.round((loaded / total) * 100) });
              refreshOverallProgress();
            },
          });
          // STALL watchdog, not a total-time timeout. A fixed size-scaled
          // timeout false-failed big files on slow links — 27/30 uploads done
          // and the last huge videos got killed MID-TRANSFER with bytes still
          // flowing, flipping the whole album to Retry. Now a file only fails
          // when NO progress event arrives for STALL_MS (genuinely dead
          // transfer); a slow-but-moving upload runs to completion. The
          // absolute cap is a runaway backstop only.
          const STALL_MS = 90000;
          const startedAt = Date.now();
          const capMs = Math.max(uploadTimeoutMs * 4, 30 * 60 * 1000);
          let stallTimer = null;
          const timeoutPromise = new Promise((_, reject) => {
            const tick = () => {
              const idleFor = Date.now() - (lastProgressEventAt[index] || startedAt);
              if (Date.now() - startedAt > capMs) {
                reject(new Error(`upload timeout after ${capMs}ms`));
                return;
              }
              if (idleFor > STALL_MS) {
                try { tileAbortController.abort(); } catch { /* best-effort */ }
                reject(new Error(`upload stalled — no progress for ${Math.round(idleFor / 1000)}s`));
                return;
              }
              stallTimer = setTimeout(tick, 5000);
            };
            stallTimer = setTimeout(tick, 5000);
          });
          try {
            action = await Promise.race([uploadPromise, timeoutPromise]);
          } finally {
            if (stallTimer) clearTimeout(stallTimer);
          }
        } finally {
          unregisterTileAbort();
        }
        const payloadData = action?.payload || action;
        const ok = payloadData && (payloadData.status === true || payloadData.statusCode === 200 || payloadData.success === true);
        if (!ok) throw new Error(payloadData?.message || 'upload failed');
        const data = payloadData.data || payloadData;
        return {
          mediaId: String(data?.mediaId || ''),
          fileCategory: data?.fileCategory || albumFileCategory(file.type),
          mediaUrl: data?.previewUrl || data?.mediaUrl || '',
          mediaThumbnailUrl: data?.thumbnailUrl || data?.mediaThumbnailUrl || '',
          mediaMeta: {
            fileName: prep.file.name || file.name,
            fileSize: data?.sizeAfter || prep.file.size || file.size || null,
            mimeType: prep.file.type || file.type,
            width: data?.width || null,
            height: data?.height || null,
            duration: data?.duration || null,
            ...(data?.contentHash ? { contentHash: data.contentHash } : {}),
            ...((data?.sourceHash || prep.sourceHash)
              ? { sourceHash: data?.sourceHash || prep.sourceHash }
              : {}),
          },
        };
      };

      patchItem(index, { uploadStatus: 'uploading' });
      // 3 tries with growing backoff — a mid-album transient (socket blip,
      // presign 5xx) shouldn't burn a file. Already-uploaded bytes dedupe via
      // sourceHash, so a retried attempt is cheap for anything that got through.
      for (let tries = 0; tries < 3; tries += 1) {
        try {
          const item = await attempt();
          patchItem(index, { ...item, uploadStatus: 'done', uploadProgress: 100 });
          refreshOverallProgress();
          return item;
        } catch (err) {
          // Paused/cancelled: not a failure — keep the tile in its pending
          // state (ring stays up, frozen) and stop retrying immediately.
          if (isUploadPaused(tempId) || isUploadCancelled(tempId)) {
            patchItem(index, { uploadStatus: 'pending' });
            return { error: 'upload paused', paused: true };
          }
          if (tries < 2) {
            await new Promise((r) => setTimeout(r, 1000 * (tries + 1)));
            continue;
          }
          patchItem(index, { uploadStatus: 'failed', uploadProgress: 0 });
          refreshOverallProgress();
          return { error: String(err?.message || err) };
        }
      }
      return { error: 'upload failed' };
    };

    // Parked by the user — don't start any bytes until an explicit resume.
    if (isUploadPaused(tempId)) {
      return { success: false, paused: true };
    }

    if (globalActiveMediaUploads.has(tempId)) {
      return { success: false, inFlight: true };
    }
    activeMediaUploadTempIdsRef.current.add(tempId);
    globalActiveMediaUploads.add(tempId);
    try {
      const results = new Array(normFiles.length);
      let cursor = 0;
      const workerCount = Math.min(ALBUM_UPLOAD_CONCURRENCY, normFiles.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < normFiles.length) {
          // Paused/cancelled mid-album — stop pulling new files.
          if (isUploadPaused(tempId) || isUploadCancelled(tempId)) break;
          const index = cursor;
          cursor += 1;
          results[index] = await uploadOne(index);
        }
      }));

      if (isUploadCancelled(tempId)) {
        return { success: false, cancelled: true };
      }
      if (isUploadPaused(tempId)) {
        // Bubble stays 'sending'; the kill-safe queue row gets a durable
        // paused flag. Finished tiles keep their server data — the resume
        // re-run dedupes them via sourceHash and only uploads what's left.
        const queue = [...(queuedMediaUploadsRef.current || [])];
        const idx = queue.findIndex((item) => item?.tempId === tempId);
        if (idx >= 0 && queue[idx]?.paused !== true) {
          queue[idx] = { ...queue[idx], paused: true };
          queuedMediaUploadsRef.current = queue;
          await persistMediaUploadQueue(queue);
        }
        return { success: false, paused: true };
      }

      const uploaded = results.filter((r) => r && !r.error);
      const failedCount = results.length - uploaded.length;

      if (!uploaded.length) {
        // Same widened pattern as the single-media path — our uploader says
        // "Network error" / "Request timed out", and "upload failed" is what a
        // rejected upload thunk surfaces.
        const allNetwork = results.every((r) => /network request failed|network error|failed to fetch|request timed out|timeout|aborted|socket not connected|upload failed/i.test(String(r?.error || '')));
        if (allNetwork) {
          await queueAlbumTask();
          scheduleMediaRetry(tempId, 0);
        } else {
          markMediaFailed(tempId);
        }
        return { success: false, error: 'all uploads failed' };
      }

      setUploadProgress((prev) => ({ ...prev, [tempId]: 1 }));
      const deviceId = await getOrCreateDeviceId();
      // Same late-cancel guard as the single-media path: never emit an album
      // the user cancelled while its last upload was finishing.
      if (isUploadCancelled(tempId)) {
        return { success: false, cancelled: true };
      }
      const first = uploaded[0];
      const messagePayload = {
        chatId: chatIdRef.current,
        chatType: chatData?.chatType || 'private',
        senderId: currentUserIdRef.current,
        senderDeviceId: deviceId,
        receiverId: isGrpMedia ? null : (chatData.peerUser?._id || null),
        ...(isGrpMedia && { groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current }),
        messageType: uploaded.length > 1 ? 'album' : (first.fileCategory === 'document' ? 'file' : first.fileCategory),
        text: caption,
        mediaGroupId,
        mediaItems: uploaded,
        // First-item mirrors — pre-album clients still render a thumbnail.
        mediaId: first.mediaId,
        mediaUrl: first.mediaUrl,
        mediaThumbnailUrl: first.mediaThumbnailUrl || first.mediaUrl,
        mediaMeta: first.mediaMeta,
        status: 'sent',
        createdAt: timestamp,
      };

      // Indexes that genuinely failed (paused/cancelled returned earlier, so
      // every error row here is a real failure). These items are SPLIT out of
      // the sent album into their own retryable bubble below — the delivered
      // album carries only what actually uploaded.
      const failedIdx = results
        .map((r, i) => (!r || r.error ? i : -1))
        .filter((i) => i >= 0);
      // Snapshot the failed tiles/files BEFORE liveItems is narrowed to the
      // delivered set — the retry bubble below is built from these.
      const failedLiveItems = failedIdx.map((i) => liveItems[i]);
      const failedFiles = failedIdx.map((i) => normFiles[i]);

      // Final attachments keep the local uri so the sender renders instantly.
      const finalItems = liveItems
        .map((item, i) => {
          const server = results[i] && !results[i].error ? results[i] : null;
          return server ? { ...item, ...server, uploadStatus: 'done' } : null;
        })
        .filter(Boolean);
      liveItems = finalItems;

      setAllMessages((prev) => {
        const updated = prev.map((m) => (
          m.tempId === tempId
            ? {
                ...m,
                type: messagePayload.messageType,
                mediaType: messagePayload.messageType,
                mediaItems: finalItems,
                mediaUrl: first.mediaUrl,
                mediaThumbnailUrl: first.mediaThumbnailUrl || m.mediaThumbnailUrl,
                mediaId: first.mediaId,
                status: 'uploaded',
                payload: { ...(m.payload || {}), mediaItems: finalItems, mediaGroupId, uploadQueued: false },
              }
            : m
        ));
        saveMessagesToLocal(updated);
        return updated;
      });

      // Stash for the delivery watchdog below — a lost ack on an already-
      // uploaded album must re-emit silently, never re-run the uploads (the
      // re-run reset tiles to 'uploading' and flashed the ring back).
      pendingMediaEmitRef.current[tempId] = { ...messagePayload, tempId };
      mediaReemitTriedRef.current.delete(tempId);
      await sendMessageViaSocket({ ...messagePayload, tempId }, tempId).catch((err) => {
        console.warn('album socket ack failed', err?.message || err);
      });

      // Album delivery watchdog (mirror of the single-media one): if the ack
      // hasn't reconciled in 12s while the socket is up, the emit was lost —
      // re-emit ONCE (server dedupes on clientMessageId). Keeps the bubble off
      // the stuck-'sending' state that made the reconnect flush re-run it.
      setTimeout(() => {
        const row = (allMessagesRef.current || []).find((m) => m?.tempId === tempId);
        const stashed = pendingMediaEmitRef.current[tempId];
        const acked = row && ['sent', 'delivered', 'read', 'seen'].includes(String(row.status));
        if (row && !acked && isSocketConnected() && stashed && !mediaReemitTriedRef.current.has(tempId)) {
          mediaReemitTriedRef.current.add(tempId);
          sendMessageViaSocket(stashed, tempId).catch(() => {});
        }
        delete pendingMediaEmitRef.current[tempId];
        mediaReemitTriedRef.current.delete(tempId);
      }, 12000);

      const queue = [...(queuedMediaUploadsRef.current || [])].filter((item) => item?.tempId !== tempId);
      queuedMediaUploadsRef.current = queue;
      await persistMediaUploadQueue(queue);
      registryClearUploadFlags(tempId);
      setPausedUploads((prev) => {
        if (!prev[tempId]) return prev;
        const next = { ...prev };
        delete next[tempId];
        return next;
      });

      // ── Partial failure: split the leftovers into their OWN retryable
      // bubble. The delivered album (above) reached the receiver with every
      // file that uploaded; the failed files land here as a separate 'failed'
      // album row + persisted queue task, so tap-to-retry re-sends ONLY these
      // files — never the whole original album (whose bytes are on the server
      // already anyway).
      if (failedFiles.length > 0) {
        const retryTempId = `temp_album_${Date.now()}_${Math.random()}`;
        const retryGroupId = `mg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        const retryItems = failedLiveItems.map((it) => ({ ...it, uploadStatus: 'failed', uploadProgress: 0 }));
        const retryMsg = {
          ...localMsg,
          id: retryTempId,
          tempId: retryTempId,
          mediaGroupId: retryGroupId,
          mediaItems: retryItems,
          text: '',
          mediaThumbnailUrl: retryItems[0]?.localUri || '',
          previewUrl: retryItems[0]?.localUri || '',
          localUri: retryItems[0]?.localUri || '',
          status: 'failed',
          payload: {
            ...localMsg.payload,
            albumFiles: failedFiles,
            caption: '',
            mediaGroupId: retryGroupId,
            tempId: retryTempId,
            uploadQueued: true,
          },
        };
        setAllMessages((prev) => [retryMsg, ...prev]);
        ChatDatabase.upsertMessage({ ...retryMsg, chatId: chatIdRef.current }).catch(() => {});
        const retryQueue = [...(queuedMediaUploadsRef.current || [])];
        retryQueue.push({
          tempId: retryTempId,
          chatId: chatIdRef.current,
          albumObj: { files: failedFiles, caption: '', mediaGroupId: retryGroupId },
          createdAt: new Date().toISOString(),
          retries: 0,
        });
        queuedMediaUploadsRef.current = retryQueue;
        await persistMediaUploadQueue(retryQueue);
      }

      return { success: true, tempId, failedCount };
    } catch (err) {
      const message = String(err?.message || err || 'album send failed');
      if (isUploadCancelled(tempId)) {
        return { success: false, cancelled: true };
      }
      if (isUploadPaused(tempId)) {
        return { success: false, paused: true };
      }
      // Same rule as the single-media path: a transient transport error is
      // retried automatically, so don't tell the user it failed yet.
      const albumRetryable = /network request failed|network error|timeout|aborted|socket not connected/i.test(message);
      if (!albumRetryable) markMediaFailed(tempId);
      if (albumRetryable) {
        await queueAlbumTask();
        scheduleMediaRetry(tempId, 0);
      }
      return { success: false, error: message };
    } finally {
      activeMediaUploadTempIdsRef.current.delete(tempId);
      globalActiveMediaUploads.delete(tempId);
      if (!options?.fromQueue) setPendingMedia(null);
      setTimeout(() => {
        setUploadProgress((prev) => {
          // Keep the frozen percent on a paused/cancelled ring — the retry
          // continues from it. Same for a row still queued for an automatic
          // retry (network drop): the chunked session resumes from the
          // server's offset, so dropping the ring to 2% while offline read as
          // "restarting from zero".
          if (isUploadPaused(tempId) || isUploadCancelled(tempId)) return prev;
          if ((queuedMediaUploadsRef.current || []).some((q) => q?.tempId === tempId)) return prev;
          const next = { ...prev };
          delete next[tempId];
          return next;
        });
      }, 900);
    }
  }, [
    isConnected,
    dispatch,
    chatData.peerUser,
    saveMessagesToLocal,
    getOrCreateDeviceId,
    sendMessageViaSocket,
    persistMediaUploadQueue,
    scheduleMediaRetry,
  ]);

  const flushQueuedMediaUploads = useCallback(async () => {
    // Busy: a retry timer or reconnect landing while another flush (often a
    // long video upload) runs used to be DROPPED — nothing re-scheduled it, so
    // a row that hit a transient "Network Error" sat on 'sending' until the
    // chat was reopened (seen: a 109MB video stuck ~40 min). Remember the ask;
    // the running flush re-runs once it ends.
    if (mediaUploadQueueInFlightRef.current) { globalMediaFlushPending = true; return 'busy'; }
    // APP-WIDE flush lock: the per-instance ref above dies on remount while
    // the old instance's flush keeps running — a chat-list reload then ran a
    // SECOND flush over the same rows and duplicated the album send.
    if (globalMediaFlushInFlight) { globalMediaFlushPending = true; return 'busy'; }
    if (!isConnected) return 'offline';

    const queue = [...(queuedMediaUploadsRef.current || [])];
    if (queue.length === 0) return;

    mediaUploadQueueInFlightRef.current = true;
    globalMediaFlushInFlight = true;
    try {
      // Track results by tempId and reconcile against the LIVE ref at the end.
      // The old "snapshot in, snapshot out" write-back resurrected rows that
      // the real upload removed while this flush was running — the zombie row
      // then re-ran on the next flush (hash-dedup made it fast) and the album
      // progress ring flashed back after the upload had already finished.
      const doneIds = new Set();
      const retryPatch = new Map();
      for (const item of queue) {
        // Row already gone from the live queue (its upload finished while this
        // flush was mid-pass) — never re-run it from the stale snapshot.
        if (!(queuedMediaUploadsRef.current || []).some((q) => q?.tempId === item?.tempId)) {
          continue;
        }
        // Skip rows whose upload is running RIGHT NOW — rows are persisted
        // before the upload starts, so an active send would be double-run.
        // Check the APP-WIDE set too: the ref is per-instance and blind to a
        // send still running from a previous (remounted) instance.
        if (item?.tempId
          && (activeMediaUploadTempIdsRef.current.has(item.tempId)
            || globalActiveMediaUploads.has(item.tempId))) {
          continue;
        }
        // Message already made it out (uploaded/acked) — the queue row is a
        // leftover; drop it instead of re-uploading a sent album.
        const existing = (allMessagesRef.current || []).find((m) => m?.tempId === item?.tempId);
        if (existing && ['uploaded', 'sent', 'delivered', 'read'].includes(String(existing.status))) {
          doneIds.add(item.tempId);
          continue;
        }
        // Rows re-read from SQLite after a restart carry no tempId — the
        // confirmed copy only names it as clientMessageId. Without this check a
        // stale queue row re-uploaded an ALREADY-DELIVERED video at boot (a
        // second S3 object for a 100MB file; the server deduped the message).
        const confirmedTwin = (allMessagesRef.current || []).find((m) => (
          m?.clientMessageId === item?.tempId
          && !/^(msg_|temp_)/i.test(String(m?.serverMessageId || m?.id || ''))
        ));
        if (confirmedTwin) {
          doneIds.add(item.tempId);
          continue;
        }
        try {
          if (await ChatDatabase.hasConfirmedSend?.(item?.chatId || chatIdRef.current, item?.tempId)) {
            doneIds.add(item.tempId);
            continue;
          }
        } catch { /* best-effort — fall through to the re-send (server dedupes) */ }
        // User-paused AND user-cancelled rows stay parked (never auto-resumed
        // by reconnect/boot flushes) — only an explicit retry/resume tap
        // clears the flag; only message-delete discards the row.
        if (
          item?.paused === true ||
          item?.cancelled === true ||
          (item?.tempId && (isUploadPaused(item.tempId) || isUploadCancelled(item.tempId)))
        ) {
          continue;
        }
        // The queue is per-USER; sendMedia/sendMediaGroup send into
        // chatIdRef.current. A row queued in another chat must wait for THAT
        // chat's screen to flush it, or it would land in the wrong chat.
        if (item?.chatId && !sameChatId(item.chatId, chatIdRef.current)) {
          continue;
        }
        const retries = Number(item?.retries || 0);
        if (retries >= MEDIA_UPLOAD_MAX_RETRIES) {
          doneIds.add(item?.tempId);
          // Budget spent — THIS is the moment the bubble legitimately turns red.
          // sendMedia no longer marks a retryable network error as failed, so
          // without this the row would be dropped from the queue while still
          // showing a spinner (the orphan reconciler would only catch it a
          // minute later, on the next chat read).
          markMediaFailed(item?.tempId);
          continue;
        }

        // Album tasks (multi-file) re-send through sendMediaGroup; single
        // media keeps the legacy path.
        const result = item?.albumObj
          ? await sendMediaGroup(item.albumObj, {
              tempId: item?.tempId,
              skipLocalInsert: true,
              fromQueue: true,
              createdAt: item?.createdAt,
            })
          : await sendMedia(item?.mediaObj, {
              tempId: item?.tempId,
              skipLocalInsert: true,
              fromQueue: true,
              createdAt: item?.createdAt,
            });

        if (result?.success) {
          doneIds.add(item?.tempId);
        } else if (result?.paused || result?.cancelled) {
          // Parked mid-flush (paused OR reversibly cancelled) — keep the row
          // as-is (park flag already persisted); parking never burns a retry.
        } else if (result?.progressed) {
          // Bytes moved before the drop — budget reset (sendMedia already
          // re-queued the row with retries 0 and scheduled the retry).
          retryPatch.set(item?.tempId, 0);
        } else {
          retryPatch.set(item?.tempId, retries + 1);
          // Keep the ladder going without waiting for a reconnect or a reopen.
          if (retries + 1 < MEDIA_UPLOAD_MAX_RETRIES) scheduleMediaRetry(item?.tempId, retries + 1);
          else markMediaFailed(item?.tempId);
        }
      }

      // Reconcile against the LIVE queue (not this flush's snapshot) so rows
      // added/removed by concurrent sends survive correctly.
      const next = (queuedMediaUploadsRef.current || [])
        .filter((q) => !doneIds.has(q?.tempId))
        .map((q) => (retryPatch.has(q?.tempId) ? { ...q, retries: retryPatch.get(q.tempId) } : q));
      queuedMediaUploadsRef.current = next;
      await persistMediaUploadQueue(next);
    } catch (error) {
      console.error('flushQueuedMediaUploads error', error);
    } finally {
      mediaUploadQueueInFlightRef.current = false;
      globalMediaFlushInFlight = false;
      if (globalMediaFlushPending) {
        globalMediaFlushPending = false;
        setTimeout(() => { flushQueuedMediaUploadsRef.current?.().catch(() => {}); }, 1000);
      }
    }
    return 'done';
  }, [isConnected, persistMediaUploadQueue, sendMedia, sendMediaGroup, markMediaFailed, scheduleMediaRetry]);

  flushQueuedMediaUploadsRef.current = flushQueuedMediaUploads;

  // Re-show the "sending" bubble for every still-queued upload in THIS chat.
  // Called on chat open. The optimistic SQLite write can silently lose a
  // WAL-lock race during a heavy multi-video upload ("database is locked"), so
  // the reopened chat's messages-table read comes back WITHOUT the sending
  // album — and the bubble vanishes until the upload finishes. The durable
  // AsyncStorage upload queue is lock-free and keeps the task until it
  // completes, so it is the reliable source of truth for what is still sending.
  // We rebuild a minimal 'sending' bubble (same tempId) from the queued task;
  // the flush that continues the upload patches progress onto it by tempId, and
  // the socket ack reconciles it exactly like the original optimistic row.
  const rehydratePendingUploadBubbles = useCallback(async () => {
    try {
      const cid = chatIdRef.current;
      if (!cid) return;
      const tasks = (queuedMediaUploadsRef.current || []).filter(
        (t) => t?.tempId && sameChatId(t.chatId, cid)
      );
      if (!tasks.length) return;

      const shown = new Set(
        (allMessagesRef.current || []).map((m) => m?.tempId).filter(Boolean)
      );
      const isGrp = chatData?.chatType === 'group' || chatData?.isGroup;
      const rebuilt = [];

      for (const t of tasks) {
        if (shown.has(t.tempId)) continue;
        // Skip a task whose bubble already exists under its server id (rare: the
        // ack landed but the queue row hasn't been pruned yet).
        try {
          if (await ChatDatabase.messageExists(t.tempId)) {
            const ex = await ChatDatabase.getMessage(t.tempId);
            if (ex && (ex.serverMessageId || ['uploaded', 'sent', 'delivered', 'read', 'seen'].includes(String(ex.status)))) continue;
          }
        } catch {}

        const createdAt = t.createdAt || new Date().toISOString();
        const ts = new Date(createdAt).getTime();
        const parked = t.paused === true || (t.tempId && isUploadPaused(t.tempId));
        const baseStatus = parked ? 'sending' : 'sending';

        if (t.albumObj) {
          const files = (t.albumObj.files || []).filter((f) => f?.uri);
          if (!files.length) continue;
          const items = files.map((f) => ({
            mediaId: null,
            fileCategory: albumFileCategory(f.type),
            mediaUrl: null,
            mediaThumbnailUrl: null,
            localUri: normalizeUri(f.uri),
            localThumbUri: f.thumbnailUri || f.previewUri || null,
            mediaMeta: { fileName: f.name, fileSize: f.size || null, mimeType: f.type },
            uploadStatus: 'pending',
            uploadProgress: 0,
          }));
          rebuilt.push({
            id: t.tempId,
            tempId: t.tempId,
            type: 'album',
            mediaType: 'album',
            text: t.albumObj.caption || '',
            mediaGroupId: t.albumObj.mediaGroupId || null,
            mediaItems: items,
            mediaUrl: '',
            mediaThumbnailUrl: items[0]?.localUri || '',
            previewUrl: items[0]?.localUri || '',
            localUri: items[0]?.localUri || '',
            time: moment(createdAt).format('hh:mm A'),
            date: moment(createdAt).format('YYYY-MM-DD'),
            senderId: currentUserIdRef.current,
            senderName: currentUserNameRef.current || '',
            senderType: 'self',
            chatType: chatData?.chatType || 'private',
            status: baseStatus,
            createdAt,
            timestamp: ts,
            downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
            isMediaDownloaded: true,
            synced: false,
            chatId: cid,
            ...(isGrp && { groupId: chatData?.groupId || chatData?.group?._id || cid }),
            useLocalForSender: true,
          });
        } else if (t.mediaObj?.file?.uri) {
          const f = t.mediaObj.file;
          const nType = t.mediaObj.type === 'document' ? 'file' : t.mediaObj.type;
          const localUri = normalizeUri(f.uri);
          rebuilt.push({
            id: t.tempId,
            tempId: t.tempId,
            type: nType,
            mediaType: nType,
            text: f.name || '',
            mediaUrl: '',
            mediaThumbnailUrl: nType === 'video' ? (f.thumbnailUri || null) : localUri,
            previewUrl: nType === 'video' ? (f.thumbnailUri || null) : localUri,
            localThumbUri: nType === 'video' ? (f.thumbnailUri || null) : null,
            localUri,
            time: moment(createdAt).format('hh:mm A'),
            date: moment(createdAt).format('YYYY-MM-DD'),
            senderId: currentUserIdRef.current,
            senderName: currentUserNameRef.current || '',
            senderType: 'self',
            chatType: chatData?.chatType || 'private',
            status: baseStatus,
            createdAt,
            timestamp: ts,
            downloadStatus: MEDIA_DOWNLOAD_STATUS.DOWNLOADED,
            isMediaDownloaded: true,
            synced: false,
            chatId: cid,
            ...(isGrp && { groupId: chatData?.groupId || chatData?.group?._id || cid }),
            useLocalForSender: true,
          });
        }
      }

      if (!rebuilt.length) return;
      console.log('[DIAG] rehydrated sending bubbles from upload queue:', rebuilt.length,
        rebuilt.map((m) => ({ tempId: m.tempId, type: m.type, mg: m.mediaGroupId })));
      setAllMessages((prev) => {
        const have = new Set(prev.map((m) => m?.tempId).filter(Boolean));
        const add = rebuilt.filter((m) => !have.has(m.tempId));
        if (!add.length) return prev;
        const merged = [...add, ...prev];
        merged.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
        return merged;
      });
      // Best-effort re-persist so a later reopen reads it from SQLite too (if the
      // lock has since cleared). Never awaited — the bubble is already on screen.
      // Also seed ChatCache so the NEXT reopen's instant cache-paint has it (no flicker).
      for (const m of rebuilt) {
        try { ChatCache.addMessage(cid, m); } catch {}
        ChatDatabase.upsertMessage({ ...m }).catch(() => {});
      }
      // Kick the flush so the upload actually continues on THIS mounted instance
      // (the pre-remount upload's callbacks were orphaned by the unmount).
      try { flushQueuedMediaUploadsRef.current(); } catch {}
    } catch (e) {
      console.warn('rehydratePendingUploadBubbles failed:', e?.message || e);
    }
  }, [chatData]);

  rehydratePendingUploadBubblesRef.current = rehydratePendingUploadBubbles;

  // SELF-HEAL for the "uploader ring stuck after a finished send" bug. A
  // media/album row can be left at status 'sending'/'uploading' in SQLite
  // forever: the upload finished and the queue row was pruned, but the ack (or
  // the debounced local save carrying 'uploaded'/'sent') died with the
  // unmounted instance when the user backed out / reloaded the chat list at
  // exactly that moment. Nothing ever revisits such a row — the queue-based
  // rehydrate skips it (no queue row) — so every reopen showed a fake upload
  // bar + ring. This pass runs on chat open and settles every stuck OWN media
  // row that has NO queue row and NO in-flight upload (app-wide check):
  //   - all media uploaded (real mediaIds) → re-emit the send with the same
  //     tempId; the server dedupes on (chatId, clientMessageId) and acks the
  //     canonical row, which reconciles the bubble to 'sent' and persists.
  //   - media never fully uploaded → the send is genuinely dead; mark it
  //     'failed' so the user gets a Retry instead of an eternal fake ring.
  const reconcileStaleSendingMedia = useCallback(async () => {
    try {
      const cid = chatIdRef.current;
      // Only the server's 24-hex id is a real upload (a "msg_…" fallback is not).
      const isRealMediaId = isServerMediaId;
      const stuck = (allMessagesRef.current || []).filter((m) => (
        m?.tempId
        && isOutgoingMessage(m, currentUserIdRef.current)
        && sameChatId(m?.chatId || cid, cid)
        && ['sending', 'uploading', 'uploaded'].includes(String(m?.status))
        && ['image', 'video', 'audio', 'file', 'document', 'album'].includes(String(m?.type || m?.mediaType))
        // A forward is never uploaded by this chat: ForwardMessageScreen emits
        // it and its outbox row re-sends it. Healing it here re-emitted a
        // second copy and — for url-only forwards (no mediaId) — painted a
        // delivered forward as 'failed' just because the chat opened before
        // the ack landed.
        && !m?.isForwarded
      ));
      if (!stuck.length) return;
      const queuedIds = new Set(
        (queuedMediaUploadsRef.current || []).map((q) => q?.tempId).filter(Boolean)
      );
      const isGrp = chatData?.chatType === 'group' || chatData?.isGroup;
      for (const row of stuck) {
        const tempId = row.tempId;
        // A live upload (this instance or a pre-remount one) or a durable queue
        // row owns this bubble — the normal pipeline will finish it.
        if (queuedIds.has(tempId)
          || globalActiveMediaUploads.has(tempId)
          || activeMediaUploadTempIdsRef.current.has(tempId)
          || isPreparingMediaSend(tempId)) continue;
        // This heals ORPHANS left by an earlier session / remount. A bubble
        // created moments ago belongs to a send that is still running in this
        // JS session (the 12s delivery watchdog owns its failure); calling it
        // failed here was the "share → Failed • Tap to retry → sent" flash.
        const createdMs = Number(row.timestamp) || Date.parse(row.createdAt || '') || 0;
        if (createdMs && Date.now() - createdMs < STALE_SENDING_MEDIA_MIN_AGE_MS) continue;
        const items = Array.isArray(row.mediaItems) && row.mediaItems.length ? row.mediaItems : null;
        const allUploaded = items
          ? items.every((it) => isRealMediaId(it?.mediaId))
          : isRealMediaId(row.mediaId);
        if (allUploaded) {
          if (!isSocketConnected()) continue; // next open/reconnect heals it
          const clean = (items || [row]).map((it) => ({
            mediaId: String(it.mediaId),
            fileCategory: it.fileCategory || (String(row.type) === 'file' ? 'document' : String(row.type)) || 'image',
            mediaUrl: it.mediaUrl || '',
            mediaThumbnailUrl: it.mediaThumbnailUrl || '',
            mediaMeta: it.mediaMeta || row.mediaMeta || {},
          }));
          // eslint-disable-next-line no-await-in-loop
          const deviceId = await getOrCreateDeviceId();
          const first = clean[0];
          const healPayload = {
            chatId: cid,
            chatType: chatData?.chatType || 'private',
            senderId: currentUserIdRef.current,
            senderDeviceId: deviceId,
            receiverId: isGrp ? null : (chatData.peerUser?._id || null),
            ...(isGrp && { groupId: chatData?.groupId || chatData?.group?._id || cid }),
            messageType: clean.length > 1 ? 'album' : (first.fileCategory === 'document' ? 'file' : first.fileCategory),
            text: row.text || '',
            ...(row.mediaGroupId ? { mediaGroupId: row.mediaGroupId } : {}),
            ...(clean.length > 1 || row.mediaGroupId ? { mediaItems: clean } : {}),
            mediaId: first.mediaId,
            mediaUrl: first.mediaUrl,
            mediaThumbnailUrl: first.mediaThumbnailUrl || first.mediaUrl,
            mediaMeta: first.mediaMeta,
            status: 'sent',
            createdAt: row.createdAt || new Date().toISOString(),
          };
          // Same tempId → same clientMessageId → server-side idempotency: an
          // already-persisted send just acks the existing row (duplicate:true),
          // and the ack listener reconciles this bubble to 'sent' + persists.
          // eslint-disable-next-line no-await-in-loop
          await sendMessageViaSocket({ ...healPayload, tempId }, tempId).catch(() => {});
        } else {
          console.warn('[FAILED-TRACE] reconcileStaleSendingMedia', { tempId, status: row.status, mediaId: String(row.mediaId || '') });
          setAllMessages((prev) => prev.map((m) => (
            m.tempId === tempId ? { ...m, status: 'failed' } : m
          )));
          ChatDatabase.upsertMessage({ ...row, status: 'failed', chatId: cid }).catch(() => {});
        }
      }
    } catch (e) {
      console.warn('reconcileStaleSendingMedia failed:', e?.message || e);
    }
  }, [chatData, getOrCreateDeviceId, sendMessageViaSocket]);

  reconcileStaleSendingMediaRef.current = reconcileStaleSendingMedia;

  // Manual retry for a FAILED media/album message (tap-to-retry). Re-runs the
  // persisted upload-queue row when one exists (same tempId → same
  // clientMessageId → server-side idempotency, plus chunk-session resume for
  // large files); otherwise rebuilds the task from the message's local payload.
  const retryFailedMediaMessage = useCallback(async (msg) => {
    if (!msg) return { success: false, error: 'no message' };
    const tempId = msg.tempId || msg.id;
    if (!tempId) return { success: false, error: 'no tempId' };
    if (activeMediaUploadTempIdsRef.current.has(tempId)) {
      return { success: false, error: 'already uploading' };
    }

    // UN-PARK a paused/cancelled row before re-running: clear the in-memory
    // registry flags AND the persisted row flags so the sendMedia guards and
    // the flush loop stop skipping it. The row's chunkSession survives cancel,
    // so the chunked path GETs the session status and resumes from the
    // server's receivedBytes (direct uploads restart from 0).
    registryResumeUpload(tempId);
    setPausedUploads((prev) => {
      if (!prev[tempId]) return prev;
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    {
      const rows = [...(queuedMediaUploadsRef.current || [])];
      const rowIdx = rows.findIndex((q) => q?.tempId === tempId);
      if (rowIdx >= 0 && (rows[rowIdx]?.paused === true || rows[rowIdx]?.cancelled === true)) {
        rows[rowIdx] = { ...rows[rowIdx], paused: false, cancelled: false };
        queuedMediaUploadsRef.current = rows;
        await persistMediaUploadQueue(rows);
      }
    }

    setAllMessages((prev) => prev.map((m) => (
      (m.tempId === tempId || m.id === tempId) ? { ...m, status: 'sending' } : m
    )));
    // Persist it too: SQLite still says 'cancelled'/'failed', and any re-read
    // during the upload (chat refresh, reopen) would paint that back over the
    // live ring. The status coalescer lifts exactly those two into 'sending'.
    try {
      ChatCache.updateMessage(chatIdRef.current, tempId, { status: 'sending' });
    } catch { /* cache is best-effort */ }
    SqliteWriter.enqueue('updateMessageStatus', { id: tempId, status: 'sending' }).catch(() => {});

    const row = (queuedMediaUploadsRef.current || []).find((q) => q?.tempId === tempId);
    const albumFiles = row?.albumObj?.files || msg?.payload?.albumFiles || null;
    const singleFile = row?.mediaObj?.file || msg?.payload?.file || null;

    const common = {
      tempId,
      skipLocalInsert: true,
      fromQueue: Boolean(row),
      createdAt: row?.createdAt || msg?.createdAt,
    };

    let result;
    if (row?.albumObj || (Array.isArray(albumFiles) && albumFiles.length > 0)) {
      result = await sendMediaGroup(
        row?.albumObj || {
          files: albumFiles,
          // captionOf drops a legacy file-name "caption" instead of re-sending it.
          caption: captionOf(msg),
          mediaGroupId: msg?.mediaGroupId || msg?.payload?.mediaGroupId,
        },
        common
      );
    } else if (singleFile?.uri) {
      result = await sendMedia(
        row?.mediaObj || { file: singleFile, type: msg?.mediaType || msg?.type, caption: captionOf(msg) },
        { ...common, chunkSession: row?.chunkSession || null }
      );
    } else {
      result = { success: false, error: 'no local file to retry' };
    }

    if (!result?.success && !result?.paused && !result?.cancelled) {
      setAllMessages((prev) => prev.map((m) => (
        (m.tempId === tempId || m.id === tempId) ? { ...m, status: 'failed' } : m
      )));
    }
    return result;
  }, [sendMedia, sendMediaGroup, persistMediaUploadQueue]);

  /* ========== WhatsApp-style upload PAUSE / RESUME / CANCEL ==========
     Keyed by the optimistic bubble's tempId (== queue-row tempId == socket
     clientMessageId). Pausing aborts in-flight bytes (XHR abort / chunk-loop
     stop), keeps the bubble at status 'sending', and stamps a durable
     `paused: true` on the persisted media_upload_queue row so an app kill +
     relaunch comes back still paused (flush + boot hydration skip paused
     rows). Resuming re-runs the SAME queue row: chunked uploads continue from
     the server session's receivedBytes, direct uploads restart from 0. */
  const resolveUploadPauseKey = (msg) => String(msg?.tempId || msg?.id || '');

  const setQueueRowPaused = useCallback(async (tempId, paused) => {
    const queue = [...(queuedMediaUploadsRef.current || [])];
    const idx = queue.findIndex((item) => item?.tempId === tempId);
    if (idx < 0) return false;
    if (Boolean(queue[idx]?.paused) === Boolean(paused)) return true;
    queue[idx] = { ...queue[idx], paused: Boolean(paused) };
    queuedMediaUploadsRef.current = queue;
    await persistMediaUploadQueue(queue);
    return true;
  }, [persistMediaUploadQueue]);

  const pauseMediaUpload = useCallback(async (msg) => {
    const tempId = resolveUploadPauseKey(msg);
    if (!tempId) return { success: false };
    registryPauseUpload(tempId); // flags + aborts in-flight bytes
    setPausedUploads((prev) => (prev[tempId] ? prev : { ...prev, [tempId]: true }));
    await setQueueRowPaused(tempId, true);
    return { success: true };
  }, [setQueueRowPaused]);

  const resumeMediaUpload = useCallback(async (msg) => {
    const tempId = resolveUploadPauseKey(msg);
    if (!tempId) return { success: false };
    registryResumeUpload(tempId);
    setPausedUploads((prev) => {
      if (!prev[tempId]) return prev;
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    await setQueueRowPaused(tempId, false);
    // Re-run through the existing retry flow — same tempId → same
    // clientMessageId (server idempotency) + chunk-session resume.
    return retryFailedMediaMessage(msg);
  }, [setQueueRowPaused, retryFailedMediaMessage]);

  const cancelMediaUpload = useCallback(async (msg) => {
    const tempId = resolveUploadPauseKey(msg);
    if (!tempId) return { success: false };
    registryCancelUpload(tempId); // cancelled flag wins races + aborts bytes

    // REVERSIBLE cancel (mirrors the web client's mediaOutboxWorker
    // cancelMedia): KEEP the queue row — tempId, mediaObj/albumObj and the
    // server chunkSession + offset stay intact — and do NOT abort the server
    // session. The row is just PARKED with cancelled: true, which the flush
    // loop and boot auto-resume skip exactly like paused rows. A later retry
    // clears the flag and resumes the chunked session from the server's
    // receivedBytes instead of restarting at byte 0. The only path that truly
    // discards the row (and its server session) is deleting the message.
    const queue = [...(queuedMediaUploadsRef.current || [])];
    const idx = queue.findIndex((item) => item?.tempId === tempId);
    if (idx >= 0) {
      queue[idx] = { ...queue[idx], cancelled: true, paused: false };
      queuedMediaUploadsRef.current = queue;
      await persistMediaUploadQueue(queue);
    }

    setPausedUploads((prev) => {
      if (!prev[tempId]) return prev;
      const next = { ...prev };
      delete next[tempId];
      return next;
    });
    // NOTE: uploadProgress[tempId] is intentionally KEPT — the ring continues
    // from the same percent when the upload is retried.

    // Mark the local message cancelled — SQLite + UI (the ring is replaced by
    // the ↻ retry affordance; the bubble keeps its local preview).
    setAllMessages((prev) => {
      const updated = prev.map((m) => (
        (m.tempId === tempId || m.id === tempId) ? { ...m, status: 'cancelled' } : m
      ));
      saveMessagesToLocal(updated);
      return updated;
    });
    // The upsert above can NOT persist it: its merge keeps the higher-priority
    // status, and 'sending' (1) outranks 'cancelled' (0) — after a restart the
    // bubble came back as a stuck upload ring instead of the ↻ retry. Write it
    // through the direct status path (same as markMediaFailed), which never
    // touches a row the server already accepted.
    try {
      ChatCache.updateMessage(chatIdRef.current, tempId, { status: 'cancelled' });
    } catch { /* cache is best-effort */ }
    SqliteWriter.enqueue('updateMessageStatus', { id: tempId, status: 'cancelled' }).catch(() => {});
    return { success: true };
  }, [persistMediaUploadQueue, saveMessagesToLocal]);

  const resendMessage = useCallback(async (msg) => {
    if (!msg) return;

    const normalizedCategory = normalizeOutboundMessageType(
      msg?.mediaType || msg?.type || msg?.fileCategory || (msg.mediaUrl ? 'file' : 'text')
    );
    const isUploadedMediaCategory = ['image', 'video', 'audio', 'file', 'album'].includes(normalizedCategory);
    const existingMeta = msg?.mediaMeta || msg?.payload?.mediaMeta || {};

    // "Failed — tap to retry" (server contract): when the local file still
    // exists, RE-UPLOAD it and then send with the same clientMessageId. Re-
    // emitting the old mediaId is what the server just refused when the
    // refusal was MEDIA_UNAVAILABLE / MEDIA_ACCESS_DENIED — it would fail the
    // same way forever. (Unchanged bytes dedupe server-side via sourceHash, so
    // the re-upload is cheap when the file is still there.)
    if (isUploadedMediaCategory) {
      const localSource = msg?.payload?.file?.uri
        || (Array.isArray(msg?.payload?.albumFiles) ? msg.payload.albumFiles[0]?.uri : null);
      if (localSource) {
        let localExists = false;
        try { localExists = Boolean((await FileSystem.getInfoAsync(localSource))?.exists); } catch { localExists = false; }
        if (localExists) {
          await retryFailedMediaMessage(msg);
          return;
        }
      }
    }

    // BUG FIX: a failed upload's optimistic row carries LOCAL preview URIs in
    // mediaUrl and its tempId in id — the old `if (msg.mediaUrl)` gate happily
    // re-emitted message:send with mediaId = "temp_media_…" and fileSize null
    // (backend VALIDATION_ERROR). Only re-emit when the media actually
    // finished uploading: a real (non temp_) mediaId AND a remote http(s)
    // media URL. Anything else re-runs the UPLOAD via retryFailedMediaMessage.
    // Only the server's 24-hex media id counts. The serverMessageId fallback
    // was a MESSAGE id (UUID) — re-emitting it as a mediaId is exactly the
    // refusal (MEDIA_REF_REQUIRED) the server now returns.
    const candidateMediaId = String(msg?.mediaId || existingMeta?.mediaId || '');
    const remoteMediaUrl = [msg?.serverMediaUrl, msg?.mediaUrl, msg?.previewUrl, msg?.payload?.mediaUrl]
      .map((u) => String(u || ''))
      .find((u) => /^https?:\/\//i.test(u)) || '';
    const remoteThumbUrl = [
      msg?.serverPreviewUrl,
      msg?.mediaThumbnailUrl,
      msg?.thumbnailUrl,
      msg?.payload?.mediaThumbnailUrl,
      msg?.payload?.thumbnailUrl,
      msg?.previewUrl,
    ]
      .map((u) => String(u || ''))
      .find((u) => /^https?:\/\//i.test(u)) || '';
    const hasUploadedMedia = isServerMediaId(candidateMediaId)
      && Boolean(remoteMediaUrl);

    // Albums never take the re-emit shortcut — a correct album emit needs
    // mediaItems[], which retryFailedMediaMessage → sendMediaGroup rebuilds
    // (already-uploaded files dedupe server-side via sourceHash).
    if (msg.mediaUrl && normalizedCategory !== 'album' && (!isUploadedMediaCategory || hasUploadedMedia)) {
      const deviceId = await getOrCreateDeviceId();

      const resolvedThumb =
        msg?.mediaThumbnailUrl ||
        msg?.thumbnailUrl ||
        msg?.payload?.mediaThumbnailUrl ||
        msg?.payload?.thumbnailUrl ||
        msg?.payload?.file?.mediaThumbnailUrl ||
        msg?.payload?.file?.thumbnailUrl ||
        msg?.payload?.file?.previewUrl ||
        msg?.previewUrl ||
        msg?.mediaUrl;
      const resolvedMediaUrl = isUploadedMediaCategory
        ? remoteMediaUrl
        : (msg?.mediaUrl || msg?.previewUrl || msg?.payload?.mediaUrl || '');
      const messagePayload = {
        chatId: chatIdRef.current,
        chatType: chatData?.chatType || 'private',
        messageId: String(msg?.serverMessageId || msg?.id || msg?.tempId || generateClientMessageId()),
        senderId: currentUserIdRef.current,
        senderDeviceId: deviceId,
        receiverId: chatData.peerUser?._id || null,
        messageType: normalizedCategory,
        // Never fall back to msg.id here — for optimistic rows that IS the
        // tempId, the exact leak this fix removes.
        mediaId: isUploadedMediaCategory
          ? candidateMediaId
          : String(msg?.mediaId || existingMeta?.mediaId || msg?.serverMessageId || msg?.id || ''),
        mediaUrl: resolvedMediaUrl,
        mediaThumbnailUrl: (isUploadedMediaCategory ? (remoteThumbUrl || remoteMediaUrl) : resolvedThumb) || resolvedMediaUrl,
        mediaMeta: {
          fileName: existingMeta?.fileName || msg?.text || extractFileName(resolvedMediaUrl),
          // fileSize must never go out null — fall back to the picked file.
          fileSize: existingMeta?.fileSize
            || existingMeta?.sizeAfter
            || msg?.payload?.file?.size
            || msg?.payload?.file?.fileSize
            || null,
          mimeType: existingMeta?.mimeType || msg?.payload?.file?.type || `application/${normalizedCategory}`,
          width: existingMeta?.width || null,
          height: existingMeta?.height || null,
        },
        status: 'sent',
        text: msg.text || '',
        createdAt: new Date().toISOString(),
        // View Once must survive a retry — resending without the flag would
        // deliver a normal (viewable-forever) media message.
        ...((msg.isViewOnce || msg.payload?.isViewOnce)
          ? { viewOnce: true, text: '', mediaThumbnailUrl: null }
          : {}),
      };

      const payloadValidation = validateMediaMessagePayload(messagePayload);
      if (!payloadValidation.isValid) {
        console.warn('❌ resendMessage: missing required media fields', payloadValidation.missing);
        updateMessageStatus(msg.tempId || msg.id, 'failed');
        return;
      }

      console.log("MESSAGE PAYLOAD", messagePayload);
      const payload = {
        ...messagePayload,
        fileCategory: normalizedCategory,
        previewUrl: messagePayload.mediaThumbnailUrl,
        thumbnailUrl: messagePayload.mediaThumbnailUrl,
        tempId: msg.tempId || `temp_retry_${Date.now()}`,
      };

      console.log('🔄 Resending media message with payload: *******', payload);
      try {
        await sendMessageViaSocket(payload, msg.tempId || payload.tempId);
      } catch (err) {
        console.warn('resendMessage failed', err);
      }
    } else if (msg.payload && (msg.payload.file || msg.payload.albumFiles)) {
      // Failed BEFORE upload finished (no real uploaded mediaId yet) — re-run
      // the whole upload+send from the persisted queue row / local file, same
      // tempId.
      await retryFailedMediaMessage(msg);
    } else if (isUploadedMediaCategory) {
      // Media message with neither an uploaded mediaId NOR a local file to
      // re-upload — nothing valid to emit. Keep it failed locally rather than
      // sending an invalid payload (temp mediaId / null fileSize).
      updateMessageStatus(msg.tempId || msg.id, 'failed');
    } else {
      await sendMessageViaSocket({
        chatId: chatIdRef.current,
        chatType: chatData?.chatType || 'private',
        senderId: currentUserIdRef.current,
        receiverId: chatData.peerUser?._id || null,
        messageType: 'text',
        text: msg.text || '',
        tempId: msg.tempId || `temp_retry_${Date.now()}`,
        createdAt: new Date().toISOString(),
      }, msg.tempId || `temp_retry_${Date.now()}`);
    }
  }, [
    sendMessageViaSocket,
    retryFailedMediaMessage,
    chatData.peerUser,
    getOrCreateDeviceId,
    normalizeOutboundMessageType,
    validateMediaMessagePayload,
    updateMessageStatus,
  ]);

  const onRefresh = useCallback(async () => {
    setIsRefreshing(true);
    setIsManualReloading(false);
    reconnectAttempts.current = 0;
    loadMoreInFlightRef.current = false;
    fetchOlderCursorRef.current = null;
    await checkAndReconnectSocket();
    await syncMessagesToAPI();
    setHasLoadedFromAPI(false);
    setCurrentPage(1);
    setHasMoreMessages(true);
    fetchAndSyncMessagesViaSocket(chatIdRef.current, { limit: SOCKET_FETCH_LIMIT, force: true });
    dispatch(chatMessage({ chatId: chatIdRef.current, search: '', page: 1, limit: 50 }));
    setTimeout(() => setIsRefreshing(false), 1000);
  }, [dispatch, checkAndReconnectSocket, fetchAndSyncMessagesViaSocket]);

  const manualReloadMessages = useCallback(async () => {
    setIsManualReloading(true);
    setIsRefreshing(true);
    try {
      isHardReloadingRef.current = true;
      await checkAndReconnectSocket();
      forceReloadPendingRef.current = true;
      fetchAndSyncMessagesViaSocket(chatIdRef.current, {
        limit: SOCKET_FETCH_LIMIT,
        force: true,
      });
    } finally {
      setTimeout(() => {
        setIsRefreshing(false);
        setIsManualReloading(false);
      }, 800);

      setTimeout(() => {
        if (isHardReloadingRef.current) {
          isHardReloadingRef.current = false;
          forceReloadPendingRef.current = false;
        }
      }, 10000);
    }
  }, [checkAndReconnectSocket, fetchAndSyncMessagesViaSocket]);

  const refreshMessagesFromLocal = useCallback(async () => {
    if (!chatIdRef.current) return;

    setIsRefreshing(true);
    try {
      await loadDeletedTombstones(chatIdRef.current);
      await loadPendingEdits(chatIdRef.current);

      setAllMessages((prevMessages) => (
        prevMessages.filter((msg) => msg.chatId !== chatIdRef.current)
      ));

      await loadMessagesFromLocal(chatIdRef.current);
    } catch (error) {
      console.error('refreshMessagesFromLocal error', error);
    } finally {
      setTimeout(() => {
        setIsRefreshing(false);
      }, 500);
    }
  }, [loadDeletedTombstones, loadPendingEdits]);

  const toggleChatMute = useCallback((durationMs = null) => {
    const socket = socketRef.current || getSocket();
    const now = Date.now();
    const nextMuteUntil = durationMs ? now + durationMs : null;

    const currentlyMuted = Boolean(isChatMuted) && (!muteUntil || muteUntil > now);
    if (currentlyMuted && durationMs === null) {
      if (socket && isSocketConnected() && chatIdRef.current) {
        socket.emit('chat:unmute', { chatId: chatIdRef.current });
      }
      setIsChatMuted(false);
      setMuteUntil(null);
      return;
    }

    if (socket && isSocketConnected() && chatIdRef.current) {
      socket.emit('chat:mute', { chatId: chatIdRef.current, muteUntil: nextMuteUntil });
    }
    setIsChatMuted(true);
    setMuteUntil(nextMuteUntil);
  }, [isChatMuted, muteUntil]);

  // One-shot request/response for a single older-history page. The server's
  // wrapHandler replies on the `message:history:response` EVENT (not an ack
  // callback), carrying the result under `.data`. Resolves { ok, messages,
  // hasMore, oldestCursor }; ok=false on offline/timeout so the caller does NOT
  // mark the chat fully loaded on a mere network failure.
  const requestHistoryPage = useCallback(({ chatId, beforeSeq, limit, afterClearedAt, beforeCreatedAt }) => {
    return new Promise((resolve) => {
      const socket = getSocket();
      if (!socket || !isSocketConnected()) {
        resolve({ ok: false, messages: [], hasMore: false, oldestCursor: beforeSeq });
        return;
      }
      let settled = false;
      const cleanup = () => { socket.off('message:history:response', onResp); clearTimeout(timer); };
      const onResp = (response) => {
        const payload = response?.data || response || {};
        if (String(payload.chatId || '') !== String(chatId)) return; // not our chat
        if (settled) return;
        settled = true; cleanup();
        resolve({
          ok: true,
          messages: Array.isArray(payload.messages) ? payload.messages : [],
          hasMore: Boolean(payload.hasMore),
          oldestCursor: payload.oldestCursor != null ? payload.oldestCursor : beforeSeq,
        });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true; cleanup();
        resolve({ ok: false, messages: [], hasMore: false, oldestCursor: beforeSeq, timedOut: true });
      }, 12000);
      socket.on('message:history:response', onResp);
      socket.emit('message:history', {
        chatId,
        beforeSeq: beforeSeq || null,
        // Legacy (pre-seq) fallback cursor: when seq paging bottoms out at the
        // first seq'd message, the server pages older null-seq rows by createdAt.
        beforeCreatedAt: beforeCreatedAt || null,
        limit: limit || SOCKET_FETCH_LIMIT,
        afterClearedAt: afterClearedAt || null,
      });
    });
  }, []);

  // Merge rows (from SQLite) into the displayed list, de-duping by id and
  // re-sorting newest-first. Used by older-history paging and jumpToMessage.
  const mergeRowsIntoWindow = useCallback((olderRows) => {
    if (!olderRows || olderRows.length === 0) return;
    setAllMessages(prev => {
      const seenIds = new Set();
      for (const m of prev) {
        if (m.id) seenIds.add(m.id);
        if (m.serverMessageId) seenIds.add(m.serverMessageId);
        if (m.tempId) seenIds.add(m.tempId);
      }
      const newOnes = olderRows.filter(m => {
        const ids = [m.id, m.serverMessageId, m.tempId].filter(Boolean);
        return !ids.some(id => seenIds.has(id));
      }).map(m => ({
        ...m,
        senderType: computeSenderType(m.senderId, currentUserIdRef.current) || m.senderType || null,
      }));
      if (newOnes.length === 0) return prev;
      const merged = [...prev, ...newOnes];
      merged.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
      // Grow the loaded-window floor so a later refreshMessagesFromDB reads
      // the whole window and doesn't drop these older rows we just paged in.
      loadedLimitRef.current = Math.max(loadedLimitRef.current || 0, merged.length);
      return merged;
    });
  }, []);

  const loadMoreMessages = useCallback(async () => {
    if (isLoadingMore || loadMoreInFlightRef.current) return;
    if (!hasMoreMessages) return;

    // Oldest DISPLAYED anchor as a composite (timestamp, id) keyset cursor.
    // Ignore 0/NaN timestamps: one malformed row used to collapse the cursor
    // to 0 (or poison it with NaN), which disabled pagination for the whole
    // chat. The id tiebreak lets SQLite page past same-millisecond boundary
    // ties that a strict `timestamp <` could never reach.
    let oldest = 0;
    let oldestId = null;
    for (const msg of messages) {
      const ts = Number(msg?.timestamp);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      const mid = String(msg.id || msg.serverMessageId || msg.tempId || '') || null;
      if (!oldest || ts < oldest) {
        oldest = ts;
        oldestId = mid;
      } else if (ts === oldest && mid && (!oldestId || mid < oldestId)) {
        oldestId = mid;
      }
    }
    if (!oldest) return;

    const cursorKey = `${oldest}:${oldestId || ''}`;
    if (fetchOlderCursorRef.current === cursorKey) return;

    loadMoreInFlightRef.current = true;
    fetchOlderCursorRef.current = cursorKey;
    setIsLoadingMore(true);

    try {
      const cid = chatIdRef.current;

      const mergeOlderRows = mergeRowsIntoWindow;

      // STEP 1 — LOCAL-FIRST: page older rows straight from SQLite (timestamp
      // keyset cursor; immune to displayed-vs-DB count drift). No network, no
      // top spinner. A SHORT local page does NOT stop pagination — the server
      // may still have older history; the next scroll falls through to STEP 2.
      const olderLocal = await ChatDatabase.loadMessages(cid, {
        limit: SOCKET_FETCH_LIMIT,
        beforeTimestamp: oldest,
        beforeId: oldestId,
        skipCleanup: true,
      });
      if (olderLocal.length > 0) {
        mergeOlderRows(olderLocal);
        return;
      }

      // STEP 2 — LOCAL EXHAUSTED: backfill exactly ONE older page from MongoDB,
      // persist it in small serialized chunks, then re-read it locally.
      if (await ChatDatabase.isHistoryFullyLoaded(cid)) {
        setHasMoreMessages(false);
        return;
      }

      setIsBackfilling(true); // network fetch in progress → top-of-list spinner
      try {
        // MIN(seq) locally; 0 → "no cursor" so the server returns the NEWEST page
        // (bootstraps a chat that has nothing seq'd locally). clearedAt bounds the
        // backfill so a cleared chat's history is never resurrected.
        const beforeSeq = await ChatDatabase.getOldestSeq(cid);
        const clearedAt = await ChatDatabase.getClearedAt(cid);
        const resp = await requestHistoryPage({
          chatId: cid,
          beforeSeq,
          // Once seq paging bottoms out (beforeSeq pinned at the lowest seq),
          // the server pages legacy null-seq rows OLDER than this timestamp.
          // `oldest` = the oldest loaded message's timestamp; it descends as
          // legacy rows are paged in, so this cursor advances each page.
          beforeCreatedAt: oldest || 0,
          limit: SOCKET_FETCH_LIMIT,
          afterClearedAt: clearedAt || 0,
        });

        if (resp.messages.length > 0) {
          // Map raw Mongo docs → client shape, PRESERVING seq (the generic
          // normalizer drops it) so the backfill cursor advances and the same
          // page is never refetched. Idempotent + monotonic upsert handles any
          // overlap with a message that also arrived live.
          const normalized = resp.messages.map(m => ({
            ...normalizeIncomingMessage(m),
            seq: (m.seq != null && !Number.isNaN(Number(m.seq))) ? Number(m.seq) : null,
            synced: true,
          }));
          // Persist NEWEST-FIRST so the oldest cursor only ever descends one
          // chunk at a time; a kill mid-page resumes exactly at the gap (oldest-
          // first would jump the floor past the un-persisted middle → skip).
          // seq'd rows: by MIN(seq). Legacy (seq null) rows: by createdAt, since
          // the legacy backfill cursor is `beforeCreatedAt` (timestamp), not seq.
          normalized.sort((a, b) => {
            const sa = Number(a.seq), sb = Number(b.seq);
            const aHas = Number.isFinite(sa), bHas = Number.isFinite(sb);
            if (aHas && bHas && sa !== sb) return sb - sa;       // both seq'd → newest seq first
            if (aHas !== bHas) return aHas ? -1 : 1;             // seq'd before legacy (pages don't mix)
            return (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0); // legacy → newest createdAt first
          });
          // Persist in SHORT chunks through the existing serialized writer,
          // AWAITED, yielding a macrotask between chunks so live message/receipt
          // writers win the writer lock — never one long/bulk transaction.
          const CHUNK = 25;
          for (let i = 0; i < normalized.length; i += CHUNK) {
            await SqliteWriter.enqueue('upsertMessages', normalized.slice(i, i + CHUNK));
            await new Promise(r => setTimeout(r, 0));
          }
          // The just-persisted older rows now satisfy the local timestamp cursor.
          const olderNow = await ChatDatabase.loadMessages(cid, {
            limit: SOCKET_FETCH_LIMIT,
            beforeTimestamp: oldest,
            beforeId: oldestId,
            skipCleanup: true,
          });
          mergeOlderRows(olderNow);
        }

        if (resp.ok && !resp.hasMore) {
          // Reached the first message — stop asking the server for this chat.
          await ChatDatabase.setHistoryFullyLoaded(cid);
          setHasMoreMessages(false);
        } else if (!resp.ok) {
          // Network failure/timeout — let a later scroll retry the same cursor.
          fetchOlderCursorRef.current = null;
        } else {
          // resp.ok && hasMore: clear the cursor guard even if this page
          // produced no VISIBLE older rows (seq-vs-timestamp order can make a
          // whole page dedupe into the current window). The persisted page
          // still moved MIN(seq) down, so the next scroll fetches strictly
          // older rows — without this reset the guard froze on an unchanged
          // `oldest` and pagination was dead until remount.
          fetchOlderCursorRef.current = null;
        }
      } finally {
        setIsBackfilling(false);
      }
    } catch (err) {
      console.warn('[loadMoreMessages] error:', err);
      fetchOlderCursorRef.current = null;
    } finally {
      setIsLoadingMore(false);
      loadMoreInFlightRef.current = false;
    }
  }, [isLoadingMore, hasMoreMessages, messages, requestHistoryPage, normalizeIncomingMessage, mergeRowsIntoWindow]);

  // Open the chat AT a message (search result, gallery "Show in chat", an old
  // reply quote). Makes the target part of the displayed list and returns true,
  // or false when it can't be found (deleted, cleared, or beyond the cap).
  //  1. Already loaded → done.
  //  2. In SQLite → load everything from the target up to now (+ a little older
  //     context) so the list stays contiguous — no hole between target and now.
  //  3. Not in SQLite → backfill older pages from the server (message:history,
  //     beforeSeq — the same request scroll-up uses) until it lands, capped.
  //     With a known `seq` (search/gallery results carry it) the backfill stops
  //     as soon as it has passed that seq.
  const jumpToMessage = useCallback(async ({ messageId, seq } = {}) => {
    const idStr = normalizeId(messageId);
    const cid = chatIdRef.current;
    if (!idStr || !cid) return false;
    const matches = (m) => [m?.serverMessageId, m?.id, m?.tempId, m?.clientMessageId, m?.messageId]
      .some((v) => sameId(v, idStr));
    if ((allMessagesRef.current || []).some(matches)) return true;

    const findLocalRow = async () => {
      try {
        const row = await ChatDatabase.getMessage(idStr);
        return row && sameId(row.chatId, cid) ? row : null;
      } catch { return null; }
    };

    let row = await findLocalRow();
    if (!row && !(await ChatDatabase.isHistoryFullyLoaded(cid))) {
      const clearedAt = await ChatDatabase.getClearedAt(cid);
      const targetSeq = Number(seq) > 0 ? Number(seq) : null;
      for (let page = 0; page < JUMP_MAX_SERVER_PAGES && !row; page += 1) {
        const beforeSeq = await ChatDatabase.getOldestSeq(cid);
        // Known seq and we already hold everything down to it: the message is
        // gone (deleted/cleared) — don't keep downloading older history.
        if (targetSeq && beforeSeq && beforeSeq <= targetSeq) break;
        const oldestTs = await ChatDatabase.getOldestMessageTimestamp(cid);
        const resp = await requestHistoryPage({
          chatId: cid,
          beforeSeq,
          beforeCreatedAt: oldestTs || 0,
          limit: SOCKET_FETCH_LIMIT,
          afterClearedAt: clearedAt || 0,
        });
        if (!resp.ok) break;
        if (resp.messages.length > 0) {
          const normalized = resp.messages.map(m => ({
            ...normalizeIncomingMessage(m),
            seq: (m.seq != null && !Number.isNaN(Number(m.seq))) ? Number(m.seq) : null,
            synced: true,
          }));
          const CHUNK = 25;
          for (let i = 0; i < normalized.length; i += CHUNK) {
            await SqliteWriter.enqueue('upsertMessages', normalized.slice(i, i + CHUNK));
            await new Promise(r => setTimeout(r, 0));
          }
          if (resp.messages.some((m) => [m?.messageId, m?._id, m?.clientMessageId].some((v) => sameId(v, idStr)))) {
            row = await findLocalRow();
          }
        }
        if (!resp.hasMore) {
          await ChatDatabase.setHistoryFullyLoaded(cid);
          break;
        }
      }
      if (!row) row = await findLocalRow();
    }
    // A deleted-for-everyone row still shows as a placeholder — jumping to it is
    // fine; a row the screen hides is caught by the caller (not in `messages`).
    if (!row) return false;

    const targetTs = Number(row.timestamp) || 0;
    if (!targetTs) return false;
    // Target → now, then a little older context below it.
    const newer = await ChatDatabase.loadMessages(cid, {
      limit: JUMP_MAX_WINDOW_ROWS,
      afterTimestamp: targetTs - 1,
      skipCleanup: true,
    });
    const older = await ChatDatabase.loadMessages(cid, {
      limit: JUMP_OLDER_CONTEXT_ROWS,
      beforeTimestamp: targetTs,
      skipCleanup: true,
    });
    mergeRowsIntoWindow([...newer, ...older]);
    return true;
  }, [requestHistoryPage, normalizeIncomingMessage, mergeRowsIntoWindow]);

  /* ========== FIXED: Render status helper ========== */
  const renderStatusText = useCallback(() => {
    if (isPeerTyping) {
      return 'typing...';
    }
    if (customStatus) {
      return customStatus;
    }
    if (userStatus === PRESENCE_STATUS.ONLINE) {
      return 'online';
    }
    if (userStatus === PRESENCE_STATUS.AWAY) {
      return 'away';
    }
    if (userStatus === PRESENCE_STATUS.BUSY) {
      return 'busy';
    }
    if (lastSeen) {
      return formatLastSeen(lastSeen);
    }
    return 'offline';
  }, [isPeerTyping, userStatus, lastSeen, customStatus]);

  // Memoized because AttachmentSheet's render path keys off these: an identity
  // that changes on every keystroke would ripple into the media grid's
  // renderItem and cost a reconcile of every visible tile per character typed.
  const openMediaOptions = useCallback(() => {
    Keyboard.dismiss();
    setShowMediaOptions(true);
  }, []);
  const closeMediaOptions = useCallback(() => setShowMediaOptions(false), []);
  const closeMediaViewer = useCallback(() => setMediaViewer({ visible: false, uri: null, type: null }), []);
  
  const handlePickMedia = useCallback(async (type) => {
    try {
      closeMediaOptions();
      // Albums + documents upload IMMEDIATELY (no staging). A SINGLE photo or
      // video is STAGED into the composer's pending-media strip instead — that
      // strip carries the WhatsApp-style View Once "1" toggle (user request,
      // Aug-6), so the user can flip it and then hit send (one extra tap).
      if (typeof pickMediaMultiple === 'function' && (type === 'image' || type === 'video' || type === 'document')) {
        const files = await pickMediaMultiple(type);
        if (!files || !files.length) return;
        if (files.length === 1) {
          if (type === 'image' || type === 'video') {
            setPendingMedia({ file: files[0], type });
          } else {
            sendMedia({ file: files[0], type }).catch((err) => console.warn('[sendMedia] pick-send error:', err?.message));
          }
        } else {
          sendMediaGroup({ files, caption: '' }).catch((err) => console.warn('[sendMediaGroup] pick-send error:', err?.message));
        }
        return;
      }
      const file = await pickMedia(type);
      if (!file) return;
      if (type === 'image' || type === 'video') {
        setPendingMedia({ file, type });
      } else {
        sendMedia({ file, type }).catch((err) => console.warn('[sendMedia] pick-send error:', err?.message));
      }
    } catch (err) {
      console.error("handlePickMedia error", err);
    }
  }, [pickMedia, pickMediaMultiple, sendMedia, sendMediaGroup, setPendingMedia, closeMediaOptions]);

  // SQLite is the single source of truth — no in-memory dedup needed.
  // The periodic dedup cleanup runs via ChatDatabase.deduplicateChat() on chat open.

  useEffect(() => {
    console.log("📱 ChatScreen received params:", {
      params: route.params,
      chatId: route.params?.chatId,
      user: route.params?.user,
      isNewContact: route.params?.isNewContact,
      hasExistingChat: route.params?.hasExistingChat,
      isNewChat: route.params?.isNewChat
    });
  }, [route.params]);

  // ─── MESSAGE REACTIONS ───
  // Helper: update reactions for a message directly in allMessages state (instant, no flicker)
  const updateReactionsInState = useCallback((msgId, newReactions) => {
    if (!msgId) return;
    const mid = String(msgId);
    setAllMessages(prev => {
      let changed = false;
      const updated = prev.map(m => {
        const isMatch =
          String(m.id || '') === mid ||
          String(m.serverMessageId || '') === mid ||
          String(m.tempId || '') === mid;
        if (!isMatch) return m;
        changed = true;
        const finalReactions = (newReactions && typeof newReactions === 'object' && Object.keys(newReactions).length > 0)
          ? newReactions
          : undefined;
        return { ...m, reactions: finalReactions };
      });
      return changed ? updated : prev;
    });
  }, []);

  const toggleReaction = useCallback((msgId, emoji, skinTone) => {
    if (!msgId || !emoji || !currentUserIdRef.current) return;

    const uid = currentUserIdRef.current;
    const isGrpReact = chatData?.chatType === 'group' || chatData?.isGroup;

    // Get current reactions from in-memory state first (instant, no async wait)
    const currentMsgs = allMessagesRef.current || [];
    const targetMsg = currentMsgs.find(m =>
      String(m.id || '') === String(msgId) ||
      String(m.serverMessageId || '') === String(msgId) ||
      String(m.tempId || '') === String(msgId)
    );

    console.log('[toggleReaction] msgId:', msgId, '| found:', !!targetMsg, '| uid:', uid, '| emoji:', emoji, '| totalMsgs:', currentMsgs.length);

    const oldReactions = targetMsg?.reactions || {};

    // Deep-copy each emoji entry so we don't mutate state
    const reactions = {};
    for (const [k, v] of Object.entries(oldReactions)) {
      if (/^\d+$/.test(k) || !k) continue; // skip invalid keys
      reactions[k] = { count: v.count, users: [...(v.users || [])] };
    }

    const existing = reactions[emoji] || { count: 0, users: [] };
    const hasReacted = existing.users?.some(u => String(u) === String(uid));
    const action = hasReacted ? 'remove' : 'add';

    // STEP 1: Remove this user from ALL emojis (enforce one-reaction-per-user)
    for (const [key, data] of Object.entries(reactions)) {
      const idx = data.users.findIndex(u => String(u) === String(uid));
      if (idx !== -1) {
        data.users.splice(idx, 1);
        data.count = Math.max(0, data.count - 1);
        if (data.count === 0) delete reactions[key];
      }
    }

    // STEP 2: If it was a different emoji (not toggle-off), add to the new one
    if (!hasReacted) {
      const entry = reactions[emoji] || { count: 0, users: [] };
      entry.users.push(uid);
      entry.count = entry.users.length;
      reactions[emoji] = entry;
    }

    console.log('[toggleReaction] action:', action, '| finalReactions:', JSON.stringify(reactions));

    // A-09: a reaction taken offline used to be applied locally and never sent.
    // Block with the same alert edit uses; nothing is changed or queued.
    if (!isSocketConnected()) {
      Alert.alert('Error', 'Not connected. Please try again.');
      return;
    }

    // This phone now waits for the answer to its own tap: own-userId echoes
    // for this message are skipped until then (other devices' are applied).
    const tapIds = [msgId, targetMsg?.id, targetMsg?.serverMessageId, targetMsg?.tempId, targetMsg?.clientMessageId];
    const tapSeq = markReactionTap(tapIds);

    // INSTANT UI update — no DB round-trip, no flicker
    updateReactionsInState(msgId, reactions);

    // Also update memory cache so refreshMessagesFromDB preserves it
    ChatCache.updateMessage(chatIdRef.current, msgId, { reactions: Object.keys(reactions).length > 0 ? reactions : undefined });

    // Persist to SQLite SYNCHRONOUSLY (awaited) — must complete before any refreshMessagesFromDB
    SqliteWriter.enqueue('updateReactions', { messageId: msgId, reactions }).catch(() => {});

    // Emit to server
    const socket = socketRef.current || getSocket();
    if (socket && isSocketConnected()) {
      if (isGrpReact) {
        // Group chat — emit with ack for server confirmation
        const reactionPayload = {
          groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current,
          chatId: chatIdRef.current,
          messageId: msgId,
          emoji,
          action,
          userId: uid,
        };
        console.log('[GroupReaction] emit group:message:reaction:', reactionPayload);
        socket.emit('group:message:reaction', reactionPayload, (ack) => {
          console.log('[GroupReaction] ack:', JSON.stringify(ack));
          settleReactionTap(tapIds, tapSeq);
          if (!ack) return;
          // A newer tap on this message is in flight — its optimistic state wins.
          if (!isLatestReactionTap(tapIds, tapSeq)) return;
          const source = ack?.data || ack;
          // If server returns authoritative reactions, apply them ([] clears).
          const authoritative = parseReactionEvent(source).fullMap;
          if (authoritative) {
            updateReactionsInState(msgId, authoritative);
            SqliteWriter.enqueue('updateReactions', { messageId: msgId, reactions: authoritative }).catch(() => {});
          }
        });
      } else {
        // 1-on-1 chat — emit with ack callback to capture server response
        const event = action === 'add' ? 'message:reaction:add' : 'message:reaction:remove';
        const reactionPayload = {
          messageId: msgId,
          chatId: chatIdRef.current,
          emoji,
          userId: uid,
          ...(action === 'add' && skinTone ? { skinTone } : {}),
        };
        console.log(`[Reaction] emit ${event}:`, reactionPayload);
        socket.emit(event, reactionPayload, (ack) => {
          console.log(`[Reaction] ${event} ack:`, JSON.stringify(ack));
          settleReactionTap(tapIds, tapSeq);
          if (!ack) return;
          if (!isLatestReactionTap(tapIds, tapSeq)) return;
          const source = ack?.data || ack;
          // If server returns authoritative reactions, apply them ([] clears).
          // (Raw arrays used to be written straight into the MAP state.)
          const authoritative = parseReactionEvent(source).fullMap;
          if (authoritative) {
            updateReactionsInState(msgId, authoritative);
            SqliteWriter.enqueue('updateReactions', { messageId: msgId, reactions: authoritative }).catch(() => {});
          }
        });
      }
    }

  }, [chatData, updateReactionsInState]);

  const removeReaction = useCallback((msgId, emoji) => {
    if (!msgId || !emoji || !currentUserIdRef.current) return;

    const uid = currentUserIdRef.current;
    const isGrpReact = chatData?.chatType === 'group' || chatData?.isGroup;

    // Get current reactions from in-memory state
    const currentMsgs = allMessagesRef.current || [];
    const targetMsg = currentMsgs.find(m => m.id === msgId || m.serverMessageId === msgId || m.tempId === msgId);
    const oldReactions = targetMsg?.reactions || {};

    // Deep-copy
    const reactions = {};
    for (const [k, v] of Object.entries(oldReactions)) {
      reactions[k] = { count: v.count, users: [...(v.users || [])] };
    }

    // Remove user from ALL emojis (cleans up any duplicates too)
    let removed = false;
    for (const [key, data] of Object.entries(reactions)) {
      const idx = data.users.indexOf(uid);
      if (idx !== -1) {
        data.users.splice(idx, 1);
        data.count = Math.max(0, data.count - 1);
        if (data.count === 0) delete reactions[key];
        removed = true;
      }
    }
    if (!removed) return;

    // A-09: a reaction taken offline used to be applied locally and never sent.
    // Block with the same alert edit uses; nothing is changed or queued.
    if (!isSocketConnected()) {
      Alert.alert('Error', 'Not connected. Please try again.');
      return;
    }

    // This phone now waits for the answer to its own tap: own-userId echoes
    // for this message are skipped until then (other devices' are applied).
    const tapIds = [msgId, targetMsg?.id, targetMsg?.serverMessageId, targetMsg?.tempId, targetMsg?.clientMessageId];
    const tapSeq = markReactionTap(tapIds);

    // INSTANT UI update
    updateReactionsInState(msgId, reactions);

    // Also update memory cache so refreshMessagesFromDB preserves it
    ChatCache.updateMessage(chatIdRef.current, msgId, { reactions: Object.keys(reactions).length > 0 ? reactions : undefined });

    // Persist to SQLite
    SqliteWriter.enqueue('updateReactions', { messageId: msgId, reactions }).catch(() => {});

    // Emit to server
    const socket = socketRef.current || getSocket();
    if (socket && isSocketConnected()) {
      if (isGrpReact) {
        const removePayload = {
          groupId: chatData?.groupId || chatData?.group?._id || chatIdRef.current,
          chatId: chatIdRef.current,
          messageId: msgId,
          emoji,
          action: 'remove',
          userId: uid,
        };
        console.log('[GroupReaction] emit remove:', removePayload);
        socket.emit('group:message:reaction', removePayload, (ack) => {
          console.log('[GroupReaction] remove ack:', JSON.stringify(ack));
          settleReactionTap(tapIds, tapSeq);
          if (!ack) return;
          if (!isLatestReactionTap(tapIds, tapSeq)) return;
          const source = ack?.data || ack;
          const authoritative = parseReactionEvent(source).fullMap;
          if (authoritative) {
            updateReactionsInState(msgId, authoritative);
            SqliteWriter.enqueue('updateReactions', { messageId: msgId, reactions: authoritative }).catch(() => {});
          }
        });
      } else {
        const reactionPayload = {
          chatId: chatIdRef.current,
          messageId: msgId,
          emoji,
          userId: uid,
        };
        console.log('[Reaction] emit message:reaction:remove:', reactionPayload);
        socket.emit('message:reaction:remove', reactionPayload, (ack) => {
          console.log('[Reaction] message:reaction:remove ack:', JSON.stringify(ack));
          settleReactionTap(tapIds, tapSeq);
          if (!ack) return;
          if (!isLatestReactionTap(tapIds, tapSeq)) return;
          const source = ack?.data || ack;
          const authoritative = parseReactionEvent(source).fullMap;
          if (authoritative) {
            updateReactionsInState(msgId, authoritative);
            SqliteWriter.enqueue('updateReactions', { messageId: msgId, reactions: authoritative }).catch(() => {});
          }
        });
      }
    }
  }, [chatData, updateReactionsInState]);

  // Server returns reactions as an ARRAY of { userId, emoji, ... } documents.
  // Local state uses a MAP { emoji: { count, users:[userId,...] } }. Convert
  // before merging — otherwise the reducer wipes reactions instead of refining.
  const reactionsArrayToMap = (arr) => {
    if (!Array.isArray(arr)) return null;
    const map = {};
    for (const r of arr) {
      const emoji = r?.emoji;
      if (!emoji) continue;
      const uid = String(r?.userId?._id || r?.userId || '');
      if (!uid) continue;
      const entry = map[emoji] || { count: 0, users: [] };
      if (!entry.users.includes(uid)) entry.users.push(uid);
      entry.count = entry.users.length;
      map[emoji] = entry;
    }
    return map;
  };

  const fetchReactionList = useCallback((msgId) => {
    return new Promise((resolve, reject) => {
      const socket = socketRef.current || getSocket();
      if (!socket || !isSocketConnected()) return reject(new Error('Socket not connected'));
      let finished = false;
      const timeout = setTimeout(() => {
        if (finished) return;
        finished = true;
        socket.off('message:reaction:list:response', onResponse);
        reject(new Error('Timeout'));
      }, 5000);

      const applyFromPayload = (payload) => {
        const arr = payload?.reactions;
        if (Array.isArray(arr)) {
          const map = reactionsArrayToMap(arr);
          if (map) applyReactionUpdate(msgId, () => map);
        } else if (arr && typeof arr === 'object') {
          applyReactionUpdate(msgId, () => arr);
        }
      };

      const onResponse = (data) => {
        if (finished) return;
        const source = data?.data || data;
        if (source?.messageId && String(source.messageId) !== String(msgId)) return;
        finished = true;
        clearTimeout(timeout);
        socket.off('message:reaction:list:response', onResponse);

        if (data?.status === false) return reject(new Error(source?.message || 'Failed'));
        applyFromPayload(source);
        resolve(source);
      };

      socket.on('message:reaction:list:response', onResponse);
      socket.emit('message:reaction:list', { messageId: msgId }, (ack) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        socket.off('message:reaction:list:response', onResponse);
        const res = ack?.data || ack;
        if (ack?.status === false) return reject(new Error(res?.message || 'Failed'));
        applyFromPayload(res);
        resolve(res);
      });
    });
  }, []);

  return {
    fadeAnimRef, flatListRef,
    chatData, chatId, currentUserId, getUserColor, groupMembersMap: groupMembersMapRef.current,
    amNotGroupMember, liveMemberCount,
    messages, allMessages, scheduledMessages, isLoadingInitial, isLoadingFromLocal, isRefreshing, isManualReloading, isSearching,
    // FIXED: Export the correct typing state
    isPeerTyping, // This is what the UI should use for "typing..." indicator
    isLocalTyping, // Optional: if UI needs to know local typing state
    userStatus, customStatus, presenceDetails, manualPresencePending, renderStatusText,
    setManualPresence, clearManualPresence,
    search, handleSearch, clearSearch, goToNextResult, goToPreviousResult, searchResults, currentSearchIndex,
    selectedMessage, handleToggleSelectMessages, handleDeleteSelected, promptDeleteSingleMessage,
    text, setText, handleTextChange, handleSendText,
    scheduleMessage, cancelScheduledMessage,
    sendLocationMessage, sendContactMessage,
    pendingMedia, setPendingMedia, sendMedia, sendMediaGroup, handlePickMedia, showMediaOptions, openMediaOptions, closeMediaOptions,
    mediaViewer, closeMediaViewer, handleDownloadMedia, downloadedMedia, downloadProgress, uploadProgress, mediaDownloadStates,
    pausedUploads, pauseMediaUpload, resumeMediaUpload, cancelMediaUpload,
    markMediaRemovedLocally,
    retryMediaStatusUpdate, retryAllFailedMediaStatusUpdates,
    onRefresh, loadMoreMessages, jumpToMessage, isLoadingMore, isBackfilling, hasMoreMessages,
    manualReloadMessages,
    refreshMessagesFromLocal,
    isChatMuted, muteUntil, toggleChatMute,
    clearChatForMe,
    clearChatForEveryone,
    markVisibleIncomingAsRead,
    setMessages, saveMessagesToLocal, resendMessage, retryFailedMediaMessage,
    editingMessage, startEditMessage, cancelEditMessage, submitEditMessage,
    replyTarget, startReply, cancelReply,
    toggleReaction, removeReaction, fetchReactionList,
    clearSelectedMessages,
  };
}