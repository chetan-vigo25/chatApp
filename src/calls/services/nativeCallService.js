import { Platform, NativeModules } from 'react-native';
// Strong RFC4122-v4 UUID via the `uuid` package (backed by the
// react-native-get-random-values polyfill imported at the app root). CallKit
// rejects a malformed uuid, so the previous time-seeded hand-rolled generator
// (weak, collision-prone) is replaced with this. expo-crypto is not installed;
// `uuid` + the crypto polyfill is the strongest option available in the build.
import { v4 as uuidGen } from 'uuid';
import { markCallEvent } from '../diagnostics/callDiagnostics';
import { kv } from '../../services/kvStorage';
import { firstPhone } from '../../utils/phoneText';

/**
 * Native phone-call UI bridge (CallKit on iOS / ConnectionService on Android)
 * via `react-native-callkeep`. This gives a real OS incoming-call screen that
 * rings/answers even when the app is killed, plus correct audio-session routing.
 *
 * IMPORTANT — this module is GATED. `react-native-callkeep` is a native module
 * that requires a fresh dev/EAS build and is OPTIONAL: until it is installed and
 * the app rebuilt, every method here is a safe no-op (`isAvailable()` → false),
 * so the JS bundle keeps working unchanged. See docs/CALLKIT_SETUP.md for the
 * exact install + config steps that switch it on.
 *
 * We lazy-require the package inside try/catch so a missing native module can
 * never crash the bundle or Metro.
 */

let RNCallKeep = null;
try {
  // eslint-disable-next-line global-require, import/no-extraneous-dependencies
  RNCallKeep = require('react-native-callkeep').default || require('react-native-callkeep');
} catch (_) {
  RNCallKeep = null;
}

let setupDone = false;
// Map our string callId <-> the RFC4122 UUID CallKeep requires.
const idToUuid = {};
const uuidToId = {};
// callIds already registered with CallKit as connected outgoing calls — guards
// against a repeated `stream` event (ICE restart / renegotiation) re-filing
// startCall on a UUID CallKit already knows (which would error).
const outgoingReported = new Set();

// Strong RFC4122-v4 UUID for CallKit bookkeeping. Falls back to a cheap
// hand-rolled generator only if the uuid package/crypto polyfill somehow throws,
// so this never crashes the call flow.
const uuidv4 = () => {
  try { return uuidGen(); } catch (_) {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Date.now() + Math.floor(Math.random() * 1e6)) % 16;
      const v = c === 'x' ? r : (r % 4) + 8;
      return v.toString(16);
    });
  }
};

// MASTER SWITCH for the in-app CallKit integration (incoming CallKit screen +
// answer/end/mute listeners + active-call reporting). ON: required for the iOS
// killed/locked full-screen native call screen — a VoIP (PushKit) push has the
// AppDelegate report the call to CallKit natively, and this JS side then handles
// the user's Answer/End on that screen and connects the WebRTC call.
//
// Requires a PHYSICAL iPhone + a dev/EAS build (never Expo Go / simulator) AND the
// backend actually sending the APNs VoIP push — without that push the CallKit
// screen never appears (the AppDelegate path stays inert).
// ENABLED — 2026-07-06, the user's DELIBERATE, INFORMED choice: they want the
// native iOS full-screen + banner ring (over the lock screen / when the app is
// killed) back, and ACCEPT that answering breaks call audio until the native-WebRTC
// migration lands. KNOWN TRADEOFF (not a bug to "fix" by flipping this): CallKit +
// the WKWebView WebRTC engine fight over the process-global AVAudioSession, so
// answering a CallKit call cuts ALL audio (in + out, voice + video) — expo-av's
// reassertCallAudio canNOT restart WebKit's internal audio unit. The permanent fix
// is CALL_NATIVE_WEBRTC_MIGRATION_PLAN.md (react-native-webrtc owns RTCAudioSession
// and CAN share CallKit's session). Requires the backend to send the iOS VoIP push
// (see CALL_PUSH_BACKEND_SPEC.md). Do NOT "fix the silent audio" by disabling this
// without asking the user — they knowingly picked the native ring over audio.
const IOS_CALLKIT_ENABLED = true;

// CallKit is scoped to the INCOMING ring only. We deliberately do NOT report
// OUTGOING calls to CallKit AT DIAL TIME: RNCallKeep.startCall files a
// CXStartCallAction that iOS expects the app to fulfil by reporting the outgoing
// call's startedConnecting/connectedAt lifecycle. This app runs calls on WebRTC,
// not CallKit's lifecycle, so during the RINGING window that action sat unfulfilled
// — iOS timed it out and fired `endCall`, tearing down the live WebRTC call "after
// ~2 rings" (the regression that had CallKit disabled). So `startOutgoingCall`
// (dial time) stays a no-op.
const REPORT_OUTGOING_TO_CALLKIT = false;

// …but once the caller's call is genuinely CONNECTED (remote media arrived) we DO
// register it with CallKit — see reportOutgoingConnected(). Reporting at
// connect-time (not dial-time) is regression-proof: the ringing window has NO
// CallKit call at all, so there is no CXStartCallAction for iOS to time out and
// kill. We create the call and immediately report it connected in the same tick,
// so it goes straight to the active/ongoing state — giving the caller the same
// green status-bar notch / Dynamic Island ongoing-call indicator as the callee,
// plus lets the caller hang up from the notch/lock screen. iOS only.
const REPORT_OUTGOING_CONNECTED_TO_CALLKIT = true;

// iOS-ONLY even when enabled. Android keeps its own incoming UI (expo-call-ui
// CallStyle) + the active-call foreground service, so we must NOT let
// react-native-callkeep's Android ConnectionService UI activate and double up.
// The lazy `require('react-native-callkeep')` above can SUCCEED (the JS package
// is in node_modules) even when the underlying native pod was never compiled
// into the build — the checked-in ios/ project is stale (APP-1). In that state
// RNCallKeep's methods throw / no-op, but isAvailable() would still return true,
// so CallProvider skips its in-app foreground ring UI and the iOS call shows
// NOTHING. Gate on the actual native module being registered (NativeModules
// .RNCallKeep) so isAvailable() is only true when CallKit can really work — the
// in-app foreground incoming UI is used otherwise.
export const isAvailable = () => IOS_CALLKIT_ENABLED
  && Platform.OS === 'ios'
  && !!RNCallKeep
  && !!NativeModules.RNCallKeep;

export const uuidForCall = (callId) => {
  const key = String(callId || '');
  if (!key) return uuidv4();
  if (!idToUuid[key]) {
    const u = uuidv4();
    idToUuid[key] = u;
    uuidToId[u] = key;
  }
  return idToUuid[key];
};

// Bind our callId to the EXACT CallKit UUID an incoming VoIP push already reported
// with (the AppDelegate calls reportNewIncomingCall using the backend-supplied
// `uuid`). Without this the JS uuid map would mint a DIFFERENT uuid for the same
// call, so endCall(callId) couldn't dismiss the CallKit screen the native side
// put up — it would linger after the call ended. Idempotent; no-op on empty args.
const displayedIncoming = new Map(); // uuid → ts (see displayIncomingCall)
const INCOMING_DEDUPE_MS = 45000;
export const registerCallUuid = (callId, uuid) => {
  const key = String(callId || '');
  const u = String(uuid || '');
  if (!key || !u) return;
  // Re-binding to a DIFFERENT uuid means CallKit may hold TWO calls for this one
  // logical call: the JS-minted one (socket path rang first, old backend / race)
  // plus the native-reported one (VoIP push). End the stale one NOW — a leftover
  // duplicate otherwise (a) fires `endCall` on answer, which the end listener
  // used to map to this callId and hang up the LIVE call, and (b) lingers as a
  // ghost "running" call that holds the audio session and mutes the next call.
  const old = idToUuid[key];
  if (old && old !== u) {
    try { if (isAvailable()) RNCallKeep.endCall(old); } catch (_) { /* no-op */ }
    markSelfEnded(old);
    delete uuidToId[old];
  }
  if (old && old !== u) displayedIncoming.delete(old);
  idToUuid[key] = u;
  uuidToId[u] = key;
  clearSelfEnded(u);
  // NOT clearing liveAnswered here: on a killed iPhone the replayed CallKit
  // answer lands BEFORE the push's uuid is registered.
};

const callIdForUuid = (uuid) => uuidToId[String(uuid || '')] || null;

/** The CallKit uuid already bound to this callId, or null (never mints one). */
export const knownUuidFor = (callId) => idToUuid[String(callId || '')] || null;

/**
 * iOS: every call CallKit currently knows about (ALL apps + cellular), as
 * { callUUID, outgoing, onHold, hasConnected, hasEnded }. Always resolves.
 */
export const getSystemCalls = () => {
  if (Platform.OS !== 'ios' || !isAvailable()) return Promise.resolve([]);
  try {
    return Promise.resolve(RNCallKeep.getCalls())
      .then((c) => (Array.isArray(c) ? c : []))
      .catch(() => []);
  } catch (_) {
    return Promise.resolve([]);
  }
};

const forget = (callId) => {
  const key = String(callId || '');
  const u = idToUuid[key];
  if (u) {
    delete uuidToId[u];
    displayedIncoming.delete(u);
    answeredUuids.delete(String(u).toLowerCase());
    clearLiveAnswered(u);
    const pend = pendingStart.get(String(u).toLowerCase());
    if (pend) { if (pend.timer) clearTimeout(pend.timer); pendingStart.delete(String(u).toLowerCase()); }
  }
  delete idToUuid[key];
  outgoingReported.delete(key);
};

// ── uuids WE ended, and when ───────────────────────────────────────────────
// Every endCall / endAllCalls / dismissIncoming we file comes back as an
// `endCall` EVENT from CallKit — asynchronously, typically 1-2s later, and by
// then the mapping it referred to is already forgotten. The provider then reads
// that echo as "the user ended a call": with a fresh ring up (call-backs and
// conference re-invites arrive within seconds, and a conference reuses ONE id
// forever) it rejected the call the user was in the middle of answering.
// Remember what we ended ourselves so the echo can be dropped at the source —
// the only place that can tell "I filed this" from "the user pressed End".
// uuids we have already filed a CXAnswerCallAction for — see answerIncomingCall.
const answeredUuids = new Map(); // uuid(lower) → ts
const ANSWERED_TTL_MS = 30000;

// uuids THIS device answered and that are still live (B4, server call audit).
// A `call_cancel` push carries the cancel for EVERY device of the callee —
// including "answered elsewhere" sent to the device that itself answered —
// and dismissIncoming() ends a CallKit call by uuid whatever its state, so a
// late or misrouted cancel push used to hang up the call the user was in.
// Cleared when the call ends here (forget) or the uuid rings again.
const liveAnswered = new Map(); // uuid(lower) → ts
const LIVE_ANSWERED_TTL_MS = 3 * 60 * 60 * 1000;
const markLiveAnswered = (uuid) => {
  const k = String(uuid || '').toLowerCase();
  if (!k) return;
  const now = Date.now();
  liveAnswered.set(k, now);
  for (const [x, ts] of liveAnswered) if (now - ts > LIVE_ANSWERED_TTL_MS) liveAnswered.delete(x);
};
const clearLiveAnswered = (uuid) => { liveAnswered.delete(String(uuid || '').toLowerCase()); };
/** True when the CallKit call for this callId/uuid was answered on THIS device and is not over. */
export const wasAnsweredHere = (callId, uuid) => {
  const cands = [uuid, idToUuid[String(callId || '')]].filter(Boolean);
  const now = Date.now();
  return cands.some((u) => {
    const ts = liveAnswered.get(String(u).toLowerCase());
    return !!ts && now - ts <= LIVE_ANSWERED_TTL_MS;
  });
};

const selfEnded = new Map(); // uuid → ts
const SELF_ENDED_TTL_MS = 15000;
const markSelfEnded = (uuid) => {
  const u = String(uuid || '');
  if (!u) return;
  const now = Date.now();
  selfEnded.set(u, now);
  // Opportunistic prune — this map only ever holds a handful of entries.
  for (const [k, ts] of selfEnded) { if (now - ts > SELF_ENDED_TTL_MS) selfEnded.delete(k); }
};
// A uuid that is RINGING again is, by definition, not one we already ended.
// Backend-supplied uuids can repeat (a conference reuses one id for its whole
// life), so without this a leave followed by a re-invite within the TTL would
// have us swallow the user's own genuine Decline on the new ring.
const clearSelfEnded = (uuid) => { selfEnded.delete(String(uuid || '')); };
const wasSelfEnded = (uuid) => {
  const u = String(uuid || '');
  const ts = selfEnded.get(u);
  if (!ts) return false;
  if (Date.now() - ts > SELF_ENDED_TTL_MS) { selfEnded.delete(u); return false; }
  return true;
};

export const setup = async () => {
  if (!isAvailable() || setupDone) return isAvailable();
  try {
    await RNCallKeep.setup({
      ios: {
        appName: 'TalksTry',
        supportsVideo: true,
        // Calls are reported with a PHONE-NUMBER handle when the peer shares
        // their number (iOS then matches the saved contact in Recents — name,
        // photo, contact card) and a GENERIC one otherwise (groups, hidden
        // numbers). Without both here the provider only accepted phone
        // numbers, and a generic Recents entry could not be called back.
        handleType: ['generic', 'number'],
        includesCallsInRecents: true,
        maximumCallGroups: '1',
        // ONE call at a time: with >1, a second incoming ring offers iOS's
        // "Hold & Accept" — a hold/second-line flow the WebView engine cannot
        // service (the backend busy-gates a second call anyway). 1 makes iOS
        // offer only End & Accept / Decline, matching what the app supports.
        maximumCallsPerCallGroup: '1',
      },
      android: {
        alertTitle: 'Permissions required',
        alertDescription: 'TalksTry needs access to display incoming calls',
        cancelButton: 'Cancel',
        okButton: 'OK',
        foregroundService: {
          channelId: 'calls',
          channelName: 'Calls',
          notificationTitle: 'TalksTry is running call services',
        },
        // Self-managed connection service (we draw our own in-call UI overlay).
        selfManaged: true,
      },
    });
    RNCallKeep.setAvailable(true);
    setupDone = true;
  } catch (_) {
    setupDone = false;
  }
  return isAvailable();
};

// uuids this JS side has ALREADY reported as incoming (cleared on end/forget).
// iOS logs showed `reportNewIncomingCall` twice within <1s for one logical
// call: once from the socket ring, once from the engine/VoIP path under a
// second id. A repeat report for the same uuid only errors inside CallKit; a
// report under a NEW uuid while another incoming is live puts up a second
// CallKit call (the "two banners / ghost call" failure). Single-call app →
// one live incoming CallKit call at a time.
export const displayIncomingCall = (callId, handle, name, hasVideo = false, handleType = 'generic') => {
  if (!isAvailable()) return;
  try {
    const u = uuidForCall(callId);
    const now = Date.now();
    for (const [k, ts] of displayedIncoming) if (now - ts > INCOMING_DEDUPE_MS) displayedIncoming.delete(k);
    if (displayedIncoming.has(u)) return; // same call, already ringing natively
    if (displayedIncoming.size > 0) return; // another incoming is live — never stack a 2nd CallKit call
    clearSelfEnded(u);
    clearLiveAnswered(u);
    displayedIncoming.set(u, now);
    RNCallKeep.displayIncomingCall(u, String(handle || name || 'call'), name || 'Incoming call', handleType || 'generic', !!hasVideo);
  } catch (_) { /* no-op */ }
};

export const startOutgoingCall = (callId, handle, name, hasVideo = false) => {
  // Intentionally NOT reported to CallKit at DIAL time — see
  // REPORT_OUTGOING_TO_CALLKIT above (unfulfilled CXStartCallAction during the ring
  // → CallKit ends the WebRTC call mid-connect). The connected call is registered
  // later via reportOutgoingConnected().
  if (!isAvailable() || !REPORT_OUTGOING_TO_CALLKIT) return;
  try {
    RNCallKeep.startCall(uuidForCall(callId), String(handle || name || 'call'), name || 'Call', 'generic', !!hasVideo);
  } catch (_) { /* no-op */ }
};

// ── startCall → connectedAt handshake (iOS) ────────────────────────────────
// `RNCallKeep.startCall` files a CXStartCallAction through CXCallController
// .request — ASYNCHRONOUS. `reportOutgoingCall(with:connectedAt:)` on a uuid
// whose start action has NOT been performed yet is silently DISCARDED by
// CallKit, so reporting connected in the same tick registered the call but lost
// the connectedAt that drives the timer: the caller's Dynamic Island / green
// pill sat frozen at 0:00 for the whole call. Wait for the first moment CallKit
// admits it knows the uuid — `didReceiveStartCallAction` — then report. The
// timeout is the backstop for the (rare) case that event never arrives.
const pendingStart = new Map(); // uuid(lower) → { uuid, timer }
const START_ACTION_TIMEOUT_MS = 2000;
let startActionWired = false;

const reportConnectedNow = (uuidLower) => {
  const entry = pendingStart.get(uuidLower);
  if (!entry) return; // already reported — the event and the timeout both fired
  pendingStart.delete(uuidLower);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    if (typeof RNCallKeep.reportConnectingOutgoingCallWithUUID === 'function') {
      RNCallKeep.reportConnectingOutgoingCallWithUUID(entry.uuid);
    }
    if (typeof RNCallKeep.reportConnectedOutgoingCallWithUUID === 'function') {
      RNCallKeep.reportConnectedOutgoingCallWithUUID(entry.uuid);
    }
  } catch (_) { /* no-op */ }
};

// Installed ONCE and never removed — deliberately NOT part of registerEvents,
// whose unsubscribe removes listeners by event name and would take this with it
// on every provider unmount, mid-call.
const wireStartAction = () => {
  if (startActionWired || !isAvailable() || Platform.OS !== 'ios') return;
  startActionWired = true;
  try {
    RNCallKeep.addEventListener('didReceiveStartCallAction', ({ callUUID } = {}) => {
      reportConnectedNow(String(callUUID || '').toLowerCase());
    });
  } catch (_) { startActionWired = false; }
};

/**
 * Register an OUTGOING call with CallKit ONCE IT HAS CONNECTED (remote media
 * arrived). Gives the caller the native ongoing-call presence — green status-bar
 * notch / Dynamic Island indicator, background keep-alive, and hang-up from the
 * lock screen — WITHOUT the dial-time CXStartCallAction-timeout drop, because the
 * whole ringing window had no CallKit call. The call is created and then reported
 * connected once CallKit has actually performed the start action, so it neither
 * sits in an unfulfilled "connecting" state nor loses its connectedAt. iOS only; idempotent per callId (startCall on an existing
 * uuid is a no-op on the native side); safe no-op when CallKit is unavailable.
 */
export const reportOutgoingConnected = (callId, handle, name, hasVideo = false, handleType = 'generic') => {
  if (!isAvailable() || !REPORT_OUTGOING_CONNECTED_TO_CALLKIT || Platform.OS !== 'ios') return;
  const key = String(callId || '');
  if (!key || outgoingReported.has(key)) return; // once per call — repeated stream events no-op
  outgoingReported.add(key);
  const uuid = uuidForCall(callId);
  try {
    wireStartAction();
    const key2 = String(uuid).toLowerCase();
    pendingStart.set(key2, {
      uuid,
      timer: setTimeout(() => reportConnectedNow(key2), START_ACTION_TIMEOUT_MS),
    });
    RNCallKeep.startCall(uuid, String(handle || name || 'call'), name || 'Call', handleType || 'generic', !!hasVideo);
    // NO setCurrentCallActive here: it is `if (isIOS) return;` inside the
    // package — a pure no-op on iOS. An outgoing CallKit call goes active on
    // connectedAt being reported, which is exactly what the handshake above does.
  } catch (_) { /* no-op */ }
};

export const setCurrentCallActive = (callId) => {
  if (!isAvailable()) return;
  try { RNCallKeep.setCurrentCallActive(uuidForCall(callId)); } catch (_) { /* no-op */ }
};

export const setMuted = (callId, muted) => {
  if (!isAvailable()) return;
  try { RNCallKeep.setMutedCall(uuidForCall(callId), !!muted); } catch (_) { /* no-op */ }
};

/**
 * Answer the RINGING CallKit call for `callId` from the APP side (user accepted
 * via an in-app UI or a replayed notification action, not the CallKit screen).
 * Files the CXAnswerCallAction: the CallKit ring/banner dismisses, iOS switches
 * it to an ongoing call, and — critically — ACTIVATES THE AUDIO SESSION
 * (didActivateAudioSession), without which call audio stays dead. Without this,
 * an in-app accept left the CallKit banner RINGING on top of a "connected"
 * call. The resulting 'answerCall' echo event is ignored by the provider's
 * onAnswer (the call is already accepted by then). Prefers the exact uuid the
 * VoIP push registered; falls back to the mapped uuid.
 */
export const answerIncomingCall = (callId) => {
  if (!isAvailable()) return;
  const u = idToUuid[String(callId || '')] || uuidForCall(callId);
  // ONE CXAnswerCallAction per ring. The accept path can reach here twice for a
  // single tap (in-app accept + the replayed/CallKit-originated accept), and
  // performAnswerCallAction auto-fulfils, so the second action lands on a call
  // CallKit has already answered — it errors natively AND echoes a second
  // `answerCall` event, driving a duplicate accept() run through the provider.
  const key = String(u).toLowerCase();
  const now = Date.now();
  for (const [k, ts] of answeredUuids) if (now - ts > ANSWERED_TTL_MS) answeredUuids.delete(k);
  if (answeredUuids.has(key)) return;
  answeredUuids.set(key, now);
  markLiveAnswered(u);
  try { RNCallKeep.answerIncomingCall(u); } catch (_) { /* no-op */ }
};

/**
 * End/dismiss the CallKit call for `callId`.
 *
 * `endedReason` (CXCallEndedReason: 1 failed · 2 remoteEnded · 3 unanswered ·
 * 4 answeredElsewhere · 5 declinedElsewhere), when > 0, reports a REMOTE/system
 * end via reportEndCallWithUUID — iOS then shows the right outcome (e.g. a
 * missed ring dismisses as "unanswered" instead of looking user-ended) and no
 * CXEndCallAction is filed. 0/omitted = local user action → plain endCall.
 */
export const endCall = (callId, endedReason = 0) => {
  if (!isAvailable()) return;
  // Only end a uuid CallKit actually knows. finalizeEnd files an end for BOTH
  // the signalId and the WebRTC callId; the one never registered with CallKit
  // used to get a freshly MINTED uuid here → CXEndCallAction on an unknown
  // call → "Error requesting transaction … Code=4" on every hang-up. The
  // endAllCalls() sweep that follows still covers any ghost.
  const known = idToUuid[String(callId || '')];
  if (!known) { forget(callId); return; }
  try {
    const u = known;
    displayedIncoming.delete(u);
    if (endedReason > 0 && typeof RNCallKeep.reportEndCallWithUUID === 'function') {
      RNCallKeep.reportEndCallWithUUID(u, endedReason);
    } else {
      RNCallKeep.endCall(u);
    }
    markSelfEnded(u);
  } catch (_) { /* no-op */ }
  forget(callId);
};

/**
 * Nuke EVERY CallKit call this app has reported. The app supports one logical
 * call at a time, so this is a safe terminal cleanup: finalizeEnd calls it after
 * the per-id endCall()s to dismiss any GHOST CallKit call left by a uuid split
 * (socket-minted vs VoIP-push uuid for the same call). A ghost that survives
 * keeps iOS showing an ongoing call AND holds the audio session hostage — the
 * "old call still running / next call has no audio" failure.
 */
export const endAllCalls = () => {
  if (!isAvailable()) return;
  try { RNCallKeep.endAllCalls(); } catch (_) { /* no-op */ }
  displayedIncoming.clear();
  for (const key of Object.keys(idToUuid)) markSelfEnded(idToUuid[key]);
  for (const key of Object.keys(idToUuid)) forget(key);
};

/**
 * Dismiss a CallKit ring for a call that is ALREADY OVER (stale VoIP push: the
 * AppDelegate must report every VoIP push to CallKit, so a late push for an
 * ended call still rings full-screen). `reportEndCallWithUUID` with reason 2
 * (CXCallEndedReason.remoteEnded) auto-dismisses the ring the way a caller
 * hang-up does — instead of letting it ring to CallKit's own timeout. Prefers
 * the exact backend uuid from the push payload; falls back to the mapped uuid.
 */
export const dismissIncoming = (callId, uuid, reason = 2) => {
  if (!isAvailable()) return;
  const u = String(uuid || '') || idToUuid[String(callId || '')] || null;
  if (u) {
    try {
      if (typeof RNCallKeep.reportEndCallWithUUID === 'function') {
        RNCallKeep.reportEndCallWithUUID(u, reason);
      } else {
        RNCallKeep.endCall(u);
      }
    } catch (_) { /* no-op */ }
    markSelfEnded(u);
    delete uuidToId[u];
  }
  if (callId) forget(callId);
};

/**
 * Full teardown for logout: end every CallKit call AND drop all bookkeeping
 * (uuid maps + the outgoing-reported guard). Without this a mapping leaked
 * across a logout→login within the same JS runtime could dismiss or dedupe
 * against the WRONG call for the next account.
 */
export const resetAll = () => {
  endAllCalls();
  outgoingReported.clear();
};

/**
 * Register the OS-action listeners. `handlers` may include:
 *   onAnswer(callId), onEnd(callId), onToggleMute(callId, muted),
 *   onAudioSessionActivated(), onAudioSessionDeactivated()
 * Returns an unsubscribe function. Safe no-op when the native module is absent.
 */
// ── iOS Recents: who a CallKit entry calls back ─────────────────────────────
// Every call CallKit knows lands in the Phone app's Recents. Tapping one hands
// the app the entry's HANDLE (via continueUserActivity → RNCallKeep →
// didReceiveStartCallAction). The handle is what we reported, so we keep a
// small local map handle → call target and dial that.
//
// Handle choice: the peer's phone number when they share it (iOS matches the
// saved contact: name, photo and the full contact card behind the (i)); a
// generic label otherwise — the group name, or the @handle / name of a peer
// who hides their number (their number must never reach CallKit).
const RECENTS_KEY = 'callkit_recents_v1';
const RECENTS_MAX = 300;
const digitsOf = (v) => String(v || '').replace(/[^\d]/g, '');
const looksLikeNumber = (v) => /^\+?[\d\s()-]{7,}$/.test(String(v || '').trim());
const recentKey = (handle) => (looksLikeNumber(handle)
  ? `n:${digitsOf(handle).slice(-10)}`
  : `g:${String(handle || '').trim().toLowerCase()}`);

export const callKitIdentity = ({ peer, isGroup = false, groupName = null, hidesContact = false } = {}) => {
  if (isGroup) {
    const name = groupName || 'Group call';
    return { handle: name, handleType: 'generic', name };
  }
  const name = (peer && peer.name) || 'TalksTry';
  const mobile = !hidesContact && peer ? firstPhone(peer.mobile, peer.mobileNumber, peer.phone) : null;
  if (mobile && digitsOf(mobile).length >= 7) {
    const m = String(mobile).trim();
    return { handle: m.startsWith('+') ? m : digitsOf(m), handleType: 'number', name };
  }
  const user = peer && (peer.userName || peer.username);
  return { handle: user ? `@${String(user).replace(/^@/, '')}` : name, handleType: 'generic', name };
};

const readRecents = () => {
  try { return JSON.parse(kv.getStringSync(RECENTS_KEY) || '{}') || {}; } catch (_) { return {}; }
};

/** Remember what a Recents entry under any of `handles` should call back. */
export const rememberRecentTarget = (handles, target) => {
  if (!target) return;
  const map = readRecents();
  const now = Date.now();
  (Array.isArray(handles) ? handles : [handles]).filter(Boolean).forEach((h) => {
    map[recentKey(h)] = { ...target, ts: now };
  });
  const keys = Object.keys(map);
  if (keys.length > RECENTS_MAX) {
    keys.sort((a, b) => (map[a].ts || 0) - (map[b].ts || 0))
      .slice(0, keys.length - RECENTS_MAX)
      .forEach((k) => { delete map[k]; });
  }
  kv.setItem(RECENTS_KEY, JSON.stringify(map)).catch(() => {});
};

export const resolveRecentTarget = (handle) => {
  if (!handle) return null;
  return readRecents()[recentKey(handle)] || null;
};

export const registerEvents = (handlers = {}) => {
  if (!isAvailable()) return () => {};
  const answer = ({ callUUID }) => {
    markCallEvent('callkit:answer', { uuid: String(callUUID || ''), callId: callIdForUuid(callUUID) });
    markLiveAnswered(callUUID);
    // Bring the app socket up at once (server handoff 2026-12-19): a lock-screen
    // answer leaves the app in the BACKGROUND, where nothing else starts it, so
    // call:accept never reached the backend and it cut the call at ~42 s.
    try { require('./callSignalService').ensureCallSocket().catch(() => {}); } catch (_) { /* */ }
    return handlers.onAnswer && handlers.onAnswer(callIdForUuid(callUUID));
  };
  // Forward an endCall ONLY for the call's CURRENT uuid. CallKit can fire endCall
  // for (a) a STALE duplicate of the same call (uuid split between the JS socket
  // path and the VoIP push — ending the duplicate must not hang up the live call
  // the user just answered) and (b) a uuid we no longer know at all (ghost from a
  // previous call the user dismissed from the iOS call UI) — neither may tear
  // down the current call.
  const end = ({ callUUID }) => {
    const u = String(callUUID || '');
    // Diagnostics: every CallKit end, with what we know about its uuid. A ring
    // that "declines itself" in 3-4s (reported 2026-09-24) goes through here.
    markCallEvent('callkit:end', {
      uuid: u, selfEnded: wasSelfEnded(u), callId: callIdForUuid(u),
      current: callIdForUuid(u) ? idToUuid[callIdForUuid(u)] : null,
      known: Object.keys(idToUuid).length,
    });
    // The echo of an end WE filed (finalizeEnd's endCall/endAllCalls, a stale-push
    // dismissIncoming, a uuid re-bind). It arrives 1-2s late, after the mapping is
    // gone, and a fresh ring can already be up by then — forwarding it declined the
    // call the user was answering. Ours to swallow: nobody pressed anything.
    if (wasSelfEnded(u)) return;
    const cid = callIdForUuid(u);
    if (!cid) {
      // Unknown uuid. With live mappings this is a ghost from an earlier call
      // (user dismissed it from the iOS call UI) — ignore, it must not tear
      // down the current call. With NO mappings at all (fresh JS — cold start
      // answered/ended on the CallKit screen before any push landed) it can
      // only be the real call: forward so the end isn't silently lost.
      if (Object.keys(idToUuid).length === 0) handlers.onEnd && handlers.onEnd(null);
      return;
    }
    if (idToUuid[cid] && idToUuid[cid] !== u) {
      delete uuidToId[u]; // stale duplicate ended — drop its mapping, keep the call
      return;
    }
    handlers.onEnd && handlers.onEnd(cid);
  };
  const mute = ({ callUUID, muted }) => handlers.onToggleMute && handlers.onToggleMute(callIdForUuid(callUUID), muted);
  // CallKit owns the process-global AVAudioSession. When a call is answered from a
  // KILLED/LOCKED state, iOS DEACTIVATES whatever session we set up and activates
  // its OWN, firing `didActivateAudioSession` — the ONLY moment WebRTC audio inside
  // the WKWebView engine can legally start in the background. If we don't re-assert
  // our play-and-record session here, a CallKit-answered call can connect SILENT
  // (no in/out audio) until the app is foregrounded. These events carry no callUUID.
  // A tap on a TalksTry entry in the Phone app's Recents (or "call X on
  // TalksTry" from Siri). It carries a HANDLE and no callUUID — the start
  // action of a call WE place carries a callUUID and is handled elsewhere.
  let recentsSub = null;
  const startFromRecents = (data = {}) => {
    if (!data || data.callUUID || !data.handle) return;
    markCallEvent('callkit:recents', { handle: String(data.handle), video: !!data.video });
    if (handlers.onStartFromRecents) handlers.onStartFromRecents({ handle: String(data.handle), video: !!data.video });
  };
  const audioOn = () => {
    markCallEvent('callkit:audioOn');
    return handlers.onAudioSessionActivated && handlers.onAudioSessionActivated();
  };
  const audioOff = () => {
    markCallEvent('callkit:audioOff');
    return handlers.onAudioSessionDeactivated && handlers.onAudioSessionDeactivated();
  };
  try {
    // MUST be attached FIRST: RNCallKeep buffers every CallKit action that fired
    // before JS attached listeners — on a KILLED app the user's Answer on the
    // CallKit screen lands here, NOT on 'answerCall'. Without this replay the
    // accept was silently lost: the app booted to a ringing state nobody had
    // answered, the backend ring window elapsed, and the just-accepted call was
    // torn down ("accept karte hi call cut"). Replay maps each buffered event
    // onto the same handlers as the live listeners.
    RNCallKeep.addEventListener('didLoadWithEvents', (events) => {
      if (!Array.isArray(events)) return;
      markCallEvent('callkit:replay', events.map((e) => e && e.name));
      // RNCallKeep re-sends its WHOLE buffer on every startObserving and never
      // clears it on its own — so without this an old End from a previous call
      // replays onto the next ring and "declines" it. We handle them now; drop them.
      try { RNCallKeep.clearInitialEvents(); } catch (_) { /* older native module */ }
      events.forEach((event) => {
        if (!event || !event.name) return;
        const data = event.data || {};
        if (event.name === 'RNCallKeepPerformAnswerCallAction') answer(data);
        else if (event.name === 'RNCallKeepPerformEndCallAction') end(data);
        else if (event.name === 'RNCallKeepDidPerformSetMutedCallAction') mute(data);
        else if (event.name === 'RNCallKeepDidActivateAudioSession') audioOn();
        else if (event.name === 'RNCallKeepDidDeactivateAudioSession') audioOff();
        else if (event.name === 'RNCallKeepDidReceiveStartCallAction') startFromRecents(data);
      });
    });
    // Kept as a handle and removed ON ITS OWN below: removeEventListener(type)
    // drops every listener of the type, including wireStartAction's.
    recentsSub = RNCallKeep.addEventListener('didReceiveStartCallAction', startFromRecents);
    RNCallKeep.addEventListener('answerCall', answer);
    RNCallKeep.addEventListener('endCall', end);
    RNCallKeep.addEventListener('didPerformSetMutedCallAction', mute);
    RNCallKeep.addEventListener('didActivateAudioSession', audioOn);
    RNCallKeep.addEventListener('didDeactivateAudioSession', audioOff);
    // iOS: the output route changed (CallKit's own speaker button, Control
    // Center, a headset). The provider syncs its speaker button to it — without
    // this, a loudspeaker picked on the CallKit screen was pulled back to the
    // earpiece seconds later by our "button is the truth" re-assert.
    if (Platform.OS === 'ios') {
      RNCallKeep.addEventListener('didChangeAudioRoute', ({ output, reason } = {}) => (
        handlers.onAudioRouteChanged && handlers.onAudioRouteChanged(output, reason)
      ));
    }
    // Android: the user accepted from the native UI before JS came up.
    if (Platform.OS === 'android') {
      RNCallKeep.addEventListener('showIncomingCallUi', () => {});
    }
  } catch (_) { /* no-op */ }
  return () => {
    try {
      RNCallKeep.removeEventListener('didLoadWithEvents');
      if (recentsSub && typeof recentsSub.remove === 'function') recentsSub.remove();
      RNCallKeep.removeEventListener('answerCall');
      RNCallKeep.removeEventListener('endCall');
      RNCallKeep.removeEventListener('didPerformSetMutedCallAction');
      RNCallKeep.removeEventListener('didActivateAudioSession');
      RNCallKeep.removeEventListener('didDeactivateAudioSession');
      if (Platform.OS === 'ios') RNCallKeep.removeEventListener('didChangeAudioRoute');
      if (Platform.OS === 'android') RNCallKeep.removeEventListener('showIncomingCallUi');
    } catch (_) { /* no-op */ }
  };
};

export default {
  isAvailable,
  setup,
  callKitIdentity,
  rememberRecentTarget,
  resolveRecentTarget,
  uuidForCall,
  registerCallUuid,
  displayIncomingCall,
  startOutgoingCall,
  reportOutgoingConnected,
  setCurrentCallActive,
  setMuted,
  answerIncomingCall,
  endCall,
  endAllCalls,
  dismissIncoming,
  wasAnsweredHere,
  resetAll,
  registerEvents,
  knownUuidFor,
  getSystemCalls,
};