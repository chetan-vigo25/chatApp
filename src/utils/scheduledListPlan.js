// Pure part of utils/scheduledListSync (no react-native imports, so it runs
// under `node --test`). See that file for the why.
import moment from 'moment';

// A local row this young may still be in flight (schedule ack not bound yet,
// or the server not yet listing it): never judge it as cancelled.
export const LOCAL_GRACE_MS = 60 * 1000;

export const idOf = (v) => {
  if (v == null) return '';
  if (typeof v === 'object') return idOf(v._id || v.id || v.$oid);
  return String(v).trim();
};

export const isTempId = (id) => /^temp_/.test(String(id || ''));

export const scheduleLabel = (iso) => {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  const t = d.toLocaleTimeString('en', { hour: 'numeric', minute: '2-digit', hour12: true });
  const day = d.toLocaleDateString('en', { month: 'short', day: 'numeric' });
  return `${day}, ${t}`;
};

// Server list row → the local row shape useChatLogic.scheduleMessage writes.
export function toLocalScheduledRow(row, currentUserId) {
  const messageId = idOf(row?.messageId || row?._id || row?.id);
  const chatId = idOf(row?.chatId);
  const scheduleTime = row?.scheduleTime || null;
  if (!messageId || !chatId || !scheduleTime) return null;
  if (currentUserId && idOf(row?.senderId) !== String(currentUserId)) return null;
  const isGroup = row?.isGroup === true || row?.chatType === 'group' || Boolean(row?.groupId);
  const createdAt = row?.createdAt || new Date().toISOString();
  const ts = Date.parse(createdAt) || Date.now();
  return {
    id: messageId,
    serverMessageId: messageId,
    ...(row?.clientMessageId ? { tempId: String(row.clientMessageId) } : {}),
    type: row?.messageType || row?.type || 'text',
    text: row?.text || '',
    time: moment(ts).format('hh:mm A'),
    date: moment(ts).format('YYYY-MM-DD'),
    senderId: String(currentUserId || idOf(row?.senderId)),
    senderType: 'self',
    receiverId: isGroup ? null : (idOf(row?.receiverId) || null),
    chatType: isGroup ? 'group' : 'private',
    ...(isGroup ? { groupId: idOf(row?.groupId) || chatId } : {}),
    status: 'scheduled',
    createdAt,
    timestamp: ts,
    synced: true,
    chatId,
    isScheduled: true,
    scheduleTime,
    scheduleTimeLabel: scheduleLabel(scheduleTime),
  };
}

// With `includeFailed` the server also lists schedules it could not deliver.
// Such a row is never shown as pending: the matching local row is marked failed.
export const isFailedServerRow = (row) => {
  const st = String(row?.status || row?.scheduleStatus || '').toLowerCase();
  return st === 'failed' || st === 'error';
};

// Pure decision step (unit-tested): what to write, cancel and mark failed.
export function planScheduledSync({ serverRows, hasMore, localRows, currentUserId, now = Date.now() }) {
  const upserts = [];
  const cancels = [];
  const failed = [];
  const serverIds = new Set();
  let lastDueMs = -Infinity;
  const failedRows = (serverRows || []).filter(isFailedServerRow);
  serverRows = (serverRows || []).filter((r) => !isFailedServerRow(r));
  for (const r of serverRows || []) {
    const local = toLocalScheduledRow(r, currentUserId);
    if (!local) continue;
    serverIds.add(local.id);
    const due = Date.parse(local.scheduleTime);
    if (Number.isFinite(due) && due > lastDueMs) lastDueMs = due;
  }

  const localById = new Map();
  for (const m of localRows || []) {
    [m.id, m.serverMessageId, m.tempId].filter(Boolean).forEach((i) => localById.set(String(i), m));
  }

  for (const r of serverRows || []) {
    const local = toLocalScheduledRow(r, currentUserId);
    if (!local) continue;
    if (localById.has(local.id)) continue; // already shown
    if (local.tempId && localById.has(local.tempId)) continue; // our temp row, ack still binding
    // A just-sent schedule whose ack has not bound its temp row yet: same
    // chat + same text. Writing the server row now would make a twin; the
    // ack binds the temp row to this id moments later.
    const unboundTwin = (localRows || []).some((m) => isTempId(m.id) && !m.serverMessageId
      && String(m.chatId) === local.chatId && (m.text || '') === local.text);
    if (unboundTwin) continue;
    upserts.push(local);
  }

  const failedIds = new Set();
  for (const r of failedRows) {
    const id = idOf(r?.messageId || r?._id || r?.id);
    if (id) failedIds.add(id);
    if (r?.clientMessageId) failedIds.add(String(r.clientMessageId));
  }
  const isFailedLocal = (m) => [m.id, m.serverMessageId, m.tempId].some((i) => i && failedIds.has(String(i)));

  for (const m of localRows || []) {
    if (isFailedLocal(m)) { failed.push(m); continue; }
    const sid = m.serverMessageId || (isTempId(m.id) ? null : m.id);
    if (!sid || serverIds.has(String(sid))) continue;
    const due = Date.parse(m.scheduleTime || '');
    if (!Number.isFinite(due) || due <= now) continue;       // delivery paths own it
    if (hasMore && !(due <= lastDueMs)) continue;            // beyond the page we saw
    const born = Number(m.timestamp) || Date.parse(m.createdAt || '') || 0;
    if (now - born < LOCAL_GRACE_MS) continue;               // may still be in flight
    cancels.push(m);
  }
  return { upserts, cancels, failed };
}

