// Multi-chat Share (WhatsApp "Send to…" with several chats ticked).
//
// The shared file goes through the normal upload pipeline ONCE, in the first
// chosen chat (compression, chunked upload, retry queue, progress bubble). The
// other chats get copies that point at the SAME uploaded file (server mediaId)
// as soon as that upload finishes — wherever it finishes: the first attempt, the
// offline queue after reconnect, an app relaunch, or a "Tap to retry".
//
// Event-driven, no polling: useChatLogic.sendMedia emits 'chat:media:uploaded'
// once the server holds the file. Pending fan-outs are kept in AsyncStorage so
// an app kill mid-upload doesn't lose the other recipients.
import { DeviceEventEmitter } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { sendMessageCopies } from './messageCopies';

const STORE_KEY = 'share_fanout_v1';
// A share whose upload never finishes within a week is dropped.
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

let pending = null; // tempId -> { targets, createdAt }
let loadPromise = null;
// Process-wide (survives a module re-evaluation, e.g. Fast Refresh): exactly
// ONE listener, and a claim set shared by every copy of this module — a second
// listener used to send the copies once per module instance.
const G = globalThis;
if (!G.__shareFanoutClaimed) G.__shareFanoutClaimed = new Set();

const load = () => {
  if (pending) return Promise.resolve(pending);
  if (!loadPromise) {
    loadPromise = AsyncStorage.getItem(STORE_KEY)
      .then((raw) => {
        const parsed = raw ? JSON.parse(raw) : {};
        const now = Date.now();
        pending = {};
        Object.entries(parsed || {}).forEach(([tempId, entry]) => {
          if (entry && Array.isArray(entry.targets) && now - Number(entry.createdAt || 0) < MAX_AGE_MS) {
            pending[tempId] = entry;
          }
        });
        return pending;
      })
      .catch(() => { pending = {}; return pending; });
  }
  return loadPromise;
};

const persist = () => AsyncStorage.setItem(STORE_KEY, JSON.stringify(pending || {})).catch(() => {});

const onUploaded = async (evt) => {
  const tempId = evt?.tempId ? String(evt.tempId) : null;
  if (!tempId) return;
  // Claim synchronously, before any await: a second 'uploaded' for the same
  // tempId (retry after a refused ack) must never send the copies twice.
  if (G.__shareFanoutClaimed.has(tempId)) return;
  G.__shareFanoutClaimed.add(tempId);
  const map = await load();
  const entry = map[tempId];
  if (!entry) { G.__shareFanoutClaimed.delete(tempId); return; }
  delete map[tempId];
  await persist();
  const message = {
    type: evt.messageType,
    text: evt.text || '',
    mediaId: evt.mediaId,
    mediaUrl: evt.mediaUrl,
    mediaThumbnailUrl: evt.mediaThumbnailUrl,
    mediaMeta: evt.mediaMeta || {},
    localUri: evt.localUri || null,
  };
  console.log('[shareFanout] sending copies', { tempId, chats: entry.targets.map((t) => t?.chatId) });
  try {
    await sendMessageCopies({ targets: entry.targets, messages: [message], forwarded: false });
  } catch (e) {
    console.warn('[shareFanout] copies failed:', e?.message);
  }
};

// Called once at app start (RealtimeChatContext) so an upload that completes
// after a relaunch still reaches every chosen chat.
export const startShareFanout = () => {
  load();
  if (G.__shareFanoutHandler === onUploaded && G.__shareFanoutSub) return;
  try { G.__shareFanoutSub?.remove(); } catch { /* stale */ }
  G.__shareFanoutHandler = onUploaded;
  G.__shareFanoutSub = DeviceEventEmitter.addListener('chat:media:uploaded', (evt) => {
    onUploaded(evt).catch(() => {});
  });
};

// Register BEFORE the upload starts, keyed by the bubble's tempId.
export const registerShareFanout = async (tempId, targets = []) => {
  if (!tempId || !Array.isArray(targets) || !targets.length) return;
  startShareFanout();
  // One copy per chat, and a frozen snapshot: nothing that touches the caller's
  // array later can change who receives this file.
  const seen = new Set();
  const clean = targets
    .filter((t) => t && t.chatId && !seen.has(t.chatId) && seen.add(t.chatId))
    .map((t) => ({ isGroup: Boolean(t.isGroup), groupId: t.groupId || null, receiverId: t.receiverId || null, chatId: t.chatId }));
  if (!clean.length) return;
  console.log('[shareFanout] registered', { tempId: String(tempId), chats: clean.map((t) => t.chatId) });
  const map = await load();
  map[String(tempId)] = { targets: clean, createdAt: Date.now() };
  await persist();
};
