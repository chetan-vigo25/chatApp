// Server side of in-chat search (Step 25): message:search and message:at-date
// over the app's own socket, with an ack timeout. One request per user action
// (typing is debounced by the caller) — never polled.
import { getSocket, isSocketConnected } from '../Redux/Services/Socket/socket';

const ACK_TIMEOUT_MS = 10000;

// → { ok:true, data } | { ok:false, offline?:true, timeout?:true, error? }
const emitWithAck = (event, payload) => new Promise((resolve) => {
  const socket = getSocket();
  if (!socket || !isSocketConnected()) { resolve({ ok: false, offline: true }); return; }
  let done = false;
  const timer = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, timeout: true }); } }, ACK_TIMEOUT_MS);
  try {
    socket.emit(event, payload, (ack) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (ack && ack.status !== false && !ack.error) resolve({ ok: true, data: ack.data || {} });
      else resolve({ ok: false, error: ack?.error || ack?.message || ack?.data?.code || 'failed' });
    });
  } catch (e) {
    done = true;
    clearTimeout(timer);
    resolve({ ok: false, error: e?.message || 'failed' });
  }
});

// payload from utils/chatSearch.buildSearchPayload
export const searchChatMessages = async (payload) => {
  const res = await emitWithAck('message:search', payload);
  if (!res.ok) return res;
  const d = res.data || {};
  return {
    ok: true,
    results: Array.isArray(d.results) ? d.results : [],
    hasMore: Boolean(d.hasMore),
    nextBefore: d.nextBefore || null,
  };
};

// Every chat of the user (chat list search). payload from
// utils/chatSearch.buildGlobalSearchPayload.
export const searchAllChats = async (payload) => {
  const res = await emitWithAck('message:search:global', payload);
  if (!res.ok) return res;
  const d = res.data || {};
  return {
    ok: true,
    results: Array.isArray(d.results) ? d.results : [],
    hasMore: Boolean(d.hasMore),
    nextBefore: d.nextBefore || null,
  };
};

// One page of a chat's gallery (Step 27): message:search with type
// media | document | link, `counts` on a first page. payload from
// utils/mediaGallery.buildGalleryPayload.
export const fetchGalleryPage = async (payload) => {
  const res = await emitWithAck('message:search', payload);
  if (!res.ok) return res;
  const d = res.data || {};
  return {
    ok: true,
    results: Array.isArray(d.results) ? d.results : [],
    hasMore: Boolean(d.hasMore) && Boolean(d.nextBefore),
    nextBefore: d.nextBefore || null,
    counts: d.counts || null,
  };
};

// First message at or after `date` (start of that local day).
// → { ok:true, message: { messageId, seq, createdAt } | null } | { ok:false, … }
export const messageAtDate = async ({ chatId, date }) => {
  const res = await emitWithAck('message:at-date', { chatId: String(chatId), date: new Date(date).toISOString() });
  if (!res.ok) return res;
  const m = res.data?.message || null;
  if (!m) return { ok: true, message: null };
  return {
    ok: true,
    message: {
      messageId: String(m.messageId || m._id || ''),
      seq: Number(m.seq) > 0 ? Number(m.seq) : null,
      createdAt: m.createdAt || null,
    },
  };
};

export default { searchChatMessages, searchAllChats, messageAtDate, fetchGalleryPage };
