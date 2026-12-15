// OutboxWorker — drains the SQLite `outbox` table with exponential backoff.
//
// Lifecycle:
//   start()  — call once at app boot (or when the socket connects).
//   stop()   — call on logout / session reset.
//   wake()   — call after enqueueing a new outbox row to drain immediately
//              instead of waiting for the next tick.
//
// The worker is intentionally simple: one in-flight send at a time per
// instance, polling on a 1.5s loop, plus an event-triggered wake. The
// per-row `next_retry_at` timestamp gates retries so we don't hammer a
// failing path.

import ChatDatabase from './ChatDatabase';
import { apiCall } from '../Config/Https';
import NetInfo from '@react-native-community/netinfo';
import { shouldCountOutboxFailure } from '../utils/catchupChunks';
import { mediaRefProblem, readSendRefusal } from '../utils/mediaRef';

let _running = false;
let _timer = null;
let _wakePromise = null;
let _wakeResolve = null;

const POLL_INTERVAL_MS = 1500;
const MAX_BATCH = 5;

// Device connectivity, kept current by NetInfo events (no polling). Starts
// optimistic: an unknown state must not stall the first send.
let _netOnline = true;
let _netUnsub = null;
let _sockUnsub = null;
const toOnline = (s) => !(s?.isConnected === false || s?.isInternetReachable === false);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const armWake = () => {
  if (_wakePromise) return;
  _wakePromise = new Promise((resolve) => { _wakeResolve = resolve; });
};

export const wake = () => {
  if (_wakeResolve) {
    const fn = _wakeResolve;
    _wakeResolve = null;
    _wakePromise = null;
    fn();
  }
};

const SOCKET_ACK_TIMEOUT_MS = 12000;

// A refusal the server will repeat for the same payload (MEDIA_REF_REQUIRED,
// MEDIA_ACCESS_DENIED, MEDIA_UNAVAILABLE, or retryable:false). Thrown so tick()
// drops the row at once instead of burning the backoff budget on it.
const refusalError = (response) => {
  const refusal = readSendRefusal(response);
  const err = new Error(refusal?.message || response?.message || 'send failed');
  err.code = refusal?.code || null;
  err.terminal = Boolean(refusal?.terminal);
  return err;
};

// Group rows can't drain over REST (the endpoint requires a receiverId), so
// they re-emit `group:message:send` with the SAME clientMessageId — the server
// dedupes on (chatId, clientMessageId), so a replay can never duplicate. If
// the socket is down the throw feeds the normal backoff/retry cycle.
const sendViaSocket = (payload) => new Promise((resolve, reject) => {
  // Lazy require — the socket module transitively imports app state; a
  // top-level import here would re-create the require cycles that were
  // deliberately broken (see sessionManager.resetRuntimeState).
  const { getSocket, isSocketConnected } = require('../Redux/Services/Socket/socket');
  const socket = getSocket();
  if (!socket || !isSocketConnected()) {
    reject(new Error('socket offline'));
    return;
  }
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    reject(new Error('ack timeout'));
  }, SOCKET_ACK_TIMEOUT_MS);
  socket.emit('group:message:send', payload, (response) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (response && response.status === false) {
      reject(refusalError(response));
      return;
    }
    resolve(response?.data || response || null);
  });
});

const sendOnce = async (row) => {
  // The payload was created by useChatLogic / send code at compose time and
  // contains everything the transport needs: receiverId / chatType /
  // messageType / text / mediaUrl / clientMessageId / ...
  const payload = row.payload || {};
  // Same rule as the live send path: media goes out only with a server media
  // reference. Rows queued before that rule existed would only be refused.
  // (Forwards of old url-only media carry no mediaId by design — those are
  // left for the server to decide; only a blank/local id is blocked here.)
  const refProblem = payload.mediaId || Array.isArray(payload.mediaItems) ? mediaRefProblem(payload) : null;
  if (refProblem) {
    const err = new Error(`media reference invalid (${refProblem})`);
    err.terminal = true;
    throw err;
  }
  if (payload.chatType === 'group' || payload.groupId) {
    return sendViaSocket(payload);
  }
  let response;
  try {
    response = await apiCall('POST', 'user/chat/message/send', payload);
  } catch (e) {
    // apiCall rejects an HTTP error with the server's body — keep its code.
    if (e && !(e instanceof Error) && readSendRefusal(e)) throw refusalError(e);
    throw e;
  }
  const failed = response && (response.success === false || response.status === false || response.ok === false || response.error);
  if (failed) {
    throw refusalError(response);
  }
  return response?.data || null;
};

const tick = async () => {
  // Offline: nothing can succeed, so don't burn attempts (A-08). The NetInfo /
  // socket-connect listeners in start() wake the loop the moment we're back.
  if (!_netOnline) return;
  let rows = [];
  try {
    rows = await ChatDatabase.outboxDrainDue(MAX_BATCH);
  } catch (e) { /* DB transient */ }

  for (const row of rows || []) {
    if (!_running) break;
    const { client_message_id: cid } = row;
    try {
      const ack = await sendOnce(row);
      // Server responded — drop from outbox. ChatDatabase.acknowledgeMessage
      // (called from the realtime ack path) will merge the optimistic SQLite
      // row with the canonical one; here we just remove our outbox entry.
      await ChatDatabase.outboxRemove(cid);
      // Tell any listener that this client message is now settled.
      try { _onAckListeners.forEach((cb) => cb({ clientMessageId: cid, ack })); } catch {}
    } catch (err) {
      if (err?.terminal) {
        console.warn('[outbox] send refused (terminal):', { clientMessageId: cid, code: err.code || null });
        await ChatDatabase.outboxRemove(cid, { acked: false });
        try { _onFailureListeners.forEach((cb) => cb({ clientMessageId: cid, error: err?.message, code: err.code || null })); } catch {}
        continue;
      }
      // A-08: only count failures that happened ONLINE and aren't pure
      // transport errors ("socket offline"); an offline failure leaves the row
      // due, to be retried on reconnect with its attempts untouched.
      if (!shouldCountOutboxFailure({ online: _netOnline, errorMessage: err?.message })) continue;
      const { exhausted } = await ChatDatabase.outboxRecordFailure(cid, err?.message);
      if (exhausted) {
        // Final failure — drop and surface to UI via listener.
        await ChatDatabase.outboxRemove(cid, { acked: false });
        try { _onFailureListeners.forEach((cb) => cb({ clientMessageId: cid, error: err?.message })); } catch {}
      }
    }
  }
};

const _onAckListeners = new Set();
const _onFailureListeners = new Set();

export const onAck = (cb) => { _onAckListeners.add(cb); return () => _onAckListeners.delete(cb); };
export const onFailure = (cb) => { _onFailureListeners.add(cb); return () => _onFailureListeners.delete(cb); };

export const start = () => {
  if (_running) return;
  _running = true;

  try {
    NetInfo.fetch().then((s) => { _netOnline = toOnline(s); }).catch(() => {});
    _netUnsub = NetInfo.addEventListener((s) => {
      const was = _netOnline;
      _netOnline = toOnline(s);
      if (_netOnline && !was) wake();
    });
  } catch {}
  try {
    // Socket (re)connect also wakes the drain — group rows go over the socket.
    const { subscribeSocketState, isSocketConnected, isSocketAuthed } = require('../Redux/Services/Socket/socket');
    let wasUp = isSocketConnected() && isSocketAuthed();
    _sockUnsub = subscribeSocketState(() => {
      const up = isSocketConnected() && isSocketAuthed();
      if (up && !wasUp) wake();
      wasUp = up;
    });
  } catch {}

  const loop = async () => {
    while (_running) {
      await tick();
      armWake();
      // Race a wake signal against the poll interval.
      await Promise.race([
        _wakePromise,
        sleep(POLL_INTERVAL_MS),
      ]);
    }
  };
  loop();
};

export const stop = () => {
  _running = false;
  try { _netUnsub?.(); } catch {}
  try { _sockUnsub?.(); } catch {}
  _netUnsub = null; _sockUnsub = null;
  if (_timer) { clearTimeout(_timer); _timer = null; }
  if (_wakeResolve) { _wakeResolve(); _wakeResolve = null; _wakePromise = null; }
};

export default { start, stop, wake, onAck, onFailure };
