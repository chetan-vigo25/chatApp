// Restore this user's pending scheduled messages from the server.
//
// A pending scheduled message lives only on the server and in the sender's
// own SQLite: it is not in message:history / sync for either side. After a
// reinstall, a new phone, or a cancel done on another device, the local copy
// was missing or stale. The server now answers `message:scheduled:list`
// (sender-only, 1:1 + group, sorted by scheduleTime ascending):
//   emit {limit}  →  ack { status, data: { messages[], count, hasMore } }
// Only `limit` is honoured (no offset / cursor / chat filter, probed
// 2026-12-17), so when hasMore is true we only trust the list up to the last
// returned scheduleTime.
//
// What this does, on every (re)connect, throttled:
//  1. Each server row missing locally is written to SQLite as a pending
//     scheduled row (same shape useChatLogic.scheduleMessage writes), so the
//     chat shows it with its clock and Cancel works (it has the server id).
//  2. A local pending row with a server id, still due in the future, that the
//     server no longer lists was cancelled elsewhere → marked 'cancelled'
//     (same as a local cancel). Rows already due are left alone: their
//     delivery is handled by the existing sent-ack / sync paths.
//  3. Open chats are told via 'chat:scheduled:sync' so they redraw.
import { DeviceEventEmitter } from 'react-native';
import ChatDatabase from '../services/ChatDatabase';
import { planScheduledSync } from './scheduledListPlan';

export { planScheduledSync, toLocalScheduledRow } from './scheduledListPlan';

export const SCHEDULED_SYNC_EVENT = 'chat:scheduled:sync';

const LIST_EVENT = 'message:scheduled:list';
const LIST_LIMIT = 500;
const ACK_TIMEOUT_MS = 10000;
const MIN_INTERVAL_MS = 15000;

let inFlight = null;
let lastRunAt = 0;

const requestList = (socket) => new Promise((resolve) => {
  let done = false;
  const timer = setTimeout(() => { if (!done) { done = true; resolve(null); } }, ACK_TIMEOUT_MS);
  try {
    socket.emit(LIST_EVENT, { limit: LIST_LIMIT, includeFailed: true }, (ack) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ack || null);
    });
  } catch (_) {
    done = true;
    clearTimeout(timer);
    resolve(null);
  }
});

async function runSync(socket, currentUserId) {
  const ack = await requestList(socket);
  if (!ack || ack.status === false || !ack.data || !Array.isArray(ack.data.messages)) {
    if (ack) console.warn('[ScheduledSync] list refused:', ack?.data?.code || ack?.message || 'bad shape');
    return null;
  }
  const localRows = await ChatDatabase.getPendingScheduledRows(currentUserId);
  const { upserts, cancels, failed } = planScheduledSync({
    serverRows: ack.data.messages,
    hasMore: ack.data.hasMore === true,
    localRows,
    currentUserId,
  });

  const touched = new Map(); // chatId → { added: [], cancelled: [] }
  const touch = (cid) => {
    if (!touched.has(cid)) touched.set(cid, { added: [], cancelled: [], failed: [] });
    return touched.get(cid);
  };
  if (upserts.length) {
    await ChatDatabase.upsertMessages(upserts);
    upserts.forEach((m) => touch(m.chatId).added.push(m.id));
  }
  for (const m of cancels) {
    const ids = [...new Set([m.id, m.serverMessageId, m.tempId].filter(Boolean).map(String))];
    // eslint-disable-next-line no-await-in-loop
    await ChatDatabase.clearScheduleData(m.serverMessageId || m.id, 'cancelled');
    touch(String(m.chatId)).cancelled.push(...ids);
  }
  for (const m of failed) {
    const ids = [...new Set([m.id, m.serverMessageId, m.tempId].filter(Boolean).map(String))];
    // eslint-disable-next-line no-await-in-loop
    await ChatDatabase.clearScheduleData(m.serverMessageId || m.id, 'failed');
    touch(String(m.chatId)).failed.push(...ids);
  }
  touched.forEach((v, chatId) => {
    DeviceEventEmitter.emit(SCHEDULED_SYNC_EVENT, { chatId, ...v });
  });
  console.log('[ScheduledSync] server pending:', ack.data.messages.length,
    '| restored:', upserts.length, '| cancelled elsewhere:', cancels.length, '| failed:', failed.length,
    ack.data.hasMore ? '| hasMore' : '');
  return { restored: upserts.length, cancelled: cancels.length, serverCount: ack.data.messages.length };
}

// Safe to call from every connect / foreground: one run at a time, throttled.
export function syncPendingScheduled(socket, currentUserId, { force = false } = {}) {
  if (!socket || !socket.connected || !currentUserId) return Promise.resolve(null);
  if (inFlight) return inFlight;
  if (!force && Date.now() - lastRunAt < MIN_INTERVAL_MS) return Promise.resolve(null);
  lastRunAt = Date.now();
  inFlight = runSync(socket, String(currentUserId))
    .catch((e) => { console.warn('[ScheduledSync] failed:', e?.message); return null; })
    .finally(() => { inFlight = null; });
  return inFlight;
}
