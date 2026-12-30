import { AppState, Platform } from 'react-native';
import * as Location from 'expo-location';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import NetInfo from '@react-native-community/netinfo';
import { emitSocketEvent, getSocket } from '../../Redux/Services/Socket/socket';
import { getLastKnownLocation, setLastKnownLocation } from '../../utils/lastKnownLocation';
import { isCallLocationAllowed } from '../../utils/callLocationConsent';

/**
 * Call SIGNALING over the app's own (always-connected) backend socket. This is
 * the RELIABLE notify path that complements the calling-service WebRTC SDK:
 *  - `ringCall` lets the server (a) busy-gate the call and (b) push a
 *    `call:incoming` to the callee instantly, even if their WebView call engine
 *    isn't connected yet.
 *  - the cancel/accept/reject/end emits keep the server's Redis "busy" lock in
 *    sync so a third user gets "User is busy on another call" only while a call
 *    is actually live.
 *
 * Everything is best-effort: a missing/zero ack must never block the WebRTC call.
 */

const RING_ACK_TIMEOUT_MS = 4000;

// ── Caller dial-time location — ZERO impact on the call path ────────────────
// The ring must NEVER wait on GPS, permissions, or geocoding. So:
//   • `call:ring` goes out IMMEDIATELY, carrying whatever coordinate is already
//     in the warm in-app cache (fed by earlier call-time fixes) — a pure
//     synchronous memory read, no async work on the ring path at all.
//   • In PARALLEL (fire-and-forget, fully detached from the call flow) we grab
//     an EXACT fresh GPS fix and send it via a separate lightweight
//     `call:location` event; the server updates the call-log row whenever it
//     lands. Any failure here is swallowed silently — it can never touch the
//     ring, the ack, or any call state.
//   • No permission prompt is ever raised from the call path (a dialog popping
//     mid-dial would wreck the experience); if permission is missing we simply
//     send nothing.
//   • CONSENT: the OS permission alone is NOT enough. The location is sent only
//     when the user agreed to "Save your location on calls?"
//     (isCallLocationAllowed). Without that, no coordinates or address leave
//     the phone and no GPS fix is taken; device info may still be sent.
const instantCallLocation = () => {
  if (!isCallLocationAllowed()) return null;
  try {
    const cached = getLastKnownLocation();
    if (!cached) return null;
    return { latitude: cached.latitude, longitude: cached.longitude, accuracy: cached.accuracy };
  } catch {
    return null;
  }
};

// Caller's device telemetry sent alongside the exact fix. All best-effort —
// the server pairs this with the deviceId + IP it already knows from the
// authenticated socket (those are never taken from the client).
export const buildCallDeviceInfo = async () => {
  const info = {
    platform: Platform.OS,
    model: Device.modelName || null,
    osVersion: Device.osVersion || String(Platform.Version || '') || null,
    appVersion:
      Constants?.expoConfig?.version
      || Constants?.manifest2?.extra?.expoClient?.version
      || null,
    networkType: null,
    carrier: null,
  };
  try {
    const net = await NetInfo.fetch();
    info.networkType = net?.type || null;
    info.carrier = net?.details?.carrier || null;
  } catch {
    // network info is best-effort
  }
  return info;
};

const sendExactCallLocation = async (callId) => {
  try {
    // Device telemetry goes even when location is unavailable/denied.
    const deviceInfo = await buildCallDeviceInfo().catch(() => null);

    let location = null;
    // No consent → skip the GPS fix and the reverse geocode entirely.
    const perm = isCallLocationAllowed()
      ? await Location.getForegroundPermissionsAsync().catch(() => null)
      : null;
    if (perm?.status === 'granted') {
      // Highest accuracy = a real GPS fix — this is the "exact" coordinate the
      // call log wants. However long it takes, it's off the call path entirely.
      // With the continuous location stream removed, this one-shot capture is
      // the ONLY call-time location source: fresh GPS fix first, and if that
      // fails/times out, the OS's own cached last-known position (instant, no
      // GPS spin-up) so the call still gets a coordinate.
      const fix = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest }).catch(() => null)
        || await Location.getLastKnownPositionAsync({ maxAge: 10 * 60 * 1000 }).catch(() => null);
      const { latitude, longitude, accuracy } = fix?.coords || {};
      if (latitude != null && longitude != null) {
        setLastKnownLocation({ latitude, longitude, accuracy });
        location = { latitude, longitude, accuracy: accuracy != null ? Number(accuracy) : null };
        // Reverse-geocode on the DEVICE (OS geocoder — free, no Google
        // Geocoding API usage) so the server can store a readable address in
        // the call log / tracking ledger. Best-effort.
        try {
          const geo = await Location.reverseGeocodeAsync({ latitude, longitude });
          const g = geo?.[0];
          if (g) {
            location.address = {
              street: [g.name, g.street].filter(Boolean).join(' ').trim() || null,
              city: g.city || g.subregion || null,
              state: g.region || null,
              country: g.country || null,
              zipCode: g.postalCode || null,
              timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch { return null; } })(),
            };
          }
        } catch {
          // address is optional — coordinates alone are still sent
        }
      }
    }

    if (!location && !deviceInfo) return;
    // Never log the coordinates / address themselves.
    if (__DEV__) console.log('[CALL][APP][signal] → emit call:location', { callId, hasLocation: Boolean(location), hasDeviceInfo: Boolean(deviceInfo) });
    emitSocketEvent('call:location', { callId, location, deviceInfo }, (ack) => {
      const a = (ack && typeof ack.data === 'object' && ack.data) || ack || {};
      if (__DEV__) {
        console.log('[CALL][APP][signal] ← call:location ACK', { stamped: a.stamped ?? null, locationStored: a.locationStored ?? null });
        globalThis.__lastCallLocAck = { callId: String(callId || '').slice(-6), sentLocation: Boolean(location), stamped: a.stamped ?? null, locationStored: a.locationStored ?? null, at: Date.now() };
      }
    });
  } catch {
    // best-effort only — never surfaces anywhere near the call
  }
};

// After a successful accept ack (`ok !== false` and a real callId).
const sendAnswererLocation = (res) => {
  try {
    const d = (res && typeof res.data === 'object' && res.data) || res || {};
    const ackCallId = d.callId || res?.callId;
    if (!res || res.ok === false || res.status === false || !ackCallId) return;
    sendExactCallLocation(String(ackCallId));
  } catch (_) { /* best-effort */ }
};

// Emit `call:ring` and resolve with the server ack:
//   { ok, busy, busyUserIds, ringingUserIds }
// If the server doesn't ack within the timeout (older server / offline), resolve
// optimistically as "not busy" so the call still proceeds via WebRTC.
//
// Phase 10 Step 3: a group call also sends `groupId` (24-hex Mongo id), so the
// server can link the call to the group — the callees then get it back on
// call:incoming and their own log rows carry the group. 1:1 calls send none.
const MONGO_ID_RE = /^[a-f0-9]{24}$/i;
export const ringCall = ({ callId, toUserIds, media, isGroup, groupId, groupName }) => new Promise((resolve) => {
  let settled = false;
  const done = (res) => { if (!settled) { settled = true; resolve(res || { ok: true, busy: false }); } };
  const gid = isGroup && groupId && MONGO_ID_RE.test(String(groupId)) ? String(groupId) : null;
  const payload = {
    callId, toUserIds, media, isGroup: !!isGroup, groupName: groupName || null,
    ...(isGroup ? { groupId: gid } : {}),
    // Instant, synchronous cache read — zero added latency on the ring.
    location: instantCallLocation(),
  };
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:ring', payload);
  emitSocketEvent('call:ring', payload, (res) => {
    if (__DEV__) console.log('[CALL][APP][signal] ← call:ring ACK', res);
    done(res);
  });
  setTimeout(() => done({ ok: true, busy: false, timedOut: true }), RING_ACK_TIMEOUT_MS);
  // Detached exact-GPS follow-up — updates the call log via `call:location`.
  sendExactCallLocation(callId);
});

// Who/why a call ended, for the server's CallTraces (same wire fields as web:
// endCode / endTrigger / endSource ('user' | 'app_auto') / endMessage / appState).
// AppState for traces. The server keeps only active|background|inactive|hidden|visible.
const currentAppState = () => {
  try { return AppState.currentState || null; } catch (_) { return null; }
};

const endFields = (cause) => {
  if (!cause) return {};
  const out = {};
  if (cause.code) out.endCode = String(cause.code);
  if (cause.trigger) out.endTrigger = String(cause.trigger);
  if (cause.source) out.endSource = String(cause.source);
  if (cause.message) out.endMessage = String(cause.message).slice(0, 240);
  if (cause.appState) out.appState = String(cause.appState);
  return out;
};

export const cancelCall = ({ callId, toUserIds, cause }) => {
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:cancel', { callId, toUserIds, cause });
  return emitSocketEvent('call:cancel', { callId, toUserIds, ...endFields(cause) });
};

// Emit `call:accept` and resolve with the server ack. The ack matters: the
// server attributes the accept to the real signaling call via the callee's busy
// record — an ack of `{ callId: null }` (or `ok:false`) means the server could
// NOT attribute it (busy record not written yet / socket session still binding
// on a cold boot), so the caller would keep hearing RINGING even though the
// callee answered. Callers use this to retry. A no-ack timeout resolves
// optimistically so an old server can never block the call.
//
// A timeout is NOT a success (server handoff 2026-12-19): on a CallKit cold /
// background answer the socket is not up yet, the emit only sits in the queue,
// and the backend never learned the call was answered — it timed the ring out
// (~42 s) and cut a call both people were talking on. `timedOut` + `sentLive`
// let the caller retry. The queued copy is a priority emit (flushes before
// chat backlog) and is replaced, not duplicated, by the next retry.
const ACCEPT_ACK_TIMEOUT_MS = 4000;
export const acceptCallSignal = ({ callId, callerId }) => new Promise((resolve) => {
  let settled = false;
  let sentLive = false;
  const done = (res) => { if (!settled) { settled = true; resolve(res || { ok: true, timedOut: true, sentLive }); } };
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:accept', { callId, callerId });
  sentLive = emitSocketEvent('call:accept', { callId, callerId }, (res) => {
    if (__DEV__) console.log('[CALL][APP][signal] ← call:accept ACK', res);
    done(res);
    // The answerer's fix (location consent handoff §3): only after a real accept
    // ack, detached — never delays the accept, never prompts (gated inside).
    sendAnswererLocation(res);
  }, { priority: true, dedupeKey: 'call:accept' } /* one incoming call at a time; the id may be learned between retries */) === true;
  setTimeout(() => done({ ok: true, timedOut: true, sentLive }), ACCEPT_ACK_TIMEOUT_MS);
});

// Start / reconnect the app socket for a call action, in ANY AppState (a
// CallKit answer runs in the background, where nothing else brings it up).
export const ensureCallSocket = async () => {
  try {
    const { ensureSocketForCall } = require('../../Redux/Services/Socket/socket');
    await ensureSocketForCall({
      osName: Device.osName || (Platform.OS === 'ios' ? 'iOS' : 'Android'),
      appVersion: Constants?.expoConfig?.version || '1.0.0',
      brand: Device.brand || Device.manufacturer || 'unknown',
    });
  } catch (_) { /* best-effort */ }
};

export const rejectCallSignal = ({ callId, callerId, cause }) => {
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:reject', { callId, callerId, cause });
  return emitSocketEvent('call:reject', { callId, callerId, ...endFields(cause) });
};

// ── Decline with no CallProvider mounted (Android) ──────────────────────────
// A process started by the call push (app killed / removed from Recents) runs
// JS headless: no React tree, so AuthContext never starts the app socket and
// CallProvider (which replays persisted declines) never mounts. call:reject has
// no REST twin, so a queued emit would never leave the device and the caller
// rang the full ~40 s (A063 13:22:24, 2026-12-15). Start the socket for it; the
// queued emit flushes on 'authenticated'.
const ensureAppSocket = async () => {
  try {
    if (getSocket()) return;
    // Lazy: initSocket is only needed on this headless path.
    const { initSocket } = require('../../Redux/Services/Socket/socket');
    if (__DEV__) console.log('[CALL][APP][signal] no app socket (headless) → starting it to deliver the decline');
    await initSocket({
      osName: Device.osName || (Platform.OS === 'ios' ? 'iOS' : 'Android'),
      appVersion: Constants?.expoConfig?.version || '1.0.0',
      brand: Device.brand || Device.manufacturer || 'unknown',
    });
  } catch (_) { /* best-effort: nothing else can carry the reject */ }
};

export const rejectCallDetached = async ({ callId, callerId }) => {
  if (!callId) return;
  // Decline on the ring notification with no CallProvider (headless).
  rejectCallSignal({
    callId, callerId,
    cause: { code: 'user_decline', trigger: 'notification', source: 'user', appState: currentAppState() },
  });
  await ensureAppSocket();
};

// Send the declines CallActionReceiver persisted while no JS listener was
// observing. Cleared BEFORE sending so CallProvider's own replay (on auth) and
// this one never both send the same entry.
export const flushPersistedDeclines = async () => {
  if (Platform.OS !== 'android') return [];
  let pending = [];
  try {
    const ui = require('../../../modules/expo-call-ui');
    pending = ui.getPendingDeclines() || [];
    if (pending.length) ui.clearPendingDeclines();
  } catch (_) { return []; }
  if (!pending.length) return [];
  const { selectDeclinesToSend } = require('../callPushGuards');
  const { send } = selectDeclinesToSend(pending, { now: Date.now() });
  send.forEach(({ callId, callerId }) => {
    if (__DEV__) console.log('[CALL][APP] sending persisted native DECLINE', { callId });
    rejectCallSignal({
      callId, callerId,
      cause: { code: 'user_decline', trigger: 'notification_replay', source: 'user', appState: currentAppState() },
    });
  });
  if (send.length) await ensureAppSocket();
  return send.map((d) => String(d.callId));
};

// ── Conference (multi-party) signaling ──────────────────────────────────────
// Same callId as the live call; the backend converts the 1:1 into a conference
// on the first invite and becomes the authoritative roster source.
const CONF_ACK_TIMEOUT_MS = 4000;
const emitWithAck = (event, payload, timeoutMs = CONF_ACK_TIMEOUT_MS) => new Promise((resolve) => {
  let settled = false;
  const done = (res) => { if (!settled) { settled = true; resolve(res || { ok: true, timedOut: true }); } };
  if (__DEV__) console.log(`[CALL][APP][signal] → emit ${event}`, payload);
  emitSocketEvent(event, payload, (res) => {
    if (__DEV__) console.log(`[CALL][APP][signal] ← ${event} ACK`, res);
    done(res);
  });
  setTimeout(() => done({ ok: true, timedOut: true }), timeoutMs);
});

export const conferenceInvite = ({ callId, invitedUserIds, operationId }) =>
  emitWithAck('call:conference:invite', { callId, invitedUserIds, operationId });

export const conferenceCancelInvite = ({ callId, userId }) =>
  emitWithAck('call:conference:cancel', { callId, userId });

export const conferenceAccept = ({ callId, operationId }) => {
  const p = emitWithAck('call:conference:accept', { callId, operationId });
  // Joining a group call = answering: same detached call:location after the ack.
  p.then((res) => { if (res && !res.timedOut) sendAnswererLocation({ callId, ...res }); }).catch(() => {});
  return p;
};

export const conferenceReject = ({ callId }) =>
  emitWithAck('call:conference:reject', { callId });

export const conferenceLeave = ({ callId }) =>
  emitWithAck('call:conference:leave', { callId });

export const conferenceMedia = ({ callId, audioEnabled, videoEnabled }) =>
  emitWithAck('call:conference:media', { callId, audioEnabled, videoEnabled });

// HOST-ONLY: end the conference for everyone (backend rejects non-host).
export const conferenceEnd = ({ callId }) =>
  emitWithAck('call:conference:end', { callId });

// HOST-ONLY: remove (kick) a participant (backend rejects non-host).
export const conferenceRemove = ({ callId, targetUserId }) =>
  emitWithAck('call:conference:remove', { callId, targetUserId });

export const conferenceState = ({ callId }) =>
  emitWithAck('call:conference:state', { callId });

export const endCallSignal = ({ callId, otherUserIds, cause }) => {
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:end', { callId, otherUserIds, cause });
  return emitSocketEvent('call:end', { callId, otherUserIds, ...endFields(cause) });
};

// Device ring-ack (F-2, additive). Tell the server this device's ring UI is up
// so the CALLER can switch "Calling…" → "Ringing…". Socket when we have one;
// a push-woken device without a live socket uses the REST fallback.
export const emitRinging = (callId) => {
  if (!callId) return;
  emitSocketEvent('call:ringing', { callId: String(callId), appState: currentAppState() });
};
export const postRingingAck = async (callId) => {
  if (!callId) return;
  try {
    // Lazy: this runs inside the headless FCM handler — keep its import graph small.
    const { apiCall } = require('../../Config/Https');
    await apiCall('post', 'user/call/ringing', { callId: String(callId), appState: currentAppState() }, { silent: true });
  } catch (_) { /* best-effort: the caller just stays on "Calling…" */ }
};

// Recovery pull (XR-2 / APP-5). A push-woken / cold-started / just-reconnected
// device may have MISSED the live `call:incoming` (e.g. its CallStyle notif timed
// out, or the socket was down when the caller rang). On (re)connect while IDLE we
// ask the server for any invite that is STILL ringing for us and re-render it.
// Resolves with the server ack `{ ok, calls: [...] }` (or an empty list on a
// no/late ack) so a missing handler never blocks anything.
const PENDING_PULL_ACK_TIMEOUT_MS = 4000;
export const pullPendingCalls = () => new Promise((resolve) => {
  let settled = false;
  const done = (res) => { if (!settled) { settled = true; resolve(res || { ok: true, calls: [] }); } };
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:pending:pull');
  emitSocketEvent('call:pending:pull', {}, (res) => {
    if (__DEV__) console.log('[CALL][APP][signal] ← call:pending:pull ACK', res);
    done(res);
  });
  setTimeout(() => done({ ok: true, calls: [], timedOut: true }), PENDING_PULL_ACK_TIMEOUT_MS);
});

// Reliability contract §3/§4: ask the server for the AUTHORITATIVE state of the
// call we believe is in progress. Called on every socket (re)connect and every
// foreground while a call is live. A `{ status: 'ended' }` answer means the
// terminal event was lost (socket down / backgrounded at that instant) — the
// provider runs finalizeEnd so a stuck "Calling…"/ghost ring self-heals.
// A no-ack timeout / not-authenticated ack is NOT server truth: callers must
// only act on `ok !== false && !timedOut`.
const SYNC_ACK_TIMEOUT_MS = 4000;
export const syncCallState = ({ callId }) => new Promise((resolve) => {
  let settled = false;
  const done = (res) => { if (!settled) { settled = true; resolve(res || { ok: false, timedOut: true }); } };
  if (__DEV__) console.log('[CALL][APP][signal] → emit call:sync', { callId });
  emitSocketEvent('call:sync', { callId }, (res) => {
    if (__DEV__) console.log('[CALL][APP][signal] ← call:sync ACK', res);
    done(res);
  }, { queueIfOffline: false });
  setTimeout(() => done({ ok: false, timedOut: true }), SYNC_ACK_TIMEOUT_MS);
});

/**
 * Attach the server→client call event listeners to the CURRENT socket instance.
 * Returns an unsubscribe. Re-call this whenever the socket (re)connects so a new
 * underlying instance keeps the listeners.
 */
// Dev log only: call:prewarm / call:incoming carry the media-server JWT. Never
// print tokens or signed URLs, even in dev (they land in logcat / Metro).
const SECRET_KEY_RE = /token|secret|signature|password|authorization/i;
const redactForLog = (payload) => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const out = {};
  Object.keys(payload).forEach((k) => {
    const v = payload[k];
    out[k] = SECRET_KEY_RE.test(k) && v ? '[redacted]' : v;
  });
  return out;
};

export const registerCallSignalListeners = (handlers = {}) => {
  const socket = getSocket();
  if (!socket) return () => {};
  // Wrap each handler so every inbound server→client call event is logged with
  // its payload before the provider acts on it.
  const wrap = (evt, fn) => (payload) => {
    if (__DEV__) console.log(`[CALL][APP][signal] ← ${evt}`, redactForLog(payload));
    if (fn) fn(payload);
  };
  const map = {
    'call:incoming': wrap('call:incoming', handlers.onIncoming),
    'call:cancelled': wrap('call:cancelled', handlers.onCancelled),
    'call:accepted': wrap('call:accepted', handlers.onAccepted),
    'call:rejected': wrap('call:rejected', handlers.onRejected),
    'call:ended': wrap('call:ended', handlers.onEnded),
    // Caller-only: the server refused to ring an unreachable callee (logged out /
    // deactivated / deleted / blocked / no active session). Carries a human
    // `message` for the call screen.
    'call:unavailable': wrap('call:unavailable', handlers.onUnavailable),
    // Server-authoritative end-of-ring (XR-1). The backend's ring timer fired
    // before either side hung up — the caller should stop ringing with "No
    // answer", an un-accepted callee should mark it missed. Covers clock skew
    // where the local ring timer would otherwise disagree with the server.
    'call:timeout': wrap('call:timeout', handlers.onTimeout),
    // Multi-device dismissal (XR-1). Another device on THIS account handled the
    // call (answered / declined elsewhere), or the caller cancelled — this device
    // must stop ringing and dismiss its ring UI. Payload carries a `reason`
    // (e.g. 'answered_elsewhere' | 'declined_elsewhere' | 'cancelled').
    'call:cancelled-elsewhere': wrap('call:cancelled-elsewhere', handlers.onCancelledElsewhere),
    // ── Conference (server-authoritative roster) ─────────────────────────────
    // The 1:1 just became a conference — both original parties flip UI mode.
    'call:conference:converted': wrap('call:conference:converted', handlers.onConferenceConverted),
    // Full authoritative participant list — clients render EXACTLY this.
    'call:conference:roster': wrap('call:conference:roster', handlers.onConferenceRoster),
    'call:conference:participant:joined': wrap('call:conference:participant:joined', handlers.onConferenceParticipantJoined),
    'call:conference:participant:left': wrap('call:conference:participant:left', handlers.onConferenceParticipantLeft),
    'call:conference:participant:updated': wrap('call:conference:participant:updated', handlers.onConferenceParticipantUpdated),
    'call:conference:host:changed': wrap('call:conference:host:changed', handlers.onConferenceHostChanged),
    'call:conference:ended': wrap('call:conference:ended', handlers.onConferenceEnded),
    // Sent ONLY to a kicked participant — their device tears the call down.
    'call:conference:removed': wrap('call:conference:removed', handlers.onConferenceRemoved),
    // Backend mints a FRESH media join token for each callee at ring time
    // (payload: callId, callBaseUrl, token, iceServers). Applied to the engine
    // in place so the accept never joinRooms on a stale (expired) JWT.
    'call:prewarm': wrap('call:prewarm', handlers.onPrewarm),
    // Caller side of the ring-ack: a callee device is really ringing.
    'call:ringing': wrap('call:ringing', handlers.onRinging),
  };
  if (__DEV__) console.log('[CALL][APP][signal] registered call:* listeners on socket', socket.id || '(no id yet)');
  Object.keys(map).forEach((evt) => socket.on(evt, map[evt]));
  return () => {
    Object.keys(map).forEach((evt) => socket.off(evt, map[evt]));
  };
};
