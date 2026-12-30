import React, {
  useContext, useReducer, useRef, useCallback, useEffect, useState,
} from 'react';
import {
  Vibration, Alert, StyleSheet, View, DeviceEventEmitter, Linking, Platform,
  Animated, Pressable, TouchableOpacity, AppState, Keyboard,
} from 'react-native';
import Constants from 'expo-constants';
import { Audio, InterruptionModeAndroid, InterruptionModeIOS } from 'expo-av';
import { useCameraPermissions } from 'expo-camera';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import * as ScreenCapture from 'expo-screen-capture';
import { MaterialIcons } from '@expo/vector-icons';
import { alwaysDark } from '../contexts/ThemeContext';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { useAuth } from '../contexts/AuthContext';
import { CallContext } from './CallContext';
import CallEngineWebView from './engine/CallEngineWebView';
import { isNativeCallEngine } from './engineSelector';
import nativeEngine from './native-engine/NativeCallEngine';
import {
  markCallEvent, recordCallFailure, readCallFailures, saveLastCallTrace,
} from './diagnostics/callDiagnostics';
import {
  audioSessionDidActivate, audioSessionDidDeactivate,
  enableCallKitManualAudio, manualAudioActivated, manualAudioDeactivated,
  ensureManualAudioEnabled, resetManualAudio, isCallKitAudioActive,
} from './native-engine/webrtcGlobals';
// AudioRoute wraps react-native-incall-manager. It lives under native-engine/ for
// historical reasons but is NOT native-engine-only: on Android the WebView engine
// needs it just as much (see applyInitialCallRoute) — it is what puts the device
// into MODE_IN_COMMUNICATION. The module is platform-guarded and lazily requires
// the lib, so importing it here is safe on every engine/platform combination.
import * as AudioRoute from './native-engine/AudioRoute';
import NativeVideoStage from './native-engine/NativeVideoStage';
import CallOverlay from './screens/CallOverlay';
// In-app incoming-call banner temporarily disabled (OS notification handles
// incoming calls). Re-enable this import + the <IncomingCallBanner /> render below.
// import IncomingCallBanner from './components/IncomingCallBanner';
import PrivacyOverlay from '../components/PrivacyOverlay';
import { resolveDisplayName as resolveCanonicalName, setPeerIdentity, peerHidesContact } from '../services/contactNameStore';
import ChatDatabase from '../services/ChatDatabase';
import CallTimer from './components/CallTimer';
import useDraggablePip from './components/useDraggablePip';
import { CMD, buildCmdInjection } from './engine/protocol';
import {
  callReducer, initialCallState, CALL_STATUS, ACT, deriveOutcome, MAX_PARTICIPANTS, isMultiParty,
  rehydrateCallState,
} from './state/callMachine';
import * as callSession from './callSessionKeeper';
import { CALL_RING_DURATION_SECONDS } from '@env';
import { getCallToken, clearCachedCallToken, getServerRingDurationSec, getServerRecordingConfig } from './services/callTokenService';
import { recordCall } from './services/callLogService';
import { appendCallEntry } from './services/inThreadCallService';
import { uploadRecordingChunk, finalizeRecording } from './services/callRecordingService';
import { playRingtone, playRingback, stopRingtone } from './services/ringtoneService';
import nativeCall from './services/nativeCallService';
import { registerVoipPush } from './services/voipPushService';
import {
  ringCall, cancelCall, acceptCallSignal, ensureCallSocket, rejectCallSignal, endCallSignal,
  registerCallSignalListeners, pullPendingCalls, syncCallState, buildCallDeviceInfo, emitRinging,
  conferenceInvite, conferenceMedia, conferenceState, conferenceEnd, conferenceRemove,
  conferenceAccept, conferenceReject, conferenceLeave,
} from './services/callSignalService';
import { subscribeSocketState, setSocketCallActive } from '../Redux/Services/Socket/socket';
// CALL_PUSH_EVENTS lives in its own dep-free module; callNotifee resolves its
// native backends lazily (requireOptionalNativeModule + try/catch require), so
// these imports are safe even in Expo Go — the functions simply no-op when no
// native call-UI / notifee module is present. They become live in a dev/EAS
// build (required for the ExpoCallUi CallStyle notification anyway), enabling
// cold-start Answer replay (consumeInitialNotifeeCall) and dismissing the
// incoming-call notification once answered/ended (cancelIncomingCallNotifee).
import { CALL_PUSH_EVENTS } from '../firebase/callEvents';
import {
  classifyCallPush, decideSessionGuard, selectDeclinesToSend, isDifferentCall,
} from './callPushGuards';
import { getServerOffsetMs, observeServerTime } from './services/callServerClock';
import { getPendingDeclines, clearPendingDeclines } from '../../modules/expo-call-ui';
import {
  cancelAllIncomingCallNotifee, silenceIncomingCallNotifee, consumeInitialNotifeeCall, displayIncomingCallNotifee,
  startOngoingCallNotification, stopOngoingCallNotification,
  isDeviceLockedNow, returnToLockScreen, addDeviceLockListener,
  displayRingReminderNotification,
  setShowWhenLockedNative, displayMissedCallNotification, setCallActiveNative,
  nativeOwnsIncomingRing,
  peekInitialCallLaunch, hideCallLaunchCover, wasIncomingCallEnded,
} from '../firebase/callNotifee';
import { notifyIncomingCall } from './services/callNotifyService';
import ColdStartCallCover from './components/ColdStartCallCover';
import CallReliabilityGate from './components/CallReliabilityGate';
import { isKnownBusinessPeer } from '../utils/businessChat';
import { phoneText, firstPhone, handleText } from '../utils/phoneText';

// CallContext now lives in its own leaf module (./CallContext) to break the
// useCall ↔ CallProvider require cycle. Re-exported here for backward compat.
export { CallContext };
export const useCall = () => useContext(CallContext) || {};

// Expo Go cannot do getUserMedia inside a WebView — needs a dev/EAS build.

// Caller identity for an inbound ring. The backend can only tell us the
// caller's OWN account name (a push name) — it does not know this device's
// address book — so the name shown on the ring screen, the native CallKeep /
// CallStyle UI and the call log is resolved HERE: my saved contact name → the
// caller's number → only then whatever name the server sent.
const buildIncomingPeer = (from = {}, prevPeer = null) => {
  const id = from?.id ? String(from.id) : null;
  // ONE ring can produce SEVERAL `call:incoming` events, and they are not all
  // the same shape — observed 2026-09-05: the first carried
  // `{ userName, hideContact, mobile }`, a second one 400ms later carried only
  // `{ name, pushName, mobile, avatar }`. Rebuilding from the thin one dropped
  // the handle and the privacy flag, the name re-resolved to my saved contact,
  // and the banner visibly flipped "@test4422441" → "Test4422" mid-ring.
  // So a repeat event for the SAME caller may only ADD information.
  const carry = (prevPeer && prevPeer.id && id && String(prevPeer.id) === String(id))
    ? prevPeer
    : null;
  // Step 33: a username account's `mobile` is { code: null, number: null }
  // (truthy) — only a real number may become the peer's mobile.
  const mobile = firstPhone(from?.mobile, from?.mobileNumber, from?.mobileObj)
    || phoneText(carry?.mobile)
    || null;
  const pushName = from?.pushName || from?.name || carry?.pushName || null;
  const username = from?.userName || from?.publicUsername || from?.username
    || carry?.userName
    || null;
  const hideContact = Boolean(
    from?.hideContact
    ?? from?.privacySettings?.hideContact
    ?? carry?.hideContact,
  );
  // The ring payload is the FRESHEST identity that exists for this peer — the
  // server minted it for this ring, seconds ago. So publish it to the shared
  // overlay rather than only consuming it: a stale or half-written entry there
  // (a partial `contact:updated` that blanked the handle) otherwise keeps
  // poisoning every OTHER surface for the rest of the session, and it is what
  // made the resolver fall past the "@handle" rule to the raw account name.
  // Only write what we actually have — never blank a known field.
  if (id && (username || from?.hideContact !== undefined || mobile)) {
    setPeerIdentity(id, {
      ...(username ? { userName: username } : {}),
      ...(from?.hideContact !== undefined ? { hideContact } : {}),
      ...(mobile ? { mobileNumber: mobile } : {}),
    });
  }
  return {
    id,
    // Contact privacy — the ring payload carries the caller's handle and the
    // server withholds their number when hidden.
    name: resolveCanonicalName({
      userId: id,
      phone: mobile,
      pushName,
      username,
      hideContact,
      fallback: 'Unknown',
    }),
    pushName,
    mobile,
    avatar: from?.avatar || null,
    // The privacy bits ride ON the peer, not just into the name above. Every
    // downstream call surface — the ring banner, the mini banner, the overlay
    // header, the call buttons and the call-log bubble — re-resolves from this
    // object via `peerPrivacyOf(peer)`. Without these it re-resolved with
    // `{ username: null, hideContact: false }`, which threw away the "@handle"
    // this function had just worked out and fell back to the caller's number —
    // and for a handle-created account that number is a stub ("4422441"), so
    // the banner rang as "+914422441" for a peer whose name is "@test4422441".
    userName: username,
    hideContact,
  };
};

// Dev: read saved call-failure reports from the Metro/CDP console.
if (__DEV__) globalThis.__readCallFailures = readCallFailures;

const IS_EXPO_GO = false
//  Constants.appOwnership === 'expo'
//   || Constants.executionEnvironment === 'storeClient';

// How long a call may ring (unanswered) before the app gives up on its own.
// Configured via .env (for both audio AND video): the backend `.env`
// CALL_RING_DURATION_SECONDS is delivered through the token endpoint and takes
// precedence so both ends ring for the same window; the app `.env`
// CALL_RING_DURATION_SECONDS is the local fallback. Clamped 10–180s, default 35.
// Note: the hosted calling service enforces its OWN ring window too — this
// client timer only governs when *the app* stops ringing; it can't extend it.
const ENV_RING_SEC = (() => {
  const n = parseInt(CALL_RING_DURATION_SECONDS, 10);
  return Number.isFinite(n) ? n : 35;
})();
const clampRingSec = (s) => Math.min(Math.max(Number(s) || 0, 10), 180);
const getRingTimeoutMs = () => clampRingSec(getServerRingDurationSec() || ENV_RING_SEC) * 1000;
// The 1:1 ring verdict belongs to the SERVER (call:timeout = no_answer, after its
// own ring window + grace). The local timer is only the backstop for a timeout
// that never arrives, so it runs this much LONGER — firing first turned every
// unanswered call into an app "cancelled" and the server's no_answer never ran.
const RING_BACKSTOP_GRACE_MS = 10000;

// After a call is ANSWERED, how long to wait for remote media to actually
// connect (status → ACTIVE) before giving up. This guards the holes the ring
// timeout doesn't: a callee who tapped Accept before the WebRTC `incoming`
// reconciled a callId (so CMD.ACCEPT never fires), or a call where local media
// is captured but the remote stream never arrives. Without it either case sits
// on "Connecting…" forever. 30s ≈ WhatsApp's "couldn't connect" window.
const CONNECT_TIMEOUT_MS = 30000;

// A CONFERENCE/GROUP invite arrives on TWO planes: the backend `call:incoming`
// signal and the media server's own ring (SDK `incomingGroupCall` → engine
// `incoming`), which is what carries the WebRTC callId we need to actually JOIN
// the room. Both are emitted from the same invite and normally land in the same
// tick. When only the signal arrives, accept() parks on `pendingAccept` with no
// callId — nothing is in flight and waiting cannot help, yet the user stared at
// "Connecting…" for the full CONNECT_TIMEOUT_MS before the call died (log-proven
// on a conference re-invite: roster said CONNECTED while the engine never rang).
// Fail fast instead, with a message that says what actually happened. Generous
// vs the normal same-tick arrival, so a slow media socket is never false-killed.
const MEDIA_RING_TIMEOUT_MS = 12000;

// How long to wait for the engine's `localstream` (getUserMedia succeeded)
// before declaring the mic/camera unreachable. Was 10s — too tight: a cold
// mic, a deferred video-camera capture (background/CallKit answer), a loaded
// device, or a slow media socket routinely exceed 10s on a HEALTHY call, so
// the old value killed calls right at accept/dial. 20s keeps the net without
// the false kill; the connect watchdog (30s) still ends a truly dead call.
const MEDIA_WATCHDOG_MS = 20000;

// How often a FOREGROUND app re-verifies that its engine socket is still
// registered on the media server. Registration is what makes this device
// callable at all — a caller dialing an unregistered device gets `offline` back
// and the call dies — and the socket can leave the lobby with no lifecycle event
// to hang a repair off. socket.io only notices a HALF-OPEN socket at its own ping
// timeout (media server: 25s interval + 20s timeout ≈ 45s), and the server then
// holds the dead session ~5s more — so without this a dead socket can look alive
// for ~50s. 45s keeps the check on that same cadence for one tiny round trip a
// minute; it mostly exists for the case socket.io cannot fix on its own (a
// stale engineReady over an SDK that is gone). Background/suspended time is not covered on purpose:
// timers are throttled there anyway, and the foreground pass + the ring-time
// ensureConnected cover the wake-up.
const ENGINE_HEALTH_MS = 45000;

// Backoff for rebuilding an engine whose connect FAILED (bad network at boot, a
// token mint that couldn't reach the backend). Without this the next attempt was
// whatever came first — a foreground switch or an actual call — so a single blip
// at startup could leave the device uncallable indefinitely.
const ENGINE_RETRY_MS = 8000;

// Same-peer redial guard: after we decline/miss a 1:1 UN-answered, auto-decline
// a re-ring from the SAME peer for this long (the caller's redial loop mints a
// fresh callId the ids-guard can't know, and re-rings within ~1-2s). Kept SHORT
// so a genuine deliberate call-back rings — 8s ate too many real callbacks.
const PEER_REDIAL_GUARD_MS = 4000;

// After the media layer drops mid-call (network blip / ICE failed / the peer
// killed their app), how long to hold the "Reconnecting…" state before ending
// the call as "Connection lost". Normally the SERVER ends it first: both the
// media server's reconnect grace and the backend's disconnect grace are 5s,
// so a peer who never comes back yields an authoritative call:ended/callEnded
// at ~5s. This watchdog is the local fallback (kept strictly LONGER than the
// servers' 5s so it never races a resume the server was still holding) — it
// guarantees the call still ends even if no server signal arrives.
const RECONNECT_TIMEOUT_MS = 7000;

// OUR OWN media path dropped (ICE failed/disconnected, media socket flap —
// wifi↔4G handover, lift, tunnel). The peer is still there, so the 5s
// peer-gone rule above does not apply: give the SDK's recovery ladder (ICE
// restart every 3s, full rebuild at 12s, gives up at 30s) room to work instead
// of hanging up at 7s, before the rebuild had even started.
const RECONNECT_SELF_TIMEOUT_MS = 25000;

// After the engine reports the media-plane accept itself failed (cmdError).
const ACCEPT_FAIL_GRACE_MS = 8000;

// A media-plane decline on a 1:1 dial waits this long for the authoritative
// app-plane verdict (call:rejected / call:accepted) before ending the call.
const MEDIA_DECLINE_GRACE_MS = 2500;

// Why THIS device ended the call — rides on call:end / cancel / reject as the
// server CallTraces' endCode/endTrigger/endSource (same vocabulary as web's
// deriveEndCause). Without it every app-side end looked identical in the trace.
const deriveEndCause = (reason, message, snap, opts) => {
  const appState = AppState.currentState || null;
  if (opts?.byUser) {
    let code = 'user_hangup';
    if (reason === 'rejected') code = 'user_decline';
    else if (snap.direction === 'outgoing' && !snap.answeredAt) code = 'user_cancel';
    else if (opts.endAll) code = 'host_end_all';
    const trig = typeof opts.trigger === 'string' && /^[a-z0-9_.:-]{1,32}$/.test(opts.trigger) ? opts.trigger : 'call_screen';
    return { code, trigger: trig, source: 'user', appState };
  }
  const m = String(message || '');
  let code = 'remote_ended';
  if (reason === 'failed') {
    if (/connection lost/i.test(m)) code = 'connection_lost';
    else if (/could not connect the call media/i.test(m)) code = 'media_failed';
    else if (/could not connect/i.test(m)) code = 'connect_timeout';
    else if (/microphone|permission/i.test(m)) code = 'permission_denied';
    else code = 'call_failed';
  } else if (reason === 'missed') code = 'remote_missed';
  else if (reason === 'rejected') code = 'remote_declined';
  else if (reason === 'cancelled') code = /no answer/i.test(m) ? 'no_answer' : 'remote_cancelled';
  return { code, trigger: 'system', source: 'app_auto', message: m || null, appState };
};

// The same bound for a call whose app is NOT in the foreground (screen locked,
// app switched away). Everything the 7s assumes stops being true there: iOS
// throttles timers and networking the instant the screen locks, so an ICE
// renegotiation that takes ~1s in the foreground can take tens of seconds
// behind the lock screen — and the local watchdog firing first ends a call the
// SERVER still holds open, on BOTH devices. That is the "lock button dabate hi
// call cut" report. Backgrounded, we therefore stop being the one who decides:
// hold the "Reconnecting…" state and let the authoritative server signal
// (call:ended after its 5s peer-disconnect grace) end the call. This stays only
// as the backstop for "no signal ever arrived", which is why it is still bounded.
const RECONNECT_TIMEOUT_BG_MS = 45000;

// When a call ends with a reason the user needs to READ (busy / unavailable /
// blocked-by-admin / declined / failed), keep the end screen up at least this
// long before auto-returning to chat. A plain hang-up resets fast.
const END_MESSAGE_LINGER_MS = 3000;

// AsyncStorage key recording that the user has granted call media permission
// (value = highest level granted: 'audio' or 'video'). The OS is the real source
// of truth (we always confirm via getPermissionsAsync), but this persists the
// grant explicitly so later calls reuse it without re-prompting.
const MEDIA_PERM_KEY = '@call/mediaPermGranted';

// Floating video PiP dimensions (WhatsApp-style portrait card).
const PIP_W = 116;
const PIP_H = 170;

const deriveChatId = (a, b) => {
  if (!a || !b) return null;
  return `u_${[String(a), String(b)].sort().join('_')}`;
};

// Contact-block relation for a 1:1 peer, read straight off the Redux block slice
// (same source the composer guard uses). Required so a call can't be placed when
// either side blocked the other — the backend ring gate is the authority, this is
// the matching client-side gate so the UI never even rings.
//   iBlocked  — I blocked this peer
//   blockedMe — this peer blocked me
export const getBlockRelation = (peerId) => {
  try {
    if (!peerId) return { iBlocked: false, blockedMe: false };
    const mod = require('../Redux/Store');
    const store = mod.store || mod.default || mod;
    const st = store?.getState?.() || {};
    const id = String(peerId);
    return {
      iBlocked: (st?.block?.blockedIds || []).map(String).includes(id),
      blockedMe: (st?.block?.blockedByIds || []).map(String).includes(id),
    };
  } catch (e) {
    return { iBlocked: false, blockedMe: false };
  }
};

export const CallProvider = ({ children }) => {
  // `authRestoring` (AuthContext isLoading) matters as much as isAuthenticated here:
  // on a FRESH MOUNT — including the Android remount after the task was swiped out
  // of Recents mid-call — isAuthenticated starts `false` and only flips true once
  // checkLoginStatus() has read AsyncStorage. Treating that window as a logout tore
  // the engine down under a call that was still running (see the auth effect below).
  const { user, isAuthenticated, isLoading: authRestoring } = useAuth();
  // Stored user shape varies by login era/platform (_id vs id vs userId) —
  // an iOS build hit "missing user identity" because the persisted user
  // object had no `_id`, so never depend on a single field name here.
  const rawMyId = user?._id || user?.id || user?.userId || null;
  const myId = rawMyId ? String(rawMyId) : null;
  const myName = user?.fullName || user?.name || '';

  // Boot straight into any call that is still running behind a torn-down UI
  // (Android: the task was swiped out of Recents mid-call, which unmounts this
  // whole tree while the foreground service keeps the process + media engine
  // alive — see callSessionKeeper). Doing it in the reducer INITIALIZER, not a
  // mount effect, means the first render already holds the call, so stateRef
  // (initialised from it) is correct before any handler can read it. A pure
  // read of the keeper's snapshot; returns initialCallState when nothing lives.
  const [state, dispatch] = useReducer(
    callReducer,
    initialCallState,
    (init) => rehydrateCallState(callSession.peekSession(), init),
  );
  // Flips the instant a call-start begins (before the async permission/connect
  // awaits and the START_OUTGOING dispatch). Folded into `callBusy` so EVERY
  // call button in the app dims immediately on the first tap, instead of only
  // after the outgoing state commits. Cleared when startCall settles/aborts.
  const [starting, setStarting] = useState(false);
  // A call ADOPTED at boot means the engine is already connected and carrying it (the
  // keeper only holds a session while the engine is live), so start from "ready":
  // that keeps the pre-warm connect below a no-op instead of having it rebuild the
  // engine socket underneath a running call.
  const [engineReady, setEngineReady] = useState(() => !!callSession.peekSession());
  const [presenceMap, setPresenceMap] = useState({}); // { userId: bool }
  // Whether the platform supports app-controlled audio output routing (Android
  // WebView); false on iOS WKWebView where the OS routes speaker/earpiece.
  const [audioRouteSupported, setAudioRouteSupported] = useState(true);
  // expo-camera 17 exposes camera permission ONLY via this hook (the standalone
  // get/requestCameraPermissionsAsync functions are not exported). camPermission
  // is the current status ({ granted, canAskAgain } | null); requestCamPermission
  // prompts (idempotent — no dialog once granted). Used for video-call camera.
  const [camPermission, requestCamPermission] = useCameraPermissions();

  const webRef = useRef(null);
  const stateRef = useRef(state);
  const engineReadyRef = useRef(engineReady);
  const endedRef = useRef(false);
  // Synchronous re-entrancy guard for startCall. `callBusy`/`stateRef.status`
  // only flip to non-IDLE AFTER the START_OUTGOING dispatch commits — but
  // startCall has several `await`s (permissions, audio session, connect) BEFORE
  // that dispatch, during which a rapid double-tap on ANY call button (chat
  // header, profile sheet, call logs, chat list, …) would pass the async guard
  // twice and fire two dials. This ref is set the instant startCall begins and
  // cleared when it finishes/aborts, so a second tap in that window is dropped.
  const startingRef = useRef(false);
  // Latest WebRTC quality snapshot from the engine ('rtcStats', every 10s
  // while media is up). Written into the durable call log at hang-up, then
  // cleared so the next call can never inherit a stale snapshot.
  const rtcStatsRef = useRef(null);
  const connectingRef = useRef(false);
  const lastPopUpRef = useRef({ id: null, at: 0 }); // OS ring re-post throttle (see popUp)
  const incomingSinceRef = useRef({ at: 0 }); // when the current incoming ring started (diagnostics)
  const htmlReadyRef = useRef(false);      // engine WebView HTML/SDK loaded
  const pendingConnectRef = useRef(null);  // { token, url } queued before HTML was ready
  const resetTimerRef = useRef(null);
  const ringTimeoutRef = useRef(null); // auto-end an unanswered ringing call
  const mediaWatchdogRef = useRef(null); // detect a hung getUserMedia (no localstream)
  const connectWatchdogRef = useRef(null); // detect an answered call that never reaches ACTIVE (no remote media)
  const mediaRingWatchdogRef = useRef(null); // answered, but the media server's ring (WebRTC callId) never arrived
  const mediaRingExtendedRef = useRef(false); // that watchdog already granted its one extension for this call
  const acceptingRef = useRef(false);      // synchronous accept lock (double-tap / re-render re-entry)
  // Was the full-screen ring opened AUTOMATICALLY (the app happened to be
  // backgrounded when the call arrived), or did the USER ask for it (banner tap /
  // notification tap / full-screen intent)? Only the automatic one may be
  // collapsed back to the banner when the app is opened — an explicit request
  // must survive, including when the notification tap's expand lands a beat
  // AFTER the foreground event it caused.
  const autoExpandedRef = useRef(false);
  const reconnectWatchdogRef = useRef(null); // mid-call media-drop recovery watchdog (APP-6)
  const engineRetryRef = useRef(null);       // re-arm a FAILED engine connect (keeps this device callable)
  const lastEndCauseRef = useRef(null);      // cause of the last finalizeEnd, for cancels re-sent after it
  const finalizedStartRef = useRef(null);    // startedAt of the last finalized call — never finalize it twice
  const reconnectStatsBaseRef = useRef(null); // inbound packet count when a reconnect began (rtcStats recovery proof)
  const authedRef = useRef(false);           // isAuthenticated, readable from timers without re-arming them
  const healEngineRef = useRef(() => {});     // latest healEngine, so the heartbeat never re-arms on identity churn
  const audioRouteAppliedRef = useRef(false); // did the user toggle Speaker this call? (so we reset routing on end)
  const initialRouteAppliedRef = useRef(false); // initial earpiece/speaker route applied for THIS call (once, at connect)
  const presenceWaiters = useRef({}); // ref -> resolve
  const pingWaiters = useRef({});     // ref -> resolve (engine liveness probe)
  const readyWaiters = useRef([]);    // [resolve]
  // Last mid-call "Add participant" attempt — { id: name } — so a failed
  // media-server invite (EVT.GROUP_INVITE_RESULT) can name who didn't get added.
  const lastInviteNamesRef = useRef({});
  // Mid-call "Add participant" rings, keyed on their own fresh signaling ids —
  // [{ sigId, ids }] — so call-end can cancel any invite still ringing.
  const inviteSignalsRef = useRef([]);
  // Group ring-window sweep: when the ring window closes on a CONNECTED group
  // call, members who never answered are dropped from the roster (no eternal
  // "Ringing…/Connecting…" tiles).
  const groupRingSweepRef = useRef(null);
  // Ids of the call that JUST ended — the engine's offline-redial/re-invite loop
  // can deliver a late 'incoming' for it; auto-decline instead of ghost-re-ringing.
  const recentEndedRef = useRef({ ids: [], ts: 0 });
  // The `operationId` the backend stamped on the conference invite that is ringing
  // us, echoed back on accept/reject so the server can settle THAT invite rather
  // than guessing. Null when the ring carries none (older backend) — the accept
  // still goes out, keyed on the conference callId alone.
  const conferenceOpIdRef = useRef(null);
  // Synchronous record of the ring we JUST staged from the app-socket signal.
  // React state (stateRef) lags the INCOMING dispatch by a tick — the engine's
  // own 'incoming' for the same call can land inside that gap and read a stale
  // IDLE, making the provider stage a duplicate instead of reconciling the
  // engine callId (accept then hangs on pendingAccept — "Connecting…" forever).
  const stagedIncomingRef = useRef({ peerId: null, ts: 0 });
  const acceptRef = useRef(null); // latest accept() — startCall (declared earlier) calls it
  const pullStillRingingRef = useRef(null); // latest pullStillRingingInvites (same reason)
  const glareAcceptRef = useRef(null); // { peerId, until } — auto-accept their ring after a lost glare
  const pushAcceptPendingRef = useRef(false); // Accept tapped on a call push → answer once INCOMING is committed
  // The call THIS device just accepted (id + ts). A `call:cancelled-elsewhere`
  // with reason answered_elsewhere for this same call is our OWN win echoing on
  // a duplicate socket — it must not end the call. deviceIdRef is loaded async
  // from AsyncStorage and can still be null on a cold-start push/CallKit accept
  // (so the winnerDeviceId guard can't fire), and the call hasn't reached
  // ACTIVE+remoteJoined yet (so that guard can't fire either) — this ref is the
  // reliable third discriminator. Cleared when we genuinely lose (accept ack
  // says answeredElsewhere) or the call ends.
  const myAcceptedCallRef = useRef({ id: null, ts: 0 });
  // CallKit End tapped BEFORE the ring state committed (cold boot: decline on
  // the lock-screen CallKit UI while the VoIP replay / pending pull is still in
  // flight). Timestamp (not bool) so the flush effect only honors a FRESH
  // decline — a stale flag must never kill a future unrelated call.
  const nativeEndPendingRef = useRef(0);
  // Always-current handle to onEngineEvent for the native engine's one-time
  // subscription (same latest-render pattern as actionsRef below).
  const onEngineEventRef = useRef(() => {});
  // Last time the iOS AVAudioSession was (re)configured — debounces the churn
  // that kept killing the WKWebView mic (see configureIOSAudioSession).
  const iosAudioSessionAppliedAtRef = useRef(0);
  // Latest action handles, read by the native (CallKit/ConnectionService) event
  // listeners so they never close over stale callbacks.
  const actionsRef = useRef({});

  // ── iOS Recents (see nativeCallService callKitIdentity) ──
  // The handle a call is reported to CallKit under — the peer's number when
  // they share it (Recents shows the saved contact), else a label — and what a
  // Recents tap on that entry should dial back.
  const callKitIdFor = (peerLike, isGroup, groupName) => nativeCall.callKitIdentity({
    peer: peerLike,
    isGroup,
    groupName,
    hidesContact: !!peerLike?.hideContact || (peerLike?.id ? peerHidesContact(String(peerLike.id)) : false),
  });
  const rememberRecents = (ident, c) => {
    let target = null;
    if (c.isGroup) {
      const members = (c.members || [])
        .filter((m) => m && m.id && String(m.id) !== String(myId || ''))
        .map((m) => ({ id: String(m.id), name: m.name || 'Member', avatar: m.avatar || null }));
      // Only a real group id (24-hex) — the media server's 'group_<ms>' is not one.
      const gid = c.groupId && /^[a-f0-9]{24}$/i.test(String(c.groupId)) ? String(c.groupId) : null;
      if (members.length) {
        target = {
          kind: 'group', groupId: gid, chatId: c.chatId || gid, groupName: c.groupName || null, members,
        };
      }
    } else if (c.peer?.id) {
      target = { kind: 'user', id: String(c.peer.id), name: c.peer.name || null, avatar: c.peer.avatar || null };
    }
    // Every label the same call can reach Recents under: ours, and whatever
    // the VoIP push's native report used (the caller name it carried).
    const extra = c.isGroup ? [c.groupName] : [c.peer?.name, c.peer?.pushName];
    nativeCall.rememberRecentTarget([ident.handle, ...extra], target);
  };
  // On-device recording (admin "Listen Live"): only the CALLER records. We pin
  // the recorded callId to the app signaling id so it persists across the state
  // reset at hang-up, and guard against double-start.
  // Which SFU room carried the live call — reported by the engine on joinRoom
  // and written onto the CallLog row at hang-up.
  const mediaRoomRef = useRef(null);
  const recordingOnRef = useRef(false);
  const recordingCallIdRef = useRef(null);
  // Lock-screen security: true when the current call ARRIVED / is being exited on
  // a locked device → back/end returns to the lock screen instead of exposing app.
  const lockedCallRef = useRef(false);
  const [lockedCall, setLockedCall] = useState(false);
  // Opaque privacy overlay shown when the app is backgrounded/locked with no call,
  // so chat content is never visible over the lock screen / in the app switcher.
  // Initialize SYNCHRONOUSLY from the live keyguard state: a terminated app
  // cold-started OVER the lock screen (the full-screen-intent launch targets the
  // single MainActivity, which carries showWhenLocked) would otherwise paint
  // ChatList for the frames before the lock effect runs. Fail CLOSED — cover from
  // the first render whenever the device is locked. No-op (false) on iOS / when the
  // native module isn't present, so a normal unlocked launch never flashes it.
  const [privacyMask, setPrivacyMask] = useState(
    () => Platform.OS === 'android' && isDeviceLockedNow(),
  );

  // Cold-start call cover (APP-14). When the app was KILLED and launched by a
  // call full-screen intent (killed+locked incoming ring), the first frames would
  // otherwise paint Splash/ChatList before the JS call state mounts. Peek the
  // launch intent SYNCHRONOUSLY (non-consuming — getInitialCallAction still drives
  // the real accept/incoming action) and paint an instant "Incoming call" cover
  // until the live call UI takes over. No-op on iOS / normal launches (peek → null).
  const [coldStartCall, setColdStartCall] = useState(() => {
    if (Platform.OS !== 'android') return null;
    try {
      const c = peekInitialCallLaunch();
      // Only a live ring (older native builds return any action, even a dead one).
      if (!c || (c.action !== 'incoming' && c.action !== 'accept')) return null;
      if (wasIncomingCallEnded(c.callId)) return null;
      if (__DEV__) console.log('[CALL][APP][cover] cold-start cover shown', { action: c.action, callId: c.callId });
      return c;
    } catch (_) { return null; }
  });

  useEffect(() => { stateRef.current = state; }, [state]);

  // Hand every committed state to the session keeper, so the snapshot it is left
  // holding when this tree unmounts is the last real one. That snapshot is what
  // a call swiped out of Recents is restored from when the user re-opens the app.
  useEffect(() => { callSession.publish(state); }, [state]);
  // Socket layer: retry the app socket fast while a call is live (handoff
  // 2026-12-19 item 2 — socket.io's own backoff left a mid-call drop down ~35 s).
  const socketCallLive = state.status === CALL_STATUS.OUTGOING
    || state.status === CALL_STATUS.INCOMING || state.status === CALL_STATUS.ACTIVE;
  useEffect(() => { setSocketCallActive(socketCallLive); }, [socketCallLive]);
  useEffect(() => () => setSocketCallActive(false), []);
  useEffect(() => { engineReadyRef.current = engineReady; }, [engineReady]);
  useEffect(() => { authedRef.current = !!isAuthenticated; }, [isAuthenticated]);
  // Ring start time for the current incoming call (diagnostics: how fast a ring
  // was rejected). Set once per ring, cleared when the call state resets.
  useEffect(() => {
    if (state.status === CALL_STATUS.INCOMING && !incomingSinceRef.current.at) {
      incomingSinceRef.current = { at: Date.now() };
      markCallEvent('ring:start', { signalId: state.signalId, callId: state.callId });
    } else if (state.status === CALL_STATUS.IDLE) {
      incomingSinceRef.current = { at: 0 };
    }
  }, [state.status, state.signalId, state.callId]);

  // This device's id — used to ignore a `call:cancelled-elsewhere` whose
  // `winnerDeviceId` is US (a stale duplicate socket of the winning device can
  // still receive the sibling-dismiss broadcast; it must not end the call we
  // just answered).
  const deviceIdRef = useRef(null);
  useEffect(() => {
    AsyncStorage.getItem('deviceId')
      .then((v) => { if (v) deviceIdRef.current = String(v); })
      .catch(() => {});
  }, []);

  // Close the soft keyboard the moment a call leaves IDLE (incoming ring,
  // outgoing dial, or active). Otherwise an open keyboard from the chat input
  // stays up underneath the call banner / full-screen call UI.
  useEffect(() => {
    if (state.status && state.status !== CALL_STATUS.IDLE && state.status !== CALL_STATUS.ENDED) {
      Keyboard.dismiss();
    }
  }, [state.status]);

  // ---- keep the screen ON while a call is live (iOS + Android) ----
  // Ringing (either direction) or connected: the device must not dim/auto-lock
  // mid-call, WhatsApp-style. Tagged so it never releases someone else's
  // keep-awake hold (e.g. dev mode's). The effect cleanup releases it on every
  // status change/unmount — activation right after is idempotent — so ENDED/
  // IDLE always land with the hold released and the normal screen timeout
  // back. The proximity sensor's screen-off during earpiece voice calls is an
  // OS behavior on top and stays untouched.
  useEffect(() => {
    const live = state.status === CALL_STATUS.OUTGOING
      || state.status === CALL_STATUS.INCOMING
      || state.status === CALL_STATUS.ACTIVE;
    if (!live) return undefined;
    try { activateKeepAwakeAsync('call').catch(() => {}); } catch (_) {}
    return () => {
      try { deactivateKeepAwake('call').catch(() => {}); } catch (_) {}
    };
  }, [state.status]);

  // ---- active-call ongoing foreground service (Android) ----
  // While a call is ANSWERED and still live, run the WhatsApp-style persistent
  // notification (caller name + live duration + Hang up) backed by a foreground
  // service so the OS keeps the call's mic/camera alive when the app is
  // backgrounded. No-op off Android / without the native module (the orchestrator
  // gates it).
  //
  // CRITICAL — start at ANSWER, not at ACTIVE. Android 12+ forbids STARTING a
  // microphone/camera foreground service from the background but lets one keep
  // running once started in the foreground. The CALLER is always foregrounded when
  // the call connects, so starting at ACTIVE worked for them. The CALLEE, accepting
  // from a push / lock screen, frequently only reaches ACTIVE *after* the app has
  // backgrounded — so the deferred start was rejected (CallForegroundService swallows
  // ForegroundServiceStartNotAllowedException) and no notification/duration ever
  // showed. `answeredAt` is stamped by ACT.ACCEPT (callee) / onSignalAccepted
  // (caller) while we're still foregrounded, so gating on it starts the service in
  // the allowed window; it then survives backgrounding like the caller's does.
  const buildOngoingPayload = useCallback(() => {
    const s = stateRef.current;
    const label = s.isGroup
      ? (s.groupName || 'Group call')
      : (s.peer?.name || 'Ongoing call');
    const ringing = !s.answeredAt; // dialed but not yet connected
    return {
      callId: s.signalId || s.callId,
      callerName: label,
      callerImage: s.isGroup ? null : (s.peer?.avatar || null),
      callType: s.media === 'video' ? 'video' : 'audio',
      // 0 until media is CONNECTED → native shows "Calling…" with no duration
      // timer; the timer starts at connectedAt, matching the in-app UI.
      startedAt: s.connectedAt || 0,
      // Three states, mirroring the in-app header: ringing (dialing, no answer)
      // → connecting (answered, media not up — NO duration timer; the old
      // two-state mapping sent 'ongoing' here and the notification counted up
      // while the call screen still said "Connecting…") → ongoing (timer from
      // connectedAt).
      state: ringing ? 'ringing' : (s.connectedAt ? 'ongoing' : 'connecting'),
    };
  }, []);

  // Run the ongoing foreground service for a CONNECTED call (either party) OR for
  // the CALLER's still-ringing outgoing call. The caller dials while foregrounded,
  // so starting a mic foreground service now is allowed by Android 12+; it then
  // (a) keeps the call alive when backgrounded DURING the ring and (b) lets
  // CallForegroundService.onTaskRemoved catch a swipe-away during the ring, not
  // only after answer. The callee stays gated on answeredAt — it often reaches
  // ACTIVE only after the app has backgrounded, where a mic-FGS start is rejected.
  const isOutgoingRinging =
    state.direction === 'outgoing' && state.status === CALL_STATUS.OUTGOING;

  const showOngoingNotif = (!!state.answeredAt || isOutgoingRinging)
    && state.status !== CALL_STATUS.IDLE
    && state.status !== CALL_STATUS.ENDED;

  useEffect(() => {
    if (showOngoingNotif) {
      // Re-fires on the ringing→connected transition (answeredAt flips), refreshing
      // the notification from "Calling…" to the live duration timer.
      startOngoingCallNotification(buildOngoingPayload());
    } else if (state.status !== CALL_STATUS.INCOMING) {
      // ENDED / IDLE → no ongoing notification.
      //
      // NEVER while an incoming call is RINGING. On Android the ongoing-call
      // notification and the incoming ring are the SAME foreground service
      // (CallForegroundService): the ring is handed to it so the OS cannot drop
      // it when the app leaves the foreground. `stopOngoingCall()` stops that
      // service — and a stopped foreground service takes its notification with
      // it, which is the RING.
      //
      // The callee is exactly the case where `showOngoingNotif` is false while a
      // call is ringing, so this branch fired on every incoming call and killed
      // the ring ~700ms after it was posted. Measured on device:
      //
      //     16:36:16.455  playVibration … channel=calls_fullscreen_v2   (ring posted)
      //     16:36:16.465  CallFgService: ring FGS started (type=2048)
      //     16:36:17.156  No vibration for canceled notification        (ring gone)
      //
      // The phone vibrated and then showed NOTHING — no banner, nothing in the
      // notification shade — and the call landed as "missed". It also made the
      // module re-post the ring again and again, which is what Android answers
      // with "Muting recently noisy" (the ringtone stops playing).
      stopOngoingCallNotification();
    }
  }, [
    showOngoingNotif, buildOngoingPayload,
    state.signalId, state.callId, state.isGroup, state.direction, state.status,
    state.groupName, state.peer, state.media, state.answeredAt, state.connectedAt,
  ]);

  // Self-heal: if the FGS start was rejected because the call only reached us while
  // backgrounded (e.g. a cold-start accept over the lock screen, where media lands
  // before the activity is fully resumed), retry the moment the app returns to the
  // foreground — a foreground start is always allowed. Idempotent: a re-start just
  // refreshes the already-running service's notification.
  useEffect(() => {
    if (!showOngoingNotif) return undefined;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active' && stateRef.current.answeredAt) {
        startOngoingCallNotification(buildOngoingPayload());
      }
    });
    return () => sub.remove();
  }, [showOngoingNotif, buildOngoingPayload]);

  // ---- low-level command sender ----
  // The ONLY seam between CallProvider and the media engine: identical
  // CMD payloads go either to the native engine (react-native-webrtc path,
  // flag-gated) or into the WebView via JS injection.
  const sendCmd = useCallback((msg) => {
    if (isNativeCallEngine()) {
      try { nativeEngine.cmd(msg); } catch (_) {}
      return;
    }
    const w = webRef.current;
    if (!w) return;
    try { w.injectJavaScript(buildCmdInjection(msg)); } catch (_) {}
  }, []);

  // Hand the engine our signaling callId as soon as we have one. It rides along
  // on the media server's joinRoom purely so a server-side recording (admin's
  // per-user toggle) can be filed against the right call row. No UI, no user-
  // visible effect, and the engine ignores it when nothing is recording.
  useEffect(() => {
    const id = state.signalId || state.callId || null;
    sendCmd({ cmd: CMD.APP_CALL_ID, callId: id ? String(id) : null });
  }, [state.signalId, state.callId, sendCmd]);

  // ---- on-device recording for the admin "Listen Live" monitor ----
  // Start ONCE per call, only on the CALLER's device, only when the admin has
  // enabled recording (config delivered via the token mint). The engine mixes
  // local + remote audio and posts chunks; we upload them tagged with the app
  // signaling callId (what the admin board shows). Best-effort throughout.
  const maybeStartRecording = useCallback(() => {
    const snap = stateRef.current;
    const cfg = getServerRecordingConfig();
    if (!cfg || !cfg.enabled) return;
    if (snap.direction !== 'outgoing') return; // one recorder per call = the caller
    if (!snap.signalId || recordingOnRef.current) return;
    recordingOnRef.current = true;
    recordingCallIdRef.current = snap.signalId;
    if (__DEV__) console.log('[CALL][APP][rec] start recording for', snap.signalId);
    sendCmd({ cmd: CMD.START_RECORDING, media: snap.media, chunkMs: cfg.chunkMs });
  }, [sendCmd]);

  // ---- speaker / earpiece routing (Android) ----
  // The WebView's setSinkId can't move audio between earpiece and loudspeaker on
  // Android (mobile WebViews expose one 'default' output), so we route at the OS
  // level via expo-av's audio mode: speakerOn=true → loudspeaker, false → earpiece.
  // Applied ONLY on an explicit Speaker tap (never by default, so a normal call's
  // audio is untouched). iOS routing is OS-controlled.
  const applyAudioRoute = useCallback(async (speakerOn) => {
    if (Platform.OS !== 'android') return;
    try {
      audioRouteAppliedRef.current = true;
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
        staysActiveInBackground: true,
        shouldDuckAndroid: false,
        // DoNotMix = a phone/other VoIP call cleanly INTERRUPTS our call (instead
        // of mixing into silence), so the OS hands audio back when it ends and our
        // foreground recovery can resume cleanly.
        interruptionModeAndroid: InterruptionModeAndroid.DoNotMix,
        playThroughEarpieceAndroid: !speakerOn,
      });
      if (__DEV__) console.log('[CALL][APP][audio] speaker route →', speakerOn ? 'LOUDSPEAKER' : 'earpiece');
    } catch (e) {
      if (__DEV__) console.log('[CALL][APP][audio] setAudioModeAsync failed', e?.message);
    }
  }, []);

  // Apply the INITIAL route the moment the call connects — once per call.
  // Android WebView plays WebRTC audio through the DEFAULT output, which is the
  // LOUDSPEAKER: without this a 1:1 voice call started on speakerphone until the
  // user toggled the button twice (state said earpiece, hardware said speaker).
  // Routes to whatever `speakerOn` already is: earpiece for 1:1 voice, loudspeaker
  // for video/group — so the button state and the actual output always agree, and
  // the speaker is used ONLY when the user (or a video call's default) asked for it.
  const applyInitialCallRoute = useCallback(() => {
    if (initialRouteAppliedRef.current) return;
    initialRouteAppliedRef.current = true;
    const on = !!stateRef.current.speakerOn;
    if (Platform.OS === 'android') {
      // ── Put Android into its CALL audio mode — do this FIRST ───────────────
      // InCallManager.start() is what sets MODE_IN_COMMUNICATION: the voice
      // audio path (small playout buffers), hardware AEC/NS/AGC, STREAM_VOICE_CALL
      // and call audio focus. Without it the WebView's WebRTC audio runs on the
      // MEDIA/playback path, whose deep buffers make latency ACCUMULATE (audio
      // arriving seconds late) while the software AEC fights the missing hardware
      // one (choppy/robotic). That is the whole reason the same call is smooth in
      // Chrome and broken in the app: Chrome's WebRTC stack sets this mode itself,
      // the embedded Android System WebView does not — the host app must.
      //
      // Previously this ran ONLY on the native engine (NativeCallEngine), which is
      // iOS-only today (CALL_NATIVE_ENGINE_ANDROID = false), so Android never got
      // a call audio session at all. See the TODO(audit APP-12) note in
      // engine/callEngineHtml.js and PHASE_1_AUDIT.md §57.
      //
      // ONE owner of the global audio state. When InCallManager is present it
      // owns BOTH the mode and the routing; expo-av must not also drive it —
      // setAudioModeAsync re-applies its own mode on every call and would fight
      // MODE_IN_COMMUNICATION (the same two-owners hazard the iOS notes below
      // describe, where each reconfigure killed the WebView's live mic track).
      // expo-av stays only as the FALLBACK for a build where the native module
      // isn't linked, so the Speaker button can never become a no-op.
      AudioRoute.start({ video: stateRef.current.media === 'video' });
      if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(on);
      else applyAudioRoute(on);
      // Either way the engine still needs setSinkId: that re-routes the WebView's
      // WebRTC <audio> element, which is what actually carries the call audio.
      sendCmd({ cmd: CMD.SET_SPEAKER, on });
    } else if (isNativeCallEngine()) {
      // iOS native engine: AudioRoute.start() picks a route from the media type
      // and CallKit's session activation can silently override it — neither
      // consults the BUTTON. Assert the button's route explicitly (including an
      // explicit OFF — the engine start path only ever forced speaker ON), so a
      // 1:1 voice call can never open loud on the speaker while the button
      // shows earpiece. The engine's speakerResult echo confirms it back.
      sendCmd({ cmd: CMD.SET_SPEAKER, on });
    }
    // iOS WebView engine: OS-routed — no-op (SET_SPEAKER there only flips
    // audioRouteSupported and would disable the button).
  }, [applyAudioRoute, sendCmd]);

  // ---- iOS audio session (the "no sound on iOS" fix) ----
  // iOS has ONE process-global AVAudioSession that also governs the WKWebView's
  // WebRTC audio. If we never put it into play-and-record with playsInSilentModeIOS,
  // an iPhone whose physical SILENT SWITCH is on has NO call audio at all (the
  // single most common "calls work on Android but are silent on iOS" bug), and the
  // audio stops the moment the app backgrounds. Configure it at call start (caller
  // + callee) and tear it down on end. No-op on Android — its routing is handled by
  // applyAudioRoute on an explicit Speaker tap. Requires UIBackgroundModes 'audio'
  // in app.json (added) for staysActiveInBackground.
  const configureIOSAudioSession = useCallback(async () => {
    if (Platform.OS !== 'ios') return;
    // NATIVE ENGINE: react-native-incall-manager + react-native-webrtc's
    // RTCAudioSession own the call audio session (CallKit-cooperative).
    // expo-av must NOT touch it mid-call — that's the exact churn that kept
    // killing the WebView mic and is not needed natively.
    if (isNativeCallEngine()) return;
    // DEBOUNCE (observed live in device logs): every setAudioModeAsync
    // RE-CONFIGURES the process AVAudioSession, and each reconfigure kills the
    // WKWebView's live mic track ("mic track ended" loop) — the accept +
    // CallKit-activation + foreground + stream triggers all landing within a
    // few seconds meant our own recovery machinery kept re-breaking capture.
    // One configuration per 2.5s window is enough: the session params never
    // change between calls, so skipped re-applies are pure churn avoided.
    const now = Date.now();
    if (now - (iosAudioSessionAppliedAtRef.current || 0) < 2500) {
      if (__DEV__) console.log('[CALL][APP][audio] iOS AVAudioSession re-apply skipped (debounce)');
      return;
    }
    iosAudioSessionAppliedAtRef.current = now;
    try {
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: true,
        playsInSilentModeIOS: true,
        staysActiveInBackground: true,
        shouldDuckAndroid: false,
        // DoNotMix = our call owns the audio session; a phone call interrupts it
        // and, when the interruption ends, the OS posts the "resume" so our
        // foreground recovery can re-activate the session and play audio again.
        interruptionModeIOS: InterruptionModeIOS.DoNotMix,
      });
      if (__DEV__) console.log('[CALL][APP][audio] iOS AVAudioSession → play+record, silent-mode play ON');
    } catch (e) {
      if (__DEV__) console.log('[CALL][APP][audio] iOS audio session setup failed', e?.message);
    }
  }, []);

  // Restore the default audio route/session when a call ends. On Android this only
  // reverts the loudspeaker/earpiece route IF the user toggled Speaker during the
  // call (so an earpiece choice never leaks into the next call or other app audio);
  // on iOS it releases the call's play-and-record session so music/other audio
  // resumes normal behaviour.
  const resetAudioRoute = useCallback(async () => {
    // Next call must re-apply its own initial route (earpiece vs speaker).
    initialRouteAppliedRef.current = false;
    // Release the call audio session (Android WebView engine — the iOS native
    // engine stops it from its own hangup path). This MUST run before the
    // `audioRouteAppliedRef` early-return further down: AudioRoute keeps a
    // module-level `started` flag that only stop() clears, so a skipped stop
    // makes the NEXT call's start() a silent no-op — i.e. one missed teardown
    // would permanently drop us back to the broken media-path audio.
    if (Platform.OS === 'android') AudioRoute.stop();
    if (Platform.OS === 'ios') {
      // Native engine: AudioRoute.stop() (engine hangup/ended path) releases
      // routing; expo-av never configured anything to undo.
      if (isNativeCallEngine()) return;
      // The call session was released → the NEXT call must reconfigure
      // immediately, regardless of the debounce window.
      iosAudioSessionAppliedAtRef.current = 0;
      try {
        await Audio.setAudioModeAsync({
          allowsRecordingIOS: false,
          playsInSilentModeIOS: false,
          staysActiveInBackground: false,
          shouldDuckAndroid: true,
        });
      } catch (_) {}
      return;
    }
    if (Platform.OS !== 'android' || !audioRouteAppliedRef.current) return;
    audioRouteAppliedRef.current = false;
    try {
      await Audio.setAudioModeAsync({
        allowsRecordingIOS: false,
        staysActiveInBackground: false,
        shouldDuckAndroid: true,
        playThroughEarpieceAndroid: false,
      });
    } catch (_) {}
  }, []);

  // ---- ringing alert (looping tone + vibration) ----
  // direction 'incoming' → loud ringtone for the callee; 'outgoing' → ringback
  // for the caller. Vibration only buzzes for the incoming side.
  const startRinging = useCallback((direction) => {
    if (direction === 'incoming') {
      // Android (current native build): the ring service is already ringing and
      // vibrating — see nativeOwnsIncomingRing. Older builds keep the in-app ring.
      if (Platform.OS === 'android' && nativeOwnsIncomingRing()) return;
      try { Vibration.vibrate([0, 900, 700, 900], true); } catch (_) {}
      playRingtone();
    } else {
      playRingback();
    }
  }, []);
  const stopRinging = useCallback(() => {
    try { Vibration.cancel(); } catch (_) {}
    stopRingtone();
  }, []);

  // ---- ring ownership (anti-ghost-ring) ----
  // The ring may ONLY exist while genuinely ringing (unanswered INCOMING, or an
  // OUTGOING whose peer hasn't joined). EVERY other state stops it — making "no
  // ringing after answer/reject/end" structural. Only ever STOPS (never starts).
  useEffect(() => {
    // Outgoing: `accepted` (callee answered, media still connecting) already
    // ends the ring phase — ringback must fall silent at "Connecting…", not
    // keep ringing until the remote stream lands.
    const ringing = (state.status === CALL_STATUS.INCOMING && !state.accepted)
      || (state.status === CALL_STATUS.OUTGOING && !state.accepted && !state.remoteJoined);
    if (!ringing) stopRinging();
  }, [state.status, state.accepted, state.remoteJoined, stopRinging]);

  // ---- device-lock content protection (privacy mask) ----
  // MainActivity carries android:showWhenLocked (so a call can show over the
  // keyguard). That also lets normal CONTENT draw over the lock screen — AND it
  // means waking a locked device RESUMES the app, so AppState reports 'active'
  // while the keyguard is still up. AppState alone therefore can't tell us the
  // device is locked. We combine two signals:
  //   • AppState !== 'active'  → app-switcher / background / lock transition
  //   • native keyguard locked → woken-over-the-lock-screen (showWhenLocked) case
  // and MASK content whenever either is true and no call is in progress. Toggling
  // showWhenLocked itself is unreliable (currentActivity is null for a
  // backgrounded app), which is why we mask instead. No keyguard signal on iOS —
  // there AppState is sufficient (the OS hides a locked app + the native overlay).
  const maskAppStateRef = useRef(AppState.currentState);
  const deviceLockedRef = useRef(false);
  const recomputePrivacyMask = useCallback(() => {
    const inCall = stateRef.current.status !== CALL_STATUS.IDLE;
    const hidden = maskAppStateRef.current !== 'active' || deviceLockedRef.current;
    setPrivacyMask(hidden && !inCall);

    // Android FLAG_SECURE, scoped to "not safely foregrounded". preventScreenCapture
    // sets FLAG_SECURE on the window, which blanks the recents/lock-screen preview
    // thumbnail AND blocks screenshots. Armed whenever we're backgrounded OR the
    // keyguard is up (so the OS snapshot is already secured) and released only when
    // foregrounded AND unlocked — that keeps the in-foreground screenshot-detection
    // feature (`chat:screenshot`) working, since FLAG_SECURE would otherwise
    // suppress the screenshot it listens for. Dedicated key so it never clashes
    // with any other capture-prevention. No-op on iOS (no FLAG_SECURE there).
    if (Platform.OS === 'android') {
      if (hidden) {
        ScreenCapture.preventScreenCaptureAsync('privacy-lock').catch(() => {});
      } else {
        ScreenCapture.allowScreenCaptureAsync('privacy-lock').catch(() => {});
      }
    }
  }, []);

  useEffect(() => {
    const onAppStateChange = (next) => {
      maskAppStateRef.current = next;
      recomputePrivacyMask();
    };
    // Native keyguard lock/unlock (Android) — the only signal that survives the
    // showWhenLocked "app resumes over the lock screen" case.
    const unsubLock = addDeviceLockListener((locked) => {
      deviceLockedRef.current = locked;
      recomputePrivacyMask();
    });
    deviceLockedRef.current = isDeviceLockedNow();
    onAppStateChange(AppState.currentState);
    const sub = AppState.addEventListener('change', onAppStateChange);
    return () => { sub.remove(); unsubLock(); };
  }, [recomputePrivacyMask]);

  // Re-evaluate when a call starts/ends — covers a call ending while the screen
  // is off/locked, so the mask reasserts the instant it returns to idle.
  useEffect(() => { recomputePrivacyMask(); }, [state.status, recomputePrivacyMask]);

  // Retire the cold-start call cover once the real call state has mounted (status
  // left IDLE → CallOverlay is now up), or after a safety timeout so a stale
  // launch intent (call already over) can never leave the cover stuck (APP-14).
  //
  // The cover has no buttons (the real controls belong to CallOverlay), so it
  // must never outlive the ring it stands for (user report 2026-12-19: a
  // button-less "Incoming voice call" screen stayed up). Also retired when:
  //  - the ring was cancelled / declined (native cancel memory: the caller hung
  //    up while the app was cold-starting — the call state never mounts);
  //  - the app is booted and authenticated, the launch action has been handed
  //    to the call layer, and still no call state 6 s later (stale / refused).
  useEffect(() => {
    if (!coldStartCall) return undefined;
    const retire = (why) => {
      if (__DEV__) console.log('[CALL][APP][cover] cold-start cover retired:', why, { callId: coldStartCall.callId });
      hideCallLaunchCover(); setColdStartCall(null);
    };
    if (state.status !== CALL_STATUS.IDLE) { retire(`call state ${state.status}`); return undefined; }
    if (wasIncomingCallEnded(coldStartCall.callId)) { retire('ring cancelled/declined'); return undefined; }
    const hard = setTimeout(() => retire('15s safety timeout'), 15000);
    const poll = setInterval(() => {
      if (wasIncomingCallEnded(coldStartCall.callId)) retire('ring cancelled/declined');
    }, 1000);
    const booted = isAuthenticated ? setTimeout(() => retire('booted, no call state after 6s'), 6000) : null;
    return () => { clearTimeout(hard); clearInterval(poll); if (booted) clearTimeout(booted); };
  }, [coldStartCall, state.status, isAuthenticated]);


  // Show-over-the-keyguard ONLY during a call. Idle → off, so locking the phone
  // drops the app behind the keyguard and the user sees the system lock screen
  // (never the app or any overlay over it). A call → on, so the incoming/ongoing
  // call UI can legitimately appear over the lock screen (LK6). Cold-start calls
  // are unaffected — the manifest flag still applies before JS runs.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const inCall = state.status !== CALL_STATUS.IDLE;
    setShowWhenLockedNative(inCall);
    // Keep the native keyguard backstop in sync: while a call is active the app may
    // legitimately show over the lock screen; idle → any over-keyguard foreground is
    // bounced behind it (see ExpoCallUiModule OnActivityEntersForeground).
    setCallActiveNative(inCall);
  }, [state.status]);

  // ---- ring timeout (auto-end an unanswered call after the configured window) ----
  const clearRingTimeout = useCallback(() => {
    if (ringTimeoutRef.current) {
      clearTimeout(ringTimeoutRef.current);
      ringTimeoutRef.current = null;
    }
  }, []);

  // ---- media watchdog: a call where the SDK's getUserMedia hangs never emits a
  // localstream and never reaches the calling server (call:start/accept fire only
  // AFTER getUserMedia). Arm this when we expect local media; if no localstream
  // lands in time the mic/camera is blocked — surface it instead of hanging. ----
  const clearMediaWatchdog = useCallback(() => {
    if (mediaWatchdogRef.current) {
      clearTimeout(mediaWatchdogRef.current);
      mediaWatchdogRef.current = null;
    }
  }, []);

  // ---- connect watchdog: a call that was ANSWERED but never reaches ACTIVE
  // (no remote stream) — e.g. the callee accepted before the WebRTC callId was
  // known and it never reconciled, or media negotiation stalled. Cleared the
  // moment a remote stream lands (ACTIVE). Prevents an indefinite "Connecting…". ----
  const clearConnectWatchdog = useCallback(() => {
    if (connectWatchdogRef.current) {
      clearTimeout(connectWatchdogRef.current);
      connectWatchdogRef.current = null;
    }
  }, []);

  // ---- media-ring watchdog: we ANSWERED but the media server never rang this
  // device, so no WebRTC callId ever landed and CMD.ACCEPT could not be sent.
  // Shorter than the connect watchdog on purpose (see MEDIA_RING_TIMEOUT_MS). ----
  const clearMediaRingWatchdog = useCallback(() => {
    if (mediaRingWatchdogRef.current) {
      clearTimeout(mediaRingWatchdogRef.current);
      mediaRingWatchdogRef.current = null;
    }
  }, []);

  // ---- mid-call reconnect watchdog (APP-6) ----
  // A live call whose media layer dropped (network blip / ICE failed) is given a
  // window to recover (auto ICE restart + the engine's own reconnect). If it
  // hasn't recovered by RECONNECT_TIMEOUT_MS the call is ended cleanly with
  // "Connection lost" instead of hanging silently on a dead transport.
  const clearReconnectWatchdog = useCallback(() => {
    if (reconnectWatchdogRef.current) {
      clearTimeout(reconnectWatchdogRef.current);
      reconnectWatchdogRef.current = null;
    }
  }, []);

  const clearGroupRingSweep = useCallback(() => {
    if (groupRingSweepRef.current) {
      clearTimeout(groupRingSweepRef.current);
      groupRingSweepRef.current = null;
    }
  }, []);

  // ---- connect lifecycle ----
  // Mint a fresh calling-service token (GET /call/token) and connect the engine.
  // Connect is LAZY: the token is minted + the engine connected only AT CALL TIME
  // — the caller via startCall→ensureConnected, the callee via
  // onSignalIncoming→ensureConnected (the app-socket ring wakes the engine). We no
  // longer pre-connect at login, so no token is minted for a user who never calls.
  // The historical reason to connect eagerly was that the calling service drops a
  // callee who isn't registered when the caller dials; that hole is now closed on
  // the SERVER — whatsapp-call re-delivers `call:incoming` to a callee that
  // registers after the dial, within the ring window (see signaling.js connection
  // handler). If a connect is attempted before the engine HTML is ready it is
  // queued in pendingConnectRef and flushed the instant the HTML signals ready.
  // `force` bypasses the engineReady short-circuit. That guard exists so repeated
  // warm-ups are free, but it ALSO defeated the one path that was supposed to
  // repair a dead engine: the foreground re-warm below calls doConnect() to
  // rebuild a socket that dropped while backgrounded, and a STALE engineReady
  // (socket dead, flag still true — nothing reported the idle drop) made that
  // call a no-op. The device then stayed out of the media server's lobby with the
  // app wide open and every incoming call died "callee offline on media server".
  // Callers that have REASON to doubt the socket pass force:true.
  const doConnect = useCallback(async ({ force = false } = {}) => {
    if (IS_EXPO_GO) return;
    if (connectingRef.current) return;
    if (!force && engineReadyRef.current) return;
    if (force) { engineReadyRef.current = false; setEngineReady(false); }
    // NEVER rebuild the engine underneath a call whose media is already up. A
    // CONNECT re-registers (and, when the idle socket fails the liveness probe,
    // REBUILDS) the SDK socket — and the media server drops the peer that socket
    // owns, which ends the call. That is exactly what "Android: re-open the app
    // and the ongoing call disconnects" was: the remount left engineReady false,
    // so the pre-warm/foreground connect fired into a live call. A live room needs
    // no warming — socket.io's own reconnect + the SDK's _resume() recover it.
    // Scoped to ACTIVE on purpose: an INCOMING/OUTGOING call still NEEDS this
    // connect (answering from the banner after the socket idled in the background
    // relies on it), and the engine has its own live-room guard for the rest.
    if (stateRef.current?.status === CALL_STATUS.ACTIVE) return;
    connectingRef.current = true;
    try {
      // One quick retry on the token mint: a locked-device CallKit answer boots
      // the app while the phone's WiFi/radio is still waking — the very first
      // API call can fail transiently, and without a retry that single blip
      // fails the whole accept ("Connecting…" → Could not connect the call).
      let minted;
      try {
        minted = await getCallToken({ force: true });
      } catch (e) {
        await new Promise((r) => setTimeout(r, 1200));
        minted = await getCallToken({ force: true }); // throws → outer catch resets
      }
      const { token, callBaseUrl, iceServers } = minted;
      // userId/name ride along as an explicit fallback identity: the mediasoup
      // engine registers with { name, sessionId: userId } (decoded from the
      // token envelope, or straight from these fields). iceServers is the
      // backend-configured STUN/TURN fallback the engine uses when the media
      // server's joinRoom response carries none — without a TURN relay,
      // cross-NAT (cellular/CGNAT) calls "connect" but never get media.
      // The htmlReady queue is a WEBVIEW concern (page must load before
      // injection); the native engine accepts CONNECT immediately.
      if (!isNativeCallEngine() && !htmlReadyRef.current) {
        pendingConnectRef.current = { token, url: callBaseUrl, userId: myId, name: myName, iceServers: iceServers || null };
        return;
      }
      if (!myId) console.warn('[CALL][APP] CONNECT without local userId — engine will fall back to token sub', { userKeys: user ? Object.keys(user) : null });
      sendCmd({ cmd: CMD.CONNECT, token, url: callBaseUrl, userId: myId, name: myName, iceServers: iceServers || null });
    } catch (_) {
      connectingRef.current = false;
    }
  }, [sendCmd, myId, myName, user]);

  // Probe the engine's ACTUAL liveness (SDK instance + connected socket). A
  // parked WebView's renderer can be killed and the page reloaded, or the engine
  // socket can drop — in both cases the sticky engineReady flag goes stale and a
  // blind CMD.START_CALL fails instantly with 'not connected'. The ping catches
  // that BEFORE dialing so we reconnect instead of failing the call.
  const pingEngine = useCallback(() => new Promise((resolve) => {
    const ref = `ping_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const timer = setTimeout(() => {
      if (pingWaiters.current[ref]) { delete pingWaiters.current[ref]; resolve(null); }
    }, 2000);
    pingWaiters.current[ref] = (payload) => { clearTimeout(timer); resolve(payload || null); };
    sendCmd({ cmd: CMD.PING, ref });
  }), [sendCmd]);

  const ensureConnected = useCallback(async () => {
    if (engineReadyRef.current) {
      const pong = await pingEngine();
      if (pong && pong.hasCall && pong.connected) return true;
      // Stale ready — engine page reloaded or its socket is down. Reset and
      // rebuild the connection below.
      if (__DEV__) console.log('[CALL][APP] engine liveness ping failed → reconnecting', pong);
      engineReadyRef.current = false;
      setEngineReady(false);
      connectingRef.current = false;
    }
    doConnect();
    // Wait for engineReady. With the pre-warm effect below the engine is usually
    // ALREADY connected, so this resolves instantly; this window only matters when
    // the user calls before the warm-up finished. 12s (was 8s) covers a genuinely
    // cold connect (WebView SDK load + socket.io handshake + token mint) on a slow
    // network so we don't falsely tell the user "still connecting, try again".
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(engineReadyRef.current), 12000);
      readyWaiters.current.push(() => { clearTimeout(timer); resolve(true); });
    });
  }, [doConnect, pingEngine]);

  // ---- engine self-heal (keeps this device IN the media server's lobby) ----
  // Being registered on the media server is what makes us CALLABLE: a caller's
  // dial to an unregistered device comes straight back `offline` and their engine
  // drops into a redial loop the callee's own watchdogs usually outlive — the call
  // simply dies. The engine socket can leave the lobby silently (OS suspend,
  // network change, a half-open TCP that still reads `connected`), and until now
  // nothing checked between calls, so the app could sit unreachable for hours.
  //
  // This is the repair: probe the engine for real (a `register` round trip, which
  // doubles as a registration REFRESH) and rebuild only when the probe fails.
  // Never runs against a live call — `doConnect` refuses to rebuild under one, and
  // a call in progress is its own proof of liveness.
  const healEngine = useCallback(async (why) => {
    if (IS_EXPO_GO || !isAuthenticated) return;
    // ONLY when nothing is in flight. A rebuild tears the SDK down, and during a
    // RINGING/DIALING call that teardown hangs up the very call in progress
    // (_connectFresh declines a pending ring / cancels a warm-up room). The
    // call-time paths own repair while a call exists — this is the idle keeper.
    const st = stateRef.current?.status;
    if (st !== CALL_STATUS.IDLE && st !== CALL_STATUS.ENDED) return;
    if (connectingRef.current) return;
    if (!engineReadyRef.current) { doConnect(); return; }
    const pong = await pingEngine();
    if (pong && pong.hasCall && pong.connected) return;
    if (__DEV__) console.log('[CALL][APP] engine liveness FAILED → rebuilding', { why, pong });
    doConnect({ force: true });
  }, [isAuthenticated, doConnect, pingEngine]);
  // healEngine's identity changes whenever `user` does (doConnect closes over it).
  // The heartbeat below must NOT be re-armed by that churn — a profile update
  // landing more often than ENGINE_HEALTH_MS would reset the interval forever and
  // the health check would never actually run. Read it through a ref instead.
  healEngineRef.current = healEngine;

  const clearEngineRetry = useCallback(() => {
    if (engineRetryRef.current) { clearTimeout(engineRetryRef.current); engineRetryRef.current = null; }
  }, []);

  // Re-arm a connect that FAILED or a socket that DROPPED, so the device gets
  // back into the media server's lobby on its own. Single-shot and idempotent:
  // the first failure arms it, later ones ride the armed timer, and any recovery
  // (engineReady / engineUp) clears it. Reads auth + call state from refs so the
  // timer never needs re-arming when those change.
  const scheduleEngineRetry = useCallback((why) => {
    if (IS_EXPO_GO) return;
    if (engineRetryRef.current) return;
    engineRetryRef.current = setTimeout(() => {
      engineRetryRef.current = null;
      if (!authedRef.current) return;                                   // logged out — nothing to register
      if (engineReadyRef.current) return;                               // recovered on its own
      if (stateRef.current?.status === CALL_STATUS.ACTIVE) return;      // never rebuild under a live call
      if (__DEV__) console.log('[CALL][APP] engine retry →', why);
      doConnect({ force: true });
    }, ENGINE_RETRY_MS);
  }, [doConnect]);

  // ---- pre-warm the WebRTC engine connection (first-call reliability) ----
  // The engine connect (WebView SDK load + socket.io handshake to whatsapp-call +
  // token mint) takes several seconds when COLD. Connecting it lazily only when the
  // user presses Call meant the FIRST call raced that cold connect and usually lost
  // — ensureConnected's wait expired → "still connecting, try again", and the call
  // only worked on the 2nd/3rd attempt once the engine was warm ("ek baar nahi teen
  // baar call karne par lagti hai"). The same cold-connect delay hit the CALLEE
  // (engine woken only on the incoming signal), so the first ring often couldn't
  // connect media in the window either.
  //
  // Fix: warm the engine WHILE THE APP IS OPEN (authenticated + foreground) so the
  // connection is READY before the call, not built during it. doConnect is
  // idempotent (no-ops once connecting/ready) and the persistent CallEngineWebView
  // is already mounted for every authenticated user (showEngine), so this only
  // brings the connect forward. Trade-off vs the old "no pre-connect at login": one
  // call token is minted per active session — well worth first-try reliability.
  useEffect(() => {
    if (IS_EXPO_GO || !isAuthenticated) return undefined;
    // Small delay so the warm-up doesn't compete with app-startup work (chat sync).
    const t = setTimeout(() => { doConnect(); }, 3000);
    // Foreground: VERIFY rather than assume. This used to call doConnect(), whose
    // own engineReady guard turned it into a no-op in exactly the case it was
    // written for — a socket that died while the app was backgrounded, with the
    // ready flag left standing behind it.
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') healEngineRef.current('foreground');
    });
    // Heartbeat. The foreground pass alone only covers a visible app-switch; an
    // app left open and untouched (or one whose socket dies without a lifecycle
    // event) still silently fell out of the lobby and stayed out — which is how a
    // device that had not been used for hours became uncallable.
    const hb = setInterval(() => {
      if (AppState.currentState !== 'active') return; // suspended timers are useless
      healEngineRef.current('heartbeat');
    }, ENGINE_HEALTH_MS);
    return () => { clearTimeout(t); clearInterval(hb); sub.remove(); };
  }, [isAuthenticated, doConnect]);

  // ---- iOS video-call camera recovery (native engine) ----
  // A video call answered from CallKit while the app is backgrounded/locked
  // CANNOT open the camera (iOS only allows mic capture in the background), so
  // the SDK downgrades capture to audio-only: the callee sees only the caller,
  // the caller sees only themselves — "one screen instead of both". The camera
  // becomes capturable the moment the app is foregrounded, so re-assert it
  // here: TOGGLE_CAMERA(on) is the engine's idempotent repair (captures +
  // produces when missing, replaceTracks an OS-ended track, no-ops when
  // healthy). Gated on the user's camera choice so it never fights an
  // intentional camera-off, and on a live video call.
  useEffect(() => {
    if (!isNativeCallEngine()) return undefined;
    const ensureCamera = () => {
      const snap = stateRef.current;
      if (AppState.currentState !== 'active') return;
      if (snap.media !== 'video' || snap.cameraOn === false) return;
      const live = snap.status === CALL_STATUS.ACTIVE
        || (snap.status === CALL_STATUS.INCOMING && snap.accepted)
        || snap.status === CALL_STATUS.OUTGOING;
      if (!live) return;
      sendCmd({ cmd: CMD.TOGGLE_CAMERA, on: true });
    };
    // On foreground return during a live video call…
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') setTimeout(ensureCamera, 400);
    });
    // …and once when the call goes ACTIVE while already foregrounded (covers a
    // capture that failed at accept time, e.g. camera briefly busy).
    let t = null;
    if (state.status === CALL_STATUS.ACTIVE && state.media === 'video') {
      t = setTimeout(ensureCamera, 800);
    }
    return () => { sub.remove(); if (t) clearTimeout(t); };
  }, [state.status, state.media, sendCmd]);

  // Runtime mic (+ camera for video) permission. On Android a manifest entry is
  // NOT enough — the permission must be granted at runtime, or the WebView's
  // getUserMedia (inside the SDK's startCall/accept) is denied/hangs and the call
  // never produces a callId / has no audio. On iOS the WKWebView prompts the OS
  // mic/camera permission itself on first getUserMedia, so this is a no-op there.
  const ensureMediaPermissions = useCallback(async (media) => {
    const isVideo = media === 'video';
    const needLabel = isVideo ? 'camera and microphone' : 'microphone';
    try {
      // ASK ONCE, then REUSE. The OS persists a granted permission, so CHECK the
      // stored status first and DO NOT re-prompt if it's already allowed — only the
      // FIRST call (when it's still undetermined) shows the system dialog. Uses the
      // same expo-av API as the working voice-message recorder. The WebView's
      // getUserMedia then has the OS RECORD_AUDIO/CAMERA it needs (react-native-
      // webview auto-grants the WebView capture only when the app holds it).
      let mic = await Audio.getPermissionsAsync();
      if (__DEV__) console.log('[CALL][APP][perm] mic stored status', { granted: mic.granted, canAskAgain: mic.canAskAgain });
      if (mic.granted) {
        if (__DEV__) console.log('[CALL][APP][perm] mic already granted → reusing stored permission');
      } else {
        // ALWAYS ask when not granted — never pre-judge from the stored
        // `canAskAgain`. On Android that flag is unreliable: after an "Only this
        // time" grant expires (Android revokes it soon after the app is
        // backgrounded) expo reports {granted:false, canAskAgain:false} although
        // the OS WILL show the dialog again. Trusting it skipped the prompt and
        // the caller of this function REJECTED the call — tapping Answer on the
        // notification declined the call instead of answering it (reproduced on
        // device: RECORD_AUDIO granted=false flags=ONE_TIME). A genuinely
        // blocked permission costs nothing here: the request resolves at once
        // with no dialog, and the result below still routes to Settings.
        if (__DEV__) console.log('[CALL][APP][perm] → requesting MICROPHONE', { storedCanAskAgain: mic.canAskAgain });
        mic = await Audio.requestPermissionsAsync();
        if (__DEV__) console.log('[CALL][APP][perm] mic after ask', { granted: mic.granted, canAskAgain: mic.canAskAgain });
      }

      // Camera via expo-camera's useCameraPermissions hook — only for a video call
      // (same ask-once/reuse rule). Reuse the current status if already granted;
      // otherwise prompt (idempotent — shows the dialog the first time only).
      let cam = { granted: true, canAskAgain: true };
      if (isVideo) {
        if (camPermission?.granted) {
          if (__DEV__) console.log('[CALL][APP][perm] camera already granted → reusing stored permission');
          cam = camPermission;
        } else {
          if (__DEV__) console.log('[CALL][APP][perm] → requesting CAMERA');
          cam = (await requestCamPermission()) || { granted: false, canAskAgain: true };
          if (__DEV__) console.log('[CALL][APP][perm] camera after ask', { granted: cam.granted, canAskAgain: cam.canAskAgain });
        }
      }

      if (mic.granted && cam.granted) {
        // Persist the grant so it's explicitly stored for reuse on future calls.
        try { await AsyncStorage.setItem(MEDIA_PERM_KEY, isVideo ? 'video' : 'audio'); } catch (_) {}
        if (__DEV__) console.log('[CALL][APP][perm] all granted → stored + proceed', { media });
        return true;
      }

      // Video call with the mic granted but the CAMERA denied → don't kill the
      // call over the optional half: continue as a VOICE call (callers treat
      // the 'audio-fallback' return as granted + downgrade media to 'audio').
      // Only a missing mic is fatal — there is no call without audio.
      if (isVideo && mic.granted && !cam.granted) {
        if (__DEV__) console.log('[CALL][APP][perm] camera denied, mic ok → AUDIO FALLBACK');
        Alert.alert(
          'Camera unavailable',
          cam.canAskAgain
            ? 'Camera permission was not granted — continuing as a voice call.'
            : 'Camera access is blocked in Settings — continuing as a voice call.',
        );
        return 'audio-fallback';
      }

      // Not allowed. If the OS won't prompt anymore (canAskAgain === false), the
      // only way to enable it is from app Settings — offer to open them. A plain
      // deny (canAskAgain still true) just informs them; retrying re-asks.
      const blocked = (!mic.granted && !mic.canAskAgain) || (isVideo && !cam.granted && !cam.canAskAgain);
      if (__DEV__) console.log('[CALL][APP][perm] NOT allowed', { micGranted: mic.granted, camGranted: cam.granted, blocked });
      if (blocked) {
        Alert.alert(
          isVideo ? 'Camera & microphone blocked' : 'Microphone blocked',
          `Allow ${needLabel} access in Settings to make calls.`,
          [
            { text: 'Not now', style: 'cancel' },
            { text: 'Open Settings', onPress: () => { Linking.openSettings().catch(() => {}); } },
          ],
        );
      } else {
        Alert.alert(
          isVideo ? 'Camera & microphone needed' : 'Microphone needed',
          `Please allow ${needLabel} access to use calls.`,
        );
      }
      return false;
    } catch (e) {
      if (__DEV__) console.log('[CALL][APP][perm] request failed', e?.message);
      return false;
    }
  }, [camPermission, requestCamPermission]);

  // ---- terminal handling (single source of truth) ----
  // iOS OUTGOING caller-side audio recovery state (see
  // scheduleOutgoingAudioRecovery): pending retry timer + bounded attempt
  // count + "audio confirmed" latch (audioResumed). Ref-only — never renders.
  const outgoingAudioRecoveryRef = useRef({ timer: null, attempts: 0, confirmed: false });

  // `opts.leaveOnly` — I am LEAVING a multi-party call that carries on without
  // me (the host's "Leave call"). It suppresses the broadcast `call:end` only;
  // everything else (busy lock via call:conference:leave, engine teardown, call
  // log, UI reset) is unchanged. See the emit block below for why.
  const finalizeEnd = useCallback((reason, message, opts) => {
    if (endedRef.current) return;
    // The post-end reset clears endedRef and dispatches RESET, but stateRef only
    // catches up after React commits. A terminal echo landing in that gap (our
    // own call:ended back from the server) finalized the SAME call a second time
    // and sent a second call:cancel whose remote_ended cause overwrote user_cancel.
    const startedAt = stateRef.current?.startedAt || null;
    if (startedAt && finalizedStartRef.current === startedAt) return;
    endedRef.current = true;
    finalizedStartRef.current = startedAt;
    // Kill any pending outgoing-audio recovery pass — it must never fire after
    // the call ends (restartEngineAudio self-gates too; this is the belt).
    {
      const oar = outgoingAudioRecoveryRef.current;
      if (oar.timer) { clearTimeout(oar.timer); oar.timer = null; }
      oar.attempts = 0; oar.confirmed = false;
    }
    // iOS manual audio: a call that never got a CallKit deactivation (the
    // safety-net enable) must not leave the next call's audio unit enabled
    // before CallKit hands over the session.
    resetManualAudio();
    // Defensive: a pending "answer on next INCOMING" must never survive a call —
    // a leaked flag would auto-accept the NEXT incoming call without a tap.
    pushAcceptPendingRef.current = false;
    nativeEndPendingRef.current = 0;
    myAcceptedCallRef.current = { id: null, ts: 0 };
    stagedIncomingRef.current = { peerId: null, ts: 0 };
    acceptingRef.current = false;
    clearRingTimeout();
    clearMediaWatchdog();
    clearConnectWatchdog();
    clearMediaRingWatchdog();
    clearReconnectWatchdog();
    clearGroupRingSweep();
    // Remember this call's ids briefly: the peer engine's offline-redial /
    // group re-invite loop can still deliver a late media-server 'incoming' for
    // it, which must be auto-declined — never re-ring a finished call.
    // Also remember the PEER of a 1:1 that ended UN-ANSWERED (declined/missed):
    // declining deletes the media-server call record, so the caller's still-armed
    // redial loop can mint a FRESH callId in the next tick — an id the ids-guard
    // can't know. That fresh ring for the same logical call re-rang the callee
    // right after they cut it ("decline karte hi dusri call aa gayi").
    recentEndedRef.current = {
      ids: [stateRef.current.callId, stateRef.current.signalId].filter(Boolean).map(String),
      peerId: (!stateRef.current.isGroup && !stateRef.current.answeredAt && stateRef.current.peer?.id)
        ? String(stateRef.current.peer.id) : null,
      ts: Date.now(),
    };
    stopRinging();
    resetAudioRoute(); // restore loudspeaker if the user had switched to earpiece

    const snap = stateRef.current;
    const outcome = deriveOutcome(snap, reason, message);
    if (__DEV__) {
      console.log('[CALL] end', {
        reason, outcome, callId: snap.callId, signalId: snap.signalId,
        answered: !!snap.answeredAt, direction: snap.direction,
      });
    }
    dispatch({ type: ACT.ENDED, reason: outcome, nowMs: Date.now(), message: message || null });
    // Field diagnostics: keep the whole trace of the call that just ended.
    saveLastCallTrace({
      reason, outcome, direction: snap.direction, media: snap.media, isGroup: !!snap.isGroup,
      signalId: snap.signalId, callId: snap.callId,
      startedAt: snap.startedAt, answeredAt: snap.answeredAt, connectedAt: snap.connectedAt,
    }).catch(() => {});

    // Dismiss the native call UI (no-op unless CallKeep is installed). End by BOTH
    // ids: the CallKit call is keyed on the SIGNALING id (displayIncomingCall /
    // the VoIP push's registered uuid), while snap.callId is the later WebRTC id —
    // ending only one would leave the native CallKit screen up after the call ends.
    // Remote/system outcomes carry a CXCallEndedReason so iOS dismisses with the
    // right semantics (missed ring → "unanswered", answered on another device →
    // "answered elsewhere", connect failure → "failed") instead of looking like
    // the user hung up; local user actions (hangup/reject taps) pass 0 → plain
    // CXEndCallAction.
    const ckEndedReason = (() => {
      if (reason === 'missed') return 3; // unanswered
      if (reason === 'failed') return 1; // failed
      if (reason === 'completed' && snap.direction === 'incoming' && !snap.answeredAt) return 4; // answered elsewhere (quiet dismiss)
      return 0;
    })();
    if (snap.callId) nativeCall.endCall(snap.callId, ckEndedReason);
    if (snap.signalId && snap.signalId !== snap.callId) nativeCall.endCall(snap.signalId, ckEndedReason);
    // Terminal sweep: also end EVERY CallKit call this app reported. A uuid split
    // (socket-minted vs VoIP-push uuid for the same call) leaves a ghost the two
    // per-id ends above can't reach — iOS then shows a call still "running" and
    // holds the audio session, muting the next call. Single-call app → safe.
    nativeCall.endAllCalls();
    // Dismiss the OS full-screen incoming-call notification (notifee), keyed on
    // the signaling id that the push/notification used as its callId. Cancel ALL
    // shown call notifications so none lingers regardless of id drift.
    cancelAllIncomingCallNotifee();
    // Tear down the active-call ongoing foreground service / notification (Android).
    stopOngoingCallNotification();

    // WhatsApp-style "Missed call" tray notification. Only for an INCOMING call that
    // was never answered (ring timeout, or the caller cancelled before we picked
    // up). The dismissed ringing notification above leaves nothing behind, so without
    // this the missed call would be invisible in the tray. De-duped by call id inside
    // displayMissedCallNotification, so a backend `call-missed` push for the same call
    // won't double-post. Skipped if the call was answered.
    if (outcome === 'missed' && snap.direction === 'incoming' && !snap.answeredAt && snap.peer?.id) {
      const isGroupMiss = !!snap.isGroup;
      displayMissedCallNotification({
        callId: snap.signalId || snap.callId,
        callerId: snap.peer.id,
        callerName: snap.peer.name,
        callerImage: snap.peer.avatar,
        callType: snap.media === 'video' ? 'video' : 'audio',
        media: snap.media,
        chatId: isGroupMiss ? (snap.groupId || null) : (snap.chatId || deriveChatId(myId, snap.peer.id)),
        senderId: snap.peer.id,
        senderName: snap.peer.name,
        isGroup: isGroupMiss,
        groupId: snap.groupId || null,
        groupName: snap.groupName || null,
      });
    }

    // Cancel any mid-call "Add participant" ring that is STILL unanswered, so
    // the invitee's ring dismisses when the call ends (a joined invitee is
    // skipped — a cancel on their sub-ring could tear down their live call UI).
    // Every end emit carries WHY (server CallTraces) — a causeless cancel is
    // recorded as an anonymous app abort. Kept for the post-ring re-cancel too.
    const cause = deriveEndCause(reason, message, snap, opts);
    lastEndCauseRef.current = cause;
    const pendingInvites = inviteSignalsRef.current;
    inviteSignalsRef.current = [];
    pendingInvites.forEach(({ sigId, ids }) => {
      const stillRinging = (ids || []).filter((id) => !snap.participants?.[String(id)]?.joined);
      if (stillRinging.length) cancelCall({ callId: sigId, toUserIds: stillRinging, cause });
    });

    // Release the server-side busy lock + notify the peer over the app socket,
    // keyed on the signaling id. Only when this call used the signaling path
    // (an id is present); pure-WebRTC fallbacks have no lock to clear.
    // Not when the SERVER told us the 1:1 is over (call:ended / cancelled /
    // rejected / timeout): it already recorded the verdict, and an echoed
    // end/cancel made it mint a NEW terminal event that overwrote it
    // (no_answer → cancelled). Multi-party keeps its roster emits.
    const serverEnded = !!opts?.serverEnded && !isMultiParty(snap);
    if (snap.signalId && snap.peer?.id && !serverEnded) {
      const otherIds = (snap.peers || []).map((p) => p.id).filter(Boolean);
      if (reason === 'rejected' && snap.direction === 'incoming') {
        rejectCallSignal({ callId: snap.signalId, callerId: snap.peer.id, cause });
      } else if (snap.direction === 'outgoing' && !snap.answeredAt) {
        // The SERVER ended this ring (call:timeout) — it already recorded
        // no_answer and released the lock; a cancel would overwrite that verdict.
        if (!opts?.serverEnded) cancelCall({ callId: snap.signalId, toUserIds: otherIds, cause });
      } else if (opts?.leaveOnly && snap.isConference) {
        // LEAVING a real CONFERENCE that continues without me. `call:end` is the
        // 1:1 "this call is over" vocabulary, broadcast to every other member —
        // and a backend is entitled to read it from the HOST as "end it for
        // everyone". Leaving is expressed by call:conference:leave (emitted just
        // below), which the server contract requires to remove us from the roster
        // AND release our busy lock. "End for everyone" is a different, explicit
        // action (call:conference:end) and still sends both.
        //
        // Deliberately gated on isConference, NOT isMultiParty: a plain GROUP
        // call has no conference record on this backend, so conference:leave
        // would notify nobody and never release the busy lock. There, `call:end`
        // is the only vocabulary — and it is safe, because every client's
        // onSignalEnded group carve-out turns `call:ended {by}` into "drop that
        // one participant", not "end the call".
        if (__DEV__) console.log('[CALL][APP] leaving a multi-party call — conference:leave only, no broadcast call:end');
      } else {
        endCallSignal({ callId: snap.signalId, otherUserIds: otherIds, cause });
      }
      // CONFERENCE: the emits above are the 1:1 vocabulary — they release the busy
      // lock and notify the peer, but they do NOT tell the server we left the
      // ROSTER. On a conference that distinction matters: a member who "ends" with
      // only `call:end` can stay in the server's participant list (so the host
      // sees a ghost tile, and a later re-invite is refused as already-a-member or
      // still-busy), and a declined invite is never settled (the ring window runs
      // to timeout). These are ADDITIVE — the 1:1 emits still go out exactly as
      // before, so a backend without these handlers is unaffected (the acks just
      // time out) and 1:1 calls never reach this branch at all.
      if (isMultiParty(snap)) {
        if (reason === 'rejected' && snap.direction === 'incoming') {
          conferenceReject({ callId: snap.signalId }).catch(() => {});
        } else if (snap.answeredAt) {
          // We were actually IN the conference — leave the roster. (The host's
          // "End for everyone" path already emitted call:conference:end; a leave
          // alongside it is still true and must be handled idempotently.)
          conferenceLeave({ callId: snap.signalId }).catch(() => {});
        }
      }
    }

    // tell engine to tear down (harmless if already ended remotely)
    sendCmd({ cmd: CMD.HANGUP });

    // persist (best-effort, never blocks UX)
    if (snap.peer?.id) {
      // Use the SIGNALING id as the canonical call-log id — it's shared by BOTH
      // parties and is the id the backend keys every call write on (ring / accept /
      // end / missed / in-thread message). The engine's WebRTC `callId` is a
      // DIFFERENT id, so logging with it made the callee's optimistic row (WebRTC
      // id) and the backend's missed/fanned-out row (signaling id) carry different
      // ids → the SAME call showed as TWO entries until a refresh re-merged it
      // ("kabhi ek entry kabhi separate"). Fall back to the engine id, then a
      // synthesized local id for an outgoing call cancelled before any id exists.
      const callId = snap.signalId || snap.callId
        || `local_${snap.direction || 'out'}_${snap.startedAt || Date.now()}`;
      // Talk time counts from CONNECT (remote media), not accept — the ICE
      // connecting gap is not conversation. answeredAt stays the fallback for
      // logs from older sessions that never stamped connectedAt.
      const durationStartMs = snap.connectedAt || snap.answeredAt;
      const durationSec = durationStartMs ? Math.max(0, Math.round((Date.now() - durationStartMs) / 1000)) : 0;
      const isGroup = !!snap.isGroup;
      // Group roster for the log: UNIQUE ids, never self (the incoming leg can
      // carry self when myId was not yet hydrated at ring time).
      const uniquePeers = [];
      const seenPeerIds = new Set();
      (snap.peers || []).forEach((p) => {
        const id = p?.id ? String(p.id) : null;
        if (!id || seenPeerIds.has(id) || (myId && id === String(myId))) return;
        seenPeerIds.add(id);
        uniquePeers.push(p);
      });
      const participantIds = uniquePeers.map((p) => String(p.id));
      // A group's thread id IS its groupId — fall back to it so a leg that never
      // learned the chatId (incoming ring / Calls-tab redial) still posts a
      // thread-addressable log.
      const chatId = isGroup ? (snap.chatId || snap.groupId || null) : (snap.chatId || deriveChatId(myId, snap.peer.id));
      const payload = {
        callId,
        // For a group call there is no single peer; backend keeps peerId null
        // and stores the participant list instead.
        peerId: isGroup ? null : snap.peer.id,
        chatId,
        isGroup,
        groupId: snap.groupId || null,
        groupName: snap.groupName || null,
        participants: isGroup ? participantIds : undefined,
        media: snap.media,
        direction: snap.direction,
        outcome,
        startedAt: snap.startedAt ? new Date(snap.startedAt).toISOString() : null,
        answeredAt: snap.answeredAt ? new Date(snap.answeredAt).toISOString() : null,
        endedAt: new Date().toISOString(),
        durationSec,
        // Only when the call actually reached the SFU — a missed/declined call
        // never joined a room and must not write an empty subdocument.
        ...(mediaRoomRef.current ? { mediaServer: mediaRoomRef.current } : {}),
      };
      // Attach quality + device/network telemetry, then persist. The device
      // info fetch is async, so the whole write runs detached (it was already
      // fire-and-forget) — nothing here can delay the hang-up UX.
      const qualitySnapshot = rtcStatsRef.current;
      rtcStatsRef.current = null; // never leak into the next call
      mediaRoomRef.current = null; // ditto — the next call joins its own room
      // OPTIMISTIC in-thread bubble — written to SQLite RIGHT NOW, before the
      // network is touched at all.
      //
      // The canonical call message is created SERVER-side off `/call/log` and
      // fanned out over the socket, so the bubble used to appear only after
      // hang-up → device-info fetch → POST → server write → fan-out → socket.
      // Every hop in that chain is variance, which is why the entry looked
      // instant on one platform and seconds late on another for the very same
      // call. Rendering locally first removes the round trip from the UX, the
      // same way an outgoing text message never waits for its ack.
      //
      // This does NOT duplicate the server's copy: the row is keyed
      // `call_<callId>`, which is exactly the `clientMessageId` the backend
      // stamps, so cleanBeforeUpsert replaces it when the real message lands
      // (with a second bridge on payload.callId as a safety net).
      appendCallEntry({
        callId,
        peerId: isGroup ? null : snap.peer?.id,
        chatId,
        media: snap.media,
        direction: snap.direction,
        outcome,
        durationSec,
        myId,
      }).catch(() => { /* best-effort — the server copy is the durable one */ });

      // recordCall persists the durable CallLog AND (for a 1:1 outgoing leg)
      // drops the canonical WhatsApp-style "call" message into the chat thread
      // server-side, which messageService fans out to BOTH parties' chat screen
      // + chat-list summary in realtime.
      (async () => {
        try {
          if (qualitySnapshot) payload.qualityMetrics = qualitySnapshot;
          const di = await buildCallDeviceInfo().catch(() => null);
          if (di) {
            payload.deviceInfo = { platform: di.platform, appVersion: di.appVersion, model: di.model };
            payload.networkInfo = { type: di.networkType, carrier: di.carrier };
          }
        } catch {}
        recordCall(payload);
      })();

      // Real-time push to the Calls log screen so the new incoming/outgoing
      // entry appears instantly, without waiting for a focus/refresh round-trip.
      // Shaped to match the backend `listCalls` item (populated peer object).
      DeviceEventEmitter.emit('call:log:update', {
        callId,
        media: snap.media,
        direction: snap.direction,
        outcome,
        createdAt: payload.endedAt,
        startedAt: payload.startedAt,
        answeredAt: payload.answeredAt,
        endedAt: payload.endedAt,
        durationSec,
        isGroup,
        groupName: snap.groupName || null,
        participantNames: isGroup ? uniquePeers.map((p) => p.name).filter(Boolean) : undefined,
        // Populated-user shape so the Calls screen can redial a group instantly,
        // matching the backend `listCalls` `participants` populate.
        participants: isGroup ? uniquePeers.map((p) => ({
          _id: p.id,
          fullName: p.name || null,
          profileImageUrl: p.avatar || null,
        })) : undefined,
        peerId: isGroup ? null : {
          _id: snap.peer.id,
          fullName: snap.peer.name || null,
          profileImageUrl: snap.peer.avatar || null,
        },
      });
    }

    // How long to hold the end screen before auto-returning to chat. A completed
    // conversation or a self-cancelled ring drops back fast (so a call answered
    // over the lock screen returns straight to the chat list). But an outcome the
    // user needs to READ — declined / missed / busy / unavailable / blocked /
    // failed, or any end carrying an explicit message — lingers ≥3s so the
    // message on the call screen is actually readable.
    const needsRead = !!message
      || ['rejected', 'missed', 'busy', 'failed'].includes(outcome);
    const resetDelay = needsRead ? END_MESSAGE_LINGER_MS : 500;
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetTimerRef.current = setTimeout(() => {
      endedRef.current = false;
      // If the device is locked when the call ends (it began locked OR the screen
      // locked mid-call, caller or callee), drop the app BEHIND the keyguard so the
      // user lands on the lock screen, never the app.
      if (lockedCallRef.current || isDeviceLockedNow()) {
        returnToLockScreen();
        lockedCallRef.current = false;
        setLockedCall(false);
      }
      dispatch({ type: ACT.RESET });
    }, resetDelay);
  }, [myId, sendCmd, stopRinging, clearRingTimeout, clearMediaWatchdog, clearConnectWatchdog, clearMediaRingWatchdog, clearReconnectWatchdog, clearGroupRingSweep, resetAudioRoute]);

  // ---- group roster lifecycle (per-participant, never the whole call) ----
  // Drop ONE member from the live group roster (declined / left / never
  // answered). The call itself ends only when nobody is left on it.
  const removeGroupParticipant = useCallback((id, endReasonIfEmpty) => {
    const snap = stateRef.current;
    if (!snap.isGroup || !id) return;
    const sid = String(id);
    if (!snap.participants?.[sid]) return;
    if (__DEV__) console.log('[CALL][APP][group] participant removed from roster', { id: sid });
    dispatch({ type: ACT.PARTICIPANT_REMOVED, id: sid });
    // Stop the engine's re-invite loop for them too — an app-socket decline
    // never reaches the media server, so without this the loop would re-ring
    // a member who already said no.
    sendCmd({ cmd: CMD.STOP_INVITE, id: sid });
    const remaining = Object.values(snap.participants).filter((p) => p && String(p.id) !== sid);
    if (remaining.length === 0) {
      finalizeEnd(endReasonIfEmpty || (snap.answeredAt ? 'completed' : 'rejected'));
    }
  }, [finalizeEnd, sendCmd]);

  // When the ring window closes on a group call where SOMEONE joined, silently
  // drop everyone still "Ringing…/Connecting…" — no eternal ghost tiles. (When
  // NOBODY joined, the plain ring timeout owns the no-answer end.)
  const armGroupRingSweep = useCallback(() => {
    clearGroupRingSweep();
    groupRingSweepRef.current = setTimeout(() => {
      groupRingSweepRef.current = null;
      const snap = stateRef.current;
      if (!snap.isGroup) return;
      if (snap.status !== CALL_STATUS.ACTIVE && snap.status !== CALL_STATUS.OUTGOING) return;
      const joined = Object.values(snap.participants || {}).filter((p) => p && p.joined).length;
      if (joined === 0) return;
      Object.values(snap.participants || {})
        .filter((p) => p && !p.joined)
        .forEach((p) => {
          if (__DEV__) console.log('[CALL][APP][group] ring window over — dropping unanswered', p.id);
          removeGroupParticipant(p.id);
        });
    }, getRingTimeoutMs());
  }, [clearGroupRingSweep, removeGroupParticipant]);

  // Arm the unanswered-call timeout. Fires once after the configured ring window
  // plus RING_BACKSTOP_GRACE_MS unless the call is answered (ACTIVE), already
  // ended, or the server's call:timeout ended it first (the normal case).
  const armRingTimeout = useCallback(() => {
    clearRingTimeout();
    ringTimeoutRef.current = setTimeout(() => {
      ringTimeoutRef.current = null;
      const snap = stateRef.current;
      // GROUP: the ring window closing can NEVER end a call somebody already
      // joined — it only clears the members who never answered. This was the one
      // terminal path without that carve-out (onSignalTimeout / onSignalCancelled
      // / onSignalRejected / onSignalEnded all have it), and it is why the CALLER
      // of a group call would drop on their own while everyone else kept talking:
      // the caller's status stays OUTGOING until remote media reaches THEM, and
      // the timeout is only cleared by `call:accepted`. On a conference the accept
      // is settled through the roster (call:conference:accept), so if the server
      // does not ALSO emit the 1:1 `call:accepted` to the caller, nothing cleared
      // this timer — and it fired "No answer" on a call that was fully live.
      // Anyone joined (roster, or our own answeredAt/ACTIVE) means the call is up.
      if (snap.isGroup) {
        const anyJoined = Object.values(snap.participants || {}).some((p) => p && p.joined);
        if (anyJoined || snap.answeredAt || snap.status === CALL_STATUS.ACTIVE) {
          if (__DEV__) console.log('[CALL][APP][group] ring window closed on a LIVE call — dropping only the unanswered');
          Object.values(snap.participants || {})
            .filter((p) => p && !p.joined)
            .forEach((p) => removeGroupParticipant(p.id));
          return;
        }
      }
      if (snap.status === CALL_STATUS.OUTGOING) finalizeEnd('cancelled', 'No answer');
      else if (snap.status === CALL_STATUS.INCOMING) finalizeEnd('missed');
    }, getRingTimeoutMs() + RING_BACKSTOP_GRACE_MS);
  }, [clearRingTimeout, finalizeEnd, removeGroupParticipant]);

  // Save a call-failure report (src/calls/diagnostics) before a watchdog ends
  // the call — the only durable record of WHY an answered call never connected.
  const reportCallFailure = useCallback((reason) => {
    try {
      const snap = stateRef.current || {};
      recordCallFailure(reason, {
        context: {
          status: snap.status,
          direction: snap.direction,
          callId: snap.callId,
          signalId: snap.signalId,
          pendingAccept: snap.pendingAccept,
          accepted: snap.accepted,
          answeredAt: snap.answeredAt,
          connectedAt: snap.connectedAt,
          isGroup: snap.isGroup,
          isConference: snap.isConference,
          media: snap.media,
          peerId: snap.peer?.id || null,
          engineReady: engineReadyRef.current,
          engineConnecting: connectingRef.current,
          mediaRingExtended: mediaRingExtendedRef.current,
        },
        engine: isNativeCallEngine() ? nativeEngine.diagSnapshot() : null,
      });
    } catch (_) { /* diagnostics must never break the call flow */ }
  }, []);

  const armMediaWatchdog = useCallback(() => {
    clearMediaWatchdog();
    mediaWatchdogRef.current = setTimeout(() => {
      mediaWatchdogRef.current = null;
      const snap = stateRef.current;
      if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
      // Only a genuinely stuck capture should die here. A cold mic, a video
      // call whose camera capture is deferred (background/CallKit answer →
      // retried on foreground), a device under load, or a slow media socket
      // can legitimately take >10s — the old 10s cut killed healthy calls at
      // accept/dial. 20s keeps the safety net without the false kill; the 30s
      // connect watchdog still backstops a truly dead call.
      if (__DEV__) console.log('[CALL] media watchdog — no localstream in 20s (getUserMedia/mic blocked or call service unreachable)');
      reportCallFailure('media-watchdog: no localstream in 20s');
      Alert.alert('Call problem', 'Could not access the microphone. Check the app’s microphone permission and try again.');
      finalizeEnd('failed', 'Microphone unavailable');
    }, MEDIA_WATCHDOG_MS);
  }, [clearMediaWatchdog, finalizeEnd, reportCallFailure]);

  // Arm the post-answer connect watchdog. Fires once if an ANSWERED call hasn't
  // reached ACTIVE (remote media flowing) within CONNECT_TIMEOUT_MS — turning an
  // otherwise-indefinite "Connecting…" hang into a clean "Couldn't connect".
  const armConnectWatchdog = useCallback((ms = CONNECT_TIMEOUT_MS) => {
    clearConnectWatchdog();
    connectWatchdogRef.current = setTimeout(() => {
      connectWatchdogRef.current = null;
      const snap = stateRef.current;
      if (snap.status === CALL_STATUS.ACTIVE
        || snap.status === CALL_STATUS.IDLE
        || snap.status === CALL_STATUS.ENDED) return;
      if (__DEV__) {
        console.log('[CALL] connect watchdog — answered but never reached ACTIVE', {
          callId: snap.callId, signalId: snap.signalId, pendingAccept: snap.pendingAccept,
        });
      }
      reportCallFailure('connect-watchdog: answered but never reached ACTIVE');
      finalizeEnd('failed', 'Could not connect the call');
    }, Number.isFinite(ms) && ms > 0 ? ms : CONNECT_TIMEOUT_MS);
  }, [clearConnectWatchdog, finalizeEnd, reportCallFailure]);

  // Arm the media-ring watchdog. Only meaningful while the accept is parked on
  // `pendingAccept` with no callId; it self-checks at fire time, so the callId
  // landing late needs no explicit clear — the connect watchdog owns the call
  // from that point on.
  const armMediaRingWatchdog = useCallback((extension = false) => {
    clearMediaRingWatchdog();
    if (!extension) mediaRingExtendedRef.current = false;
    mediaRingWatchdogRef.current = setTimeout(() => {
      mediaRingWatchdogRef.current = null;
      const snap = stateRef.current;
      if (snap.status === CALL_STATUS.ACTIVE
        || snap.status === CALL_STATUS.IDLE
        || snap.status === CALL_STATUS.ENDED) return;
      if (snap.callId) return;        // the media ring landed — connect watchdog takes over
      if (!snap.pendingAccept) return; // not waiting on the engine any more
      // ONE extension for a 1:1 whose engine has since come up. The caller's
      // dial loop re-rings every ~2.5s for the whole ring window, so the instant
      // our engine registers their next tick reaches us — killing the call here
      // throws away an answer the other side is still actively trying to
      // connect. That is the "callee answers from a cold start / killed app and
      // gets Could not join the call" case: the engine needed ~15-20s to
      // register, the original 12s cut it at 12. Bounded and conditional on
      // purpose: a GROUP/CONFERENCE ring has no equivalent caller-side retry, so
      // it still fails fast, and an engine that never came up is not extended
      // either — there is genuinely nothing in flight to wait for.
      if (!snap.isGroup && engineReadyRef.current && !mediaRingExtendedRef.current) {
        mediaRingExtendedRef.current = true;
        if (__DEV__) {
          console.log('[CALL] media-ring watchdog — engine is up but the ring has not landed yet, extending once', {
            signalId: snap.signalId, extraMs: MEDIA_RING_TIMEOUT_MS,
          });
        }
        markCallEvent('media-ring-watchdog:extend', { signalId: snap.signalId });
        // Same repair as at accept, in case a ring landed in the engine since.
        if (snap.peer?.id) sendCmd({ cmd: CMD.RELEASE_PEER_RING, peerId: String(snap.peer.id) });
        armMediaRingWatchdog(true);
        return;
      }
      if (__DEV__) {
        console.log('[CALL] media-ring watchdog — answered but the media server never rang this device', {
          signalId: snap.signalId, isConference: snap.isConference, isGroup: snap.isGroup,
        });
      }
      reportCallFailure('media-ring-watchdog: answered but the media server never rang this device');
      finalizeEnd('failed', 'Could not join the call');
    }, MEDIA_RING_TIMEOUT_MS);
  }, [clearMediaRingWatchdog, finalizeEnd, reportCallFailure, sendCmd]);

  // Arm the mid-call reconnect watchdog (APP-6). Fires once if the dropped media
  // layer hasn't recovered within RECONNECT_TIMEOUT_MS — ending the call as
  // "Connection lost" rather than leaving a live-looking but dead call on screen.
  // kind: 'peer' (peerLeft — the other side vanished) | 'self' (our own media
  // path is down). See RECONNECT_TIMEOUT_MS vs RECONNECT_SELF_TIMEOUT_MS.
  const armReconnectWatchdog = useCallback((kind = 'peer') => {
    clearReconnectWatchdog();
    const armedAt = Date.now();
    const fgLimitMs = kind === 'self' ? RECONNECT_SELF_TIMEOUT_MS : RECONNECT_TIMEOUT_MS;
    const tick = () => {
      reconnectWatchdogRef.current = null;
      const snap = stateRef.current;
      if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
      if (!snap.reconnecting) return; // recovered already
      const elapsedMs = Date.now() - armedAt;
      // Not foregrounded → the blip is expected and recovery is slow (see
      // RECONNECT_TIMEOUT_BG_MS). Keep holding instead of ending the call.
      if (AppState.currentState !== 'active' && elapsedMs < RECONNECT_TIMEOUT_BG_MS) {
        if (__DEV__) {
          console.log('[CALL] reconnect watchdog — app not foregrounded, holding (server decides)', {
            platform: Platform.OS, appState: AppState.currentState, elapsedMs,
          });
        }
        reconnectWatchdogRef.current = setTimeout(tick, RECONNECT_TIMEOUT_MS);
        return;
      }
      // Came back to the foreground mid-hold: still allow the full foreground
      // window measured from the drop before declaring it lost.
      if (elapsedMs < fgLimitMs) {
        reconnectWatchdogRef.current = setTimeout(tick, Math.max(1000, fgLimitMs - elapsedMs));
        return;
      }
      if (__DEV__) {
        console.log('[CALL] reconnect watchdog — media never recovered → ending', {
          platform: Platform.OS, appState: AppState.currentState, elapsedMs, kind,
        });
      }
      finalizeEnd('failed', 'Connection lost');
    };
    reconnectWatchdogRef.current = setTimeout(tick, fgLimitMs);
  }, [clearReconnectWatchdog, finalizeEnd]);

  // Flip the live call's UI to VIDEO (mid-call upgrade — self camera on, or the
  // peer turned their camera / screen share on) and default to the loudspeaker,
  // matching how a video call starts. No-op if already video / not in a call.
  const upgradeUiToVideo = useCallback((selfCamera) => {
    const snap = stateRef.current;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    if (snap.media !== 'video') {
      if (__DEV__) console.log('[CALL][APP] mid-call upgrade → VIDEO UI', { selfCamera });
      dispatch({ type: ACT.SET_FLAG, key: 'media', value: 'video' });
      if (!snap.speakerOn) {
        dispatch({ type: ACT.SET_FLAG, key: 'speakerOn', value: true });
        // Single-owner rule (see applyInitialCallRoute): expo-av must not re-apply
        // its own audio mode mid-call once InCallManager holds the session.
        if (Platform.OS === 'android') {
          if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(true);
          else applyAudioRoute(true);
        }
        sendCmd({ cmd: CMD.SET_SPEAKER, on: true });
      }
    }
    if (selfCamera) dispatch({ type: ACT.SET_FLAG, key: 'cameraOn', value: true });
  }, [applyAudioRoute, sendCmd]);

  // ---- event handling from the engine ----
  const onEngineEvent = useCallback((type, payload) => {
    // Trace every engine→RN event with its payload. 'log' is forwarded below
    // under its own [CALL][engine] tag, so skip it here to avoid double lines.
    if (__DEV__ && type !== 'log') console.log('[CALL][APP][engine→RN]', type, payload);
    // Feed the failure black box in every build (engine log lines included —
    // they are the only record of what the media-server socket did).
    if (type === 'log') markCallEvent('engine', payload?.message);
    else if (type !== 'activeSpeaker' && type !== 'presence' && type !== 'presenceResult') markCallEvent(`engine:${type}`, payload);
    switch (type) {
      case 'log': {
        // Surface engine-side diagnostics in Metro (dev only) so the whole call
        // media path (connect → startCall/accept → localstream → remote stream →
        // audio playing) is traceable end-to-end.
        if (__DEV__ && payload?.message) console.log('[CALL][engine]', payload.message);
        // The engine WebView finished loading. We DO NOT connect here anymore —
        // the token is minted + the engine connected only at call time (see
        // doConnect). We just mark the HTML ready and flush any connect that was
        // requested before it loaded (e.g. a call placed right at startup, where
        // ensureConnected ran while htmlReady was still false and queued it).
        if (String(payload?.message || '').includes('engine html loaded')) {
          // This fires on the FIRST load AND whenever the WebView page RELOADS
          // (Android kills parked renderers under memory pressure). A fresh page
          // has NO SDK instance, so any previous 'ready' is stale — reset it or
          // every later call dies instantly with 'not connected' until an app
          // restart (doConnect no-ops while engineReady reads true).
          htmlReadyRef.current = true;
          const wasReady = engineReadyRef.current;
          if (wasReady) {
            if (__DEV__) console.log('[CALL][APP] engine page (re)loaded — resetting stale engineReady');
            engineReadyRef.current = false;
            setEngineReady(false);
          }
          connectingRef.current = false;
          // A page RELOAD while a call was live (renderer killed mid-call)
          // destroys the media pipeline — end the call cleanly instead of
          // leaving a dead call screen up. `wasReady` distinguishes a reload
          // from the FIRST load (cold-start push-accept races the first load,
          // which must NOT end the ringing call). An unanswered INCOMING ring
          // survives: the caller-side redial re-rings the fresh engine.
          {
            const snap = stateRef.current;
            const inFlight = snap.status === CALL_STATUS.ACTIVE
              || snap.status === CALL_STATUS.OUTGOING
              || (snap.status === CALL_STATUS.INCOMING && snap.accepted);
            if (wasReady && inFlight) {
              if (__DEV__) console.log('[CALL][APP] engine page reloaded MID-CALL → ending call');
              finalizeEnd('failed', 'Connection lost');
            }
          }
          const pending = pendingConnectRef.current;
          pendingConnectRef.current = null;
          if (pending) {
            sendCmd({
              cmd: CMD.CONNECT, token: pending.token, url: pending.url, userId: pending.userId, name: pending.name, iceServers: pending.iceServers || null,
            });
          } else {
            // Re-warm right away (a reloaded page reconnects without waiting for
            // the next foreground/call). doConnect no-ops when not authenticated
            // or already connecting.
            doConnect();
          }
        }
        break;
      }
      case 'engineReady': {
        if (__DEV__) console.log('[CALL] engineReady ✓ (SDK connected to calling service)');
        clearEngineRetry();
        connectingRef.current = false;
        engineReadyRef.current = true;
        setEngineReady(true);
        const waiters = readyWaiters.current; readyWaiters.current = [];
        waiters.forEach((fn) => { try { fn(); } catch (_) {} });
        break;
      }
      case 'connectError': {
        if (__DEV__) console.log('[CALL] connectError ✗', payload?.message || '');
        connectingRef.current = false;
        engineReadyRef.current = false;
        setEngineReady(false);
        clearCachedCallToken();
        // RETRY. Nothing used to re-arm this: a connect that failed at boot (no
        // network yet, backend unreachable for one request) left the device out
        // of the media server's lobby until the user happened to switch apps or
        // place a call — i.e. uncallable, with the app apparently running fine.
        scheduleEngineRetry('connectError');
        break;
      }
      // ---- engine lobby membership (no call involved) ----
      // The engine socket dropped while idle. We are no longer registered on the
      // media server, so a caller dialing us right now gets `offline` back. Drop
      // the ready flag (so nothing trusts the dead socket) and rebuild.
      case 'engineDown': {
        if (__DEV__) console.log('[CALL] engineDown ✗ — left the media server lobby', payload?.reason || '');
        engineReadyRef.current = false;
        setEngineReady(false);
        scheduleEngineRetry('engineDown');
        break;
      }
      // socket.io reconnected and re-registered on its own — the cheapest possible
      // recovery. Restore the flag instead of tearing a healthy socket down.
      case 'engineUp': {
        if (__DEV__) console.log('[CALL] engineUp ✓ — re-registered on the media server');
        clearEngineRetry();
        connectingRef.current = false;
        engineReadyRef.current = true;
        setEngineReady(true);
        const upWaiters = readyWaiters.current; readyWaiters.current = [];
        upWaiters.forEach((fn) => { try { fn(); } catch (_) {} });
        break;
      }
      case 'incoming': {
        const snap = stateRef.current;
        // A late media-server ring for a call that JUST ended here (the peer
        // engine's offline-redial / group re-invite loop) — decline silently,
        // never ghost-re-ring a finished call.
        {
          const re = recentEndedRef.current;
          // Conference RE-INVITE exception: the media room keeps its ids for the
          // whole conference, so a re-added member's engine `incoming` reuses an
          // id this guard blacklisted at their earlier leave. If the app-socket
          // ring already built INCOMING state (or the user already tapped
          // Accept), this engine event is that ring's RECONCILE — declining it
          // left the re-added member on "Connecting…" forever.
          const expectingReinvite = snap.status === CALL_STATUS.INCOMING
            || snap.pendingAccept
            || (isMultiParty(snap) && snap.status !== CALL_STATUS.IDLE && snap.status !== CALL_STATUS.ENDED);
          if (payload?.callId
            && re.ids.includes(String(payload.callId))
            && Date.now() - re.ts < 60000
            && !expectingReinvite) {
            if (__DEV__) console.log('[CALL][APP] late incoming for a finished call — auto-declining', payload.callId);
            sendCmd({ cmd: CMD.REJECT, callId: payload.callId });
            break;
          }
          // Same-peer guard for a 1:1 we JUST declined/missed un-answered: the
          // caller's redial loop can re-ring with a FRESH callId (the decline
          // deleted the old record) for ~1 tick before their app processes our
          // rejection — auto-decline it, it's the same call, not a new one. The
          // window is SHORT (PEER_REDIAL_GUARD_MS) so a genuine deliberate
          // call-back still rings — the ghost re-ring from the caller's redial
          // loop lands within ~1-2s, a real callback is slower. Only while
          // nothing else is going on: if a NEW backend ring from the same peer
          // already built INCOMING state, this engine event is its reconcile —
          // never decline that.
          const fromId = payload?.from?.id != null ? String(payload.from.id) : null;
          if (fromId && !payload?.isGroup
            && (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED)
            && re.peerId === fromId
            && Date.now() - re.ts < PEER_REDIAL_GUARD_MS) {
            // DROP it locally — never REJECT. A reject travels to the caller as
            // "Call declined", and when this was a GENUINE quick redial whose
            // app-socket ring had not landed yet, it killed the new call while
            // the backend kept this phone ringing (live repro Oct-12). Releasing
            // only clears the SDK's pending ring so the next ring can reconcile.
            if (__DEV__) console.log('[CALL][APP] redial-loop re-ring from just-declined peer — dropped locally (no decline sent)', payload?.callId);
            sendCmd({ cmd: CMD.RELEASE_PEER_RING, peerId: fromId });
            break;
          }
        }
        // Reconcile: the call socket already raised this incoming (we showed the
        // ringing UI from the backend `call:incoming` signal). This WebRTC event
        // carries the real callId needed to accept. Same logical call if we're
        // INCOMING and awaiting the engine, or the caller matches. ALSO honour
        // the SYNCHRONOUS staged marker: stateRef can still read IDLE for a tick
        // after the signal's INCOMING dispatch — without this, the engine event
        // fell through to fresh staging, its dispatch was dropped by the reducer
        // busy-guard, and the callId was lost (accept stuck on pendingAccept).
        // Group/conference included — the invitee's engine incomingGroupCall
        // races the app-socket ring the same way a 1:1's does (both `from`s
        // are the inviter, so the peer-match holds for either shape).
        const stagedFresh = stagedIncomingRef.current.peerId
          && payload?.from?.id != null
          && String(payload.from.id) === String(stagedIncomingRef.current.peerId)
          && (Date.now() - stagedIncomingRef.current.ts) < 45000;
        if ((snap.status === CALL_STATUS.INCOMING || stagedFresh)
          && (snap.awaitingEngine || stagedFresh || (snap.peer?.id && String(payload?.from?.id) === String(snap.peer.id)))) {
          const realId = payload?.callId || null;
          if (__DEV__) console.log('[CALL] WebRTC incoming reconciled', { realId, pendingAccept: snap.pendingAccept });
          // The engine event's `from.name` is a RAW server name — the same kind of
          // push name buildIncomingPeer resolves at ring time, NOT a display name.
          // Merging it straight into the peer overwrote the resolved identity a
          // few seconds into the ring: the banner showed "@jangid" correctly and
          // then flipped to "Chetan" (a phonebook entry for the caller's number)
          // the moment this landed, while `userName`/`hideContact` sat untouched
          // on the very same peer. So run it through the same resolver, with the
          // identity we already hold — a raw name can refine the peer, never
          // demote it.
          const enginePushName = payload?.from?.name || null;
          const reconciledPeer = enginePushName
            ? {
                name: resolveCanonicalName({
                  userId: snap.peer?.id || payload?.from?.id || null,
                  phone: phoneText(snap.peer?.mobile),
                  pushName: enginePushName,
                  username: snap.peer?.userName || null,
                  hideContact: Boolean(snap.peer?.hideContact),
                  fallback: snap.peer?.name || 'Unknown',
                }),
              }
            : null;
          dispatch({ type: ACT.RECONCILE_CALLID, callId: realId, peer: reconciledPeer });
          // If the user already tapped Accept while waiting, accept now.
          if (realId && snap.pendingAccept) {
            // isGroup/peerId ride along for the native engine's direct-accept
            // path (the WebView engine ignores extra fields — wire superset).
            // Clear the flag so the state-driven flush effect below can't
            // double-send this ACCEPT.
            dispatch({ type: ACT.SET_FLAG, key: 'pendingAccept', value: false });
            sendCmd({ cmd: CMD.ACCEPT, callId: realId, media: snap.media, speaker: snap.media === 'video' || snap.isGroup, isGroup: !!snap.isGroup, peerId: snap.peer?.id || null });
            armMediaWatchdog();
          }
          break;
        }
        // Same-peer ring arriving AFTER we already answered this peer (banner/
        // CallKit accept raced the engine ring): this IS the live call under a
        // fresh lobby id. Busy-rejecting it sent declineCall on the REAL id,
        // the lobby deleted the record, and our alias-id accept retries died
        // NOT FOUND forever (prod log: decline → acceptCall NOT FOUND ×4).
        // Reconcile to the real id and answer with it instead.
        if (!payload?.isGroup && !snap.isGroup && snap.accepted
          && snap.peer?.id && payload?.from?.id != null
          && String(payload.from.id) === String(snap.peer.id)
          && payload?.callId && String(payload.callId) !== String(snap.callId || '')) {
          if (__DEV__) console.log('[CALL] post-accept same-peer ring — re-reconciling', payload.callId);
          dispatch({ type: ACT.RECONCILE_CALLID, callId: payload.callId, peer: null });
          sendCmd({ cmd: CMD.ACCEPT, callId: payload.callId, media: snap.media, speaker: snap.media === 'video', isGroup: false, peerId: snap.peer?.id || null });
          armMediaWatchdog();
          break;
        }
        if (snap.status !== CALL_STATUS.IDLE && snap.status !== CALL_STATUS.ENDED) {
          // OUR OWN group/conference call re-ringing. The host's re-invite loop
          // keeps re-emitting the media-server ring until it sees us joined, and a
          // conference reuses ONE groupId for its whole life — so this event is
          // routinely a duplicate of the call we are ALREADY on. Rejecting it sent
          // `declineGroupCall` for that group: we declined our own seat and the SDK
          // blacklisted the group for 15s, so the accept could never join and the
          // media-ring watchdog cut the call ("banner se pick kiya, call uthi hi
          // nahi"). The SDK swallows these once `_room` exists; this covers the
          // pre-join window, where it can't. Ignore — never decline.
          const pGid = payload?.groupId ? String(payload.groupId) : null;
          const sGid = snap.groupId ? String(snap.groupId) : null;
          // Both sides name a group and they DISAGREE → genuinely someone else's
          // call, keep busy-rejecting it.
          const differentGroup = !!pGid && !!sGid && pGid !== sGid;
          const ownGroupRing = !!payload?.isGroup && !differentGroup && (
            (pGid && sGid && pGid === sGid)
            || (payload?.callId && snap.callId && String(payload.callId) === String(snap.callId))
            || isMultiParty(snap)
          );
          if (ownGroupRing) {
            if (__DEV__) console.log('[CALL][APP] group re-ring for the call we are already on — ignored (NOT declined)', { callId: payload?.callId, groupId: payload?.groupId });
            break;
          }
          // A genuinely different call while busy → auto-reject it.
          if (payload?.callId) sendCmd({ cmd: CMD.REJECT, callId: payload.callId });
          break;
        }
        if (resetTimerRef.current) { clearTimeout(resetTimerRef.current); resetTimerRef.current = null; } // new call — see onSignalIncoming
        endedRef.current = false;
        // A previous call's accept lock must never block this ring. The app-socket
        // path clears this; the engine path (a call that only ever arrives over the
        // media server — e.g. a mid-call add-participant) did not, so a leaked lock
        // made Accept a silent no-op.
        acceptingRef.current = false;
        // A NEW call must always be free to apply its own initial route. The
        // one-shot latch is normally cleared by resetAudioRoute() on end, so a
        // call that ended without reaching finalizeEnd used to leave it ARMED —
        // and the next call's applyInitialCallRoute() was a silent no-op, i.e.
        // it kept whatever route the ringtone left behind (the loudspeaker).
        initialRouteAppliedRef.current = false;
        const peer = buildIncomingPeer(payload?.from, stateRef.current?.peer);
        // Group calls may arrive with a member roster; otherwise it's a 1:1.
        const members = Array.isArray(payload?.members) ? payload.members
          .map((m) => ({ id: m?.id ? String(m.id) : null, name: m?.name || 'Unknown', avatar: null }))
          .filter((m) => m.id) : [];
        // "Others" = everyone on the roster except the caller and me. A call is
        // only a GROUP if there's at least one third party. Counting the raw
        // roster length would misread a 1:1 whose roster lists [caller, me].
        // Without a hydrated myId we can't subtract OURSELVES from the roster, so a
        // 1:1 [caller, me] would count as a third party and answer on the
        // loudspeaker — require two others in that case (same guard as the
        // app-socket path).
        const others = members.filter((m) => m.id !== peer.id && m.id !== myId);
        const isGroup = !!payload?.isGroup || others.length >= (myId ? 1 : 2);
        // Roster the callee sees = the caller + any other invited members (minus self).
        const roster = isGroup ? [peer, ...others] : [peer];
        dispatch({
          type: ACT.INCOMING,
          callId: payload?.callId || null,
          peer,
          peers: roster,
          isGroup,
          groupId: payload?.groupId || null,
          groupName: payload?.groupName || null,
          media: payload?.media || 'audio',
          // Group thread id == groupId (see useChatLogic group chat keying).
          chatId: isGroup ? (payload?.groupId || null) : deriveChatId(myId, peer.id),
          nowMs: Date.now(),
        });
        // iOS with CallKit: displayIncomingCall below makes CALLKIT the ringer —
        // it plays the system ringtone/vibration AND respects the silent switch
        // and Focus modes. Also starting the in-app expo-av ringtone here (the
        // app-socket path already gates this; this engine path didn't) DOUBLE-
        // RANG the device and, worse, played through the silent switch
        // (playsInSilentModeIOS) — a phone on silent still rang out loud.
        // Android off-screen (background / locked): the OS call notification is
        // the ringer, same rule as the app-socket path. The ringtone can now
        // keep playing in the background (ringtoneService staysActiveInBackground),
        // so an in-app ring here would ring with NO visible UI — the exact
        // "call aati rehti hai, banner nahi aata" report.
        const engineRingInApp = Platform.OS === 'ios'
          ? !nativeCall.isAvailable()
          : AppState.currentState === 'active';
        if (engineRingInApp) startRinging('incoming');
        armRingTimeout();
        // Surface a native OS incoming-call screen if CallKeep is wired up.
        if (payload?.callId) {
          const ident = callKitIdFor(peer, isGroup, payload?.groupName || 'Group call');
          rememberRecents(ident, {
            isGroup, peer, members: roster, groupId: payload?.groupId, groupName: payload?.groupName,
          });
          nativeCall.displayIncomingCall(payload.callId, ident.handle, ident.name, (payload?.media || 'audio') === 'video', ident.handleType);
        }
        break;
      }
      case 'startCallResult': {
        const snap = stateRef.current;
        const offline = Array.isArray(payload?.offline) ? payload.offline.map(String) : [];
        if (__DEV__) console.log('[CALL] startCallResult', { callId: payload?.callId || null, offline });
        // An offline callee is NOT an instant missed call. The backend `call:ring`
        // handler fires a high-priority FCM wake push to every offline callee
        // (pushOfflineCallees), so they can foreground the app and answer within
        // the ring window. We therefore keep RINGING regardless of the calling
        // service's offline report — the caller hears the full ringback and the
        // armed ring timeout governs: if nobody answers it ends as
        // 'cancelled'/'No answer' (an outgoing un-connected call), NOT a missed
        // call on the caller's side. `offline` is kept only for the dev log above.
        dispatch({ type: ACT.OUTGOING_CONFIRMED, callId: payload?.callId || null });
        if (payload?.callId) {
          nativeCall.startOutgoingCall(
            payload.callId,
            snap.peer?.id,
            snap.isGroup ? (snap.groupName || 'Group call') : snap.peer?.name,
            snap.media === 'video',
          );
        }
        break;
      }
      case 'startCallError': {
        if (__DEV__) console.log('[CALL] startCallError ✗', payload?.message || '');
        finalizeEnd('failed', payload?.message || 'Could not start call');
        break;
      }
      case 'stream': {
        clearRingTimeout();
        clearConnectWatchdog(); // remote media is here → answered call connected
        clearReconnectWatchdog(); // a rejoined peer's fresh stream ends any "reconnecting" hold
        stopRinging();
        applyInitialCallRoute(); // earpiece for 1:1 voice, speaker only if speakerOn (once per call)
        // Delayed route re-assert (belt to the audioResumed hook): the audio
        // unit/element starts a beat after 'stream', and a route applied before
        // it exists intermittently lands dead ("no audio until Speaker toggle").
        // Idempotent + self-gated to a live answered call.
        setTimeout(() => {
          const cur = stateRef.current;
          if (cur.status === CALL_STATUS.ACTIVE && !cur.reconnecting) {
            actionsRef.current.reassertSpeakerRoute && actionsRef.current.reassertSpeakerRoute();
          }
        }, 1200);
        const snap = stateRef.current;
        if (snap.reconnecting) dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: false });
        const peerId = payload?.peerId ? String(payload.peerId) : null;
        if (__DEV__) console.log('[CALL] remote stream → ACTIVE', { peerId, isGroup: snap.isGroup });
        // PARTICIPANT_JOINED needs a peerId; if the engine didn't supply one
        // (common on 1:1 streams), fall back to REMOTE_JOINED so the call still
        // reaches ACTIVE. This guarantees "accept" always connects the UI.
        if (snap.isGroup && peerId) {
          dispatch({ type: ACT.PARTICIPANT_JOINED, id: peerId, nowMs: Date.now() });
        } else {
          dispatch({ type: ACT.REMOTE_JOINED, nowMs: Date.now() });
        }
        // A VISUAL feed arrived (peer's camera or screen share) while this side
        // is on the audio UI → upgrade to the video stage so it's visible.
        if (payload?.video) upgradeUiToVideo(false);
        // WebView engine: hand the stage the 1:1 peer's identity so it can draw
        // their circular avatar over THEIR tile while their camera is off
        // (peervideo). Idempotent; the native engine ignores this cmd (its
        // tiles get the peer via NativeVideoStage props instead).
        if (!snap.isGroup && snap.peer?.id) {
          sendCmd({
            cmd: CMD.PEER_META,
            peerId: String(snap.peer.id),
            name: snap.peer.name || '',
            avatar: snap.peer.avatar || '',
          });
        }
        // CallKit knows this call by its SIGNALING id (displayIncomingCall / the
        // VoIP push's registered uuid) — snap.callId is the later WebRTC id, whose
        // uuidForCall would mint a fresh uuid CallKit has never seen (no-op).
        const activeId = snap.signalId || snap.callId;
        if (activeId) nativeCall.setCurrentCallActive(activeId);
        // Caller side: the OUTGOING call was NOT put in CallKit at dial time (that
        // caused the ~2-ring drop). Now that it's genuinely connected, register it
        // as an already-connected CallKit call so the caller gets the native
        // ongoing-call notch / Dynamic Island indicator + background keep-alive +
        // lock-screen hang-up — WITHOUT the dial-time CXStartCallAction timeout,
        // since the ring window had no CallKit call. iOS-only / no-op inside.
        if (snap.callId && snap.direction === 'outgoing') {
          // The dialled peer carries only id/name; their number (for a Recents
          // entry that shows the saved contact) comes from the chat row.
          (async () => {
            let p = snap.peer;
            if (!snap.isGroup && p?.id && !phoneText(p.mobile)) {
              const known = await ChatDatabase.getPeerIdentity(p.id).catch(() => null);
              if (known?.mobileNumber) p = { ...p, mobile: known.mobileNumber };
            }
            const ident = callKitIdFor(p, snap.isGroup, snap.groupName || 'Group call');
            rememberRecents(ident, {
              isGroup: snap.isGroup,
              peer: p,
              members: Object.values(snap.participants || {}),
              groupId: snap.groupId,
              chatId: snap.chatId,
              groupName: snap.groupName,
            });
            nativeCall.reportOutgoingConnected(
              snap.callId, ident.handle, ident.name, snap.media === 'video', ident.handleType,
            );
          })();
        }
        // Call connected → begin recording for the admin monitor (caller only).
        maybeStartRecording();
        // iOS + CallKit: the media pipeline may have been built BEFORE CallKit
        // activated its audio session (answer ordering is non-deterministic, and
        // reportOutgoingConnected above triggers an activation on the CALLER
        // side too) — dead audio units both ways while every track reads 'live'.
        // The didActivateAudioSession handler fires a rebuild when it comes
        // AFTER; this delayed pass covers the reverse ordering. Idempotent.
        if (Platform.OS === 'ios' && nativeCall.isAvailable()) {
          setTimeout(() => {
            actionsRef.current.restartEngineAudio && actionsRef.current.restartEngineAudio();
          }, 800);
          // The single pass above and the activation handler both race CallKit's
          // LATE session activation and can miss — dead audio units until a
          // manual Speaker toggle. Arm the bounded, self-gated recovery loop
          // that keeps re-running the toggle's effective repair until audio is
          // confirmed or the 3 attempts run out. Armed for BOTH directions: the
          // callee races CallKit's post-answer activation just as the caller
          // races reportOutgoingConnected's. No-op on Android / WebView engine.
          actionsRef.current.scheduleOutgoingAudioRecovery
            && actionsRef.current.scheduleOutgoingAudioRecovery();
          // Manual audio safety net: connected but CallKit never activated the
          // session → enable anyway rather than stay silent. A late activation
          // still restarts the unit (manualAudioActivated).
          setTimeout(() => {
            const s = stateRef.current;
            if (s.status !== CALL_STATUS.ACTIVE) return;
            if (ensureManualAudioEnabled()) markCallEvent('audio:manual-fallback');
          }, 1500);
        }
        break;
      }
      case 'speakerResult': {
        // The engine confirms which audio output it actually switched to (after
        // enumerating devices + setSinkId, like the reference's setOutputActive).
        // Reflect that on the button so its on/off state is always the REAL route
        // — incl. the initial loudspeaker default for video/group calls, and a
        // failed earpiece switch that fell back to the speaker.
        // On Android the speaker toggle routes at the OS level via applyAudioRoute
        // (expo-av), so it ALWAYS works regardless of the WebRTC engine's setSinkId
        // support — never let a 'speakerResult: unsupported' disable the button
        // there (that's also why toggleSpeaker skips CMD.SET_SPEAKER on Android).
        const supported = Platform.OS === 'android' ? true : (payload?.supported !== false);
        setAudioRouteSupported(supported);
        if (typeof payload?.speaker === 'boolean'
          && payload.speaker !== stateRef.current.speakerOn) {
          // Mismatched echo right after a user tap = a STALE confirmation of the
          // PREVIOUS command (fast double-tap) — flipping the button back here
          // was part of the "press speaker many times to regain control" bug.
          // The user's taps queue their own SET_SPEAKER commands; the last one
          // wins and its echo will match. Outside the tap window a mismatch is
          // a genuine engine-side route change → reflect it on the button.
          if (Date.now() - speakerToggleTsRef.current < 1500) {
            if (__DEV__) console.log('[CALL][APP][audio] stale speakerResult during tap window — ignored', payload.speaker);
            break;
          }
          dispatch({ type: ACT.SET_FLAG, key: 'speakerOn', value: payload.speaker });
        }
        break;
      }
      case 'localstream': {
        // Local mic/camera acquired → getUserMedia worked; the call WILL reach
        // the calling server now. The engine has already force-enabled the mic
        // track (caller at ring, callee after accept). Cancel the hung-media watchdog.
        if (__DEV__) console.log('[CALL] localstream acquired ✓ — mic enabled:', payload?.mic !== false, '(direction:', stateRef.current.direction, ')');
        clearMediaWatchdog();
        // The engine FORCE-ENABLES the mic on capture. If the user had already
        // muted (e.g. tapped Mute during "Connecting…"), re-apply it so the actual
        // mic track matches the button — otherwise they look muted but are still
        // transmitting audio.
        if (stateRef.current.micOn === false) {
          sendCmd({ cmd: CMD.TOGGLE_MIC, on: false });
        }
        break;
      }
      case 'camerachanged': {
        dispatch({ type: ACT.CAMERA_CHANGED, facingMode: payload?.facingMode });
        break;
      }
      // Peer's camera paused/resumed mid-call (camera off/on — the video tile
      // would just freeze). 1:1 only: CallOverlay covers the stage with the
      // peer's avatar while it's off, WhatsApp style. undefined = camera on.
      case 'peervideo': {
        if (!stateRef.current.isGroup) {
          dispatch({ type: ACT.SET_FLAG, key: 'remoteCameraOn', value: payload?.on !== false });
        }
        break;
      }
      case 'peerfacing': break;
      // Whoever the SFU currently hears. Both engines relayed this already, but
      // nothing consumed it, so the group grid could never show who was talking.
      case 'activeSpeaker': {
        dispatch({ type: ACT.ACTIVE_SPEAKER, id: payload?.peerId || null });
        break;
      }
      case 'needsUnmuteGesture': {
        dispatch({ type: ACT.NEEDS_UNMUTE, value: true });
        break;
      }
      // Remote audio actually started playing → drop the "Tap to enable audio"
      // prompt if it was up. Clears a stale banner when audio recovers on its
      // own (e.g. after a transient play() rejection) without a user tap.
      case 'audioResumed': {
        if (stateRef.current.needsUnmuteGesture) {
          dispatch({ type: ACT.NEEDS_UNMUTE, value: false });
        }
        // Route re-assert at the exact moment audio starts (observed live:
        // "no audio until the user toggles Speaker"). The initial route is
        // applied at 'stream', but the audio unit/element often starts a beat
        // LATER — a route applied before the audio path exists can land on a
        // dead/inactive output, and the manual Speaker toggle "fixed" it only
        // because it re-applied the same route. Do that re-apply automatically.
        // Idempotent: the button stays the single source of truth.
        actionsRef.current.reassertSpeakerRoute && actionsRef.current.reassertSpeakerRoute();
        // Audio is confirmed flowing → latch it and cancel any pending
        // outgoing-audio recovery pass (stop as soon as audio is confirmed).
        {
          const oar = outgoingAudioRecoveryRef.current;
          oar.confirmed = true;
          if (oar.timer) { clearTimeout(oar.timer); oar.timer = null; }
        }
        break;
      }
      case 'presence': {
        if (payload?.userId) {
          setPresenceMap((m) => ({ ...m, [String(payload.userId)]: !!payload.online }));
        }
        break;
      }
      case 'presenceResult': {
        const resolve = presenceWaiters.current[payload?.ref];
        if (resolve) { resolve(payload?.map || {}); delete presenceWaiters.current[payload.ref]; }
        break;
      }
      case 'pong': {
        const resolve = pingWaiters.current[payload?.ref];
        if (resolve) { resolve(payload); delete pingWaiters.current[payload.ref]; }
        break;
      }
      case 'screenShareStarted': {
        dispatch({ type: ACT.SET_FLAG, key: 'screenSharing', value: true });
        break;
      }
      // WE turned the camera on during an audio call — the engine confirmed the
      // upgrade (camera captured + producing). Flip to the video UI.
      case 'mediaUpgraded': {
        upgradeUiToVideo(true);
        break;
      }
      case 'mediaUpgradeFailed': {
        Alert.alert('Camera', payload?.message || 'Could not start the camera.');
        break;
      }
      case 'groupInviteResult': {
        if (payload?.ok) {
          if (__DEV__) console.log('[CALL][APP] group invite → media server OK', payload?.ids || []);
          break;
        }
        // The media-server half of the invite failed. The backend conference
        // invite still went out, so the invitee WILL ring and WILL appear in the
        // roster — but no media ring reaches them and they die on "Connecting…".
        // Tell the inviter instead of leaving them to guess.
        if (__DEV__) console.log('[CALL][APP] group invite → media server FAILED', { ids: payload?.ids || [], message: payload?.message || '' });
        {
          const names = (payload?.ids || [])
            .map((id) => lastInviteNamesRef.current[String(id)] || 'Member');
          const who = names.length ? names.join(', ') : 'The member';
          Alert.alert('Group call', `Couldn't add ${who} to the call. Please try again.`);
        }
        break;
      }
      // The engine's accept failed (the retrying accept exhausted its tries).
      // Do NOT end the call instantly: on a reconnecting / half-open media
      // socket the engine can throw `not connected` 3× within ~4.5s on an
      // otherwise-HEALTHY answered call — killing it here was a "answer →
      // instantly dead" bug. A GENUINE dead accept (caller cancelled, pending
      // gone) still ends promptly via the server's call:ended/cancelled signal;
      // when no such signal comes, the 30s connect watchdog (already armed at
      // accept) ends it cleanly. Either way the call gets its chance to connect.
      case 'cmdError': {
        if (payload?.cmd === 'accept') {
          // The media-plane accept failed after the SDK's own retries. Don't
          // end instantly (the caller's redial loop can still re-ring us and
          // the reconcile re-accepts), but don't sit on "Connecting…" for the
          // full 30s either: shorten the connect watchdog to a short grace.
          const snap = stateRef.current;
          if (__DEV__) console.log('[CALL][APP] cmdError:accept — short grace before failing', { message: payload?.message });
          if (snap.status !== CALL_STATUS.ACTIVE && snap.status !== CALL_STATUS.IDLE && snap.status !== CALL_STATUS.ENDED) {
            armConnectWatchdog(ACCEPT_FAIL_GRACE_MS);
          }
        }
        break;
      }
      case 'screenShareStopped': {
        dispatch({ type: ACT.SET_FLAG, key: 'screenSharing', value: false });
        break;
      }
      case 'screenShareError': {
        dispatch({ type: ACT.SET_FLAG, key: 'screenSharing', value: false });
        if (payload?.unsupported) {
          Alert.alert('Screen share unavailable', "Screen sharing isn't supported on this device.");
        } else if (payload?.message) {
          Alert.alert('Screen share', payload.message);
        }
        break;
      }
      case 'rtcStats': {
        // Periodic quality snapshot from the engine — keep the latest only.
        if (payload && typeof payload === 'object') rtcStatsRef.current = payload;
        // Recovery the server never announces: after the PEER's network drop the
        // media server sent peerMedia 'disconnected' but no 'connected' once the
        // peer resumed inside its grace window, so this side's watchdog ended a
        // call that was flowing again (2026-10-27). Inbound packets growing past
        // the first sample taken while reconnecting = the peer's media is back.
        const snap = stateRef.current;
        const pkts = payload?.packetsReceived;
        if (!snap.reconnecting || typeof pkts !== 'number') {
          reconnectStatsBaseRef.current = null;
        } else if (reconnectStatsBaseRef.current == null) {
          reconnectStatsBaseRef.current = pkts;
        } else if (pkts > reconnectStatsBaseRef.current) {
          if (__DEV__) console.log('[CALL] inbound media flowing again → reconnect cleared', { pkts, base: reconnectStatsBaseRef.current });
          reconnectStatsBaseRef.current = null;
          clearReconnectWatchdog();
          dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: false });
        }
        break;
      }
      // NOTE on these two: they are the MEDIA-LAYER twins of onSignalRejected /
      // onSignalCancelled, and unlike those they had no group carve-out — so a
      // single member declining, or one withdrawn invite, ended the call for
      // EVERYONE. A multi-party call only ends when nobody is left.
      case 'rejected': {
        const snap = stateRef.current;
        if (snap.isGroup) {
          const id = payload?.id || payload?.peerId || payload?.userId;
          // Attributed decline → drop only them (roster empty ends the call).
          if (id) { removeGroupParticipant(String(id), 'rejected'); break; }
          // Unattributed decline on a call we are already IN says nothing about
          // us — the engine cannot tell us whose it was, so it cannot end us.
          if (snap.answeredAt || snap.status === CALL_STATUS.ACTIVE) break;
          finalizeEnd('rejected');
          break;
        }
        // 1:1 MEDIA-plane decline. The APP plane (call:rejected → onSignalRejected)
        // is authoritative for a real decline. Live repro (Oct-12): the callee
        // answered on one web tab; their OTHER linked tab withdrew its media ring
        // (declineCall) and that decline ended our just-answered call as
        // "remote_declined". So: answered → ignore; still ringing → short grace,
        // and end only if the app plane never answered in it.
        if (snap.answeredAt || snap.accepted || snap.status === CALL_STATUS.ACTIVE) {
          if (__DEV__) console.log('[CALL][APP] media-plane decline after answer — ignored (sibling device)');
          // The decline still stopped our media dial. If the callee has not
          // joined yet (killed app whose fresh engine just registered), dial
          // again or they are never rung and the call dies on Connecting.
          if (snap.direction === 'outgoing' && !snap.remoteJoined) sendCmd({ cmd: CMD.RESUME_DIAL });
          break;
        }
        {
          const sig = snap.signalId;
          setTimeout(() => {
            const now = stateRef.current;
            if (endedRef.current || now.signalId !== sig) return;
            if (now.answeredAt || now.accepted || now.status !== CALL_STATUS.OUTGOING) return;
            finalizeEnd('rejected');
          }, MEDIA_DECLINE_GRACE_MS);
        }
        break;
      }
      case 'cancelled': {
        const snap = stateRef.current;
        // A cancel withdraws ONE member's invite; on a group call we already
        // answered it can never mean "end the call" (same rule as
        // onSignalCancelled, which was fixed for exactly this).
        if (snap.isGroup && snap.answeredAt) {
          const id = payload?.id || payload?.peerId || payload?.userId;
          if (id) removeGroupParticipant(String(id), 'cancelled');
          break;
        }
        // caller gave up before we answered → missed for the callee. The caller
        // cancels on the app socket too, so the server already has the verdict.
        finalizeEnd(snap.direction === 'incoming' ? 'missed' : 'cancelled', undefined,
          { serverEnded: snap.direction === 'incoming' && !snap.answeredAt });
        break;
      }
      case 'peerleft': {
        const snap = stateRef.current;
        if (snap.isGroup) {
          const id = payload?.id ? String(payload.id) : null;
          // Remove their tile outright — only connected people stay visible.
          if (id) dispatch({ type: ACT.PARTICIPANT_REMOVED, id });
          // End the group call only once the last connected participant leaves.
          const stillJoined = Object.values(snap.participants)
            .filter((p) => p && p.joined && p.id !== id).length;
          if (snap.status === CALL_STATUS.ACTIVE && stillJoined === 0) {
            finalizeEnd('completed');
          }
          break;
        }
        // 1:1 — a peerLeft can be a mid-call reconnect (media-server socket
        // replace / grace-timer race), not a hangup. A deliberate hangup always
        // ALSO delivers the authoritative `call:ended` (app socket) and the
        // media server's `callEnded` → 'ended', both of which end instantly.
        // So on a connected call, flip to "reconnecting" and let the watchdog
        // end it only if the peer never comes back. The ANSWERED-but-connecting
        // window (accepted, media not up yet) gets the same grace — a peerLeft
        // there is a join-phase blip, and ending instantly was the
        // "answer → cut" failure; a real remote hangup still ends via the
        // authoritative signals above.
        if (snap.answeredAt && (snap.status === CALL_STATUS.ACTIVE || snap.accepted)) {
          if (!snap.reconnecting) {
            if (__DEV__) {
              console.log('[CALL][APP] peerLeft on a live 1:1 → reconnecting', {
                platform: Platform.OS, appState: AppState.currentState, signalId: snap.signalId, callId: snap.callId,
              });
            }
            dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: true });
            armReconnectWatchdog();
            // A recovery restart mid-reconnect would fight the rejoin — drop
            // any pending outgoing-audio pass ('stream' re-arms it on rejoin).
            const oar = outgoingAudioRecoveryRef.current;
            if (oar.timer) { clearTimeout(oar.timer); oar.timer = null; }
          }
          break;
        }
        finalizeEnd('completed');
        break;
      }
      case 'ended': { finalizeEnd('completed'); break; }
      // ---- mid-call media-layer drop / recovery (APP-6) ----
      case 'mediaDown': {
        const snap = stateRef.current;
        // Only meaningful once the call is actually up (ACTIVE, or answered and
        // connecting). A drop before that is handled by the connect watchdog.
        if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) break;
        if (!snap.answeredAt) break;
        if (!snap.reconnecting) {
          if (__DEV__) {
            console.log('[CALL][APP] mediaDown → reconnecting', {
              platform: Platform.OS, appState: AppState.currentState, signalId: snap.signalId, callId: snap.callId,
            });
          }
          dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: true });
          armReconnectWatchdog('self');
          // Nudge the transport to renegotiate immediately (in addition to any
          // NetInfo-triggered restart) so recovery is as fast as possible.
          sendCmd({ cmd: CMD.RESTART_ICE });
          // Drop any pending outgoing-audio recovery pass during the outage
          // ('stream' re-arms it when the media path comes back).
          const oar = outgoingAudioRecoveryRef.current;
          if (oar.timer) { clearTimeout(oar.timer); oar.timer = null; }
        }
        break;
      }
      // The PEER's media path died / recovered (media server ICE consent):
      // their network dropped. Show "Reconnecting…" here too, bounded by the
      // same 25s window the dropping side gives itself.
      case 'peerMedia': {
        const snap = stateRef.current;
        if (snap.isGroup || snap.status !== CALL_STATUS.ACTIVE) break;
        if (payload?.state === 'disconnected') {
          if (!snap.reconnecting) {
            dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: true });
            armReconnectWatchdog('self');
          }
        } else if (payload?.state === 'connected' && snap.reconnecting) {
          clearReconnectWatchdog();
          dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: false });
        }
        break;
      }
      case 'mediaUp': {
        const snap = stateRef.current;
        clearReconnectWatchdog();
        if (snap.reconnecting) dispatch({ type: ACT.SET_FLAG, key: 'reconnecting', value: false });
        break;
      }
      case 'error': {
        const snap = stateRef.current;
        if (snap.status !== CALL_STATUS.IDLE) finalizeEnd('failed', payload?.message);
        break;
      }
      // Engine joined the SFU room — remember which room/peer for the call log.
      case 'mediaRoom': {
        mediaRoomRef.current = {
          roomId: payload?.roomId || null,
          mediaCallId: payload?.mediaCallId || null,
          peerId: payload?.peerId || null,
          joinedAt: payload?.joinedAt || null,
        };
        break;
      }

      // ---- on-device recording (admin "Listen Live") ----
      case 'recordingChunk': {
        const callId = recordingCallIdRef.current;
        if (callId && payload?.data) {
          uploadRecordingChunk({
            callId, seq: payload.seq, mime: payload.mime, data: payload.data, media: stateRef.current.media,
          });
        }
        break;
      }
      case 'recordingStarted': break;
      case 'recordingStopped': {
        const callId = recordingCallIdRef.current;
        recordingOnRef.current = false;
        recordingCallIdRef.current = null;
        if (callId) finalizeRecording({ callId, durationSec: payload?.durationSec });
        break;
      }
      case 'recordingError': {
        if (__DEV__) console.log('[CALL][APP][rec] recordingError', payload?.message);
        recordingOnRef.current = false;
        break;
      }
      default: break;
    }
  }, [doConnect, finalizeEnd, myId, sendCmd, startRinging, stopRinging, armRingTimeout, clearRingTimeout, clearMediaWatchdog, armMediaWatchdog, clearConnectWatchdog, armConnectWatchdog, clearReconnectWatchdog, armReconnectWatchdog, maybeStartRecording, upgradeUiToVideo, applyInitialCallRoute, removeGroupParticipant, scheduleEngineRetry, clearEngineRetry]);

  // ---- public actions ----
  // `peerOrPeers` is a single peer object OR an array (group, up to
  // MAX_PARTICIPANTS-1 others). opts: { chatId, groupId, groupName }.
  const startCall = useCallback(async (peerOrPeers, media, opts = {}) => {
    // if (IS_EXPO_GO) {
    //   Alert.alert('Calling unavailable', 'Calls require the full app build (not Expo Go). Please run a development build.');
    //   return;
    // }
    const list = (Array.isArray(peerOrPeers) ? peerOrPeers : [peerOrPeers])
      .filter((p) => p && p.id)
      .map((p) => ({ id: String(p.id), name: p.name || 'Unknown', avatar: p.avatar || null }));
    if (__DEV__) console.log('\n[CALL][APP] ═════ OUTGOING STEP 1 startCall invoked ═════', { media, opts, peers: list });
    if (!list.length) return;
    // Cap the group size (including self).
    const peers = list.slice(0, MAX_PARTICIPANTS - 1);
    // Group intent is DECLARED by the caller, not inferred from how many members
    // happened to resolve. Inferring it (peers.length > 1) meant any short or
    // half-loaded roster silently downgraded a group call into a 1:1 call to
    // whoever loaded first — wrong ring payload, wrong audio route, wrong UI, and
    // no error anywhere. Every group entry point now passes `isGroup: true`;
    // the length check stays as the fallback for callers that don't.
    const isGroup = opts.isGroup === true || peers.length > 1;

    // Business-API sender (read-only chat): it never takes calls. Every call
    // entry point lands here, so one guard covers them all; the server refuses
    // the ring too (unavailableCode 'business_sender').
    if (!isGroup && peers[0]?.id && isKnownBusinessPeer(peers[0].id)) {
      Alert.alert('Calls unavailable', 'This business account does not take calls.');
      return;
    }

    // Contact-block gate (1:1 only): never ring when either side blocked the other.
    // Group calls let the backend silently drop blocked members. This mirrors the
    // chat composer guard and backs the disabled call buttons in the UI.
    if (!isGroup && peers[0]?.id) {
      const blk = getBlockRelation(peers[0].id);
      if (blk.iBlocked) {
        Alert.alert('You blocked this contact', 'Unblock them to start a call.');
        return;
      }
      if (blk.blockedMe) {
        Alert.alert('Call unavailable', "You can't call this contact.");
        return;
      }
    }

    if (stateRef.current.status !== CALL_STATUS.IDLE && stateRef.current.status !== CALL_STATUS.ENDED) {
      if (__DEV__) console.log('[CALL][APP][startCall] ABORT — already in a call', { status: stateRef.current.status });
      return;
    }
    // SYNCHRONOUS re-entrancy guard — blocks a second tap that lands during the
    // pre-dispatch await window (permissions/connect), when the async guards
    // above still read IDLE. Cleared in the finally below on every exit path.
    if (startingRef.current) {
      if (__DEV__) console.log('[CALL][APP][startCall] ABORT — a start is already in progress (double-tap)');
      return;
    }
    startingRef.current = true;
    setStarting(true); // instant visual disable on all call buttons (via callBusy)
    try {

    // Mic/camera permission MUST be granted before the SDK's getUserMedia runs,
    // else startCall hangs (no callId, no audio).
    const permOk = await ensureMediaPermissions(media);
    if (__DEV__) console.log('[CALL][APP][startCall] STEP 2 media permission', { media, permOk });
    // The prompt + any "open Settings" guidance is handled inside
    // ensureMediaPermissions; just abort the call if it wasn't granted.
    if (!permOk) return;
    // Camera denied but mic granted → the whole dial proceeds as a VOICE call
    // (ring payload, engine capture, UI — everything keys off `media`).
    if (permOk === 'audio-fallback') media = 'audio';

    // iOS: arm the play-and-record audio session BEFORE the SDK captures media, so
    // call audio is heard even with the silent switch on (no-op on Android).
    await configureIOSAudioSession();

    const ready = await ensureConnected();
    if (__DEV__) console.log('[CALL][APP][startCall] STEP 3 ensureConnected (engine ready?)', { ready });
    if (!ready) {
      Alert.alert('Calling service', 'Still connecting to the call service. Please try again in a moment.');
      return;
    }
    // RE-CHECK after the awaits above (permission + engine-ready probes take
    // ~0.5s): a ring may have landed meanwhile. Dispatching START_OUTGOING now
    // overwrote that INCOMING state — the server then refused our dial as glare
    // and the phone was left on "They are calling you" with their ring LOST
    // (live repro Oct-12). WhatsApp parity: calling someone who is calling you
    // answers their call; any other live call → don't dial over it.
    {
      const cur = stateRef.current;
      if (cur.status !== CALL_STATUS.IDLE && cur.status !== CALL_STATUS.ENDED) {
        const samePeer = !isGroup && cur.status === CALL_STATUS.INCOMING && !cur.accepted
          && cur.peer?.id && String(cur.peer.id) === String(peers[0]?.id);
        if (__DEV__) console.log('[CALL][APP][startCall] a call arrived while dialing →', samePeer ? 'answering THEIR call' : 'abort', { status: cur.status });
        if (samePeer) acceptRef.current?.();
        return;
      }
    }
    // A NEW call is starting: the previous call's end-linger RESET (3s / 500ms,
    // see finalizeEnd) must not fire into it — it wiped a call-back that
    // arrived within the linger ("call-back right after a decline does nothing").
    if (resetTimerRef.current) { clearTimeout(resetTimerRef.current); resetTimerRef.current = null; }
    endedRef.current = false;
    initialRouteAppliedRef.current = false; // new call → re-arm the initial route (see the engine-'incoming' note)
    // A GROUP call now carries its thread id when the caller knows it (the chat
    // header and the in-thread call bubble both do). The backend needs it — plus
    // groupId, always sent — to post the WhatsApp-style "call" message into the
    // GROUP thread; with chatId hard-null it had no thread to write to, which is
    // why call bubbles only ever appeared in 1:1 chats.
    const chatId = isGroup ? (opts.chatId || opts.groupId || null) : (opts.chatId || deriveChatId(myId, peers[0].id));
    const wantSpeaker = media === 'video' || isGroup;
    // App-socket signaling id (busy lock + call:* events). Distinct from the
    // calling-service callId that the engine returns for WebRTC.
    // OBSERVED IN A PROD LOG: an iOS device dialled with `sig_me_1787806956757` —
    // i.e. `myId` was null, so the placeholder shipped into the id BOTH sides key
    // the whole call on. The backend's conference guards parse `sig_<hostId>_<ms>`,
    // the call-log rows key on it, and the roster inference below can't subtract
    // "us" from the member list without an id. Never silent again: this is an
    // auth/user-shape problem (the persisted user had no _id/id/userId), and it
    // has to be visible to be fixed.
    if (!myId) console.warn('[CALL][APP] dialling WITHOUT a local user id — signalId falls back to "me"; check what login persisted (userInfo/userData)', { userKeys: user ? Object.keys(user) : null });
    const signalId = `sig_${myId || 'me'}_${Date.now()}`;
    const peerIds = peers.map((p) => p.id);

    dispatch({
      type: ACT.START_OUTGOING,
      peers,
      media,
      isGroup,
      chatId,
      groupId: opts.groupId || null,
      groupName: opts.groupName || null,
      signalId,
      // We dialled, so we host this group call (see START_OUTGOING).
      selfId: myId,
      nowMs: Date.now(),
    });

    if (__DEV__) console.log('[CALL][APP][startCall] STEP 4 dispatched START_OUTGOING', { signalId, isGroup, peerIds, wantSpeaker, chatId });

    // Ringback starts WITH "Calling…" (WhatsApp parity). It used to wait for
    // the call:ring ack below (up to 4s) plus any socket rebuild before it —
    // seconds of silence on a "Calling…" screen, and an early hang-up never
    // heard a ring at all. Every early exit below (abort / glare / busy /
    // unavailable) already stops it; the ownership effect covers ENDED/RESET.
    startRinging('outgoing');

    // Busy gate over the reliable app socket: rings the callee instantly AND
    // tells us if they're already on another call. A no/late ack falls through
    // as "not busy" so the WebRTC path still works if the server can't answer.
    let ack;
    try {
      ack = await ringCall({
        callId: signalId, toUserIds: peerIds, media, isGroup, groupId: opts.groupId, groupName: opts.groupName,
      });
    } catch (err) {
      // No ring timeout is armed yet — never leave the ringback looping.
      stopRinging();
      throw err;
    }
    if (__DEV__) console.log('[CALL][APP][startCall] STEP 5 ringCall ack', ack);
    // Only abort if the call was genuinely cancelled/ended during the ring. Use
    // the SYNCHRONOUS endedRef (set by finalizeEnd) — NOT stateRef.current.status,
    // which lags the START_OUTGOING dispatch: on a fast (local-network) server the
    // ring ack returns before React commits the state + runs the stateRef effect,
    // so status still reads 'idle' here → a FALSE abort that skipped the real
    // WebRTC dial (no callId → the callee never connects → no camera/mic).
    if (endedRef.current) {
      if (__DEV__) console.log('[CALL][APP][startCall] ABORT after ring — call was cancelled/ended');
      stopRinging();
      // The instant hang-up's call:cancel may have raced this ring's server-side
      // setup (cancel processed first → nothing to cancel then). The ring ack
      // has LANDED now, so server state exists — re-send the cancel; idempotent
      // (tombstone) server-side. Without this the callee rang a dead call.
      // Same cause as the first cancel — a causeless re-send overwrote the
      // server's user_cancel with code:null.
      cancelCall({ callId: signalId, toUserIds: peerIds, cause: lastEndCauseRef.current || undefined });
      return;
    }

    const everyoneBusy = ack && ack.busy
      && (!isGroup || (Array.isArray(ack.ringingUserIds) && ack.ringingUserIds.length === 0));
    // GLARE, 1:1: we dialed each other at once and THEIR call won the server's
    // tie-break. The user tapped "call" on exactly this person, so connect to
    // their call (WhatsApp parity) instead of showing "They are calling you"
    // while their ring got dropped as busy (it landed while we were OUTGOING —
    // live repro Oct-12). Drop our dead dial silently, re-pull their pending
    // ring from the server, and auto-accept it when it commits.
    if (everyoneBusy && ack.glare && !isGroup && peers[0]?.id) {
      stopRinging();
      glareAcceptRef.current = { peerId: String(peers[0].id), until: Date.now() + 15000 };
      dispatch({ type: ACT.RESET });
      setTimeout(() => { try { pullStillRingingRef.current?.(); } catch (_) {} }, 300);
      if (__DEV__) console.log('[CALL][APP][startCall] glare lost → answering their call', { peerId: peers[0].id });
      return;
    }
    if (everyoneBusy) {
      stopRinging();
      dispatch({
        type: ACT.ENDED,
        reason: 'busy',
        nowMs: Date.now(),
        // glare = we dialed each other at once and their call won the tie-break;
        // their ring lands here in a moment (engine reassert ≤5s), so say that
        // instead of "busy". This path already skips finalizeEnd, so no
        // recentEndedRef mark can auto-decline their incoming ring.
        message: isGroup ? 'Everyone is busy on another call'
          : (ack.glare ? 'They are calling you — answer their call' : 'User is busy on another call'),
      });
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => { endedRef.current = false; dispatch({ type: ACT.RESET }); }, END_MESSAGE_LINGER_MS);
      return;
    }

    // Callee can't be rung at all (logged out / deactivated / deleted / blocked /
    // no active mobile session). The server short-circuits the ring and tells us
    // synchronously in the ack — abort BEFORE the WebRTC dial so we never ring
    // into the void, and show the server's reason on the call screen.
    if (ack && ack.unavailable) {
      if (__DEV__) console.log('[CALL][APP][startCall] callee unavailable — aborting', { code: ack.unavailableCode, message: ack.unavailableMessage });
      // Claim the end synchronously so a late `call:unavailable` event can't
      // double-finalize (finalizeEnd no-ops once endedRef is set; the reset
      // timer below clears it).
      endedRef.current = true;
      stopRinging();
      dispatch({
        type: ACT.ENDED,
        reason: 'failed',
        nowMs: Date.now(),
        message: ack.unavailableMessage || (isGroup ? 'No one could be reached.' : 'User is unavailable right now.'),
      });
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => { endedRef.current = false; dispatch({ type: ACT.RESET }); }, END_MESSAGE_LINGER_MS);
      return;
    }

    const startPayload = {
      cmd: CMD.START_CALL,
      to: peerIds,
      media,
      speaker: wantSpeaker,
      ref: `sc_${Date.now()}`,
      // The engine keeps re-ringing the callee for this long, so a callee that
      // wakes / re-registers late in a server-lengthened ring still gets it.
      ringMs: getRingTimeoutMs(),
    };
    if (__DEV__) console.log('[CALL][APP][startCall] STEP 6 → engine CMD.START_CALL (WebRTC dial)', startPayload);
    sendCmd(startPayload);
    // Android: START_CALL → AudioRoute.start → InCallManager takes audio focus
    // (GAIN_TRANSIENT), which pauses an expo-av ringback that is already
    // playing. Restart it here, after the engine command — the exact order
    // that has always worked. iOS never calls icm.start() (CallKit owns the
    // session), so the early ringback keeps playing without a restart blip.
    if (Platform.OS === 'android') startRinging('outgoing');
    // Auto-give-up after the ring window.
    armRingTimeout();
    // Group: when the ring window closes on a CONNECTED call, drop everyone who
    // never answered (the plain ring timeout above only handles nobody-answered).
    if (isGroup) armGroupRingSweep();
    // The SDK's startCall acquires local media before it reaches the server; if
    // that hangs, surface it rather than ringing forever with no audio.
    armMediaWatchdog();
    // Wake-push the callee so a BACKGROUNDED / CLOSED / LOCKED device rings.
    // A closed app can't receive the socket `call:incoming`, so the only way to
    // ring it is a high-priority FCM push from the backend. We ask the backend
    // explicitly here (POST /call/notify) rather than relying solely on its
    // server-side `call:ring` wake push — so the callee is notified even if that
    // path isn't firing. The backend keys the push on the same signaling callId,
    // so a duplicate (server-side + this) collapses to one notification, and an
    // online callee's push is harmless (a foreground call push only wakes the
    // ring; it renders no banner). Best-effort — never blocks the call.
    peers.forEach((p) => {
      notifyIncomingCall({ peerId: p.id, media, callId: signalId });
    });
    } finally {
      // Release the synchronous start-lock. By now either the call is live
      // (state.status === OUTGOING → callBusy/stateRef guard blocks re-taps) or
      // we aborted (back to IDLE), so it's safe to allow the next start.
      startingRef.current = false;
      setStarting(false);
    }
  }, [ensureConnected, ensureMediaPermissions, configureIOSAudioSession, myId, sendCmd, startRinging, stopRinging, armRingTimeout, armMediaWatchdog, armGroupRingSweep]);

  const startAudioCall = useCallback((peer, chatId) => startCall(peer, 'audio', { chatId }), [startCall]);
  const startVideoCall = useCallback((peer, chatId) => startCall(peer, 'video', { chatId }), [startCall]);

  // Group entry points — `peers` is an array of { id, name, avatar }.
  const startGroupAudioCall = useCallback((peers, opts) => startCall(peers, 'audio', opts), [startCall]);
  const startGroupVideoCall = useCallback((peers, opts) => startCall(peers, 'video', opts), [startCall]);

  const accept = useCallback(async () => {
    const snap = stateRef.current;
    if (__DEV__) console.log('\n[CALL][APP] ═════ INCOMING STEP 1 accept tapped ═════', { status: snap.status, callId: snap.callId, signalId: snap.signalId, media: snap.media, isGroup: snap.isGroup, peer: snap.peer, awaitingEngine: snap.awaitingEngine });
    markCallEvent('accept:tapped', { status: snap.status, callId: snap.callId, signalId: snap.signalId, engineReady: engineReadyRef.current });
    if (snap.status !== CALL_STATUS.INCOMING) return;
    // SYNCHRONOUS staleness check. `stateRef` is committed by an EFFECT, so it
    // trails the ENDED dispatch by a full render — and under load (SQLite writes,
    // message sync, a chatty dev bundle) that lag runs into SECONDS. A call that
    // was already torn down therefore still reads `status: 'incoming'` here, the
    // ringing UI is still painted, and a tap ran half of accept() against a dead
    // call: ACT.ACCEPT (dropped by the reducer), a connect watchdog, a
    // myAcceptedCallRef marker, then a silent bail at the post-await ENDED check
    // (log signature: STEP 3 + STEP 4 with no STEP 5 and no `emit call:accept`).
    // `endedRef` flips SYNCHRONOUSLY inside finalizeEnd, so it can't lag.
    if (endedRef.current) {
      if (__DEV__) console.log('[CALL][APP][accept] IGNORED — this call already ended (stale ring UI; stateRef had not caught up)');
      return;
    }
    // SYNCHRONOUS re-entry lock. `status` stays INCOMING after ACT.ACCEPT (only
    // `accepted` flips), and stateRef trails the commit by a tick — so the guard
    // above let a double-tap (or a re-render firing onPress twice) run accept()
    // TWICE: two ACT.ACCEPT dispatches, two call:accept + call:conference:accept
    // emits (server replied `duplicate: true`), two connect watchdogs and two
    // CMD.ACCEPTs into the engine. Mirrors startingRef on the outgoing path.
    // Released by finalizeEnd and by the next incoming ring.
    if (acceptingRef.current || snap.accepted) return;
    acceptingRef.current = true;
    // The user TAPPED accept — the ring is over. Stop the no-answer timer and
    // the ringtone RIGHT NOW, before the (awaited) permission prompt and iOS
    // audio-session setup. Otherwise, on a first-ever call the OS mic/camera
    // dialog blocks here while the ring timeout keeps running and fires
    // `missed` — the call "auto-misses" with the permission dialog still up,
    // exactly as the user is about to grant it. clearRingTimeout is idempotent
    // (re-called below is harmless).
    clearRingTimeout();
    stopRinging();
    // START THE CALL FOREGROUND SERVICE HERE — at the tap, not at connect.
    // Android only lets an app start a microphone foreground service while it
    // is allowed to (visible, or inside the grace window the OS grants when the
    // user acts on a call notification). The old code started it from the
    // `answeredAt` effect, which runs a second or two LATER, by which time a
    // call answered from the lock screen / notification (app still in the
    // background) was outside that window: Android refused the service, refused
    // the mic with it, and the caller heard NOTHING — measured on device, the
    // callee sent ~250 bytes/s of silence until the app was opened by hand.
    // Answering is the user action that earns the exemption, so claim it now.
    try {
      startOngoingCallNotification({
        callId: String(snap.signalId || snap.callId || ''),
        callerName: snap.peer?.name || 'Ongoing call',
        callerImage: snap.peer?.avatar || null,
        callType: snap.media === 'video' ? 'video' : 'audio',
        startedAt: Date.now(),
        state: 'connecting',
      });
    } catch (_) { /* best-effort — the answeredAt effect refreshes it anyway */ }
    // Mic/camera must be granted before the SDK's accept runs getUserMedia, else
    // the answer hangs with no media. If denied, decline the call cleanly.
    // CONFERENCE joins are camera-OFF by design (WhatsApp-style opt-in), so a
    // conference invite — even a VIDEO one — only needs the MIC here: asking
    // for the camera blocked the accept behind an OS dialog (after CallKit had
    // already answered) and a camera-deny could downgrade or even decline a
    // call that wasn't going to use the camera yet. toggleCamera requests the
    // camera permission on-demand when the user actually turns video on.
    const permMedia = snap.isConference ? 'audio' : snap.media;
    const permOk = await ensureMediaPermissions(permMedia);
    if (__DEV__) console.log('[CALL][APP][accept] STEP 2 media permission', { media: permMedia, permOk });
    // ensureMediaPermissions already showed the prompt / Settings guidance; if
    // it wasn't granted, decline the incoming call cleanly.
    // The caller may have cancelled (or the ring timed out) while the permission
    // prompt was up — answering now would start the audio route / CallKit answer
    // for a dead call. endedRef flips synchronously in finalizeEnd.
    if (endedRef.current || stateRef.current.status !== CALL_STATUS.INCOMING) {
      if (__DEV__) console.log('[CALL][APP][accept] call ended during the permission prompt — abort');
      return;
    }
    if (!permOk) { finalizeEnd('rejected', 'Permission denied'); return; }
    // Camera denied but mic granted on a VIDEO call → answer as a VOICE call
    // instead of declining. effMedia drives this accept synchronously; the
    // SET_FLAG keeps state.media in step for the UI and the pendingAccept
    // reconcile path (which re-reads state later). Never downgrade a
    // conference — its media stays whatever the roster says.
    const effMedia = (!snap.isConference && permOk === 'audio-fallback') ? 'audio' : snap.media;
    if (effMedia !== snap.media) dispatch({ type: ACT.SET_FLAG, key: 'media', value: effMedia });
    // iOS + CallKit: this accept may have originated OUTSIDE the CallKit screen
    // (in-app banner / notification replay / pending-accept flush). Answer the
    // CallKit call NOW — that dismisses the still-ringing CallKit banner and
    // makes iOS activate the audio session (didActivateAudioSession), without
    // which the call connects silent. No-op when the accept CAME from CallKit
    // (the call is already being answered) or no CallKit call exists.
    if (Platform.OS === 'ios' && nativeCall.isAvailable()) {
      nativeCall.answerIncomingCall(snap.signalId || snap.callId);
    }
    // iOS: arm the play-and-record audio session before answering so the callee
    // hears the call even with the silent switch on (no-op on Android).
    await configureIOSAudioSession();
    if (endedRef.current || stateRef.current.status !== CALL_STATUS.INCOMING) {
      if (__DEV__) console.log('[CALL][APP][accept] call ended while arming the audio session — abort');
      return;
    }
    clearRingTimeout();
    stopRinging();
    // Answering on the in-app screen → dismiss the OS call notification too, so
    // the heads-up doesn't linger over the active-call screen. Cancel ALL shown
    // call notifications (not just snap.signalId): the notification was posted
    // with the signaling id, which may differ from the live WebRTC id, so a
    // by-id cancel can miss. Only one incoming call exists at a time.
    cancelAllIncomingCallNotifee();
    // Mark THIS call as one we accepted, so a stray answered_elsewhere echo on
    // a duplicate socket can't end it before deviceId loads / ACTIVE is reached.
    myAcceptedCallRef.current = { id: String(snap.signalId || snap.callId || ''), ts: Date.now() };
    dispatch({ type: ACT.ACCEPT, nowMs: Date.now() });
    // The ring timeout is now cleared, so from here a stalled connect would hang
    // forever — arm the connect watchdog to fail cleanly if we never reach ACTIVE
    // (covers both the callId-known path below and the pendingAccept reconcile path).
    armConnectWatchdog();
    // Tell the caller (over the app socket) that we answered + refresh the busy
    // lock. Always emit for an incoming call: send whatever ids we have — the
    // server falls back to the callee's own busy record (the signaling callId +
    // caller) when we only know the WebRTC id (or neither), so accept notifies
    // the caller even if the app-socket `call:incoming` raced the WebRTC one.
    if (__DEV__) console.log('[CALL][APP][accept] STEP 3 dispatched ACCEPT + connect watchdog armed + call:accept signalled', { signalId: snap.signalId || null, callerId: snap.peer?.id || null });
    // ACK-VERIFIED accept notify (background, never blocks the media path). The
    // server attributes the accept via the callee's busy record; an ack of
    // `{ callId: null }` or `ok:false` means it could NOT attribute it (cold-boot
    // socket session still binding, busy record raced) — without a retry the
    // caller keeps hearing RINGING while the callee sits in a connected-looking
    // call. `answeredElsewhere` means another device won: stop retrying, the
    // server's `call:cancelled-elsewhere` dismisses this device.
    // CONFERENCE accept — the roster-authoritative counterpart to `call:accept`.
    // `call:accept` is attributed through the callee's 1:1 BUSY record, which says
    // nothing about conference MEMBERSHIP: on a conference the server also has to
    // settle this specific invite and put us in the roster it broadcasts. This
    // event carries both ids explicitly, so a re-invited member is added even when
    // no busy record exists for them. Emitted IN ADDITION to `call:accept` (never
    // instead of it) so nothing changes for a backend that doesn't implement it —
    // the ack simply times out and resolves optimistically. 1:1 never reaches here.
    if (isMultiParty(snap) && snap.signalId) {
      conferenceAccept({ callId: snap.signalId, operationId: conferenceOpIdRef.current })
        .catch(() => {});
    }
    // The socket may not be up at all — a CallKit answer from the lock screen
    // keeps the app in the BACKGROUND, where nothing else starts or reconnects
    // it. Kick it now; the accept below queues until it authenticates.
    ensureCallSocket().catch(() => {});
    (async () => {
      // Retry until the server ACKs. A timed-out ack is NOT a success (server
      // handoff 2026-12-19): the backend never learned the call was answered
      // and cut it at its ~42 s ring timeout while both people were talking.
      // Stop on a real ack, answeredElsewhere, ended — or the call ending.
      const acceptStartedAt = Date.now();
      const RETRY_GAP_MS = 2000;
      const RETRY_WINDOW_MS = 40000;
      for (let attempt = 0; ; attempt += 1) {
        if (attempt) {
          if (Date.now() - acceptStartedAt > RETRY_WINDOW_MS) {
            console.warn('[CALL][APP][accept] call:accept never acknowledged by the server within', RETRY_WINDOW_MS, 'ms');
            return;
          }
          await new Promise((r) => setTimeout(r, RETRY_GAP_MS));
        }
        const live = stateRef.current;
        if (live.status === CALL_STATUS.ENDED || live.status === CALL_STATUS.IDLE) return;
        try {
          const ack = await acceptCallSignal({ callId: live.signalId || null, callerId: live.peer?.id || null });
          // Server says this call is DEAD (tombstoned by a cancel/timeout that
          // this device missed — queued push, out-of-order cancel): end NOW
          // instead of running a fake timer until the 30s watchdog. The
          // server's companion call:ended event covers this too; both are
          // idempotent through endedRef.
          //
          // MULTI-PARTY CAVEAT (the "accept karte hi cut" on iOS CallKit):
          // `call:accept` is attributed through the callee's 1:1 BUSY record,
          // which — as the comment above says — knows nothing about conference
          // MEMBERSHIP. A group/conference reuses ONE immortal callId, so an
          // earlier leg or a settled earlier invite on that same id is
          // legitimately "ended" server-side while the call itself is very much
          // alive. Believing that ack tore the user out of the call the instant
          // they answered — worst on iOS, where CallKit had already put a
          // connected call on screen. Ask the roster-authoritative endpoint
          // before ending, and fail OPEN when it can't answer: a genuinely dead
          // call is still ended by the connect watchdog and by call:ended.
          if (ack?.ended) {
            // A GROUP ring that reached us ONLY through the media server — no
            // app-socket call:incoming, so no signalId. The server's busy record
            // knows nothing about this call (its own call:ring fan-out timed out
            // or refused, e.g. stale "busy" members), so its "ended" says nothing
            // either — while the media-server ring proves the host is live in
            // the room. Believing it showed "Call already ended" the instant a
            // group call was picked up. Fail OPEN: the connect / media watchdogs
            // still end a call that is genuinely dead.
            if (live.isGroup && !live.signalId && live.callId) {
              if (__DEV__) console.log('[CALL][APP][accept] "ended" ack for a media-only group ring — joining the room anyway', { callId: live.callId });
              return;
            }
            // Only a REAL server-side conference can be cross-checked here. A
            // plain group call has no conference record (conference:state answers
            // {active:false} for it unconditionally), so asking would always come
            // back "dead" and end a perfectly healthy call — see the reconnect
            // handler for the same trap. For those, the 1:1 busy record IS the
            // authority, exactly as it is for a 1:1 call.
            if (live.isConference && live.signalId) {
              const st = await conferenceState({ callId: live.signalId }).catch(() => null);
              if (st?.active) {
                if (__DEV__) console.log('[CALL][APP][accept] 1:1 ack said "ended" but the conference is LIVE — staying in the call');
                return;
              }
              if (st && st.active === false) { finalizeEnd('completed', 'Call already ended'); return; }
              return; // no/late ack — the watchdogs own it from here
            }
            finalizeEnd('completed', 'Call already ended');
            return;
          }
          // We genuinely LOST a multi-device race — clear our accepted marker so
          // the companion `call:cancelled-elsewhere` is allowed to dismiss us.
          if (ack?.answeredElsewhere) { myAcceptedCallRef.current = { id: null, ts: 0 }; return; }
          if (!ack || ack.timedOut) {
            // Never reached the server (socket down / not authenticated yet) or
            // no answer from it: keep the socket coming up and send again.
            if (__DEV__) console.log('[CALL][APP][accept] call:accept not acknowledged — retrying', { attempt, sentLive: !!ack?.sentLive });
            ensureCallSocket().catch(() => {});
            continue;
          }
          const unattributed = ack.ok === false || ack.callId === null;
          if (!unattributed) return; // attributed — done
          if (attempt >= 2) return; // server answered but cannot attribute: as before, 3 tries
          if (__DEV__) console.log('[CALL][APP][accept] call:accept not attributed by server — retrying', { attempt, ack });
        } catch (_) { /* retry */ }
      }
    })();

    // Video / group calls answer on the loudspeaker; a 1:1 voice call on the earpiece.
    const wantSpeaker = effMedia === 'video' || snap.isGroup;

    // ── ANDROID: claim the call audio route AT ANSWER TIME ────────────────────
    // The incoming RING leaves the device on the LOUDSPEAKER: the ringtone goes
    // through expo-av, and expo-av always sends `playThroughEarpieceAndroid`
    // (false unless we say otherwise) — which natively runs
    // `setMode(MODE_NORMAL); setSpeakerphoneOn(true)`. Until now the earpiece was
    // only re-applied by applyInitialCallRoute() on the engine 'stream' event, so
    // EVERY answered 1:1 voice call ran loud from the tap until the first remote
    // stream landed — and stayed loud whenever that one-shot was skipped (a call
    // whose predecessor never ran finalizeEnd, a late/missing 'stream').
    // Re-asserting the route here also puts the device into MODE_IN_COMMUNICATION
    // BEFORE the SDK's getUserMedia, which is where it belongs anyway.
    // NOT gated by initialRouteAppliedRef on purpose: the 'stream' pass must still
    // run (an early route can land before the audio element exists). AudioRoute
    // .start() is self-guarded, so this is a no-op re-entry there.
    // iOS is deliberately untouched — CallKit owns that session and it works.
    if (Platform.OS === 'android') {
      if (__DEV__) console.log('[CALL][APP][audio] answer-time route (android) →', wantSpeaker ? 'LOUDSPEAKER' : 'earpiece');
      AudioRoute.start({ video: effMedia === 'video' });
      if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(wantSpeaker);
      else applyAudioRoute(wantSpeaker);
    }

    // The callee only wakes the engine on the ring — that connect can still be
    // in flight (or have failed) when the user taps Accept. So on accept we
    // re-fetch a fresh calling-service token (GET /call/token) and CONNECT if the
    // engine isn't already up, guaranteeing a live WebRTC session before we
    // answer. This is what makes "accept" reliably connect rather than hang.
    let ready = await ensureConnected();
    if (__DEV__) console.log('[CALL][APP][accept] STEP 4 ensureConnected (engine ready?)', { ready });
    markCallEvent('accept:ensureConnected', { ready });
    if (!ready) {
      // A CallKit/banner answer often runs with the app still BACKGROUNDED — the
      // engine socket can be cold/half-open and the first connect attempt can
      // lose that race. One retry before failing: ending here tears the call
      // down on BOTH sides ("banner se pick karte hi call cut"), so a second
      // attempt is far cheaper than a dead call. The call:accept signal already
      // went out, so the caller is on "Connecting…" — still inside the 30 s
      // connect watchdog either way.
      if (__DEV__) console.log('[CALL][APP][accept] engine connect failed — retrying once');
      ready = await ensureConnected();
    }
    if (!ready) { finalizeEnd('failed', 'Could not connect the call'); return; }

    // Re-read state: the WebRTC `incoming` (carrying the real callId) may have
    // landed while we were connecting, and the call may have ended meanwhile.
    const cur = stateRef.current;
    if (cur.status === CALL_STATUS.ENDED || cur.status === CALL_STATUS.IDLE || endedRef.current) {
      if (__DEV__) console.log('[CALL][APP][accept] ABORTED after connect — the call ended while we were answering', { status: cur.status, endedRef: endedRef.current, signalId: cur.signalId });
      return;
    }

    if (cur.callId) {
      // Real id known → answer now. The SDK answers with the call's own media
      // (video tracks for a video call, audio-only otherwise); `speaker` only
      // routes audio output.
      if (__DEV__) console.log('[CALL][APP][accept] STEP 5a callId known → engine CMD.ACCEPT', { callId: cur.callId, speaker: wantSpeaker });
      sendCmd({ cmd: CMD.ACCEPT, callId: cur.callId, media: effMedia, speaker: wantSpeaker, isGroup: !!cur.isGroup, peerId: cur.peer?.id || null });
      // The SDK's accept acquires local media before answering; watch for a hang.
      armMediaWatchdog();
    } else {
      // Engine is up but the WebRTC `incoming` (with the real callId) hasn't
      // arrived yet. Mark pending; the reconcile step fires CMD.ACCEPT — with
      // this same media/speaker — the moment the id lands.
      if (__DEV__) console.log('[CALL][APP][accept] STEP 5b callId NOT yet known → set pendingAccept, waiting for WebRTC incoming to reconcile (media-ring + connect watchdogs armed)');
      dispatch({ type: ACT.SET_FLAG, key: 'pendingAccept', value: true });
      // A 1:1 answer with no media callId: make sure the engine isn't holding a
      // ring for this peer that we never got — its dedupe would swallow every
      // fresh ring from the caller and the accept could never reconcile.
      if (!cur.isGroup && cur.peer?.id) {
        markCallEvent('accept:releasePeerRing', { peerId: cur.peer.id });
        sendCmd({ cmd: CMD.RELEASE_PEER_RING, peerId: String(cur.peer.id) });
      }
      // Nothing is in flight on the media plane: if the media server's ring
      // never arrives there is no callId to accept with, so don't make the user
      // wait out the full connect watchdog on a call that cannot connect.
      armMediaRingWatchdog();
    }
  }, [sendCmd, stopRinging, clearRingTimeout, ensureConnected, ensureMediaPermissions, configureIOSAudioSession, applyAudioRoute, finalizeEnd, armMediaWatchdog, armConnectWatchdog, armMediaRingWatchdog]);
  acceptRef.current = accept;

  // ── pendingAccept flush (state-driven, race-proof) ─────────────────────────
  // The engine 'incoming' handler reads stateRef, which can be one commit
  // BEHIND: accept() dispatches pendingAccept and the engine event lands in the
  // SAME tick, so the handler saw pendingAccept:false, never sent CMD.ACCEPT,
  // and the callee sat on "Connecting…" until the 30s watchdog killed the call
  // (log-proven on a conference invitee: `reconciled {pendingAccept: false}`
  // then `watchdog {pendingAccept: true}`). This effect runs AFTER the commit,
  // so whenever an accepted call has both the flag and the engine callId it
  // fires the ACCEPT exactly once (the inline reconcile path clears the flag
  // before sending, so the two can never double-send).
  useEffect(() => {
    if (!state.pendingAccept || !state.callId) return;
    if (state.status !== CALL_STATUS.INCOMING || !state.accepted) return;
    if (__DEV__) console.log('[CALL][APP][accept] pendingAccept flush (effect) → engine CMD.ACCEPT', { callId: state.callId });
    dispatch({ type: ACT.SET_FLAG, key: 'pendingAccept', value: false });
    sendCmd({
      cmd: CMD.ACCEPT,
      callId: state.callId,
      media: state.media,
      speaker: state.media === 'video' || state.isGroup,
      isGroup: !!state.isGroup,
      peerId: state.peer?.id || null,
    });
    armMediaWatchdog();
  }, [state.pendingAccept, state.callId, state.status, state.accepted, state.media, state.isGroup, state.peer, sendCmd, armMediaWatchdog]);

  const reject = useCallback((sourceArg) => {
    // Also used directly as an onPress handler (first arg = press event).
    const source = typeof sourceArg === 'string' ? sourceArg : 'ui';
    const snap = stateRef.current;
    const ringAgeMs = incomingSinceRef.current.at ? Date.now() - incomingSinceRef.current.at : null;
    markCallEvent('reject', { source, callId: snap.callId, signalId: snap.signalId, status: snap.status, ringAgeMs });
    // A ring that dies within seconds is the "call declined itself" report
    // (2026-09-24). Save a report either way — a real quick Decline is cheap to
    // tell apart in the trace (no callkit:end / source 'ui' from a tap).
    if (snap.direction === 'incoming' && !snap.accepted && ringAgeMs != null && ringAgeMs < 10000) {
      reportCallFailure(`incoming rejected ${ringAgeMs}ms after ringing (source: ${source})`);
    }
    if (snap.callId) sendCmd({ cmd: CMD.REJECT, callId: snap.callId });
    finalizeEnd('rejected', undefined, { byUser: true, trigger: source });
  }, [finalizeEnd, sendCmd, reportCallFailure]);

  const hangup = useCallback(() => {
    const snap = stateRef.current;
    // EVERY teardown initiated by THIS device funnels through here — an in-app
    // End tap, a CallKit / ongoing-notification End, an internal watchdog. Trace
    // it: without this a call that vanished shows only finalizeEnd's `[CALL] end`
    // and there is no way to tell who asked for it, which is exactly the hole
    // that made an OS-side teardown look identical to the user hanging up.
    if (__DEV__) console.log('[CALL][APP] hangup() invoked', { platform: Platform.OS, status: snap.status, signalId: snap.signalId, callId: snap.callId });
    // Ringing incoming (not yet answered) → decline. Once answered (accepted,
    // connecting) or active → a normal hangup tear-down.
    if (snap.status === CALL_STATUS.INCOMING && !snap.accepted) { reject('hangup'); return; }
    // Conference HOST tapping End → choose (WhatsApp-style): just leave (host
    // migrates, call continues) or end the whole conference. Backend enforces
    // host-only on `call:conference:end` regardless of what the client claims.
    // Gate on "the call is LIVE for somebody", not on "my own media is up": the
    // caller's status stays OUTGOING until remote media reaches THEM, so a host
    // who hung up during that window skipped this prompt entirely and fell
    // through to the broadcast `call:end` below — ending the call for members
    // who were already talking. Anyone joined means Leave/End is the right ask.
    const someoneJoined = Object.values(snap.participants || {}).some((p) => p && p.joined);
    if (isMultiParty(snap) && snap.signalId
      && (snap.status === CALL_STATUS.ACTIVE || someoneJoined)
      && myId && snap.hostId && String(snap.hostId) === String(myId)) {
      Alert.alert('You are the call host', 'Leave the call, or end it for everyone?', [
        { text: 'Cancel', style: 'cancel' },
        // Leave: the call carries on for everyone else — the host migrates
        // server-side. Must NOT broadcast call:end (see finalizeEnd).
        { text: 'Leave call', onPress: () => finalizeEnd('completed', undefined, { leaveOnly: true, byUser: true }) },
        {
          text: 'End for everyone',
          style: 'destructive',
          onPress: () => {
            conferenceEnd({ callId: snap.signalId }).catch(() => {});
            finalizeEnd('completed', undefined, { byUser: true, endAll: true });
          },
        },
      ]);
      return;
    }
    const reason = (snap.status === CALL_STATUS.OUTGOING
      || (snap.status === CALL_STATUS.INCOMING && snap.accepted)) ? 'cancelled' : 'completed';
    finalizeEnd(reason, undefined, { byUser: true });
  }, [finalizeEnd, reject, myId]);

  // HOST-ONLY kick — backend validates; a non-host gets a FORBIDDEN ack.
  const removeFromCall = useCallback(async (targetUserId) => {
    const snap = stateRef.current;
    if (!isMultiParty(snap) || !snap.signalId || !targetUserId) return;
    try {
      const ack = await conferenceRemove({ callId: snap.signalId, targetUserId: String(targetUserId) });
      if (ack?.error === 'FORBIDDEN') {
        Alert.alert('Group call', 'Only the host can remove a participant.');
      }
    } catch (_) { /* offline — roster broadcast reconciles on reconnect */ }
  }, []);

  // Mic state is owned by ONE function so the app and the OS call UI can never
  // fight over it. The OS (CallKit on iOS, the call notification on Android)
  // echoes every mute we push back to us as an onToggleMute event; feeding that
  // echo back into a TOGGLE made the two flip each other in a loop — observed
  // live on a video call: mic on→off→on→off within a second, ending muted, so
  // neither side could be heard even though every permission was granted.
  // `fromOS` marks the echo path: it never pushes the value back to the OS.
  const micSyncRef = useRef({ pushedMuted: null, at: 0 });
  const handBackRef = useRef({ key: null, at: 0 });
  const applyMic = useCallback((on, { fromOS = false } = {}) => {
    const snap = stateRef.current;
    if (snap.micOn === on) return;           // already there — never re-push
    dispatch({ type: ACT.SET_FLAG, key: 'micOn', value: on });
    sendCmd({ cmd: CMD.TOGGLE_MIC, on });
    if (!fromOS) {
      // Keep the OS call UI's mute button in sync with the in-app toggle, and
      // remember what we pushed so its echo is recognised and dropped.
      const ckId = snap.signalId || snap.callId;
      if (ckId) {
        micSyncRef.current = { pushedMuted: !on, at: Date.now() };
        nativeCall.setMuted(ckId, !on);
      }
    }
    // Conference: mirror the mute into the backend roster so every tile shows it.
    if (isMultiParty(snap) && snap.signalId) {
      conferenceMedia({ callId: snap.signalId, audioEnabled: on }).catch(() => {});
    }
  }, [sendCmd]);

  const toggleMic = useCallback(() => {
    applyMic(!stateRef.current.micOn);
  }, [applyMic]);

  // Multi-party: tell the server our OWN mic/camera state as soon as we are in
  // the call (and again whenever the signaling id changes — e.g. a late ring
  // adopted). The roster otherwise only learnt it from a toggle: a member who
  // answered with the camera on and never touched the button was listed with
  // videoEnabled false, so everyone else saw their AVATAR over a live camera.
  const publishedMediaRef = useRef(null);
  useEffect(() => {
    if (state.status !== CALL_STATUS.ACTIVE || !isMultiParty(state) || !state.signalId) {
      if (state.status === CALL_STATUS.IDLE) publishedMediaRef.current = null;
      return;
    }
    if (publishedMediaRef.current === state.signalId) return;
    publishedMediaRef.current = state.signalId;
    conferenceMedia({
      callId: state.signalId,
      audioEnabled: state.micOn !== false,
      videoEnabled: state.media === 'video' && state.cameraOn !== false,
    }).catch(() => {});
  }, [state.status, state.signalId, state.isGroup, state.isConference]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleCamera = useCallback(async () => {
    const snap = stateRef.current;
    const next = !snap.cameraOn;
    // Camera ON in an AUDIO call = WhatsApp-style upgrade to a video call. The
    // call only asked for the MIC permission, so request the camera now; the
    // media/cameraOn flags flip on the engine's mediaUpgraded confirmation
    // (getUserMedia can still fail/be denied).
    if (next && snap.media === 'audio') {
      // Upgrading TO video needs the camera itself — 'audio-fallback' (camera
      // denied, mic ok) means the upgrade specifically cannot happen.
      const ok = await ensureMediaPermissions('video');
      if (ok !== true) return;
      sendCmd({ cmd: CMD.TOGGLE_CAMERA, on: true });
      if (isMultiParty(snap) && snap.signalId) {
        conferenceMedia({ callId: snap.signalId, videoEnabled: true }).catch(() => {});
      }
      return;
    }
    dispatch({ type: ACT.SET_FLAG, key: 'cameraOn', value: next });
    sendCmd({ cmd: CMD.TOGGLE_CAMERA, on: next });
    // Conference: publish the per-participant video state so peers' tiles flip
    // between live video and the avatar tile.
    if (isMultiParty(snap) && snap.signalId) {
      conferenceMedia({ callId: snap.signalId, videoEnabled: next }).catch(() => {});
    }
  }, [sendCmd, ensureMediaPermissions]);

  const switchCamera = useCallback(() => {
    sendCmd({ cmd: CMD.SWITCH_CAMERA });
  }, [sendCmd]);

  // Screen share (video calls). The flag flips only on the engine's
  // started/stopped confirmation — getDisplayMedia shows an OS picker the user
  // can cancel, so an optimistic flip would lie. Unsupported platforms are
  // reported by the engine (screenShareError { unsupported }) with an alert.
  const toggleScreenShare = useCallback(() => {
    const snap = stateRef.current;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    sendCmd({ cmd: CMD.TOGGLE_SCREEN, on: !snap.screenSharing });
  }, [sendCmd]);

  // ---- mid-call "Add participant" (group calls) ----
  // Rings extra members INTO the live group call. Each invitee gets the normal
  // incoming-call request (app-socket ring + FCM wake + the media server's
  // group invite) and joins the room on Accept. The app-socket ring uses a
  // FRESH signaling id — the backend's ring for the original call id is
  // once-only (idempotent), so re-ringing it would be silently dropped.
  const inviteMoreToCall = useCallback((peersToAdd) => {
    const snap = stateRef.current;
    // Conference conversion: a LIVE 1:1 call may also add people — the engine
    // promotes the SFU room to a group and the backend converts the signaling
    // call into a conference (same callId, host = original caller).
    const liveOneToOne = !snap.isGroup && snap.status === CALL_STATUS.ACTIVE;
    if (!snap.isGroup && !liveOneToOne) return 0;
    if (snap.status !== CALL_STATUS.ACTIVE && !snap.accepted && snap.status !== CALL_STATUS.OUTGOING) return 0;
    // "Existing" = ONLY people currently on the live roster (joined or still
    // ringing) + self. NOT the original snap.peers invite list: someone who
    // declined / missed / dropped off is removed from participants but stays in
    // peers forever, and counting them here made them impossible to RE-ADD
    // ("member disconnect ho gaya, dubara add nahi hota"). The SDK + lobby both
    // support re-inviting a previous decliner (inviteToGroup clears
    // _groupJoined; the lobby re-adds them to `invited`).
    const existing = new Set([
      ...Object.keys(snap.participants || {}),
      ...(myId ? [String(myId)] : []),
    ]);
    const fresh = (Array.isArray(peersToAdd) ? peersToAdd : [peersToAdd])
      .filter((p) => p && p.id && !existing.has(String(p.id)))
      .map((p) => ({
        id: String(p.id),
        // Picker rows carry the contact's name/number — keep BOTH so the grid
        // can show "saved name, else number" instead of the Member placeholder.
        name: p.name || firstPhone(p.mobile, p.phone) || handleText(p) || 'Member',
        mobile: firstPhone(p.mobile, p.phone),
        avatar: p.avatar || null,
      }));
    const room = Math.max(0, (MAX_PARTICIPANTS - 1) - existing.size);
    const invitees = fresh.slice(0, room);
    if (!invitees.length) {
      if (room === 0) Alert.alert('Group call', `This call is full (up to ${MAX_PARTICIPANTS} people).`);
      return 0;
    }
    if (__DEV__) console.log('[CALL][APP] add-participant →', invitees.map((p) => p.id), { conference: true });
    // Remember the display names for this attempt — a failed media-server invite
    // comes back with ids only (see EVT.GROUP_INVITE_RESULT).
    lastInviteNamesRef.current = invitees.reduce((acc, p) => { acc[String(p.id)] = p.name; return acc; }, {});
    // 1) media-server invite (promotes a 1:1 room to group on first use, then
    //    incomingGroupCall + the engine re-invite loop)
    sendCmd({ cmd: CMD.INVITE_TO_GROUP, ids: invitees.map((p) => p.id) });
    // 2) backend CONFERENCE invite on the ORIGINAL signaling callId — the
    //    server converts the call to a conference (host = original caller),
    //    rings + pushes every invitee, arms per-invite ring timers and
    //    broadcasts the authoritative roster. Busy invitees come back in the
    //    ack so the UI can say "<name> is on another call".
    const sigId = snap.signalId;
    if (sigId) {
      conferenceInvite({
        callId: sigId,
        invitedUserIds: invitees.map((p) => p.id),
        operationId: `inv_${myId || 'me'}_${Date.now()}`,
      }).then((ack) => {
        if (ack && Array.isArray(ack.busyUserIds) && ack.busyUserIds.length) {
          const names = ack.busyUserIds
            .map((id) => (invitees.find((p) => String(p.id) === String(id))?.name) || 'Someone');
          Alert.alert('Group call', `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} currently on another call.`);
        }
      }).catch(() => {});
    } else {
      // No signaling id (edge: engine-only call) — legacy fresh-sig ring.
      const inviteSigId = `sig_${myId || 'me'}_${Date.now()}`;
      inviteSignalsRef.current.push({ sigId: inviteSigId, ids: invitees.map((p) => p.id) });
      ringCall({
        callId: inviteSigId,
        toUserIds: invitees.map((p) => p.id),
        media: snap.media,
        isGroup: true,
        groupId: snap.groupId,
        groupName: snap.groupName,
      });
      invitees.forEach((p) => notifyIncomingCall({ peerId: p.id, media: snap.media, callId: inviteSigId }));
    }
    // 3) optimistic roster: show invitees as ringing NOW; the backend roster
    //    broadcast reconciles the truth moments later.
    if (liveOneToOne) {
      dispatch({ type: ACT.SET_FLAG, key: 'isConference', value: true });
      dispatch({ type: ACT.SET_FLAG, key: 'isGroup', value: true });
    }
    invitees.forEach((p) => dispatch({ type: ACT.PARTICIPANT_INVITED, peer: p }));
    armGroupRingSweep();
    return invitees.length;
  }, [sendCmd, myId, armGroupRingSweep]);

  // Set on every user Speaker tap: speakerResult echoes inside this window may
  // be STALE (a fast double-tap's first echo landing after the second tap) and
  // must not flip the button back — the button leads, the engine converges.
  const speakerToggleTsRef = useRef(0);
  // Last time WE touched the iOS audio session/route (re-assert, engine audio
  // restart, CallKit activation). A route change shortly after one of these is
  // our own side effect; one with no such cause came from the user (CallKit
  // lock-screen speaker button / Control Center).
  const lastAudioOpTsRef = useRef(0);
  // Until when the route is being BOUNCED by us (AudioRoute.bounceRoute flips
  // to the other output and back). Route changes inside that window are ours,
  // never the user's — see onAudioRouteChanged.
  const routeBounceUntilRef = useRef(0);
  const toggleSpeaker = useCallback(() => {
    const next = !stateRef.current.speakerOn;
    if (__DEV__) console.log('[CALL][APP] toggleSpeaker →', next ? 'LOUDSPEAKER' : 'earpiece');
    speakerToggleTsRef.current = Date.now();
    // Always flip the button state immediately so it's a reliable toggle.
    dispatch({ type: ACT.SET_FLAG, key: 'speakerOn', value: next });
    if (Platform.OS === 'android') {
      // Android needs BOTH: applyAudioRoute sets the OS audio mode (loudspeaker vs
      // earpiece / device-volume), and CMD.SET_SPEAKER makes the engine setSinkId
      // re-route the WebView's WebRTC <audio> element — which actually carries the
      // call audio, so expo-av alone often left the sound on the loudspeaker
      // regardless of the toggle. A 'speakerResult: unsupported' no longer disables
      // the button (audioRouteSupported is forced true on Android), so it's safe.
      // Route through whichever owns the session — same single-owner rule as
      // applyInitialCallRoute (expo-av only when InCallManager isn't linked).
      if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(next);
      else applyAudioRoute(next);
      sendCmd({ cmd: CMD.SET_SPEAKER, on: next });
    } else {
      // iOS/desktop: best-effort via the engine's setSinkId.
      sendCmd({ cmd: CMD.SET_SPEAKER, on: next });
    }
  }, [sendCmd, applyAudioRoute]);

  const resumeAudio = useCallback(() => {
    dispatch({ type: ACT.NEEDS_UNMUTE, value: false });
    sendCmd({ cmd: CMD.RESUME_AUDIO });
  }, [sendCmd]);

  // Force the HARDWARE route to match the speaker BUTTON — the button is the
  // single source of truth, the hardware follows it, never the other way round.
  // Called after every event that can silently reset the OS route (CallKit
  // didActivateAudioSession, interruption end, foreground return): those were
  // the "audio is loud but the speaker button shows off, and it takes several
  // taps to regain control" desyncs — the OS flipped the route, the button
  // never knew. Android = both layers (expo-av OS mode + engine setSinkId);
  // iOS native engine = InCallManager via CMD.SET_SPEAKER (an EXPLICIT off is
  // now asserted too — the engine previously only ever forced speaker ON).
  // iOS WebView engine stays OS-routed (SET_SPEAKER there would only flip
  // audioRouteSupported and disable the button).
  const reassertSpeakerRoute = useCallback(() => {
    const s = stateRef.current;
    if (!s.answeredAt || s.status === CALL_STATUS.IDLE || s.status === CALL_STATUS.ENDED) return;
    const on = !!s.speakerOn;
    lastAudioOpTsRef.current = Date.now();
    if (__DEV__) console.log('[CALL][APP][audio] re-asserting route to match button →', on ? 'LOUDSPEAKER' : 'earpiece');
    if (Platform.OS === 'android') {
      // Re-assert through the session owner. Also re-arms the call audio mode if
      // something (a telephony interruption, another app grabbing focus) knocked
      // us back to MODE_NORMAL mid-call — AudioRoute.start() is guarded, so this
      // only re-applies routing when the session is already up.
      if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(on);
      else applyAudioRoute(on);
      sendCmd({ cmd: CMD.SET_SPEAKER, on });
    } else if (isNativeCallEngine()) {
      sendCmd({ cmd: CMD.SET_SPEAKER, on });
    }
  }, [applyAudioRoute, sendCmd]);

  // Re-assert the call's audio session + route + remote playback + mic. Called when
  // the app returns to foreground AND when CallKit (re)activates the audio session
  // (didActivateAudioSession) — both are moments iOS may have torn down or replaced
  // our play-and-record session, leaving the WebView WebRTC call silent. Self-gates
  // to an answered (active) call so it never fires on a ringing/ended call.
  // iOS LOCKED / killed answer: the user picks Speaker on the CallKit lock
  // screen before JS has attached its route listener (or while it is still
  // booting), so the button never learned about it — and the re-assert that
  // follows CallKit's (late) audio activation forced the earpiece back: the
  // loudspeaker "deselected itself" a few seconds later. Before re-asserting,
  // read the LIVE route: Speaker while the button says earpiece, and the user
  // hasn't touched the in-app button since answering → adopt Speaker. Must run
  // BEFORE configureIOSAudioSession, which itself resets the route.
  const adoptExternalSpeakerRoute = useCallback(async () => {
    if (Platform.OS !== 'ios') return false;
    const s = stateRef.current;
    if (s.speakerOn) return false;
    if (Date.now() < routeBounceUntilRef.current) return false; // mid-bounce: not the user's pick
    // RNCallKeep.getAudioRoutes() ACTIVATES the audio session (getAudioInputs →
    // setActive:YES). Before CallKit has activated the call session that
    // pre-empts it — CallKit's own activation then fails and the mic stays
    // dead. Only read routes once CallKit's session is live.
    if (isNativeCallEngine() && !isCallKitAudioActive()) return false;
    const answeredMs = Number(s.answeredAt) || 0;
    if (speakerToggleTsRef.current && speakerToggleTsRef.current >= answeredMs) return false;
    try {
      const callKeep = require('react-native-callkeep');
      const RNCallKeep = callKeep.default || callKeep;
      const routes = await RNCallKeep.getAudioRoutes();
      const onSpeaker = Array.isArray(routes)
        && routes.some((r) => r && r.selected && (r.type === 'Speaker' || r.name === 'Speaker'));
      if (!onSpeaker) return false;
      markCallEvent('audio:route-adopt-speaker');
      if (__DEV__) console.log('[CALL][APP][audio] live route is Speaker (picked outside the app) → button follows');
      // The re-assert below reads stateRef in this same tick — update it now,
      // the reducer render catches up with the same value.
      stateRef.current = { ...stateRef.current, speakerOn: true };
      dispatch({ type: ACT.SET_FLAG, key: 'speakerOn', value: true });
      if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(true);
      return true;
    } catch (_) {
      return false;
    }
  }, []);

  const reassertCallAudio = useCallback(async () => {
    const s = stateRef.current;
    if (!s.answeredAt || s.status === CALL_STATUS.IDLE || s.status === CALL_STATUS.ENDED) return;
    lastAudioOpTsRef.current = Date.now();
    await adoptExternalSpeakerRoute();
    try {
      if (Platform.OS === 'ios') await configureIOSAudioSession();
    } catch (_) { /* best-effort */ }
    // Route re-assert (both platforms): the session swap that brought us here is
    // exactly the moment the OS may have silently moved audio to the loudspeaker
    // while the button still says earpiece (or vice versa).
    reassertSpeakerRoute();
    resumeAudio();
    // An interruption / session swap can leave the local track disabled — re-assert
    // the mic so it matches the button state.
    sendCmd({ cmd: CMD.TOGGLE_MIC, on: s.micOn !== false });
  }, [adoptExternalSpeakerRoute, configureIOSAudioSession, reassertSpeakerRoute, resumeAudio, sendCmd]);

  // Force-rebuild the engine's WHOLE audio pipeline (fresh mic getUserMedia →
  // producer.replaceTrack + re-attach every remote stream). Needed when CallKit
  // (re)activates the process audio session on iOS: tracks created BEFORE the
  // switch stay 'live' but their WebKit audio units are dead — silence both ways
  // that no watchdog can see. Idempotent, so it's also fired as a post-connect
  // safety net.
  const restartEngineAudio = useCallback(() => {
    const s = stateRef.current;
    if (s.status === CALL_STATUS.IDLE || s.status === CALL_STATUS.ENDED) return;
    lastAudioOpTsRef.current = Date.now();
    sendCmd({ cmd: CMD.RESTART_AUDIO });
  }, [sendCmd]);

  // ---- iOS OUTGOING caller-side silence recovery ----
  // The outgoing call is registered with CallKit only at connect
  // (reportOutgoingConnected — dial-time registration caused the ~2-ring drop,
  // so its timing is intentional and untouched). That LATE registration makes
  // CallKit activate the AVAudioSession AFTER the WebRTC pipeline was built:
  // tracks read 'live' but their audio units are dead, and both existing
  // repairs (the single 800ms restart + the didActivateAudioSession rebuild)
  // race the activation ordering and can miss — caller silent until a manual
  // Speaker toggle. This bounded loop re-runs EXACTLY the toggle's effective
  // repair — hand the live session to react-native-webrtc → rebuild the audio
  // pipeline → re-assert the button's CURRENT route — without ever flipping
  // the user's speaker choice. Confirmation signal: the engine's 'audioResumed'
  // event latches outgoingAudioRecoveryRef.confirmed and cancels the loop; the
  // native engine doesn't emit it today, so the loop is hard-bounded at 3
  // passes (~1.1s, ~1.8s, ~2.5s after 'stream'). Self-gated: iOS + native
  // engine + direction 'outgoing' + status ACTIVE + not reconnecting; cleared
  // on call end and on reconnect. Incoming calls, Android, mic logic and the
  // WebView engine are never touched.
  const runOutgoingAudioRecoveryPass = useCallback(() => {
    const oar = outgoingAudioRecoveryRef.current;
    oar.timer = null;
    if (oar.confirmed) return;
    const s = stateRef.current;
    if (Platform.OS !== 'ios' || !isNativeCallEngine()) return;
    // BOTH directions. This ladder was originally armed for the caller only,
    // because that is where the CallKit activation race was first seen. The
    // RECEIVER loses the same race — and loses it more often: CallKit activates
    // its audio session asynchronously after the answer, so the single 800ms
    // `restartEngineAudio` on connect and the `onAudioSessionActivated` handler
    // can BOTH land before the session is live. Everything then looks healthy
    // (tracks 'live', call 'connected') and the call is silent both ways until
    // the user toggles Speaker by hand — exactly the reported "iOS pe kabhi
    // awaaz nahi aati", and exactly what this ladder already repairs for the
    // caller. Every pass is idempotent and the loop stops the moment audio is
    // confirmed, so running it for an incoming call adds no new behaviour, only
    // the retries the receiver never had.
    if (s.status !== CALL_STATUS.ACTIVE || s.reconnecting) return;
    oar.attempts += 1;
    if (__DEV__) console.log('[CALL][APP][audio] call audio recovery pass', oar.attempts, '/ 3', { dir: s.direction });
    try { audioSessionDidActivate(); } catch (_) { /* best-effort */ }
    restartEngineAudio();
    reassertSpeakerRoute();
    // Passes 2+: the soft repairs above re-assert the SAME route, which is a
    // session-level no-op when the audio unit started against the dead
    // pre-CallKit session (react-native-webrtc runs without manual-audio mode,
    // so audioSessionDidActivate alone can't restart an already-running unit).
    // Replicate the ONE thing the manual Speaker toggle does that these don't:
    // an actual AVAudioSession route CHANGE (opposite output → back), which
    // forces iOS to rebuild the voice-processing unit. Route lands back on the
    // button's current state, so the user's choice is never flipped.
    // Bounce exactly ONCE per call (pass 2, ~1.8s in) — enough to rebuild the
    // unit, without an audible route blip on every later pass.
    if (oar.attempts === 2 && AudioRoute.isAvailable()) {
      routeBounceUntilRef.current = Date.now() + 1200;
      AudioRoute.bounceRoute(!!s.speakerOn);
    }
    if (oar.attempts < 3) {
      oar.timer = setTimeout(runOutgoingAudioRecoveryPass, 700);
    }
  }, [restartEngineAudio, reassertSpeakerRoute]);

  // iOS: cycle the MIC track off → on once (engine-level; the UI's mute state
  // is untouched, ~300 ms). Re-enabling the track makes WebRTC restart the
  // RECORDING side of the audio unit against the now-live CallKit session.
  // Field case 2026-10-22: a call answered on a locked, killed iPhone sent NO
  // RTP for 80 s — the iPhone could hear, so the recovery ladder above saw
  // audio "confirmed" and stopped — until the user tapped Mute. Deliberately
  // NOT gated on that confirmation: hearing the peer says nothing about the mic.
  const micBlipRef = useRef(0);
  const micBlip = useCallback((why) => {
    if (Platform.OS !== 'ios' || !isNativeCallEngine()) return;
    const s = stateRef.current;
    if (s.status !== CALL_STATUS.ACTIVE || s.micOn === false) return;
    if (Date.now() - micBlipRef.current < 3000) return;
    micBlipRef.current = Date.now();
    markCallEvent('audio:mic-blip', { why });
    sendCmd({ cmd: CMD.TOGGLE_MIC, on: false });
    setTimeout(() => {
      const cur = stateRef.current;
      if (cur.status === CALL_STATUS.ACTIVE && cur.micOn !== false) sendCmd({ cmd: CMD.TOGGLE_MIC, on: true });
    }, 300);
  }, [sendCmd]);

  const scheduleOutgoingAudioRecovery = useCallback(() => {
    if (Platform.OS !== 'ios' || !isNativeCallEngine()) return;
    setTimeout(() => micBlip('connected'), 2000);
    const oar = outgoingAudioRecoveryRef.current;
    if (oar.timer) clearTimeout(oar.timer);
    oar.attempts = 0;
    oar.confirmed = false;
    // First pass at ~1.1s: after the existing 800ms restart, so it acts only
    // when that single shot lost the activation race.
    oar.timer = setTimeout(runOutgoingAudioRecoveryPass, 1100);
  }, [runOutgoingAudioRecoveryPass, micBlip]);

  // ---- audio-interruption recovery (WhatsApp parity) ----
  // A phone / WhatsApp / other VoIP call grabs the OS audio focus mid-call, so the
  // OS mutes our WebRTC audio and may release the mic — UNAVOIDABLE while that
  // other call holds the mic/speaker hardware. Our call itself stays CONNECTED
  // (the engine WebView lives on at the app root). When the user returns to our app
  // (the interruption is over → AppState flips back to 'active'), re-arm the audio
  // session + route, resume remote playback, and re-assert the mic so the call's
  // sound comes back on its own instead of staying silent. Self-gates: only acts
  // during an answered (active) call. Placed AFTER resumeAudio so all the audio
  // helpers are initialised (an earlier effect can't reference them — TDZ on deps).
  useEffect(() => {
    const onChange = (next) => {
      if (next !== 'active') return;
      reassertCallAudio();
      // iOS + CallKit: a call answered from the LOCK SCREEN ran with capture
      // refused (background WKWebView) — the unlock/foreground moment is when
      // getUserMedia is guaranteed to work again, so force the engine to
      // produce/rebuild its audio pipeline now. No-op outside a live call.
      if (Platform.OS === 'ios' && nativeCall.isAvailable()) {
        restartEngineAudio();
      }
    };
    const sub = AppState.addEventListener('change', onChange);
    return () => { try { sub.remove(); } catch (_) { /* */ } };
  }, [reassertCallAudio, restartEngineAudio]);

  // ---- network-change ICE restart (APP-6) ----
  // A mid-call network switch (wifi↔cellular, or reconnecting to a different AP)
  // changes the device's local candidates; without a transport renegotiation the
  // WebRTC media path stays pinned to the dead route and the call silently hangs.
  // On any connection-TYPE change during an answered call, ask the engine to
  // restart ICE so the SDK re-gathers candidates and recovers the media path.
  useEffect(() => {
    let lastType = null;
    const unsub = NetInfo.addEventListener((s) => {
      const type = s?.type || null;
      const prev = lastType;
      lastType = type;
      if (prev == null) return; // first sample — just record the baseline
      if (type === prev) return; // no type change
      const snap = stateRef.current;
      if (!snap.answeredAt) return;
      if (snap.status !== CALL_STATUS.ACTIVE && snap.status !== CALL_STATUS.INCOMING && snap.status !== CALL_STATUS.OUTGOING) return;
      if (__DEV__) console.log('[CALL] network type changed', { prev, type }, '→ CMD.RESTART_ICE');
      sendCmd({ cmd: CMD.RESTART_ICE });
    });
    return () => { try { unsub(); } catch (_) { /* */ } };
  }, [sendCmd]);

  // ---- minimize / maximize (WhatsApp-style floating call window) ----
  // Shrink the call to a draggable floating window so the rest of the app stays
  // usable; the call (audio + video media) keeps running because the engine
  // WebView and CallProvider live at the app root, independent of navigation.
  const minimize = useCallback(() => {
    // Never minimize into a LOCKED device — that would expose the app over the
    // keyguard. Return to the lock screen instead (covers outgoing/caller calls and
    // mid-call locks, via the LIVE lock check).
    if (isDeviceLockedNow()) { returnToLockScreen(); return; }
    dispatch({ type: ACT.SET_FLAG, key: 'minimized', value: true });
  }, []);

  // Leave the call UI while locked → return to the system lock screen (not the app).
  const leaveToLock = useCallback(() => {
    returnToLockScreen();
  }, []);
  const maximize = useCallback(() => {
    dispatch({ type: ACT.SET_FLAG, key: 'minimized', value: false });
  }, []);

  // Promote the compact incoming-call heads-up banner to the full-screen ring
  // screen (tap the banner). Until this fires, an unanswered incoming call rings
  // only as the top banner so the user can keep using the app (WhatsApp-style).
  const expandIncoming = useCallback(() => {
    autoExpandedRef.current = false;
    dispatch({ type: ACT.SET_FLAG, key: 'incomingExpanded', value: true });
  }, []);

  // The inverse: drop the full-screen ring screen back to the persistent top
  // strip, so an un-answered incoming call behaves like a minimized one — the
  // user can keep using the app and the call stays visible and reachable. Back
  // used to be swallowed here, which left the user stuck on the ring screen with
  // no way out but answering or declining.
  // Swipe the ringing banner away. UI-ONLY: the call is untouched (still
  // ringing, still answerable from the OS notification / CallKit), and the flag
  // is cleared on the next foreground so the banner comes back — the whole point
  // being that dismissing it is temporary, not a way to lose a live call.
  // CallManager.getActiveCall() — the single source of truth any surface can
  // ask, instead of inferring "is there a call?" from whether some banner
  // happens to be mounted. Returns the live call, or null when genuinely idle.
  // Reads the ref (not `state`) so a caller inside an event handler / timer
  // always sees the current call rather than the one captured at render time.
  const getActiveCall = useCallback(() => {
    const active = stateRef.current;
    if (!active || active.status === CALL_STATUS.IDLE) return null;
    return active;
  }, []);

  const dismissIncomingBanner = useCallback(() => {
    if (__DEV__) console.log('[CALL][APP] call banner swiped away — call stays live, banner returns on next foreground');
    dispatch({ type: ACT.SET_FLAG, key: 'bannerDismissed', value: true });
  }, []);

  const collapseIncoming = useCallback(() => {
    // A call that arrived on a LOCKED device must never reveal the app behind it.
    if (isDeviceLockedNow() || lockedCallRef.current) { returnToLockScreen(); return; }
    dispatch({ type: ACT.SET_FLAG, key: 'incomingExpanded', value: false });
  }, []);

  const queryPresence = useCallback((ids = []) => {
    return new Promise((resolve) => {
      const ref = `qp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      presenceWaiters.current[ref] = resolve;
      sendCmd({ cmd: CMD.QUERY_PRESENCE, ids: ids.map(String), ref });
      setTimeout(() => {
        if (presenceWaiters.current[ref]) { resolve({}); delete presenceWaiters.current[ref]; }
      }, 5000);
    });
  }, [sendCmd]);

  // ---- reliable incoming + lifecycle over the app socket ----
  // The calling-service WebRTC SDK only reaches a callee whose WebView engine is
  // already connected, which is why incoming calls "sometimes" don't ring. The
  // app socket is always connected, so the server pushes `call:incoming` here:
  // we show the ring immediately AND wake the engine so the real WebRTC incoming
  // (carrying the callId needed to accept) can arrive and reconcile.
  const onSignalIncoming = useCallback((payload, opts = {}) => {
    const snap = stateRef.current;
    const callerId = payload?.from?.id ? String(payload.from.id) : null;
    if (__DEV__) console.log('\n[CALL][APP] ═════ INCOMING STEP 0 call:incoming signal (app socket) ═════', { callerId, currentStatus: snap.status, payload });
    markCallEvent('signal:incoming', { callerId, status: snap.status, callId: payload?.callId, via: payload?.uuid ? 'socket' : 'push' });
    if (!callerId) return;
    // P-C-16: learn the server-minus-device clock offset, from a ring that came
    // LIVE over the socket only (a push can be hours late; the pending-pull stamps
    // device time) — push staleness is then judged on server time, so a phone
    // whose clock runs fast no longer drops live calls.
    if (opts.liveSocket && payload?.ts) observeServerTime(payload.ts);
    // A ring for a call we JUST ended/declined — a late VoIP push (APNs queued
    // it while the device was unreachable), a socket re-ring, or the caller's
    // redial-loop reassert. The ENGINE 'incoming' path has these guards; this
    // app-socket/push path lacked them, so the dead call re-rang full CallKit
    // and answering it hit a server record that no longer exists ("cut karte
    // hi wahi call wapas — pick karo to disconnect"). Same windows as the
    // engine guard: exact ids 60s; same-peer un-answered PEER_REDIAL_GUARD_MS
    // (short enough that a deliberate call-back still rings). Dismiss every
    // native surface the push may already have raised (the AppDelegate must
    // report each VoIP push to CallKit, so the dead ring is up before JS sees
    // the payload).
    {
      const re = recentEndedRef.current;
      const pid = payload?.callId ? String(payload.callId) : null;
      const idHit = !!(pid && re.ids.includes(pid) && Date.now() - re.ts < 60000);
      // Conference RE-INVITE exception: a conference keeps the SAME signalId for
      // its whole life, so a member who left and is re-added by the host gets a
      // ring whose callId this guard just blacklisted — and their phone never
      // rang ("dubara add karo to call hi nahi jati"). The backend stamps every
      // conference ring with `ts` at emit time: a ring MINTED AFTER our local
      // end is a genuine re-invite → let it ring. A stale re-delivery of the
      // OLD ring carries a ts from BEFORE the end and stays blocked.
      // Two independent signals, ORed because they guard different clocks:
      //  • payload.ts (SERVER clock) newer than our local end — but device
      //    clock skew can defeat a bare comparison, so
      //  • ≥5s of LOCAL time since the end also qualifies: the stale
      //    re-deliveries this guard exists for land within ~1-2s of the end;
      //    a host re-adding someone is always slower than that.
      // GROUP calls reuse their callId for re-invites exactly as conferences do
      // (same multi-party call — see isMultiParty), so a member re-added to a
      // group call was being swallowed here by the id the guard blacklisted at
      // their earlier leave. The exception now covers both.
      const conferenceReinvite = (!!payload?.isConference || !!payload?.isGroup)
        && (Number(payload?.ts || 0) > (re.ts || 0)
          || Date.now() - (re.ts || 0) > 5000);
      // 1:1-ONLY guard. A conference invite must never be suppressed by it: the
      // "peer" on a conference ring is the HOST, so a 1:1 with that same host that
      // ended seconds earlier would otherwise swallow a genuine conference invite.
      //
      // FRESH-RING EXCEPTION — the same `ts` test the conference branch above
      // already uses, for the same reason.
      //
      // This guard exists to swallow a STALE re-delivery of the ring we just
      // ended (a queued VoIP push, a socket replay). Those carry the ORIGINAL
      // ring's `ts`, minted BEFORE our end. A ring the backend minted AFTER our
      // end is a real, new call — someone dialling us again — and swallowing it
      // loses the call completely: no banner, nothing in the notification shade,
      // nothing in the app when it is opened. Observed on device: a callback
      // placed a couple of seconds after a missed call vanished with only
      // "incoming for a just-ended call — dismissing, not re-ringing" in the log.
      //
      // A lost call is far worse than a redundant re-ring, so a fresh ring always
      // wins. The peer guard now only blocks a ring that is genuinely stale.
      const ringMintedAfterOurEnd = Number(payload?.ts || 0) > (re.ts || 0);
      const peerHit = !payload?.isGroup && !payload?.isConference
        && !ringMintedAfterOurEnd
        && (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED)
        && re.peerId === callerId && Date.now() - re.ts < PEER_REDIAL_GUARD_MS;
      if ((idHit && !conferenceReinvite) || peerHit) {
        if (__DEV__) console.log('[CALL][APP] incoming for a just-ended call — dismissing, not re-ringing', { callId: pid, idHit, peerHit });
        cancelAllIncomingCallNotifee();
        nativeCall.dismissIncoming(pid, payload?.uuid || null);
        return;
      }
    }
    // Blocked relationship → never ring (I blocked them, or they blocked me). The
    // backend should drop these, but enforce client-side too so a blocked contact
    // can never reach me even if a stray push/signal arrives. Silent (no reject) so
    // block status isn't revealed to the caller — their call just times out.
    if (!snap.isGroup && !payload?.isGroup) {
      const rel = getBlockRelation(callerId);
      if (rel.iBlocked || rel.blockedMe) {
        if (__DEV__) console.log('[CALL][APP] incoming ignored — blocked contact', { callerId, rel });
        // P-C-05: a VoIP push has ALREADY raised the CallKit ring (Apple rule) —
        // end it, or it rings on with no JS state behind it. 3 = unanswered, which
        // looks like a missed ring (the caller must not learn they are blocked),
        // and no reject goes to the server for the same reason.
        if (opts.skipNativeUi) nativeCall.dismissIncoming(payload?.callId, payload?.uuid || opts.voipUuid || null, 3);
        return;
      }
    }
    if (snap.status === CALL_STATUS.INCOMING && isDifferentCall(snap, payload?.callId)) {
      // P-C-20: a SECOND, different call while one is ringing. It is NOT a
      // re-assertion of the ring we hold: the uuid re-binding below would point
      // the live call at this call's CallKit uuid and end the first CallKit call.
      // The backend busy-gates, so this needs a race; if its VoIP push already put
      // a CallKit ring up, end that one (busy) and tell the caller (event-driven).
      if (__DEV__) console.log('[CALL][APP] second call while ringing — not re-binding', { live: snap.signalId, incoming: payload?.callId });
      if (opts.skipNativeUi) {
        nativeCall.dismissIncoming(payload?.callId, payload?.uuid || opts.voipUuid || null, 3);
        rejectCallSignal({
          callId: payload?.callId || null, callerId,
          cause: { code: 'busy_ringing_other', trigger: 'system', source: 'app_auto', appState: AppState.currentState || null },
        });
      }
      return;
    }
    if (snap.status === CALL_STATUS.INCOMING) {
      // Already ringing (e.g. WebRTC arrived first, or it rang notification-only in
      // the background) → record the signal id.
      if (!snap.signalId && payload?.callId) dispatch({ type: ACT.SET_SIGNAL, signalId: payload.callId });
      // ENGINE-FIRST ring on an Android app that is in the background but
      // UNLOCKED: the media-server ring staged INCOMING without posting any OS
      // notification (displayIncomingCall is iOS-only) and this socket ring
      // used to post nothing either — no heads-up, no Answer button, the call
      // rang out unseen. Post the CallStyle now that the signaling id is known.
      // Locked phones are covered by the ring effect's lock hand-back; a
      // visible app by its pop-up effect.
      if (Platform.OS === 'android' && !snap.signalId && payload?.callId
        && !snap.accepted && !snap.answeredAt && !acceptingRef.current && !endedRef.current
        && AppState.currentState !== 'active' && !isDeviceLockedNow()) {
        stopRinging();
        const p = snap.peer || {};
        displayIncomingCallNotifee({
          _src: 'engineFirst',
          callId: payload.callId,
          callerId: p.id,
          callerName: snap.isGroup ? (snap.groupName || 'Group call') : (p.name || 'Unknown'),
          callerDisplayName: snap.isGroup ? (snap.groupName || 'Group call') : (p.name || null),
          callerUserName: p.userName || null,
          callerHideContact: p.hideContact ? 'true' : 'false',
          callerMobile: phoneText(p.mobile),
          callerImage: p.avatar || null,
          callType: snap.media === 'video' ? 'video' : 'audio',
          media: snap.media,
          isGroup: !!snap.isGroup,
          isConference: !!snap.isConference,
          groupId: snap.groupId || null,
          groupName: snap.groupName || null,
        });
      }
      // The ring is being ASSERTED again (backend re-ring, push replay, recovery
      // pull). That is by definition a "present this call" event, so a banner the
      // user swiped away earlier must come back with it.
      if (snap.bannerDismissed) dispatch({ type: ACT.SET_FLAG, key: 'bannerDismissed', value: false });
      // Same caller, RICHER identity (the socket ring after a thin intent/push
      // payload): refine the ringing peer. Without this the first, thinnest
      // payload decided the name for the whole ring — a hidden caller stayed on
      // my phonebook name even after the socket said hideContact:true.
      const from = payload?.from || null;
      if (from && snap.peer?.id && String(snap.peer.id) === String(callerId)) {
        const handle = from.userName || from.publicUsername || from.username || null;
        const hasHide = from.hideContact !== undefined && from.hideContact !== null;
        const adds = (handle && handle !== snap.peer.userName)
          || (hasHide && Boolean(from.hideContact) !== Boolean(snap.peer.hideContact))
          || (phoneText(from.mobile) && !phoneText(snap.peer.mobile));
        if (adds) {
          const refined = buildIncomingPeer({ ...from, id: callerId }, snap.peer);
          dispatch({
            type: ACT.SET_FLAG,
            key: 'peer',
            value: { ...snap.peer, ...refined, avatar: refined.avatar || snap.peer.avatar || null },
          });
        }
      }
      // CallKit UUID CONVERGENCE for the engine-rang-first case. When the media
      // server's ring stages the call, it reports CallKit under the ENGINE callId
      // and mints its own uuid; if a VoIP push then reports the SAME logical call
      // natively under the backend uuid (keyed on the signaling id), CallKit holds
      // TWO calls for one call. Answering one makes iOS end the other, and that
      // endCall event is indistinguishable from a decline — the call died the
      // instant it was answered. Binding both ids to the backend uuid collapses
      // them into one (registerCallUuid ends the superseded uuid, and our own
      // end-echo is swallowed in nativeCallService). No-op without a uuid.
      const uuidNow = payload?.uuid || payload?.callUuid || payload?.callKitUuid || null;
      if (uuidNow && Platform.OS === 'ios' && nativeCall.isAvailable()) {
        if (payload?.callId) nativeCall.registerCallUuid(payload.callId, uuidNow);
        if (snap.callId) nativeCall.registerCallUuid(snap.callId, uuidNow);
      }
      // A full-screen RE-ENTRY (the user tapped the notification / a full-screen
      // intent launched us / fromAccept) must PROMOTE a notification-only ring to the
      // full-screen CallOverlay — otherwise the call UI never replaces the launch
      // cover and the user is stuck on a caller-name screen. Also mark it locked if
      // the device is locked so back/end returns to the lock screen.
      if (opts.fromAccept || opts.fullScreen) {
        autoExpandedRef.current = false; // the user asked for the full screen
        if (snap.notificationOnly) dispatch({ type: ACT.SET_FLAG, key: 'notificationOnly', value: false });
        dispatch({ type: ACT.SET_FLAG, key: 'incomingExpanded', value: true });
        if (isDeviceLockedNow() || deviceLockedRef.current) {
          lockedCallRef.current = true;
          setLockedCall(true);
        }
      }
      return;
    }
    // The LATE app-socket / VoIP ring of the group call we are ALREADY in. When
    // the server's group fan-out lags, the media-server ring gets here first and
    // we join with no signalId; the backend's own ring for the same call can then
    // land minutes later (seen: ~2 min). isDifferentCall() can't tell it apart
    // without a signalId, so it was left alone — but on iOS that push had already
    // raised a SECOND CallKit ring under its own uuid, and answering it made iOS
    // "End & Accept": the live call was cut (typically while the user was away
    // sharing their screen). Same host + group + we hold no (or the same)
    // signalId → it IS this call: adopt the id, tell the server we answered, and
    // take down only the duplicate CallKit ring.
    if (snap.isGroup && snap.answeredAt && payload?.isGroup && payload?.callId
      && snap.peer?.id && String(snap.peer.id) === callerId
      && (!snap.signalId || String(snap.signalId) === String(payload.callId))
      && (snap.status === CALL_STATUS.ACTIVE || snap.status === CALL_STATUS.INCOMING)) {
      const sid = String(payload.callId);
      if (__DEV__) console.log('[CALL][APP] late ring from the host of the group call we are in', { sid, callId: snap.callId });
      // The server can also deliver a ring for an OLDER call by the same host
      // (seen: 14 minutes late). The signaling id carries its creation time
      // (sig_<caller>_<ms>) — only an id minted around this call's start is
      // this call. A stale one is just a dead ring: dismissed below, never
      // adopted (hang-up / sync would otherwise talk about the wrong call).
      const sidMs = Number(sid.split('_').pop());
      const freshForThisCall = !Number.isFinite(sidMs) || !snap.startedAt
        || sidMs >= snap.startedAt - 120000;
      if (!snap.signalId && freshForThisCall) {
        dispatch({ type: ACT.SET_SIGNAL, signalId: sid });
        acceptCallSignal({ callId: sid, callerId }).catch(() => {});
        conferenceAccept({ callId: sid, operationId: payload?.operationId || payload?.inviteId || null }).catch(() => {});
      }
      const dupUuid = payload?.uuid || payload?.callUuid || payload?.callKitUuid || opts.voipUuid
        || (opts.skipNativeUi ? nativeCall.knownUuidFor(sid) : null) || null;
      const liveUuid = nativeCall.knownUuidFor(snap.callId) || nativeCall.knownUuidFor(snap.signalId);
      if (Platform.OS === 'ios' && dupUuid && String(dupUuid).toLowerCase() !== String(liveUuid || '').toLowerCase()) {
        nativeCall.dismissIncoming(null, dupUuid, 2);
      }
      return;
    }
    if (snap.status !== CALL_STATUS.IDLE && snap.status !== CALL_STATUS.ENDED) {
      // busy. P-C-05: when a VoIP push already raised a CallKit ring for a
      // DIFFERENT call, end it (provably different callId only — a duplicate push
      // for the live call must leave it alone) and reject for the caller.
      if (opts.skipNativeUi && isDifferentCall(snap, payload?.callId)) {
        nativeCall.dismissIncoming(payload?.callId, payload?.uuid || opts.voipUuid || null, 3);
        rejectCallSignal({
          callId: payload?.callId || null, callerId,
          cause: { code: 'busy', trigger: 'system', source: 'app_auto', appState: AppState.currentState || null },
        });
      }
      return;
    }
    // A NEW call is starting: the previous call's end-linger RESET (3s / 500ms,
    // see finalizeEnd) must not fire into it — it wiped a call-back that
    // arrived within the linger ("call-back right after a decline does nothing").
    if (resetTimerRef.current) { clearTimeout(resetTimerRef.current); resetTimerRef.current = null; }
    endedRef.current = false;
    acceptingRef.current = false; // new ring → a previous call's accept lock must never block this one
    initialRouteAppliedRef.current = false; // new call → re-arm the initial route (see the engine-'incoming' note)
    const peer = buildIncomingPeer({ ...(payload?.from || {}), id: callerId }, stateRef.current?.peer);
    const members = Array.isArray(payload?.members) ? payload.members.map(String).filter(Boolean) : [];
    const others = members
      .filter((id) => id !== callerId && id !== myId)
      .map((id) => ({ id, name: 'Member', avatar: null }));
    // A CONFERENCE IS a group call, always — even when the ring carries no member
    // list and no explicit isGroup (the backend rings a re-invited member with just
    // the conference callId + isConference). Without this the invite was built as a
    // 1:1: the ring showed the HOST's name instead of the conference, accept routed
    // audio to the EARPIECE instead of the loudspeaker, the participants grid never
    // rendered, and — worst — the 1:1-only same-peer redial guard above became
    // eligible to suppress the ring entirely. Push payloads get the same treatment
    // in mapPushToIncoming; this is the app-socket / pending-pull path.
    const isConferenceRing = !!payload?.isConference;
    // Roster-based inference needs `myId` to subtract US from the member list. On a
    // COLD push-wake the auth user isn't hydrated yet (myId === null), so a 1:1 ring
    // whose roster is [caller, me] left one "other" — us — and the call was built as
    // a GROUP: it then answered on the LOUDSPEAKER by design (speakerOn = video ||
    // group). Without myId, require TWO others (a real 3-party call still qualifies).
    const othersThreshold = myId ? 1 : 2;
    const isGroup = !!payload?.isGroup || isConferenceRing || others.length >= othersThreshold;
    const roster = isGroup ? [peer, ...others] : [peer];
    // Remember which conference INVITE this ring belongs to, so accept/reject can
    // settle that exact invite server-side. Cleared for a non-conference ring so a
    // stale id can never ride along on the next call.
    // Kept for ANY multi-party ring, not just an isConference-flagged one: the
    // accept path now emits call:conference:accept for group calls too, and the
    // server settles that invite BY operationId (see CONFERENCE_CALL_SERVER_CHANGES
    // §5). Dropping it on a group ring left the invite unsettled — the member
    // joined the media room but never appeared in the broadcast roster.
    conferenceOpIdRef.current = (isConferenceRing || isGroup)
      ? (payload?.operationId || payload?.inviteId || null)
      : null;
    // Foreground incoming call → present ONLY the OS push notification (CallStyle
    // with Accept/Decline), NOT the in-app banner/ring screen (product choice;
    // call case only). We STILL enter INCOMING state (flagged notificationOnly) so
    // the full lifecycle works: Accept/Decline on the notification answer/reject
    // it, and a cancel/timeout dismisses it. `opts.fromAccept` (user already tapped
    // Accept) forces the normal in-app connect path.
    // Present incoming calls via the OS notification (the in-app banner is
    // disabled). notification-only in EVERY state — foreground AND backgrounded —
    // so a backgrounded callee (whose live socket made the server skip the wake
    // push) still gets a real-time CallStyle notification from this socket path
    // instead of nothing. The ONE exception is a call that woke a LOCKED device
    // (AppState 'active' while the keyguard is up): that keeps the full-screen
    // CallOverlay over the lock screen. `fromAccept` also forces the full path.
    // A FULL-SCREEN-INTENT launch (a killed/locked device woken by the call, i.e.
    // the OS launched the app specifically to ring) must ALWAYS show the full-screen
    // CallOverlay — never notification-only. At cold-start neither AppState (often
    // 'inactive'/'background' for the first ticks) nor isDeviceLockedNow() can be
    // trusted to read 'active'+locked in time, so relying on them dropped the call to
    // notification-only and the app showed ChatList instead of the call (the
    // regression vs the old code, which had no notification-only path). The
    // _fullScreen marker on the push/notification action is the reliable signal.
    // notification-only is an ANDROID-only product choice (present the call via the
    // native CallStyle OS notification instead of the in-app banner). On iOS there
    // is NO native call notification UI and isDeviceLockedNow() is always false
    // (no keyguard module), so this path must NEVER suppress the in-app call UI —
    // otherwise an iOS call (foreground OR tapped from the banner) shows nothing.
    const fullScreenLaunch = !!opts.fullScreen;
    // LOCKED device ⇒ full-screen CallOverlay, decided from the LOCK signals
    // alone (live keyguard check OR the native lock receiver). The old
    // condition also required AppState === 'active', but on a push/socket wake
    // the INCOMING signal is routinely processed a tick BEFORE AppState commits
    // 'active' — the race classified a locked-device call as notification-only
    // and the full-screen call UI never appeared ("locked device pe call ui
    // full screen open nahi hota"). The overlay renders in the React tree
    // regardless of foreground state, so if the app is truly backgrounded the
    // notification's full-screen intent / body tap still brings it up with the
    // overlay already in place.
    const lockedAtRing = isDeviceLockedNow() || deviceLockedRef.current;
    const notificationOnly = Platform.OS === 'android'
      && !opts.fromAccept && !fullScreenLaunch
      && !lockedAtRing;
    // Staged marker for the engine-'incoming' reconcile race. GROUP/CONFERENCE
    // included: a foreground invitee gets the app-socket ring and the media
    // server's incomingGroupCall within the SAME tick, and without the marker
    // the engine event fell through to fresh staging (dropped by the reducer
    // busy-guard) — losing the engine callId and hanging accept on
    // pendingAccept ("Connecting…" forever). Both events carry the INVITER as
    // `from`, so the same peer-match works for group and 1:1 alike.
    stagedIncomingRef.current = { peerId: callerId, ts: Date.now() };
    dispatch({
      type: ACT.INCOMING,
      callId: null,                       // WebRTC id arrives via the engine
      signalId: payload?.callId || null,
      awaitingEngine: true,
      peer,
      peers: roster,
      isGroup,
      groupId: payload?.groupId || null,
      groupName: payload?.groupName || null,
      media: payload?.media || 'audio',
      // Conference invite: renders "Conference call" everywhere, camera
      // defaults OFF, roster comes from the backend after joining.
      isConference: !!payload?.isConference,
      hostId: payload?.conferenceHost || null,
      chatId: isGroup ? null : deriveChatId(myId, callerId),
      nowMs: Date.now(),
      notificationOnly,
    });
    // GROUP/CONFERENCE ONLY — drop the engine's post-decline swallow window.
    // The SDK auto-declines a media-server group ring for 15s after we declined
    // that group, so the host's re-invite loop can't ghost-re-ring us. But a
    // conference keeps ONE group id for its whole life, so a member who declined
    // and was then deliberately re-added by the host had their real invite
    // swallowed INSIDE the engine — no `incoming` event, no ring, nothing the app
    // could recover from. This backend ring is authoritative and has already
    // passed the just-ended guards above, so any surviving decline memory is
    // stale. Chained on ensureConnected (idempotent) because the SDK instance
    // must exist for the command to land. 1:1 decline memory is NOT touched.
    if (isGroup) {
      Promise.resolve(ensureConnected())
        .then(() => sendCmd({ cmd: CMD.CLEAR_GROUP_DECLINE }))
        .catch(() => {});
    }
    if (notificationOnly) {
      // Show / refresh the OS notification (the native FCM service usually posted
      // it already; this covers a socket-first race). Both key the notification on
      // callId.hashCode(), so this is a refresh — never a duplicate. No in-app
      // ringtone: the call notification channel rings. Engine is warmed so a quick
      // Accept connects fast; the ring timeout still auto-misses if unanswered.
      displayIncomingCallNotifee({
        _src: 'notificationOnly',
        callId: payload?.callId,
        callerId,
        callerName: isGroup ? (payload?.groupName || 'Group call') : (peer?.name || 'Unknown'),
        // Same as the other two posters: `peer.name` already went through the
        // full resolver with the ring payload's identity, so hand it over
        // rather than making the notification re-derive one from less.
        callerDisplayName: isGroup
          ? (payload?.groupName || 'Group call')
          : (peer?.name || null),
        callerUserName: peer?.userName || null,
        callerHideContact: peer?.hideContact ? 'true' : 'false',
        callerMobile: phoneText(peer?.mobile),
        callerImage: peer?.avatar || null,
        callType: payload?.media || 'audio',
      });
      emitRinging(payload?.callId); // ring-ack: the OS ring is up
      armRingTimeout();
      ensureConnected();
      return;
    }
    // iOS with CallKit: the native call screen (reported below, or by the VoIP
    // push's AppDelegate handler on a killed/locked device) IS the ring UI and
    // plays the system ringtone — so don't also play the in-app expo-av ringtone
    // or expand the in-app ring overlay, which would double-ring and stack a
    // second screen under CallKit. The in-app CallOverlay takes over once the user
    // answers on the CallKit screen (accepted → overlay un-collapses). Every other
    // case (Android, or an iOS build without the CallKit native module) keeps the
    // in-app ring exactly as before.
    const useCallKit = Platform.OS === 'ios' && nativeCall.isAvailable();
    // Android reaching here while NOT visibly foreground (locked, screen off,
    // backgrounded) keeps the OS CallStyle notification as the ringing surface —
    // its channel plays the ringtone and its full-screen intent brings the
    // activity up. Playing the in-app ringtone too would double-ring.
    const appVisible = AppState.currentState === 'active';
    if (!useCallKit && (Platform.OS !== 'android' || appVisible)) startRinging('incoming');
    // Ring-ack: this device is ringing (in-app ring, CallStyle or CallKit) →
    // the caller may switch "Calling…" → "Ringing…".
    emitRinging(payload?.callId);
    armRingTimeout();
    // Record whether the device was locked when this call arrived → back/end will
    // return to the lock screen instead of exposing the app. Use BOTH the live
    // keyguard check AND the native lock-receiver value (deviceLockedRef, driven by
    // SCREEN_OFF/USER_PRESENT) so a cold-start where one signal isn't ready yet still
    // treats a locked-screen call as locked — preventing navigation off the call.
    const locked = isDeviceLockedNow() || deviceLockedRef.current;
    lockedCallRef.current = locked;
    setLockedCall(locked);
    ensureConnected(); // wake the WebRTC engine so its `incoming` can land
    // Show the WhatsApp-style FULL-SCREEN incoming screen (rather than the
    // compact top banner) when the ring comes up while the app isn't in the
    // foreground — i.e. woken from background / over the lock screen. When the
    // app is actively in use, keep the non-intrusive banner. Callers may force
    // this via opts.expand (e.g. a full-screen-intent launch).
    // iOS: ALWAYS take over full-screen for an incoming call, even when the app is
    // foreground on another screen — iOS has no native call UI, so an incoming call
    // must cover whatever screen the user is on (WhatsApp behaviour), not just show
    // a top banner.
    const shouldExpand = useCallKit
      ? false // CallKit is the ring UI; the overlay un-collapses on answer.
      : (Platform.OS === 'ios'
        ? true
        : (opts.expand !== undefined
          ? opts.expand
          // Locked device always takes the full-screen ring (it shows over the
          // keyguard); otherwise expand only when the app wasn't in active use.
          : (lockedAtRing || AppState.currentState !== 'active')));
    // The ring's PRESENTATION decision — the single thing that determines whether
    // the user gets the top banner or the full-screen call screen, and until now
    // the only step of the incoming path that logged nothing at all.
    if (__DEV__) {
      console.log('[CALL][APP][ring] presentation decided', {
        shouldExpand,
        willShow: shouldExpand ? 'FULL-SCREEN ring' : 'top BANNER',
        notificationOnly,
        useCallKit,
        lockedAtRing,
        appState: AppState.currentState,
        optsExpand: opts.expand,
        optsFullScreen: !!opts.fullScreen,
      });
    }
    autoExpandedRef.current = !!shouldExpand;
    if (shouldExpand) {
      dispatch({ type: ACT.SET_FLAG, key: 'incomingExpanded', value: true });
    }
    // The in-app ring (ringtone + UI) is now up — dismiss EVERY OS call
    // notification so its looping ringtone doesn't double with ours and the
    // heads-up doesn't sit on top of the in-app ringing screen (one UI at a
    // time). cancel-all avoids missing it when the posted id differs from the
    // live state id. ONLY when the app is visibly foreground: on a locked /
    // screen-off / backgrounded Android device the OS notification IS the ring
    // (its channel ringtone + full-screen intent) — cancelling it here killed
    // the only thing that could open the full-screen call UI. The
    // dismiss-on-foreground effect clears it the moment the app comes up.
    // ...and NOT when the device is LOCKED. An incoming call shows our activity
    // over the keyguard, so `appVisible` reads true while the user is still
    // looking at the lock screen. Cancelling here then left the ring with no OS
    // surface at all: pressing Home/Back took the call screen away and the call
    // went on ringing invisibly until it landed as "Missed" — reproduced on
    // device, the ring notification was gone in 2 of 3 locked rings.
    // SILENCE, not cancel: the call is still ringing. cancelAllIncomingCallNotifee
    // dead-marks every shown id natively ("cancelled" for 120s), so when the user
    // then left the app mid-ring the hand-back re-post was refused ("ring skipped
    // — call already cancelled"): no banner, no ringtone, while the caller rang
    // on (A063 13:31:51, 2026-12-15).
    if (Platform.OS !== 'android' || (appVisible && !isDeviceLockedNow())) silenceIncomingCallNotifee();
    // CRITICAL de-dup: converge on the SAME CallKit UUID the native iOS VoIP push
    // uses. The backend mints one RFC4122 `uuid` per call; the AppDelegate reports
    // CallKit with THAT uuid, while this JS socket path would otherwise mint its
    // OWN uuid for the `sig_..._<ms>` callId → CallKit sees TWO distinct calls for
    // one logical call (the duplicate incoming banner, and a leftover CallKit call
    // that lingers during/after an answered call). Binding callId→uuid HERE, before
    // we report, makes both paths share one UUID so CallKit collapses them into a
    // single call — and end/decline dismisses the exact call the native side put up.
    // No-op when the payload carries no uuid (older backend) → zero behaviour change.
    const backendCallUuid = payload?.uuid || payload?.callUuid || payload?.callKitUuid || null;
    if (backendCallUuid && payload?.callId) {
      nativeCall.registerCallUuid(payload.callId, backendCallUuid);
    }
    // iOS CallKit: report the incoming call so the native call screen rings (also
    // when foreground). Skipped when a VoIP push already reported it (opts.skip
    // NativeUi) to avoid a duplicate CallKit call. No-op on Android (CallKeep is
    // iOS-gated; Android rings via expo-call-ui CallStyle instead).
    const ident = callKitIdFor(peer, isGroup, payload?.groupName || 'Group call');
    rememberRecents(ident, {
      isGroup, peer, members: roster, groupId: payload?.groupId, groupName: payload?.groupName,
    });
    if (!opts.skipNativeUi) {
      nativeCall.displayIncomingCall(
        payload?.callId, ident.handle, ident.name,
        (payload?.media || 'audio') === 'video',
        ident.handleType,
      );
    }
  }, [myId, startRinging, armRingTimeout, ensureConnected, sendCmd]);

  // Match an inbound lifecycle signal to the current call (by signalId if known).
  const matchesCurrent = (payload) => {
    const snap = stateRef.current;
    if (snap.status === CALL_STATUS.IDLE) return false;
    const pid = payload?.callId ? String(payload.callId) : null;
    if (!pid) {
      // No id on the event. Every current backend terminal emit carries a
      // callId, so an id-less frame is legacy/stale — let it dismiss a ringing
      // (not yet answered) call for compatibility, but never end a call the
      // user has already answered.
      return !snap.answeredAt && snap.status !== CALL_STATUS.ACTIVE;
    }
    // signalId and the WebRTC callId can differ + reconcile late. A terminal event
    // keyed on EITHER must be honoured — dropping it on a signalId-only mismatch was
    // a cause of one-sided ending / ghost ringing.
    const ids = [snap.signalId, snap.callId].filter(Boolean).map(String);
    if (ids.length === 0) return true;
    return ids.includes(pid);
  };
  // Terminal signal for a call whose JS state never built (or already reset) —
  // but the NATIVE ring can still be up: the iOS AppDelegate reports every VoIP
  // push to CallKit before JS stages INCOMING, and the Android CallStyle
  // notification rings on its own. matchesCurrent() returning false used to
  // drop these signals entirely, leaving the device RINGING/VIBRATING with no
  // call UI anywhere ("device vibrate but call ui not show"). Silence the
  // native surfaces and remember the id so a late push can't re-ring it.
  // Guarded to IDLE/ENDED so a mismatched id can never touch a LIVE call.
  const dismissGhostRing = useCallback((payload) => {
    const pid = payload?.callId ? String(payload.callId) : null;
    if (!pid) return;
    const st = stateRef.current.status;
    if (st !== CALL_STATUS.IDLE && st !== CALL_STATUS.ENDED) return;
    if (__DEV__) console.log('[CALL][APP] terminal signal for un-staged call — dismissing native ring', { callId: pid });
    cancelAllIncomingCallNotifee();
    nativeCall.dismissIncoming(pid, payload?.uuid || null);
    const re = recentEndedRef.current;
    recentEndedRef.current = (Date.now() - re.ts < 60000)
      // Fresh guard window: merge the id, KEEP the earlier ts (extending it
      // would stretch the same-peer 8s window and could eat a genuine redial).
      ? { ...re, ids: [...re.ids, pid].slice(-6) }
      : { ids: [pid], peerId: null, ts: Date.now() };
  }, []);
  const onSignalCancelled = useCallback((payload) => {
    if (!matchesCurrent(payload)) { dismissGhostRing(payload); return; }
    const snap = stateRef.current;
    // GROUP/CONFERENCE we are already IN: a cancel withdraws ONE member's invite,
    // it can never mean "end the call for someone who has already answered". This
    // was the only terminal handler without the carve-out its siblings
    // (onSignalRejected / onSignalEnded) have — and because a conference reuses one
    // callId forever, matchesCurrent() happily matched a cancel aimed at a
    // completely different member and tore our live call down.
    if (snap.isGroup && snap.answeredAt) {
      const by = payload?.by != null ? String(payload.by) : null;
      if (__DEV__) console.log('[CALL][APP] cancel on a group call we already answered — dropping only that member', { by });
      if (by) removeGroupParticipant(by, 'cancelled');
      return;
    }
    finalizeEnd(snap.direction === 'incoming' ? 'missed' : 'cancelled', undefined, { serverEnded: true });
  }, [finalizeEnd, dismissGhostRing, removeGroupParticipant]);
  const onSignalRejected = useCallback((payload) => {
    if (!matchesCurrent(payload)) return;
    const snap = stateRef.current;
    if (snap.isGroup) {
      // ONE member declining must never end the group call — drop only them;
      // the call ends when nobody is left on the roster.
      const by = payload?.by != null ? String(payload.by) : null;
      if (by) removeGroupParticipant(by, 'rejected');
      return;
    }
    finalizeEnd('rejected', undefined, { serverEnded: true });
  }, [finalizeEnd, removeGroupParticipant]);
  const onSignalEnded = useCallback((payload) => {
    if (!matchesCurrent(payload)) { dismissGhostRing(payload); return; }
    const snap = stateRef.current;
    if (snap.isGroup) {
      const by = payload?.by != null ? String(payload.by) : null;
      // The server now relays `call:ended` to the ender too (contract §2). Our
      // own end is a plain (idempotent) finalize — never "drop my own tile".
      if (by && myId && by === String(myId)) { finalizeEnd('completed'); return; }
      // The HOST hanging up before we joined the media room cancels the whole
      // thing for us (nothing to connect to); once we're connected the media
      // layer ('ended'/peerLeft) is authoritative for a host exit.
      if (by && by === String(snap.peer?.id || '') && snap.direction === 'incoming' && !snap.remoteJoined) {
        finalizeEnd('completed');
        return;
      }
      // A member leaving ends only THEIR tile, not the call.
      if (by) removeGroupParticipant(by, 'completed');
      return;
    }
    finalizeEnd('completed', undefined, { serverEnded: true });
  }, [finalizeEnd, removeGroupParticipant, dismissGhostRing, myId]);

  // ── Reliability contract §4: reconcile the LIVE call with the server ───────
  // Terminal signals are delivered once. If our socket was down / the app was
  // backgrounded at that instant, the peer's end/reject/cancel never reached us
  // and we sit on "Calling…" (forever, if already ACTIVE) or a ghost ring. Ask
  // the server what it thinks of the call we hold; act ONLY on an authoritative
  // `ended` (never on a timeout / unauthenticated ack), and only if we still
  // hold the same call after the round trip.
  const reconcileLiveCall = useCallback(async (source = 'unknown') => {
    const snap = stateRef.current;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    // Only the SIGNALING id is a server call record. A call that reached us
    // through the media server alone (a group ring whose app-socket fan-out never
    // came) has just the WebRTC id, which call:sync does not know — and it
    // answers an unknown id with status "ended". Asking with it cut the call on
    // the first foreground, e.g. the moment the iOS screen-share sheet closed.
    const id = snap.signalId;
    if (!id) return;
    // A call dialled a moment ago may not have reached the server yet (the
    // ring emit is queued behind the same reconnect) — don't race our own ring.
    if (Date.now() - (snap.startedAt || 0) < 3000) return;
    let ack = null;
    try { ack = await syncCallState({ callId: id }); } catch (_) { return; }
    if (!ack || ack.ok === false || ack.timedOut) return; // not server truth
    if (ack.status !== 'ended') return;                    // live — leave it alone
    // "ended" with no record behind it (never versioned, no end time, no
    // reason) is the server not knowing the id — not proof the call is over.
    if (!ack.version && !ack.endedAt && !ack.endReason && !ack.endedBy) return;
    // A connected GROUP call lives in the media room, not in the 1:1 call
    // record: a member's own ring leg can be settled ("missed", "ended") server
    // side while the call they joined is very much alive. While anyone else is
    // still in the room, that record says nothing — the room's own leave /
    // callEnded events end the call.
    {
      const s = stateRef.current;
      const othersLive = s.isGroup && s.status === CALL_STATUS.ACTIVE
        && Object.values(s.participants || {}).some((p) => p && p.joined && !p.left);
      if (othersLive) {
        if (__DEV__) console.log('[CALL][APP] call:sync says ended, but the group room is live — ignoring', { source, id });
        return;
      }
    }
    const live = stateRef.current;
    if (live.status === CALL_STATUS.IDLE || live.status === CALL_STATUS.ENDED) return;
    const ids = [live.signalId, live.callId].filter(Boolean).map(String);
    if (!ids.includes(String(ack.callId || id))) return; // we moved on to another call
    // Map the server's contract reason onto our finalize outcome vocabulary.
    const incoming = live.direction === 'incoming';
    const answered = !!live.answeredAt || live.status === CALL_STATUS.ACTIVE;
    let reason = 'completed';
    switch (ack.endReason) {
      case 'rejected': reason = incoming ? 'missed' : 'rejected'; break;
      case 'cancelled': reason = incoming ? 'missed' : 'cancelled'; break;
      case 'missed': reason = incoming ? 'missed' : 'cancelled'; break;
      case 'failed': reason = answered ? 'completed' : 'failed'; break;
      default: reason = answered ? 'completed' : (incoming ? 'missed' : 'cancelled');
    }
    if (__DEV__) console.log('[CALL][APP] call:sync says ENDED — clearing stuck call', { source, id, endReason: ack.endReason, endedBy: ack.endedBy, reason });
    finalizeEnd(reason, reason === 'failed' ? 'Call ended' : undefined);
  }, [finalizeEnd]);
  const reconcileLiveCallRef = useRef(reconcileLiveCall);
  reconcileLiveCallRef.current = reconcileLiveCall;
  // Caller-only safety net: the server says the callee is unreachable (logged
  // out / deactivated / deleted / blocked / no active session). The ring ack
  // usually catches this first; this covers the case where the event lands after
  // the dial already started. Ends the outgoing call with the server's message.
  const onSignalUnavailable = useCallback((payload) => {
    if (!matchesCurrent(payload)) return;
    if (stateRef.current.direction !== 'outgoing') return;
    finalizeEnd('failed', payload?.message || 'User is unavailable right now.');
  }, [finalizeEnd]);
  // Only the CALLER receives this: the callee answered over the app socket.
  // Stop the "no answer" ring timeout so a slow WebRTC media stream can't trip a
  // false "missed", and reflect "Connecting…" until the `stream` flips to ACTIVE.
  const onSignalAccepted = useCallback((payload) => {
    if (!matchesCurrent(payload)) return;
    const snap = stateRef.current;
    if (snap.direction !== 'outgoing') return;
    clearRingTimeout();
    if (snap.status === CALL_STATUS.OUTGOING && !snap.accepted) {
      dispatch({ type: ACT.SET_FLAG, key: 'accepted', value: true });
      // Start the caller's timer the moment the callee answers (preserved into
      // ACTIVE when media connects, so it counts from answer like WhatsApp).
      if (!snap.answeredAt) dispatch({ type: ACT.SET_FLAG, key: 'answeredAt', value: Date.now() });
      // The ring timeout is cleared now; guard against the media never connecting
      // after the answer (otherwise the caller hangs on "Connecting…" too).
      armConnectWatchdog();
    }
    // A media-plane decline may have landed BEFORE this accept (inside its
    // grace) and stopped the media dial. Resume it; no-op if it is alive.
    if (!snap.isGroup && !snap.remoteJoined) sendCmd({ cmd: CMD.RESUME_DIAL });
  }, [clearRingTimeout, armConnectWatchdog, sendCmd]);

  // Server-authoritative end-of-ring (XR-1 / APP-4). The backend ring timer fired
  // before either side hung up. Previously the caller's end-of-ring depended ONLY
  // on the local timer (armRingTimeout) — clock skew between server and device
  // could double-end or ring past the server's window. Honour the server signal:
  // an outgoing call ends as "No answer"; an un-accepted incoming becomes missed.
  const onSignalTimeout = useCallback((payload) => {
    if (!matchesCurrent(payload)) { dismissGhostRing(payload); return; }
    const snap = stateRef.current;
    // Group call where someone already JOINED: the server ring window closing
    // only clears the still-unanswered members — the live call continues.
    if (snap.isGroup && snap.answeredAt) {
      Object.values(snap.participants || {})
        .filter((p) => p && !p.joined)
        .forEach((p) => removeGroupParticipant(p.id));
      return;
    }
    if (snap.direction === 'outgoing') finalizeEnd('cancelled', 'No answer', { serverEnded: true });
    else if (snap.direction === 'incoming' && !snap.answeredAt) finalizeEnd('missed', undefined, { serverEnded: true });
  }, [finalizeEnd, removeGroupParticipant, dismissGhostRing]);

  // Multi-device dismissal (XR-1 / APP-4). Another device on THIS account handled
  // the call, or the caller cancelled — dismiss the ring on THIS device. finalizeEnd
  // tears down the ring UI / ringtone / notifee / CallKit by callId. Map the reason:
  // answered elsewhere → 'completed' (quiet dismiss, no "missed" notification);
  // anything else → 'missed' for an un-answered incoming, else 'cancelled'.
  const onSignalCancelledElsewhere = useCallback((payload) => {
    if (!matchesCurrent(payload)) return;
    const snap = stateRef.current;
    const reason = String(payload?.reason || '');
    // A multi-device dismissal is about THE RING. Once we have answered on THIS
    // device we are a participant, not a ringing invite — and on a conference
    // (one immortal callId) a dismissal minted for another member, or for our own
    // earlier invite to the same call, matches this one exactly. Never let it end
    // a call we are already in.
    if (snap.isGroup && snap.answeredAt) {
      if (__DEV__) console.log('[CALL][APP] cancelled-elsewhere on a group call we already answered — ignored', { reason });
      return;
    }
    if (reason === 'answered_elsewhere' || reason === 'accepted_elsewhere') {
      // WE are the winning device → this is a stray sibling-dismiss that leaked
      // to a duplicate socket of our own device (the server carries the winner's
      // deviceId in the payload). It must not end the call we just answered.
      const winnerDevice = payload?.winnerDeviceId ? String(payload.winnerDeviceId) : null;
      if (winnerDevice && deviceIdRef.current && winnerDevice === deviceIdRef.current) return;
      // Same defense without a deviceId: once OUR answer produced a connected
      // call (remote media flowing), an "answered elsewhere" dismissal can only
      // be stale — the answer-lock would have blocked our accept otherwise.
      if (snap.status === CALL_STATUS.ACTIVE && snap.remoteJoined) return;
      // Cold-start guard: THIS device accepted this very call moments ago and
      // deviceId hasn't loaded yet (push/CallKit cold boot) — the dismiss is our
      // own win echoing on a duplicate socket. If we had actually LOST, the
      // accept ack cleared this marker (answeredElsewhere) and we fall through.
      const mine = myAcceptedCallRef.current;
      const pid = String(payload?.callId || '');
      if (mine.id && (!pid || pid === mine.id) && (Date.now() - mine.ts) < 15000) {
        if (__DEV__) console.log('[CALL][APP] answered_elsewhere ignored — this device accepted it (cold-start echo)');
        return;
      }
      finalizeEnd('completed');
      return;
    }
    if (snap.direction === 'incoming' && !snap.answeredAt) finalizeEnd('missed');
    else finalizeEnd('cancelled');
  }, [finalizeEnd]);

  // Recovery pull (XR-2 / APP-5). On socket (re)connect (incl. cold start) while
  // we're IDLE, ask the server for any invite that is STILL ringing for us — a
  // push-woken / just-reconnected callee whose live `call:incoming` was missed
  // (CallStyle notif timed out, socket was down) recovers the ring here.
  const pullStillRingingInvites = useCallback(async () => {
    if (stateRef.current.status !== CALL_STATUS.IDLE) return;
    try {
      // RETRY (observed live): the pull fires the instant the socket connects,
      // but the backend may not have finished binding this socket's session yet —
      // the ACK comes back `{ok:false, error:'not authenticated'}` even though
      // the very same socket receives user-targeted events (call:incoming)
      // moments later. Without a retry, a cold-started app silently loses its
      // one chance to recover a still-ringing invite. Retry a couple of times
      // with backoff; a no-ack timeout resolves ok:true and stops the loop.
      let ack = null;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt) {
          await new Promise((r) => setTimeout(r, 1200 * attempt));
          if (stateRef.current.status !== CALL_STATUS.IDLE) return; // a real ring landed meanwhile
        }
        ack = await pullPendingCalls();
        if (ack?.ok !== false) break; // success (or optimistic timeout) — done
      }
      const calls = Array.isArray(ack?.calls) ? ack.calls : [];
      if (!calls.length) {
        // Sweep ONLY on an AUTHORITATIVE empty answer. A session-bind failure
        // (ok:false after retries) or a no-ack timeout is a GUESS, not server
        // truth — sweeping on it killed the CallKit call the user had JUST
        // answered on a cold boot (app opened to nothing, caller kept ringing).
        if (ack?.ok === false || ack?.timedOut) return;
        // The user has ALREADY ANSWERED a CallKit call the server says does not
        // exist (an instant-cancel's ring outlived the call on this device):
        // end it NOW. The old flow left them on a fake "connected" CallKit call
        // for up to 20s (the answer-pending pull loop) before the delayed sweep
        // below ran. Clearing the flag also stops that loop on its next tick,
        // and the server's missed-call push/log still shows it as MISSED.
        if (pushAcceptPendingRef.current) {
          if (__DEV__) console.log('[CALL][APP] answered CallKit call is DEAD (server-authoritative) — ending immediately');
          pushAcceptPendingRef.current = false;
          nativeCall.endAllCalls();
          return;
        }
        // Server-truth reconcile: NOTHING is ringing for us. Any CallKit call
        // iOS is still showing is a GHOST — a VoIP-rung call whose cancel never
        // reached the killed/locked app (Apple forbids a VoIP cancel push), or a
        // call orphaned by a JS crash/reload — and it holds the audio session +
        // an ongoing-call UI the user can't control. Sweep it. The 1500ms delay
        // lets a VoIP push racing this pull commit its INCOMING state first; the
        // IDLE re-check guarantees a live/ringing call is never touched.
        setTimeout(() => {
          if (stateRef.current.status === CALL_STATUS.IDLE) nativeCall.endAllCalls();
        }, 1500);
        return;
      }
      if (stateRef.current.status !== CALL_STATUS.IDLE) return; // a real ring landed meanwhile
      // Take the freshest still-ringing invite and render it through the normal
      // incoming path (shows ring + wakes the WebRTC engine to reconcile callId).
      const inv = calls[0] || {};
      const from = inv.from || {};
      onSignalIncoming({
        from: {
          id: (from.id != null ? String(from.id) : (inv.callerId != null ? String(inv.callerId) : null)),
          // Server names are PUSH names — buildIncomingPeer decides what is
          // actually shown (saved name → number → push name).
          name: from.name || inv.callerName || 'Unknown',
          pushName: from.pushName || inv.callerPushName || from.name || inv.callerName || null,
          mobile: firstPhone(from.mobile, from.mobileNumber, inv.callerMobile),
          avatar: from.avatar || inv.callerImage || null,
          // This is the app-foreground recovery path, so it rebuilds `from`
          // field by field — and it has to carry the privacy bits too, or a
          // call recovered here rings under a different name than the same
          // call arriving live through onSignalIncoming.
          userName: from.userName || from.publicUsername || inv.callerUserName || null,
          hideContact: Boolean(
            from.hideContact ?? from.privacySettings?.hideContact ?? inv.callerHideContact,
          ),
        },
        callId: inv.callId || null,
        media: inv.media || inv.callType || 'audio',
        members: Array.isArray(inv.members) ? inv.members : [],
        isGroup: !!inv.isGroup,
        isConference: !!inv.isConference,
        conferenceHost: inv.conferenceHost || null,
        operationId: inv.operationId || inv.inviteId || null,
        groupId: inv.groupId || null,
        groupName: inv.groupName || null,
        // Server-authoritative "still ringing RIGHT NOW", so stamp it as minted
        // now. This is what lets the recent-ended guard's conference-reinvite
        // exception fire on the RECOVERY path: a conference reuses one callId for
        // its whole life, so a member who left and was re-added has that callId
        // sitting in the just-ended blacklist. With no `ts` the exception's
        // `ts > re.ts` test was `0 > re.ts` — always false — so the pull recovered
        // the invite and the guard immediately threw it away again. The invite
        // still had to survive the server's own liveness check to reach here.
        ts: Date.now(),
      });
    } catch (_) { /* best-effort recovery */ }
  }, [onSignalIncoming]);
  pullStillRingingRef.current = pullStillRingingInvites;

  // ── Conference roster handlers (server-authoritative) ─────────────────────
  // The backend broadcasts the full roster on every change; clients render
  // exactly what it says. Names/avatars are resolved locally (contact
  // directory / already-known participants) — the wire carries only ids.
  const onConferenceRoster = useCallback((payload) => {
    const snap = stateRef.current;
    if (!payload?.callId || String(payload.callId) !== String(snap.signalId || '')) return;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    // Only a FULL roster payload syncs state — the granular joined/updated
    // events (no participants array) are informational; the roster broadcast
    // that always follows them carries the truth.
    if (!Array.isArray(payload.participants)) return;
    dispatch({ type: ACT.CONFERENCE_SYNC, roster: payload, selfId: myId ? String(myId) : null });
  }, [myId]);

  // Granular mute/camera/status change for ONE member. The backend emits this
  // alone on call:conference:media (no roster broadcast follows), so it has to
  // be merged here rather than waiting for a full roster that never comes.
  const onConferenceParticipantUpdated = useCallback((payload) => {
    const snap = stateRef.current;
    if (!payload?.callId || String(payload.callId) !== String(snap.signalId || '')) return;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    if (Array.isArray(payload.participants)) return onConferenceRoster(payload);
    if (!payload.userId || (myId && String(payload.userId) === String(myId))) return;
    dispatch({
      type: ACT.PARTICIPANT_MEDIA,
      id: String(payload.userId),
      audioEnabled: typeof payload.audioEnabled === 'boolean' ? payload.audioEnabled : undefined,
      videoEnabled: typeof payload.videoEnabled === 'boolean' ? payload.videoEnabled : undefined,
      status: payload.status || undefined,
    });
  }, [myId, onConferenceRoster]);

  const onConferenceConverted = useCallback((payload) => {
    // Our live 1:1 just became a conference (the OTHER side added someone).
    onConferenceRoster(payload);
  }, [onConferenceRoster]);

  const onConferenceHostChanged = useCallback((payload) => {
    const snap = stateRef.current;
    if (!payload?.callId || String(payload.callId) !== String(snap.signalId || '')) return;
    dispatch({ type: ACT.SET_FLAG, key: 'hostId', value: payload.hostId ? String(payload.hostId) : null });
  }, []);

  const onConferenceParticipantLeft = useCallback((payload) => {
    const snap = stateRef.current;
    if (!payload?.callId || String(payload.callId) !== String(snap.signalId || '')) return;
    // Tell the engine to stop any re-invite loop for them; the roster
    // broadcast that follows removes the tile.
    if (payload.userId) sendCmd({ cmd: CMD.STOP_INVITE, id: String(payload.userId) });
  }, [sendCmd]);

  const onConferenceEnded = useCallback((payload) => {
    const snap = stateRef.current;
    if (!payload?.callId || String(payload.callId) !== String(snap.signalId || '')) return;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    finalizeEnd('completed');
  }, [finalizeEnd]);

  // This device was KICKED by the host — tear the call down with a clear label.
  const onConferenceRemoved = useCallback((payload) => {
    const snap = stateRef.current;
    if (!payload?.callId || String(payload.callId) !== String(snap.signalId || '')) return;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    finalizeEnd('completed', 'You were removed from this call');
  }, [finalizeEnd]);

  // Attach the server→client call listeners, re-attaching whenever the socket
  // (re)connects so a fresh underlying instance keeps them.
  useEffect(() => {
    if (!isAuthenticated) return undefined;
    const handlers = {
      onIncoming: (payload) => onSignalIncoming(payload, { liveSocket: true }),
      onCancelled: onSignalCancelled,
      onAccepted: onSignalAccepted,
      onRejected: onSignalRejected,
      onEnded: onSignalEnded,
      onUnavailable: onSignalUnavailable,
      onTimeout: onSignalTimeout,
      onCancelledElsewhere: onSignalCancelledElsewhere,
      onConferenceConverted,
      onConferenceRoster,
      onConferenceParticipantJoined: onConferenceRoster, // roster follows; joined event is informational
      onConferenceParticipantLeft,
      onConferenceParticipantUpdated,
      onConferenceHostChanged,
      onConferenceEnded,
      onConferenceRemoved,
      // Ring-ack: a callee device is really ringing → "Calling…" → "Ringing…".
      onRinging: (p) => {
        const snap = stateRef.current;
        if (!p?.callId || snap.status !== CALL_STATUS.OUTGOING || snap.ringingConfirmed) return;
        if (String(p.callId) !== String(snap.signalId || '')) return;
        dispatch({ type: ACT.SET_FLAG, key: 'ringingConfirmed', value: true });
      },
      onPrewarm: (p) => {
        if (p && typeof p.token === 'string' && p.token) {
          sendCmd({ cmd: CMD.SET_TOKEN, token: p.token, iceServers: Array.isArray(p.iceServers) ? p.iceServers : null });
        }
      },
    };
    let unsub = () => {};
    let wasConnected = false;
    const unsubState = subscribeSocketState((s) => {
      const connected = !!s.connected;
      if (connected && !wasConnected) {
        unsub();
        unsub = registerCallSignalListeners(handlers);
        // On every (re)connect while IDLE, recover any still-ringing invite the
        // device may have missed while offline / killed (XR-2 / APP-5).
        pullStillRingingInvites();
        // …and while NOT idle, reconcile the call we hold with the server — a
        // terminal event lost during the socket gap is corrected here (§4).
        reconcileLiveCallRef.current('reconnect');
        // Mid-conference reconnect: pull the authoritative roster so a socket
        // gap can never leave the grid stale.
        const snap = stateRef.current;
        if (isMultiParty(snap) && snap.signalId
            && snap.status !== CALL_STATUS.IDLE && snap.status !== CALL_STATUS.ENDED) {
          conferenceState({ callId: snap.signalId }).then((ack) => {
            if (ack?.active && ack.roster) { onConferenceRoster(ack.roster); return; }
            // `active:false` ends the call — so only trust it once we are actually
            // IN the conference. While merely RINGING (invited, not yet answered)
            // this races: the reconnect fires the moment a push-woken device comes
            // back, which is exactly when the server may not have settled our
            // invite yet, and a false negative silently killed a live ring. An
            // un-answered invite that really is dead still ends on its own — the
            // ring timeout and the server's cancel/timeout events both cover it.
            const live = stateRef.current;
            // `active:false` may only END the call when this call really IS a
            // server-side CONFERENCE. Proven in the field: a plain GROUP call has
            // NO conference record on the backend (`call:conference:accept` comes
            // back "conference not found or ended", and this very endpoint answers
            // `{active:false, member:false}`) — that means "no conference exists",
            // NOT "your call is over". Trusting it killed a healthy group call a
            // second after the user answered, the moment the socket reconnected.
            // `isConference` is only set by an isConference ring payload or a real
            // roster broadcast, so it is exactly the "the server knows about this
            // conference" test. A dead call is still ended by call:ended, the
            // connect watchdog and the ring timeout.
            if (!live.isConference) {
              if (ack?.active === false && __DEV__) console.log('[CALL][APP] conference:state says inactive but this is a plain GROUP call (no conference record) — ignoring');
              return;
            }
            if (ack?.active === false && live.answeredAt) finalizeEnd('completed');
            else if (ack?.active === false && __DEV__) console.log('[CALL][APP] conference reports inactive but we are still RINGING — letting the ring stand');
          }).catch(() => {});
        }
      }
      wasConnected = connected;
    });
    return () => { unsub(); unsubState(); };
  }, [isAuthenticated, onSignalIncoming, onSignalCancelled, onSignalAccepted, onSignalRejected, onSignalEnded, onSignalUnavailable, onSignalTimeout, onSignalCancelledElsewhere, pullStillRingingInvites, onConferenceConverted, onConferenceRoster, onConferenceParticipantUpdated, onConferenceParticipantLeft, onConferenceHostChanged, onConferenceEnded, onConferenceRemoved, finalizeEnd, sendCmd]);

  // ---- incoming call from an FCM PUSH (callee offline / app backgrounded) ----
  // The push wakes the device; we reuse onSignalIncoming (which shows the ring +
  // wakes the WebRTC engine so its `incoming` can reconcile the real callId). The
  // push's callId is the app-socket signaling id (set as signalId).
  const mapPushToIncoming = useCallback((data) => {
    // FCM data values are always STRINGS; a VoIP (PushKit) payload keeps real
    // JSON types. Accept both spellings for the booleans and the member list.
    const flag = (v) => v === true || v === 1 || v === '1' || v === 'true';
    const memberList = (v) => {
      if (Array.isArray(v)) return v.map(String).filter(Boolean);
      if (typeof v === 'string' && v) {
        try { const p = JSON.parse(v); if (Array.isArray(p)) return p.map(String).filter(Boolean); } catch (_) { /* csv below */ }
        return v.split(',').map((s) => s.trim()).filter(Boolean);
      }
      return [];
    };
    const isConference = flag(data?.isConference);
    // Thin payloads (the Android full-screen / notification-tap intent carries
    // only callerName) have no privacy bits. The backend sends a caller who hides
    // their details as name "@handle" on every channel — so read that as hidden,
    // or the peer resolves to MY phonebook name for their number (the lock-screen
    // ring showed "4422localtest" for "@jangid", 2026-09-24).
    const redactedHandle = !data?.callerUserName && /^@\S+$/.test(String(data?.callerName || '').trim())
      ? String(data.callerName).trim().slice(1)
      : null;
    return {
      from: {
        id: data?.callerId ? String(data.callerId) : null,
        name: data?.callerName || 'Unknown',
        pushName: data?.callerPushName || data?.callerName || null,
        mobile: data?.callerMobile || null,
        avatar: data?.callerImage || null,
        // Privacy bits — every call push now carries them (backend 2026-09-23).
        // Dropping them here made a push-first ring resolve a hidden caller to my
        // saved contact name until the socket ring arrived. hideContact stays
        // undefined when the push has no flag, so buildIncomingPeer keeps what it
        // already knows instead of reading "not hidden".
        userName: data?.callerUserName || redactedHandle || null,
        hideContact: data?.callerHideContact != null && data?.callerHideContact !== ''
          ? flag(data.callerHideContact)
          : (redactedHandle ? true : undefined),
      },
      callId: data?.callId || null, // signaling id → onSignalIncoming stores as signalId
      media: data?.callType || data?.media || 'audio',
      // Group shape used to be hardcoded empty here, so a group/conference push
      // rang as a 1:1: the wrong title, answer on the earpiece instead of the
      // loudspeaker, and the same-peer redial guard (which only applies to 1:1)
      // could suppress the ring. Carry whatever the push actually sent; a
      // conference is a group by definition.
      members: memberList(data?.members),
      isGroup: flag(data?.isGroup) || isConference,
      groupId: data?.groupId || null,
      groupName: data?.groupName || null,
      isConference,
      conferenceHost: data?.conferenceHost || null,
      // Which conference invite this ring settles (echoed back on accept/reject).
      operationId: data?.operationId || data?.inviteId || null,
      // Push mint-time — the recent-ended guard uses it to tell a genuine
      // conference RE-INVITE (minted after our local end) from a stale re-delivery.
      ts: data?.ts ? Number(data.ts) : Date.now(),
    };
  }, []);

  const onPushIncomingRef = useRef(null);
  const onPushIncoming = useCallback((data) => {
    if (!data?.callerId) return;
    // Drop a buffered/late-flushed call push. Doze / a force-stopped OEM can hold
    // the high-priority push and then deliver a BURST when the app is reopened —
    // which rang every long-over call at once. `data.ts` (backend sent-at) lets us
    // suppress anything older than the ring window so only a genuinely live call
    // rings. (The FCM bg handler drops these before display too; this guards the
    // foreground / cold-launch / notification-tap emit paths.)
    //
    // The most common trigger is opening the app by tapping a call notification
    // that LINGERED after the call already ended (its cancel/missed push never
    // arrived while the device was locked/killed): that replay carries no backend
    // `ts`, but isStaleCallPush falls back to the dial time embedded in the
    // signaling callId. Dismiss the dead notification so it can't ring again.
    // P-C-16: classified on SERVER time (learned offset) so a fast device clock
    // does not drop a live call; with no offset yet a clock-based "stale" is only
    // downgraded to 'aged' (verified with the server below), never dropped blind.
    const pushClass = classifyCallPush(data, Date.now(), getServerOffsetMs());
    if (pushClass === 'stale') {
      if (__DEV__) console.log('[CALL][APP] stale incoming push/tap dropped — call is over', { callId: data?.callId });
      cancelAllIncomingCallNotifee();
      // iOS: the AppDelegate ALREADY reported this dead call to CallKit (Apple
      // requires reporting every VoIP push). Dismiss that ring NOW with
      // remote-ended instead of letting a call that's long over ring the
      // full-screen CallKit UI until its timeout.
      if (data?._voip) nativeCall.dismissIncoming(data?.callId, data?.uuid);
      return;
    }
    // P-C-02 (app half): the push is addressed to a DIFFERENT user than the one
    // signed in here (account switch / reinstall left an old session's VoIP or FCM
    // token on this device). Never join; end the CallKit ring the AppDelegate
    // already raised and clear any call notification. recipientId is additive: an
    // old server omits it and this is a no-op.
    if (decideSessionGuard({ recipientId: data?.recipientId, signedInUserId: myId }).action === 'reject') {
      if (__DEV__) console.log('[CALL][APP] push for another account — ignored', { callId: data?.callId });
      cancelAllIncomingCallNotifee();
      if (data?._voip) nativeCall.dismissIncoming(data?.callId, data?.uuid, 3);
      return;
    }
    // iOS VoIP push: the AppDelegate already reported this call to CallKit with
    // the backend-supplied `uuid`. Bind that uuid to our signaling callId so a
    // later end/decline (finalizeEnd → nativeCall.endCall(signalId)) dismisses the
    // exact CallKit call the native side put up, instead of a mismatched uuid that
    // would leave the CallKit screen lingering after the call is over.
    if (data?._voip && data?.uuid && data?.callId) {
      nativeCall.registerCallUuid(data.callId, data.uuid);
    }
    // AGED (but not stale) push: it sat queued in FCM/APNs while the device was
    // offline/airplane — the call may ALREADY be cancelled, and its cancel push
    // can arrive out of order behind it (FCM guarantees no cross-message
    // ordering). Don't ring a maybe-dead call: ask the SERVER instead — the
    // pending pull is authoritative (every terminal path removes the record).
    // A genuinely live invite re-rings via the pull's call:incoming within a
    // round trip; a dead one stays silent, and the pull's authoritative-empty
    // sweep dismisses the CallKit ring the AppDelegate already reported (the
    // uuid was just bound above). This is what stops "B airplane se wapas aaya
    // to A ki kati hui purani call bajne lagi" — while a fresh push (the live
    // path, seconds old) still rings instantly.
    {
      // 'aged' = older than the direct-ring window (12 s; 25 s for multi-party,
      // see callPushGuards) but not provably dead.
      // EXCEPT when the user has already ANSWERED it on the CallKit screen
      // (a killed iPhone: the push woke the app, CallKit rang, the user picked
      // up long before JS was running — which is exactly what makes the push
      // look aged). Verifying first held the media connect back by a whole
      // socket round trip (~3 s of silence after "answer"). A call that turns
      // out to be dead is still ended by the server's call:ended / the
      // connect watchdog.
      const answeredOnCallKit = !!data?._voip && (pushAcceptPendingRef.current || !!data?._answeredOnCallKit);
      const liveSnap = stateRef.current;
      const liveSameCall = !!data?.callId && !endedRef.current
        && liveSnap.status === CALL_STATUS.INCOMING
        && String(liveSnap.signalId || '') === String(data.callId);
      if (pushClass === 'aged' && answeredOnCallKit) {
        markCallEvent('push:aged-but-answered', { callId: data?.callId });
      } else if (pushClass === 'aged' && data?._voip && data?.uuid && !data?._callKitChecked) {
        // The answer may not have been replayed to JS yet (the two native
        // buffers flush in either order) — CallKit itself knows: an incoming
        // call the user answered reports hasConnected.
        const u = String(data.uuid).toLowerCase();
        nativeCall.getSystemCalls().then((calls) => {
          const answered = calls.some((c) => c && String(c.callUUID || '').toLowerCase() === u
            && c.hasConnected && !c.hasEnded);
          const again = onPushIncomingRef.current;
          if (again) again({ ...data, _callKitChecked: true, _answeredOnCallKit: answered });
        });
        return;
      } else if (pushClass === 'aged' && liveSameCall) {
        // This exact call is ALREADY ringing here off the live socket — the
        // push is just its notification being tapped / its full-screen intent
        // landing more than 12s after the dial. The socket ring is proof it is
        // live; treating it as aged cancelled the ring's own notification and
        // blacklisted the id for 120s, leaving only the small strip (or
        // nothing after Home) while the caller kept ringing.
        markCallEvent('push:aged-but-live', { callId: data?.callId });
      } else if (pushClass === 'aged') {
        if (__DEV__) console.log('[CALL][APP] aged call push — verifying with server before ringing', { callId: data?.callId });
        // Silence, but do NOT dead-mark the id: a still-ringing answer from the
        // server must be able to post the ring again.
        silenceIncomingCallNotifee();
        pullStillRingingInvites();
        return;
      }
    }
    // A push-driven ring means the app wasn't foreground (or it's a full-screen
    // intent launch) → bring up the full-screen incoming screen.
    const expand = !!data?._fullScreen || AppState.currentState !== 'active';
    // A VoIP push (iOS) is already reported to CallKit by the AppDelegate; don't
    // report it a second time from JS.
    // `fullScreen` forces the full-screen CallOverlay (never notification-only) for a
    // notification/full-screen-intent launch — the killed/locked wake case the user
    // expects to ring full-screen over the lock screen.
    onSignalIncoming(mapPushToIncoming(data), {
      expand,
      fullScreen: !!data?._fullScreen,
      skipNativeUi: !!data?._voip,
      // The CallKit uuid the AppDelegate already rang this push under.
      voipUuid: data?._voip ? (data?.uuid || null) : null,
    });
  }, [onSignalIncoming, mapPushToIncoming, myId, pullStillRingingInvites]);
  onPushIncomingRef.current = onPushIncoming;

  // Is this OS action (notification button / CallKit / notifee) about a call OTHER
  // than the one we're currently on?
  //
  // The Accept/Decline/End actions used to be applied to whatever call happened to
  // be live, with NO id check — so an action belonging to a FINISHED call could
  // land on the NEXT one. That is not hypothetical: a lingering heads-up from the
  // previous call, a queued notifee response, or a CallKit action replayed after
  // the app foregrounds all arrive seconds late, and the previous call's Decline
  // then silently rejected the call that was ringing at that moment (log signature:
  // `[CALL] end … outcome:"rejected"` with no preceding `[CALL][APP][accept]` and
  // no Decline from the user, followed by an Accept tap that no-ops on the dead
  // state). Only ignore when we can PROVE the mismatch: the action carries an id
  // and the live call has ids that don't include it. An id-less action (older
  // payload / cold start with no state yet) keeps the previous behaviour.
  const isForeignCallAction = useCallback((data) => {
    const pid = data?.callId ? String(data.callId) : null;
    if (!pid) return false;
    const snap = stateRef.current;
    // A push/notification action always carries the SIGNALING id, so we can only
    // judge once this call HAS one. Before that (engine ring reconciled first,
    // `call:incoming` not landed yet) the state may hold only the WebRTC callId —
    // comparing against that would reject a perfectly good Accept. Unknown ⇒ act.
    if (!snap.signalId) return false;
    const ids = [snap.signalId, snap.callId].filter(Boolean).map(String);
    if (ids.includes(pid)) return false;
    if (__DEV__) console.log('[CALL][APP][push] action for a DIFFERENT call — ignored', { actionCallId: pid, liveIds: ids });
    return true;
  }, []);

  // Accept tapped on the notification (or a plain tap): make sure the ringing
  // state exists (cold start from a killed app), then answer once it commits.
  const onPushAccept = useCallback((data) => {
    if (!data?.callerId) {
      if (__DEV__) console.log('[CALL][APP][push] ACCEPT dropped — payload has no callerId', { callId: data?.callId || null });
      return;
    }
    // An Accept belonging to an already-finished call must never answer (or worse,
    // re-ring) the call that is live now — see isForeignCallAction.
    if (isForeignCallAction(data)) return;
    // Accept tapped on a call notification that lingered after the call already
    // ended → don't build a ghost ringing state that hangs 30s on the connect
    // watchdog. Same staleness test as onPushIncoming (dial time embedded in the
    // signaling callId when the replay carries no backend `ts`); clear the notif.
    if (classifyCallPush(data, Date.now(), getServerOffsetMs()) === 'stale') {
      if (__DEV__) console.log('[CALL][APP] stale accept-tap dropped — call is over', { callId: data?.callId });
      cancelAllIncomingCallNotifee();
      // Same fast-dismiss as onPushIncoming: the CallKit ring for this dead
      // call is already up — drop it rather than ring to timeout.
      if (data?._voip) nativeCall.dismissIncoming(data?.callId, data?.uuid);
      return;
    }
    const snap = stateRef.current;
    // Already ringing this call (e.g. a foreground notification-only call whose
    // INCOMING state was built on ARRIVAL) → answer NOW. The pending-accept effect
    // below only re-runs when status/accepted CHANGE, and here status is already
    // INCOMING, so it would never fire — leaving the first call un-answered AND a
    // stale pendingAccept flag that auto-accepted the NEXT call. Accept directly
    // instead and never arm the flag.
    if (snap.status === CALL_STATUS.INCOMING && !snap.accepted) {
      accept();
      return;
    }
    // Cold start / killed: build the ringing state first, then the pending-accept
    // effect fires accept() the moment status flips to INCOMING. fromAccept forces
    // the full in-app connect path (not the notification-only path).
    onSignalIncoming(mapPushToIncoming(data), { expand: true, fromAccept: true });
    pushAcceptPendingRef.current = true;
  }, [accept, onSignalIncoming, mapPushToIncoming, isForeignCallAction]);

  // Decline from the notification: reject if we're ringing, else tell the caller
  // over the app socket directly (best-effort — needs the socket connected).
  const onPushReject = useCallback((data) => {
    const snap = stateRef.current;
    if (isForeignCallAction(data)) return;
    if (snap.status === CALL_STATUS.INCOMING) {
      if (__DEV__) console.log('[CALL][APP][push] DECLINE action → rejecting the ringing call', { callId: data?.callId || null });
      reject();
      return;
    }
    rejectCallSignal({
      callId: data?.callId || null, callerId: data?.callerId || null,
      cause: { code: 'user_decline', trigger: 'notification', source: 'user', appState: AppState.currentState || null },
    });
  }, [reject, isForeignCallAction]);

  // End tapped on the active-call ongoing notification → hang up the live call.
  const onPushHangup = useCallback((data) => {
    const snap = stateRef.current;
    if (snap.status === CALL_STATUS.IDLE || snap.status === CALL_STATUS.ENDED) return;
    if (isForeignCallAction(data)) return;
    if (__DEV__) console.log('[CALL][APP][push] END action → tearing the call down', { callId: data?.callId || null, status: snap.status });
    if (snap.status === CALL_STATUS.INCOMING) reject(); else hangup();
  }, [reject, hangup, isForeignCallAction]);

  // Body tap on the active-call ongoing notification → bring the call forward
  // (un-minimize so CallOverlay shows full-screen once the app is foregrounded).
  const onPushResume = useCallback(() => {
    const snap = stateRef.current;
    if (snap.status === CALL_STATUS.IDLE) return;
    maximize();
  }, [maximize]);

  // NOT auth-gated: the iOS VoIP replay (voipPushService didLoadWithEvents) and
  // Android FCM emits fire the instant their registration runs — attaching these
  // listeners only after auth restore silently dropped a cold boot's incoming
  // event, adding seconds (or a total loss) before the ring state existed. The
  // ring state is local; everything that needs auth (accept → token mint →
  // engine connect) still waits for it downstream.
  useEffect(() => {
    const subs = [
      DeviceEventEmitter.addListener(CALL_PUSH_EVENTS.INCOMING, onPushIncoming),
      DeviceEventEmitter.addListener(CALL_PUSH_EVENTS.ACCEPT, onPushAccept),
      DeviceEventEmitter.addListener(CALL_PUSH_EVENTS.REJECT, onPushReject),
      DeviceEventEmitter.addListener(CALL_PUSH_EVENTS.HANGUP, onPushHangup),
      DeviceEventEmitter.addListener(CALL_PUSH_EVENTS.RESUME, onPushResume),
    ];
    return () => subs.forEach((s) => { try { s.remove(); } catch (_) {} });
  }, [onPushIncoming, onPushAccept, onPushReject, onPushHangup, onPushResume]);

  // Cold start: replay the notification that launched the app (Accept tap /
  // full-screen / body) ONLY once the user is authenticated — the replay builds
  // ring state that immediately drives accept(), which needs the authenticated
  // token mint; consuming it pre-auth would burn the one-shot launch action.
  // This is the single source of truth for the initial action (App.js no longer
  // does it).
  useEffect(() => {
    if (!isAuthenticated) return;
    consumeInitialNotifeeCall();
  }, [isAuthenticated]);

  // P-C-06 (Android): a Decline tapped on the ring notification while JS was not
  // running/observing is persisted natively (CallActionReceiver). Send those
  // rejects now that we are authenticated — the caller used to ring for the full
  // ~40 s. Entries older than the ring window are dropped (selectDeclinesToSend).
  // rejectCallSignal queues until the socket is authenticated, so no timers/polls.
  useEffect(() => {
    if (!isAuthenticated || Platform.OS !== 'android') return;
    let pending = [];
    try { pending = getPendingDeclines(); } catch (_) { pending = []; }
    if (!pending.length) return;
    const { send } = selectDeclinesToSend(pending, { now: Date.now() });
    send.forEach(({ callId, callerId }) => {
      if (__DEV__) console.log('[CALL][APP] replaying native DECLINE', { callId });
      rejectCallSignal({
        callId, callerId,
        cause: { code: 'user_decline', trigger: 'notification_replay', source: 'user', appState: AppState.currentState || null },
      });
    });
    try { clearPendingDeclines(); } catch (_) { /* no-op */ }
  }, [isAuthenticated]);

  // Fire the deferred Accept (from a call-push / CallKit Answer that landed
  // before the ringing state committed) — or the deferred Decline (CallKit End
  // on a cold boot) — the moment the ringing state is committed. accept()
  // itself no-ops unless status is INCOMING.
  useEffect(() => {
    if (state.status !== CALL_STATUS.INCOMING || state.accepted) return;
    // A CallKit End that fired before INCOMING committed (lock-screen decline
    // during cold boot) declines the recovered ring — otherwise the pending
    // pull would ring the phone AGAIN for a call the user already dismissed.
    // Honored only briefly so a stale flag can never kill a future call.
    if (nativeEndPendingRef.current) {
      const fresh = Date.now() - nativeEndPendingRef.current < 45000;
      nativeEndPendingRef.current = 0;
      if (fresh) {
        pushAcceptPendingRef.current = false;
        reject();
        return;
      }
    }
    if (pushAcceptPendingRef.current) {
      pushAcceptPendingRef.current = false;
      accept();
      return;
    }
    // Lost glare → this ring is the call the user just tried to place: answer it.
    const g = glareAcceptRef.current;
    if (g && Date.now() < g.until && state.peer?.id && String(state.peer.id) === g.peerId) {
      glareAcceptRef.current = null;
      accept();
    }
  }, [state.status, state.accepted, state.peer?.id, accept, reject]);

  // Enforce "one incoming-call UI at a time" (FCM heads-up OR in-app banner — not
  // both). While the app is foreground the in-app ringing screen is the single
  // UI, so dismiss the OS call notification. Re-checks on every foreground so a
  // notification shown while backgrounded is cleared the moment the user opens
  // the app (or the full-screen intent launches it) mid-ring. Backgrounded rings
  // keep their notification (this effect only fires while status is INCOMING and
  // the app is active).
  useEffect(() => {
    if (state.status !== CALL_STATUS.INCOMING) return undefined;
    // notificationOnly (the call arrived while the app was already foreground)
    // deliberately shows ONLY the OS notification — that's the whole ring UI for
    // this call, and it is the one that carries Answer/Decline. Cancelling it
    // here would leave the user with a silent banner and no way to answer
    // without opening the call screen first. The banner shows alongside it
    // (CallOverlay renders it from state), which is the point: two surfaces, one
    // ring — only the notification makes sound.
    if (state.notificationOnly) return undefined;
    // Ring HANDOVER, not just dismissal: on a locked/backgrounded ring the OS
    // notification was the ringing surface (its channel ringtone; the in-app
    // ringtone was deliberately not started). When the app comes up mid-ring
    // (full-screen intent / body tap), cancelling the notification silences its
    // ringtone — start the in-app one in the same beat or the ring goes MUTE
    // while the call is still incoming. startRinging is idempotent.
    //
    // Opening the app mid-ring must NOT force the full-screen call screen: the
    // call comes back as the top BANNER (CallMiniBanner, rendered by CallOverlay
    // whenever the ring is collapsed) over whatever screen the user landed on —
    // that is the WhatsApp behaviour and what the banner is for. Tapping it
    // opens the full-screen UI. The full screen is still used where it belongs:
    // a ring that arrives on a locked device, and a notification/full-screen
    // intent the user actually tapped (both set `incomingExpanded` at ring time).
    const takeOver = () => {
      const snap = stateRef.current;
      if (snap.status !== CALL_STATUS.INCOMING) return;
      // ANSWERED already (status stays INCOMING through the whole connecting
      // gap): the ring is over. Re-starting the ringtone here played it OVER a
      // call that was connecting, every time the user switched back to the app.
      if (snap.accepted) return;
      // ANDROID: the CallStyle pop-up (avatar + Decline/Answer) is now the ring
      // surface for the WHOLE ring, app open or closed — see the re-post effect
      // below. Cancelling it here is what made opening the app swap the pop-up
      // for a bare in-app bar, which is the "app kholne par call banner nahi
      // aata" report. Leave it up; it also keeps ringing, so no in-app ringtone
      // is started either (two would ring over each other).
      if (Platform.OS === 'android') return;
      // iOS: CallKit is the system ring surface, so the local notification (if
      // any) must go and the in-app ringtone stays off.
      cancelAllIncomingCallNotifee();
    };
    // The other half of the handover. Taking the ring in-app CANCELS the OS
    // notification — so if the user then switches away WITHOUT answering, the
    // call has no surface outside the app at all: no heads-up, no shade entry,
    // no Answer button, only an in-app ringtone nobody can act on. Put the
    // notification back as the app leaves the foreground (Android; iOS rings via
    // CallKit, which we neither cancelled nor need to restore) and stop the
    // in-app ringtone so the notification channel is the only thing ringing.
    const handBack = ({ locked = false, initial = false } = {}) => {
      if (Platform.OS !== 'android') return;
      // Same accept-in-flight guard as the pop-up effect: backgrounding the app
      // in the instant between `accept()` and the `accepted` commit must not
      // re-post a ring notification for a call that is already being answered.
      if (acceptingRef.current || endedRef.current) return;
      const snap = stateRef.current;
      if (snap.status !== CALL_STATUS.INCOMING || snap.accepted || snap.answeredAt) return;
      const id = snap.signalId || snap.callId;
      if (!id) return;
      // THROTTLE. The lock screen makes AppState and the keyguard flap (our
      // activity lives over the keyguard), and every flap re-ran this — the
      // notification API was hammered dozens of times a second and the JS thread
      // wedged. One hand-back per call id per 3s is all the user can perceive.
      // Keyed on the SURFACE too: locking the phone right after a Home press
      // must still swap the quiet reminder for the full-screen banner.
      const key = `${id}:${locked ? 'fs' : 'quiet'}`;
      const lastBack = handBackRef.current;
      if (lastBack.key === key && Date.now() - lastBack.at < 3000) return;
      handBackRef.current = { key, at: Date.now() };
      stopRinging();
      if (__DEV__) console.log('[CALL][APP] app backgrounded mid-ring → handing the ring back to the OS notification', { callId: id });
      // Reminder, NOT the full-screen banner: re-posting the full-screen one
      // re-launched the very call screen the user had just left (the app
      // "flickered" back on every Home press) and the tray ended up empty, so
      // the call rang on invisibly. See displayRingReminderNotification.
      // Android always gets the quiet reminder card — the same thing WhatsApp
      // leaves on a lock screen once its full-screen ring has been dismissed:
      // it sits in the shade with Answer / Decline, and tapping it opens the
      // full-screen call UI. Re-posting the full-screen banner instead would
      // yank the user back into the ring screen they just left (the app
      // "flickering" back on every Home press). The FIRST ring still takes over
      // a locked screen — that banner is posted natively when the push lands.
      // EXCEPT a ring that ARRIVES on an already-locked phone while the app is
      // not on screen (app alive in the background, socket connected). The
      // comment above assumed the native push posts that first full-screen
      // ring — but the backend only pushes to OFFLINE callees, so for a live
      // socket nothing ever did: the quiet card rang in the shade on a dark
      // screen, no call screen ("call aati rehti hai, banner nahi aata"). The
      // user has seen no ring screen yet, so this first hand-back posts the
      // FULL-SCREEN CallStyle (wakes the screen + call UI over the keyguard,
      // exactly what the push path shows). Only once per mount (`initial`) and
      // only when the app is not already visible over the keyguard, so the
      // Home/lock re-launch loop described above cannot come back.
      const firstRingOnLockedScreen = initial && locked && AppState.currentState !== 'active';
      const ringNotification = (Platform.OS === 'android' && !firstRingOnLockedScreen)
        ? displayRingReminderNotification
        : displayIncomingCallNotifee;
      if (__DEV__ && firstRingOnLockedScreen) console.log('[CALL][APP] ring arrived on a locked screen → full-screen call notification', { callId: id });
      ringNotification({
        _src: 'handBack',
        callId: id,
        callerId: snap.peer?.id,
        callerName: snap.isGroup ? (snap.groupName || 'Group call') : (snap.peer?.name || 'Unknown'),
        // `snap.peer.name` is ALREADY resolved (buildIncomingPeer ran the full
        // saved-name → number → handle chain on the socket payload, which carries
        // the privacy bits the FCM data never had). Hand the answer over instead
        // of letting the notification re-derive a worse one from the leftovers —
        // that re-derivation is what printed my saved contact name "Test4422" on
        // the banner while the full-screen UI said "@test4422441".
        callerDisplayName: snap.isGroup
          ? (snap.groupName || 'Group call')
          : (snap.peer?.name || null),
        // Passed too, so the headless re-resolve still lands correctly if the
        // display name is ever missing.
        callerUserName: snap.peer?.userName || null,
        callerHideContact: snap.peer?.hideContact ? 'true' : 'false',
        callerMobile: phoneText(snap.peer?.mobile),
        callerImage: snap.peer?.avatar || null,
        callType: snap.media === 'video' ? 'video' : 'audio',
        media: snap.media,
        isGroup: !!snap.isGroup,
        isConference: !!snap.isConference,
        groupId: snap.groupId || null,
        groupName: snap.groupName || null,
      });
    };
    if (AppState.currentState === 'active') takeOver();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') takeOver();
      else handBack({ locked: isDeviceLockedNow() });
    });
    // The keyguard is the OTHER way the ring screen can leave the user's sight,
    // and it fires NO AppState change: our activity runs over the lock screen,
    // so Home/Back/lock keep AppState 'active' while the user sees the lock
    // screen. Watch the lock state too, and put the notification back whenever
    // the device is (or goes) locked while the call is still ringing.
    const unlisten = addDeviceLockListener((locked) => { if (locked) handBack({ locked: true }); });
    if (Platform.OS === 'android' && isDeviceLockedNow()) handBack({ locked: true, initial: true });
    return () => { try { sub.remove(); } catch (_) { /* */ } try { unlisten(); } catch (_) { /* */ } };
  }, [state.status, state.notificationOnly, startRinging, stopRinging]);

  // ── Keep the OS call POP-UP coming back, app open or closed (Android) ──────
  // The pop-up is the CallStyle notification: caller avatar, "Incoming voice
  // call", and the wide Decline / Answer buttons. It is the surface the user
  // actually recognises as "the call banner".
  //
  // A heads-up notification pops up ONCE, when it is posted. After it slides
  // away it lives on in the shade, and simply reopening the app does not make
  // it pop again — so a call that rang while the app was closed showed the
  // pop-up perfectly, and then showed nothing at all on the way back in.
  // Re-posting it on every foreground is what makes it pop again.
  //
  // Re-posting is not stacking: the notification is keyed by the call id, so a
  // second post REPLACES the first. And it is `setOngoing(true)`, so it can
  // never be swiped away in between — the only thing that removes it is the
  // call ending.
  //
  // The in-app banner is untouched and shows alongside it: two surfaces, one
  // ring, and only the notification makes sound.
  useEffect(() => {
    if (Platform.OS !== 'android') return undefined;
    if (state.status !== CALL_STATUS.INCOMING || state.accepted) return undefined;
    const popUp = (why) => {
      // ACCEPT IN FLIGHT — the one case this must never fire on. `accept()` sets
      // `acceptingRef` synchronously and cancels the notification, but the
      // `accepted: true` commit lands a beat later and `stateRef` trails it by a
      // render. Answering from the notification also foregrounds the app, so an
      // AppState 'active' arrives inside exactly that window: without this guard
      // the ring notification was re-posted on top of a call that was already
      // connected — the pop-up sitting over a running 0:07 timer.
      if (acceptingRef.current || endedRef.current) return;
      const snap = stateRef.current;
      if (snap.status !== CALL_STATUS.INCOMING || snap.accepted || snap.answeredAt) return;
      const id = snap.signalId || snap.callId;
      if (!id) return;
      // Over the lock screen the activity can flap active↔background every
      // ~200ms while the ring is up; each 'active' re-posted the ring, which
      // re-launched the full-screen activity — a loop (14 re-posts / 17 ring
      // service starts in 3s, ringtone muted as "recently noisy", and it fed a
      // service start/stop race that crashed the app, 2026-09-24). One re-post
      // per open is enough: repeats inside 1.5s for the same call are that loop.
      const now = Date.now();
      const last = lastPopUpRef.current;
      if (why === 'app-opened' && last.id === id && now - last.at < 1500) return;
      lastPopUpRef.current = { id, at: now };
      // The notification channel carries the ringtone; silence the in-app one
      // so a foreground ring does not play two at once.
      stopRinging();
      if (__DEV__) console.log(`[CALL][APP] re-posting the OS call pop-up (${why})`,
        { callId: id, name: snap.peer?.name, handle: snap.peer?.userName, hideContact: snap.peer?.hideContact });
      displayIncomingCallNotifee({
        _src: 'popUp',
        callId: id,
        callerId: snap.peer?.id,
        callerName: snap.isGroup ? (snap.groupName || 'Group call') : (snap.peer?.name || 'Unknown'),
        // `snap.peer.name` is ALREADY resolved — hand the answer over instead of
        // letting the notification re-derive a worse one from the leftovers.
        callerDisplayName: snap.isGroup
          ? (snap.groupName || 'Group call')
          : (snap.peer?.name || null),
        callerUserName: snap.peer?.userName || null,
        callerHideContact: snap.peer?.hideContact ? 'true' : 'false',
        callerMobile: phoneText(snap.peer?.mobile),
        callerImage: snap.peer?.avatar || null,
        callType: snap.media === 'video' ? 'video' : 'audio',
        media: snap.media,
        isGroup: !!snap.isGroup,
        isConference: !!snap.isConference,
        groupId: snap.groupId || null,
        groupName: snap.groupName || null,
      });
    };
    if (AppState.currentState === 'active') popUp('ring-while-open');
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') popUp('app-opened'); });
    return () => {
      try { sub.remove(); } catch (_) { /* */ }
      // Belt for the same failure: if this effect is tearing down because the
      // ring is OVER (answered, ending, or gone), make sure nothing it posted
      // outlives it. Deliberately NOT unconditional — a teardown caused by a
      // dependency identity change while the call is still ringing must leave
      // the notification alone, or it would kill the only ring surface a
      // backgrounded device has.
      const snap = stateRef.current;
      if (acceptingRef.current || snap.status !== CALL_STATUS.INCOMING || snap.accepted || snap.answeredAt) {
        cancelAllIncomingCallNotifee();
      }
    };
  }, [state.status, state.accepted, state.answeredAt, stopRinging]);

  // ── onAppForeground() → getActiveCall() → show the in-app call banner ──────
  // The architecture rule this implements: BANNER VISIBILITY IS NEVER THE
  // SOURCE OF TRUTH FOR THE CALL. `bannerDismissed` is a presentation flag and
  // nothing else — dismissing it leaves status/callId/peer untouched, and every
  // time the app comes to the foreground we re-derive the banner from the call
  // state instead of remembering what the user did to it earlier.
  //
  //     onAppForeground()
  //           ↓
  //     getActiveCall()            ← stateRef.current, the one source of truth
  //           ↓
  //     status === INCOMING && !accepted ?  → show the banner
  //
  // Two deliberate implementation choices:
  //
  //  • The effect stays mounted for the WHOLE life of a non-idle call, not just
  //    while the banner happens to be dismissed. A listener that is attached
  //    only in the dismissed state has to be re-attached by a re-render at
  //    exactly the wrong moment; one that is always up cannot miss a resume.
  //
  //  • It does not trust the 'change' event to arrive. That event is dropped,
  //    coalesced, or delivered without a clean background→active pair on plenty
  //    of OEM builds, and when it went missing the flag stayed true and the
  //    banner was gone for the rest of the ring. The event is now only the fast
  //    path; the guarantee is a poll of `AppState.currentState`, which RN keeps
  //    up to date natively whether or not any JS callback fires.
  useEffect(() => {
    if (state.status === CALL_STATUS.IDLE) return undefined;
    // getActiveCall() → if a ring is still live, the banner belongs on screen.
    const restoreBannerForActiveCall = (why) => {
      const active = stateRef.current;
      if (active.status !== CALL_STATUS.INCOMING || active.accepted) return;
      if (!active.bannerDismissed) return; // already showing — nothing to do
      if (__DEV__) console.log(`[CALL][APP] app resumed with a live ring → restoring the in-app call banner (${why})`, {
        callId: active.signalId || active.callId,
        media: active.media,
        isConference: !!active.isConference,
      });
      dispatch({ type: ACT.SET_FLAG, key: 'bannerDismissed', value: false });
    };
    // Already foregrounded when the ring landed / this effect mounted.
    if (AppState.currentState === 'active') restoreBannerForActiveCall('mount');
    const sub = AppState.addEventListener('change', (next) => restoreBannerForActiveCall(`appstate:${next}`));
    let seen = AppState.currentState;
    const poll = setInterval(() => {
      const now = AppState.currentState;
      if (now === seen) return;
      seen = now;
      restoreBannerForActiveCall(`poll:${now}`);
    }, 500);
    return () => {
      try { sub.remove(); } catch (_) { /* */ }
      clearInterval(poll);
    };
  }, [state.status]);

  // ── Opening the app during a ring must land on the BANNER ──────────────────
  // A ring that arrives while the app is BACKGROUNDED is expanded at ring time
  // (`shouldExpand`), because back then the full screen was the only way to
  // present it. So when the user later opens the app they were dropped straight
  // into the full-screen call screen — no banner anywhere, which is exactly the
  // "app kholne par banner nahi aaya" report: nothing was broken, the app was
  // showing the other surface.
  //
  // Now that the banner exists, opening the app should land on it: the call is
  // visible on whatever screen the user is on, and one tap opens the full screen
  // if they want it. Two deliberate exceptions:
  //   • a ring on a LOCKED device keeps the full screen (it shows over the
  //     keyguard; collapsing it would expose the app behind);
  //   • tapping the notification / full-screen intent re-expands immediately
  //     after this (its `fullScreen` opt lands once the tap is routed), so an
  //     explicit "open the call" gesture still gets the full screen.
  useEffect(() => {
    if (state.status !== CALL_STATUS.INCOMING || state.accepted) return undefined;
    const collapseToBanner = () => {
      const snap = stateRef.current;
      if (snap.status !== CALL_STATUS.INCOMING || snap.accepted) return;
      if (!snap.incomingExpanded) return;
      if (!autoExpandedRef.current) return; // the user opened it on purpose — leave it
      if (lockedCallRef.current || isDeviceLockedNow()) return;
      autoExpandedRef.current = false;
      if (__DEV__) console.log('[CALL][APP] app opened mid-ring → collapsing the full-screen ring to the banner');
      dispatch({ type: ACT.SET_FLAG, key: 'incomingExpanded', value: false });
    };
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') collapseToBanner(); });
    return () => { try { sub.remove(); } catch (_) { /* */ } };
  }, [state.status, state.accepted]);

  // ── Verify a ring that is STILL up when the app is reopened ────────────────
  // A ring can outlive the call it belongs to. The server's `call:timeout` /
  // `call:cancelled` is the thing that ends it, and that event is exactly what a
  // backgrounded / socket-blipped device misses — so the banner sits there
  // saying "Incoming call" for a call the server has already logged as MISSED
  // (seen live: a missed-call row in the chat list under a banner still ringing).
  //
  // Worse than the stale banner: a stuck ring makes the app BUSY. The reducer
  // ignores a second incoming while a call is up, so every LATER call is
  // silently dropped — "call aa rahi hai lekin banner hi nahi aata". One dead
  // ring poisons every call after it.
  //
  // The recovery pull can't help: it refuses to run unless we are IDLE, which is
  // precisely the state we are not in. So verify explicitly, with the same
  // safety rule the pull's own sweep uses — act ONLY on an authoritative answer
  // (a session-bind failure or a no-ack timeout is a guess, never truth).
  useEffect(() => {
    if (state.status !== CALL_STATUS.INCOMING || state.accepted) return undefined;
    const verify = async () => {
      const snap = stateRef.current;
      if (snap.status !== CALL_STATUS.INCOMING || snap.accepted) return;
      const ids = [snap.signalId, snap.callId].filter(Boolean).map(String);
      if (!ids.length) return;                                   // nothing to match on
      // Only ever touch a ring that is ALREADY IMPOSSIBLE — one that has outlived
      // the whole ring window plus a grace margin. Such a ring cannot be live by
      // definition, so cleaning it up is safe no matter what the server replies.
      //
      // The earlier version acted on any ring older than 5s that the pull did not
      // list, which made a LIVE call's survival depend on `call:pending:pull`
      // returning exactly the set we assume it returns — semantics this backend
      // has not confirmed (it's an open item in the backend audit). If that
      // endpoint scopes its list even slightly differently, every ring died five
      // seconds after the app was opened: the banner appeared once and never
      // again. A backstop must never be able to kill the thing it protects.
      //
      // The local ring timeout normally ends these rings first; this exists for
      // when that timer never fired — Android throttles JS timers in the
      // background, which is exactly how a ring gets stuck in the first place.
      const ringWindowMs = getRingTimeoutMs() + 10000;
      if (Date.now() - (snap.startedAt || 0) < ringWindowMs) return;
      let ack = null;
      try { ack = await pullPendingCalls(); } catch (_) { return; }
      if (!ack || ack.ok === false || ack.timedOut) return;      // not server truth
      const live = stateRef.current;
      if (live.status !== CALL_STATUS.INCOMING || live.accepted) return; // moved on meanwhile
      const calls = Array.isArray(ack.calls) ? ack.calls : [];
      if (calls.some((c) => c?.callId && ids.includes(String(c.callId)))) return; // still ringing
      if (__DEV__) console.log('[CALL][APP] ring outlived its window AND the server does not have it — clearing the stale banner', { ids, ageMs: Date.now() - (snap.startedAt || 0) });
      finalizeEnd('missed');
    };
    if (AppState.currentState === 'active') verify();
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') verify(); });
    return () => { try { sub.remove(); } catch (_) { /* */ } };
  }, [state.status, state.accepted, finalizeEnd]);

  // ── Recover a ring the app never knew about, on foreground ─────────────────
  // The ring state lives in memory, so an app that was KILLED while a call was
  // ringing comes back with nothing — and if the notification was dismissed too,
  // the call is invisible even though the server still has it ringing. The
  // recovery pull already covers this on socket (re)connect, but only then: an
  // app that is merely resumed, or whose socket was already up when it came
  // back, never re-asks. Ask on every foreground while IDLE so opening the app
  // always restores a still-ringing call. The server is authoritative (every
  // terminal path removes the record) and the just-ended guard in
  // onSignalIncoming blocks anything we ourselves just finished, so this can
  // never resurrect a dead call. Throttled so app-switching doesn't spam it.
  const lastRingPullRef = useRef(0);
  useEffect(() => {
    if (!isAuthenticated) return undefined;
    const pullIfIdle = () => {
      if (stateRef.current.status !== CALL_STATUS.IDLE) { reconcileLiveCallRef.current('foreground'); return; }
      if (Date.now() - lastRingPullRef.current < 3000) return;
      lastRingPullRef.current = Date.now();
      pullStillRingingInvites();
    };
    const sub = AppState.addEventListener('change', (next) => { if (next === 'active') pullIfIdle(); });
    return () => { try { sub.remove(); } catch (_) { /* */ } };
  }, [isAuthenticated, pullStillRingingInvites]);

  // Keep the latest action handles available to the native OS-call listeners.
  // iOS SAFETY NET for a lost CallKit answer. Reproduced 2026-09-24: app killed
  // + locked, VoIP ring, user answered on the lock screen — CallKit showed the
  // call as answered but no answer event reached JS (no accept at all), so the
  // app sat "ringing" behind a CallKit screen stuck on "Connecting…" until the
  // caller gave up. CallKit itself knows the truth: our call's CXCall reports
  // hasConnected once answered. Only OUR uuid counts — the observer also lists
  // cellular / other apps' calls.
  const acceptIfCallKitAnswered = useCallback((why) => {
    if (Platform.OS !== 'ios' || !nativeCall.isAvailable()) return;
    const snap = stateRef.current;
    if (snap.status !== CALL_STATUS.INCOMING || snap.accepted || acceptingRef.current) return;
    const mine = [snap.signalId, snap.callId]
      .map((id) => nativeCall.knownUuidFor(id))
      .filter(Boolean)
      .map((u) => String(u).toLowerCase());
    if (!mine.length) return;
    nativeCall.getSystemCalls().then((calls) => {
      const hit = calls.find((c) => c && !c.outgoing && c.hasConnected && !c.hasEnded
        && mine.includes(String(c.callUUID || '').toLowerCase()));
      if (!hit) return;
      const cur = stateRef.current;
      if (cur.status !== CALL_STATUS.INCOMING || cur.accepted || acceptingRef.current) return;
      markCallEvent('callkit:answer-recovered', { why, uuid: hit.callUUID });
      if (__DEV__) console.log('[CALL][APP] CallKit shows the call ANSWERED but no answer event reached JS — accepting now', { why });
      accept();
    });
  }, [accept]);

  // Poll while an iOS ring is up: covers an answer whose audio-session event
  // was also missed. Cheap (CXCallObserver read), stops the moment we leave INCOMING.
  useEffect(() => {
    if (Platform.OS !== 'ios' || state.status !== CALL_STATUS.INCOMING || state.accepted) return undefined;
    const iv = setInterval(() => acceptIfCallKitAnswered('poll'), 1500);
    return () => clearInterval(iv);
  }, [state.status, state.accepted, acceptIfCallKitAnswered]);

  actionsRef.current = {
    accept, reject, hangup, toggleMic, applyMic, reassertCallAudio, restartEngineAudio, pullStillRingingInvites,
    reassertSpeakerRoute, scheduleOutgoingAudioRecovery, acceptIfCallKitAnswered, startCall, micBlip,
  };

  // iOS Recents tap → dial the person / group that entry was. A cold launch
  // from Recents replays the tap before auth has restored, so it waits here
  // until the app can actually place a call.
  const pendingRecentsRef = useRef(null);
  const dialFromRecents = useCallback(({ handle, video } = {}) => {
    const target = nativeCall.resolveRecentTarget(handle);
    markCallEvent('recents:dial', { handle, video: !!video, kind: target?.kind || null });
    if (!target) return;
    if (stateRef.current.status !== CALL_STATUS.IDLE && stateRef.current.status !== CALL_STATUS.ENDED) return;
    const media = video ? 'video' : 'audio';
    const start = actionsRef.current.startCall;
    if (!start) return;
    if (target.kind === 'group') {
      start(target.members || [], media, {
        groupId: target.groupId || undefined,
        groupName: target.groupName || undefined,
        chatId: target.chatId || target.groupId || undefined,
        isGroup: true,
      });
    } else {
      start({ id: target.id, name: target.name || 'TalksTry', avatar: target.avatar || null }, media, {
        chatId: myId ? deriveChatId(myId, target.id) : undefined,
      });
    }
  }, [myId]);
  useEffect(() => {
    if (!isAuthenticated || !myId || !pendingRecentsRef.current) return;
    const req = pendingRecentsRef.current;
    pendingRecentsRef.current = null;
    dialFromRecents(req);
  }, [isAuthenticated, myId, dialFromRecents]);
  const onStartFromRecentsRef = useRef(null);
  onStartFromRecentsRef.current = (req) => {
    if (!isAuthenticated || !myId) { pendingRecentsRef.current = req; return; }
    dialFromRecents(req);
  };
  onEngineEventRef.current = onEngineEvent;

  // Native engine events ride the SAME handler the WebView's postMessage path
  // feeds — the two engines are interchangeable behind the protocol.js surface.
  //
  // Routed through callSessionKeeper rather than subscribed directly: the keeper
  // holds the one permanent engine subscription, so events are never dropped in
  // the window where no provider is mounted (Android swipe-away). Anything that
  // happened in that window comes back here as `missed` and is replayed through
  // the very same handler, so a peer hangup / join / media drop that occurred
  // while the UI was gone lands with the full provider logic — call log, timers,
  // teardown — instead of a second, divergent implementation of all of it.
  useEffect(() => {
    if (!isNativeCallEngine()) return undefined;
    const missed = callSession.attach((type, payload) => onEngineEventRef.current(type, payload));
    missed.forEach(([type, payload]) => {
      try { onEngineEventRef.current(type, payload); } catch (_) { /* */ }
    });
    return () => { callSession.detach(); };
  }, []);

  // mount/teardown engine with auth
  useEffect(() => {
    // Auth is still being RESTORED from storage — not a logout. On every fresh
    // mount isAuthenticated starts false, and on Android that mount can happen
    // MID-CALL (the task was swiped out of Recents, the foreground service kept
    // the process + engine + media alive, and re-opening the app rebuilds the
    // React tree). Running the logout teardown in that window called
    // nativeEngine.shutdown() → sdk.hangup() on the call that was still running:
    // transports closed, the peer's client saw us leave, and the backend ended
    // the call a moment after the app came back. Wait for checkLoginStatus() to
    // settle; a REAL logout has isLoading false and still tears down below.
    if (authRestoring) return undefined;
    if (!isAuthenticated) {
      setEngineReady(false);
      engineReadyRef.current = false;
      connectingRef.current = false;
      // A logout must not leave the self-heal retry armed — it would rebuild an
      // engine for an account that is no longer signed in.
      clearEngineRetry();
      // The engine WebView unmounts on logout and reloads on re-login, so the
      // loaded-HTML guard + any queued connect must reset (a stale `true` would
      // make doConnect inject CONNECT into a not-yet-loaded WebView).
      htmlReadyRef.current = false;
      pendingConnectRef.current = null;
      clearCachedCallToken();
      clearRingTimeout();
      stopRinging();
      // Logout: end any CallKit call and drop ALL uuid bookkeeping — a mapping
      // leaked across logout→login in the same JS runtime could dismiss or
      // dedupe against the wrong call for the next account.
      nativeCall.resetAll();
      // Native engine: drop the SFU socket too (the WebView equivalent unmounts
      // with showEngine; the native engine has no mount to unmount).
      if (isNativeCallEngine()) nativeEngine.shutdown();
    }
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      clearRingTimeout();
      clearEngineRetry();
    };
  }, [isAuthenticated, authRestoring, clearRingTimeout, stopRinging, clearEngineRetry]);

  // Native call UI (CallKit / ConnectionService) — inert no-op unless
  // react-native-callkeep is installed and the app rebuilt. Maps OS actions
  // (answer/end/mute from the lock screen) onto our call actions.
  // NOT auth-gated: on a cold boot from a killed app the user's Answer/End on
  // the CallKit screen is buffered by RNCallKeep and replayed the moment these
  // listeners attach (didLoadWithEvents). Gating on isAuthenticated delayed
  // that attach behind auth restore — on a slow restore the buffered Answer sat
  // unprocessed while the backend ring window elapsed, so the just-accepted
  // call died ("black screen, caller keeps ringing"). The handlers themselves
  // only defer flags / no-op safely pre-auth; accept() still waits for the
  // authenticated engine connect.
  useEffect(() => {
    if (!nativeCall.isAvailable()) return undefined;
    nativeCall.setup();
    // iOS: WebRTC's audio unit may only start once CallKit has activated the
    // session (see webrtcGlobals). Switched on BEFORE registerEvents so a
    // cold-start replayed activation is already counted.
    if (Platform.OS === 'ios' && isNativeCallEngine()) {
      const on = enableCallKitManualAudio();
      markCallEvent('audio:manual', { on });
    }
    const unsub = nativeCall.registerEvents({
      onStartFromRecents: (req) => onStartFromRecentsRef.current && onStartFromRecentsRef.current(req),
      onAnswer: () => {
        const snap = stateRef.current;
        // Ring state already committed (VoIP push / socket built INCOMING) →
        // answer now. On a cold launch from a killed device the CallKit answer can
        // fire BEFORE the push's INCOMING state lands; defer via the same
        // pending-accept flag so accept() runs the moment INCOMING commits (a bare
        // accept() would no-op against a not-yet-INCOMING state and be lost).
        if (snap.status === CALL_STATUS.INCOMING && !snap.accepted) {
          actionsRef.current.accept && actionsRef.current.accept();
        } else if (snap.status === CALL_STATUS.IDLE) {
          // Cold boot: the ring state hasn't committed yet — flag the answer so
          // the flush effect accepts the moment INCOMING lands.
          pushAcceptPendingRef.current = true;
          // The ring state depends on auth + socket + the connect-time pending
          // pull — which fires ONCE and can lose the cold-boot race (session
          // still binding after its retries). The user has ALREADY answered on
          // CallKit, so keep pulling until the ring commits. If nothing commits
          // within the window, clear the stuck CallKit call instead of leaving
          // a dead "connected" call the app never joined.
          // Keep pulling for ~40s (was ~20s): a genuinely slow cold boot on a
          // weak network — auth restore + socket bind + engine connect — can
          // exceed 20s, and giving up early ended the CallKit call the user
          // actually answered. 40s ≈ the server ring window, so we stay patient
          // for the whole time the call could still be ringing.
          let tries = 0;
          const iv = setInterval(() => {
            tries += 1;
            const cur = stateRef.current;
            if (cur.status !== CALL_STATUS.IDLE || !pushAcceptPendingRef.current) { clearInterval(iv); return; }
            if (tries > 20) {
              clearInterval(iv);
              pushAcceptPendingRef.current = false;
              nativeCall.endAllCalls();
              return;
            }
            actionsRef.current.pullStillRingingInvites && actionsRef.current.pullStillRingingInvites();
          }, 2000);
        }
        // Accepted / active / ended → this is the ECHO of our own
        // answerIncomingCall (in-app accept), or a stale replay. Arming the
        // pending flag here would auto-accept the NEXT incoming call.
      },
      onEnd: (endedCallId) => {
        const snap = stateRef.current;
        // Id-aware guard (observed live): the CXEndCallAction echoes from the
        // PREVIOUS call's finalizeEnd (endCall/endAllCalls) land 1-2s later —
        // by then a NEW call from the same peer can already be ringing. The
        // status checks below can't tell that echo from a real End tap on the
        // new ring ("accept karte hi declined"), but the ids can: an end event
        // carrying a callId that is NOT the current call's is a ghost — ignore.
        // A null id (cold-start end before any mapping) keeps the old handling.
        if (endedCallId) {
          const ids = [snap.signalId, snap.callId].filter(Boolean).map(String);
          if (ids.length && !ids.includes(String(endedCallId))) {
            if (__DEV__) console.log('[CALL][APP] native end for a DIFFERENT call — ignored', { endedCallId, ids });
            return;
          }
        }
        if (snap.status === CALL_STATUS.INCOMING) {
          // ANSWERED ALREADY (accepted, still connecting — ACCEPT keeps the status
          // INCOMING until remote media arrives, so this window is the whole
          // "Connecting…" gap). A CallKit end landing here is a stale echo of an
          // EARLIER call's teardown, not a decline: rejecting would kill the call
          // the user just answered, which is exactly the "pick karte hi cut"
          // report. A genuine End on an answered call is a hangup, never a
          // reject — fall through to the hangup path below.
          if (snap.accepted) {
            if (__DEV__) console.log('[CALL][APP] native end on an ALREADY-ACCEPTED call → hangup, not reject', { endedCallId, signalId: snap.signalId });
            actionsRef.current.hangup && actionsRef.current.hangup();
            return;
          }
          if (__DEV__) console.log('[CALL][APP] native end while ringing → rejecting', { endedCallId, signalId: snap.signalId });
          actionsRef.current.reject && actionsRef.current.reject('callkit-end');
          return;
        }
        // ENDED = the echo of OUR OWN teardown: finalizeEnd's endCall/endAllCalls
        // file CXEndCallActions whose 'endCall' events bounce back here after the
        // mappings are already forgotten. Ignore — arming the decline flag here
        // would silently reject the NEXT incoming call.
        if (snap.status === CALL_STATUS.ENDED) return;
        if (snap.status === CALL_STATUS.IDLE) {
          // Cold boot: End tapped on the CallKit screen before the ring state
          // committed. Flag it (timestamped) so the flush effect declines the
          // recovered ring instead of ringing the phone again — and make sure
          // a buffered Answer from the same replay can't win over the End.
          nativeEndPendingRef.current = Date.now();
          pushAcceptPendingRef.current = false;
          return;
        }
        // ACTIVE / OUTGOING — a real End on the CallKit screen (lock screen or
        // the notch), or iOS reaping a call it no longer considers valid. This
        // was the ONE branch here that tore a LIVE call down silently, so an
        // OS-side kill was indistinguishable in the logs from the user hanging
        // up in-app. Name it.
        if (__DEV__) console.log('[CALL][APP] native (CallKit) end on a LIVE call → hangup', { platform: Platform.OS, endedCallId, status: snap.status, signalId: snap.signalId, callId: snap.callId });
        actionsRef.current.hangup && actionsRef.current.hangup();
      },
      onToggleMute: (callId, muted) => {
        // Drop our OWN mute echo: setMuted() above makes the OS re-announce the
        // same state, and treating that as a user action flipped it straight
        // back (mute ping-pong → the call ends up silent).
        const pushed = micSyncRef.current;
        if (pushed.pushedMuted === muted && Date.now() - pushed.at < 3000) return;
        // A genuine OS-side toggle: adopt it as-is (never a blind toggle, which
        // inverts whenever the two sides are already out of step).
        actionsRef.current.applyMic && actionsRef.current.applyMic(!muted, { fromOS: true });
      },
      // CallKit activated its own AVAudioSession (call answered from killed/locked,
      // or an interruption ended). This is the moment WebRTC audio can start in the
      // background — re-assert our play-and-record session AND force the engine to
      // rebuild its audio pipeline: tracks created before the session switch stay
      // 'live' but their WebKit audio units are dead (silence both ways). A short
      // second pass catches producers that finish setup just after this event.
      onAudioSessionActivated: () => {
        // A session that went live AFTER the call connected: re-arm the mic
        // against it too (no-op unless a call is active).
        setTimeout(() => actionsRef.current.micBlip && actionsRef.current.micBlip('callkit-activated'), 600);
        // CallKit activates the audio session only when a call is ANSWERED — if
        // we are still "ringing", the answer action never reached JS.
        actionsRef.current.acceptIfCallKitAnswered
          && actionsRef.current.acceptIfCallKitAnswered('audio-activated');
        // NATIVE engine: hand the CallKit-activated session to WebRTC FIRST —
        // react-native-webrtc never learns about CallKit on its own, and its
        // audio unit (re)starts only against a session it knows is live. This
        // is deliberately NOT gated on call state: during a cold-start replay
        // the activation can arrive before the ring state is flushed, and the
        // sync is harmless when idle.
        if (isNativeCallEngine()) {
          audioSessionDidActivate();
          // Manual audio: (re)start the audio unit on THIS live session — also
          // when CallKit's activation lands seconds after the call connected.
          manualAudioActivated();
        }
        lastAudioOpTsRef.current = Date.now();
        actionsRef.current.reassertCallAudio && actionsRef.current.reassertCallAudio();
        actionsRef.current.restartEngineAudio && actionsRef.current.restartEngineAudio();
        setTimeout(() => {
          actionsRef.current.restartEngineAudio && actionsRef.current.restartEngineAudio();
          // CallKit's activation can override the output route AFTER our first
          // re-assert (reassertCallAudio above) — assert the button's route once
          // more when the rebuilt audio pipeline has settled.
          actionsRef.current.reassertSpeakerRoute && actionsRef.current.reassertSpeakerRoute();
        }, 1200);
      },
      // iOS output-route change. AVAudioSessionRouteChangeReasonOverride (4) is
      // an explicit speaker/receiver choice — CallKit's speaker button, Control
      // Center, or our own InCallManager override. When it disagrees with the
      // button (and isn't the echo of a tap we just made), the USER changed it
      // outside the app: follow it, and move InCallManager's forced route along,
      // or the next re-assert (CallKit activation, restartAudio) dragged the
      // sound back to the earpiece and the loudspeaker "deselected itself".
      // Other reasons (category change etc.) are OS resets — the re-assert
      // still wins over those.
      onAudioRouteChanged: (output, reason) => {
        const s = stateRef.current;
        if (!s.answeredAt || s.status === CALL_STATUS.IDLE || s.status === CALL_STATUS.ENDED) return;
        const isSpeaker = output === 'Speaker';
        const isReceiver = output === 'Receiver';
        if (__DEV__) console.log('[CALL][APP][audio] route changed →', output, 'reason', reason, 'button', s.speakerOn ? 'LOUDSPEAKER' : 'earpiece');
        if (!isSpeaker && !isReceiver) return;
        if (isSpeaker === !!s.speakerOn) return;
        const now = Date.now();
        if (now - speakerToggleTsRef.current < 1500) return;
        // Our own route bounce (silence repair) passes through the OTHER output
        // for ~250 ms. Following it read as "user picked the loudspeaker" and
        // left every iOS outgoing voice call on speaker ~2 s after connect.
        if (now < routeBounceUntilRef.current) return;
        // Speaker is only ever reached by an explicit override (reason 4).
        // Receiver is ALSO what the OS falls back to when our own session work
        // resets the override (reason 3) — follow it only when none of our
        // audio operations ran in the last 2 s, i.e. the user turned the
        // speaker off on the CallKit screen. Otherwise InCallManager's sticky
        // force flag kept snapping the speaker back on.
        if (isSpeaker && Number(reason) !== 4) return;
        if (isReceiver && now - lastAudioOpTsRef.current < 2000) return;
        // Right after the answer / connect CallKit activates the session and
        // iOS lands on the Receiver by itself — no user did that. Following it
        // turned group / video calls answered on iOS to the EARPIECE.
        const settledFrom = Math.max(Number(s.answeredAt) || 0, Number(s.connectedAt) || 0);
        if (isReceiver && settledFrom && now - settledFrom < 4000) return;
        markCallEvent('audio:route-external', { output });
        stateRef.current = { ...stateRef.current, speakerOn: isSpeaker };
        dispatch({ type: ACT.SET_FLAG, key: 'speakerOn', value: isSpeaker });
        if (AudioRoute.isAvailable()) AudioRoute.setSpeaker(isSpeaker);
      },
      // CallKit released the session (call ended / interruption began). Without
      // this, react-native-webrtc's RTCAudioSession stays marked active and the
      // NEXT call's audio unit starts against a dead session — the classic
      // "second call is silent" pattern.
      onAudioSessionDeactivated: () => {
        if (isNativeCallEngine()) {
          audioSessionDidDeactivate();
          manualAudioDeactivated();
        }
      },
    });
    return () => { unsub(); };
  }, []);

  // iOS PushKit: register the VoIP token + listen for incoming VoIP pushes so a
  // terminated/locked app rings via CallKit (the AppDelegate PushKit → CallKit
  // path). This is INDEPENDENT of nativeCall.isAvailable() / IOS_CALLKIT_ENABLED:
  // that switch only gates the in-call CallKit flow, whereas the native incoming
  // path works regardless and needs the VoIP token to have been registered with
  // the backend. registerVoipPush() itself no-ops on Android / Expo Go.
  // NOT auth-gated: registering at JS boot means (a) the buffered VoIP push
  // that COLD-LAUNCHED the app replays into the (already-attached) listeners
  // immediately — the ring state exists seconds before auth restore finishes —
  // and (b) the PushKit token lands in the socket layer's cache, which
  // re-registers it with the backend on every socket connect. No-op on
  // Android / Expo Go.
  useEffect(() => {
    const unsubVoip = registerVoipPush();
    return () => { unsubVoip(); };
  }, []);

  const value = {
    call: state,
    engineReady,
    isExpoGo: IS_EXPO_GO,
    presenceMap,
    audioRouteSupported,
    maxParticipants: MAX_PARTICIPANTS,
    // True while ANY call is in flight (dialing out, ringing in, connecting, or
    // active) — used to disable the audio/video call buttons everywhere so a
    // second call can't be started over a live one. ENDED is included because
    // the call is still tearing down and the start path is still blocked.
    // `starting` covers the pre-dispatch await window so buttons dim on the
    // FIRST tap (before the outgoing state commits), not a beat later.
    callBusy: state.status !== CALL_STATUS.IDLE || starting,
    startAudioCall,
    startVideoCall,
    startGroupAudioCall,
    startGroupVideoCall,
    accept,
    reject,
    hangup,
    toggleMic,
    toggleCamera,
    switchCamera,
    toggleScreenShare,
    inviteMoreToCall,
    removeFromCall,
    // Host check for UI gating (backend re-validates every host-only action).
    isCallHost: !!(isMultiParty(state) && state.hostId && myId && String(state.hostId) === String(myId)),
    toggleSpeaker,
    resumeAudio,
    minimize,
    maximize,
    // Who this app instance is logged in as. Purely so a log line can be
    // attributed to a device: two handsets on one Metro session interleave their
    // output, and without this every '[CALL][UI]' line is unattributable.
    selfId: myId,
    getActiveCall,
    expandIncoming,
    collapseIncoming,
    dismissIncomingBanner,
    queryPresence,
    lockedCall,
    leaveToLock,
  };

  // Both engines share the SAME host container (full-screen video stage /
  // draggable PiP): the WebView engine renders the WebView (it IS the video
  // surface), the native engine renders RTCView tiles via NativeVideoStage.
  const showEngine = isAuthenticated && !IS_EXPO_GO;
  // When the engine host is VISIBLE it is a full-screen OPAQUE dark surface
  // (engineHostVisible) that also takes touches. An incoming VIDEO call used to
  // qualify the moment it started ringing — before the user answered — so a
  // video ring that is presented by the OS (and therefore has no full-screen
  // call UI in-app) blacked out the whole app and swallowed its touches, with
  // nothing drawn on top. Nobody's camera is running before the answer anyway,
  // so there is nothing to show: require `accepted` for an incoming call, which
  // is exactly the condition CallOverlay's own isVideoActive already uses. The
  // WebView/stage stays MOUNTED either way (parked off-screen) — only its
  // visibility changes, so the live call is never disturbed.
  const videoActive = state.media === 'video'
    && (state.status === CALL_STATUS.ACTIVE
      || state.status === CALL_STATUS.OUTGOING
      || (state.status === CALL_STATUS.INCOMING && state.accepted));
  // Video call minimized → the engine WebView itself becomes the draggable PiP
  // (it IS the video surface), like WhatsApp's floating video window. A voice
  // call minimizes to the CallMiniBanner top bar in CallOverlay instead.
  const videoPip = videoActive && state.minimized;
  const { pan: pipPan, panHandlers: pipPanHandlers } = useDraggablePip({
    width: PIP_W, height: PIP_H, enabled: videoPip, initial: 'top-right',
  });

  // The engine host is ALWAYS the same Animated.View wrapping the SAME WebView
  // instance — only its style/handlers change between parked / full-screen /
  // PiP. Never swap the wrapper element type or the WebView would remount and
  // drop the live call.
  let hostStyle = styles.engineHostParked;
  if (videoPip) hostStyle = styles.enginePip;
  else if (videoActive) hostStyle = styles.engineHostVisible;

  return (
    <CallContext.Provider value={value}>
      {children}
      {showEngine && (
        <Animated.View
          collapsable={false}
          pointerEvents={videoActive ? 'auto' : 'none'}
          style={[hostStyle, videoPip ? { transform: pipPan.getTranslateTransform() } : null]}
          {...(videoPip ? pipPanHandlers : {})}
        >
          {isNativeCallEngine() ? (
            <NativeVideoStage
              peer={state.peer}
              cameraOn={state.cameraOn !== false}
              remoteCameraOn={state.isGroup ? true : state.remoteCameraOn !== false}
              // Group/conference: the stage draws the participant GRID (self
              // included as a tile), so it needs the roster and your own
              // identity — CallOverlay only puts the top bar and controls over it.
              isGroup={!!state.isGroup}
              isVideo={state.media === 'video'}
              participants={state.participants}
              // Receiver, once answered: only show people actually connected —
              // no "Connecting…" ghosts for members who never picked up.
              rosterConnectedOnly={state.direction === 'incoming'
                && (!!state.accepted || state.status === CALL_STATUS.ACTIVE)}
              selfId={myId}
              selfName={myName || 'You'}
              selfAvatar={user?.profileImage || user?.profilePicture || user?.profilePic || user?.avatar || null}
              micOn={state.micOn !== false}
              activeSpeakerId={state.activeSpeakerId}
              // Full-screen video only: tap the video → show/hide controls.
              tapToToggle={videoActive && !state.minimized}
            />
          ) : (
            <CallEngineWebView
              ref={webRef}
              onEvent={onEngineEvent}
              style={styles.engineFill}
            />
          )}
          {videoPip ? (
            <>
              {/* Tap the PiP (anywhere not a button) to restore the full call screen. */}
              <Pressable style={StyleSheet.absoluteFill} onPress={maximize} />
              <View style={styles.pipTopRow} pointerEvents="box-none">
                <CallTimer startMs={state.answeredAt} style={styles.pipTimer} />
              </View>
              <View style={styles.pipBottomRow} pointerEvents="box-none">
                <TouchableOpacity onPress={hangup} activeOpacity={0.85} style={styles.pipEnd}>
                  <MaterialIcons name="call-end" size={16} color={alwaysDark.text} />
                </TouchableOpacity>
              </View>
            </>
          ) : null}
        </Animated.View>
      )}
      <CallOverlay />
      {/* One-time "let calls ring when the app is closed / after restart"
          onboarding — jumps the user to battery-optimization + OEM Autostart
          toggles. Self-gates (Android + not-yet-granted + not dismissed) and only
          while idle, so it never covers a live call. */}
      {state.status === CALL_STATUS.IDLE ? <CallReliabilityGate /> : null}
      {/* Cold-start incoming-call cover (APP-14): painted instantly over
          Splash/ChatList on a killed+locked call launch, retired the moment the
          live call state mounts (CallOverlay takes over) or on the safety timeout. */}
      {coldStartCall && state.status === CALL_STATUS.IDLE ? (
        <ColdStartCallCover call={coldStartCall} />
      ) : null}
      {/* In-app incoming-call banner temporarily DISABLED — incoming calls are
          surfaced via the OS push/CallStyle notification instead. Re-enable by
          uncommenting when the in-app banner is wanted again. */}
      {/* <IncomingCallBanner /> */}
      {privacyMask && state.status === CALL_STATUS.IDLE ? (
        // Opaque, branded overlay over ALL content whenever the app is not in the
        // foreground and no call is in progress — hides chats during the lock
        // transition, over the keyguard (Android MainActivity has showWhenLocked),
        // and in the OS app-switcher / recents snapshot. Cross-platform on purpose:
        // iOS has no FLAG_SECURE, so this overlay is the snapshot protection there.
        // Suppressed while a call is in progress so the call UI may legitimately
        // show over the lock screen (LK6).
        <PrivacyOverlay />
      ) : null}
    </CallContext.Provider>
  );
};

const styles = StyleSheet.create({
  // Full-screen (behind the overlay) only during a video call.
  engineHostVisible: {
    position: 'absolute',
    top: 0, left: 0, right: 0, bottom: 0,
    backgroundColor: alwaysDark.background,
    zIndex: 998,
  },
  // Parked: pushed OFF-SCREEN with a real (tiny) size — NOT zero-size. A 0x0
  // WebView suspends its media pipeline on Android/iOS, which silences the remote
  // audio of a voice call (the host is always parked for audio calls). Giving it a
  // real surface off-screen keeps audio flowing while staying invisible and out of
  // layout, so the engine being mounted can't shift the visible screen.
  engineHostParked: {
    position: 'absolute',
    left: -10000, top: -10000,
    width: 2, height: 2,
    overflow: 'hidden',
    opacity: 0,
  },
  // Minimized video call: a small floating, draggable, rounded video card that
  // sits above the app so the user can keep using it while the call continues.
  enginePip: {
    position: 'absolute',
    top: 0,
    left: 0,
    width: PIP_W,
    height: PIP_H,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: alwaysDark.background,
    zIndex: 1000,
    elevation: 1000,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.45,
    shadowRadius: 8,
  },
  pipTopRow: {
    position: 'absolute',
    top: 6,
    left: 6,
    right: 6,
    flexDirection: 'row',
    justifyContent: 'flex-start',
  },
  pipTimer: {
    fontSize: 11,
    fontFamily: 'Roboto-Medium',
    color: alwaysDark.text,
    backgroundColor: 'rgba(0,0,0,0.45)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    overflow: 'hidden',
  },
  pipBottomRow: {
    position: 'absolute',
    bottom: 8,
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  pipEnd: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#EA0038',
    alignItems: 'center',
    justifyContent: 'center',
  },
  engineFill: {
    flex: 1,
    backgroundColor: 'transparent',
  },
});

export default CallProvider;
