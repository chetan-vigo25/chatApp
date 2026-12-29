import { Platform, DeviceEventEmitter } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { CALL_PUSH_EVENTS } from './callEvents';
import { loadContactNames, resolveDisplayName as resolveCanonicalName, handleFromRedactedName } from '../services/contactNameStore';
import { firstPhone } from '../utils/phoneText';

/**
 * WhatsApp-style incoming-call notification for Android (background / killed /
 * locked). Two possible native backends, picked in this order:
 *
 *   1. ExpoCallUi (modules/expo-call-ui) — a native Android `CallStyle`
 *      notification: green Answer / red Decline buttons + full-screen intent over
 *      the lock screen. Preferred. Its Answer/Decline run in a native
 *      BroadcastReceiver, so they work even when JS is killed.
 *   2. notifee — full-screen-intent notification with plain text Accept/Decline
 *      (fallback when the CallStyle module isn't in the build).
 *
 * iOS is handled by expo-notifications in fcmService (Apple requires CallKit for
 * lock-screen call UI). Everything here is crash-safe: each backend is resolved
 * lazily and no-ops when its native module isn't present.
 *
 * Whichever backend is used, user actions are normalised onto the shared
 * CALL_PUSH_EVENTS that CallProvider already listens to.
 */

const CALL_CHANNEL_ID = 'calls_fullscreen';
const MISSED_CALL_CHANNEL_ID = 'missed_calls';
const notifId = (callId) => `call-${callId || 'incoming'}`;
const missedNotifId = (callId) => `missed-${callId || 'call'}`;

// Call ids we've ALREADY posted a "missed call" notification for. Two independent
// sources can try to post the same one — the live app (CallProvider.finalizeEnd,
// when the call rang then went unanswered) AND a backend `type:'call-missed'` FCM
// push (the source of truth when the app was killed/offline). When the app is
// alive both run in the same JS runtime, so this set de-dupes them to ONE
// notification (WhatsApp shows exactly one).
const missedShownIds = new Set();

// Ids we've ACTUALLY displayed a call notification for. The call state later
// settles on a WebRTC id that can differ from the signaling id the notification
// was posted with, so cancelling by the live state id can miss. Tracking the
// shown id lets us dismiss reliably on answer/end. Only one incoming call exists
// at a time, so clearing the whole set is safe.
const shownCallIds = new Set();

// IDENTICAL-REPOST SUPPRESSION.
//
// One incoming call legitimately reaches this function from several places: the
// FCM push handler, CallProvider's in-app re-post (which corrects the caller's
// name once the socket payload is known), and the ring hand-back that re-owns
// the notification when the app leaves the foreground. Each of those calls
// `displayIncomingCall`, which re-posts the notification AND re-starts the ring
// foreground service.
//
// Android punishes that: a notification re-posted repeatedly is treated as spam
// and the system SILENCES it — logcat shows
// `NotifAttentionHelper: Muting recently noisy <our notification>` — so the
// phone stops ringing while the banner is still on screen. Measured on device:
// a single incoming call posted the ring FOUR times (two of them 133ms apart)
// and the ringtone was muted every time.
//
// A re-post that CHANGES something (the corrected name, the card-vs-fullscreen
// hand-back) still has to go through — that is the whole point of those paths.
// So the guard is on the CONTENT, not the call id: identical content within the
// window is dropped, anything different posts as before.
const RING_REPOST_WINDOW_MS = 6000;
const _lastRingPost = new Map(); // callId → { key, at }
const shouldSkipIdenticalRing = (callId, key) => {
  const id = String(callId || '');
  if (!id) return false;
  const prev = _lastRingPost.get(id);
  const now = Date.now();
  if (prev && prev.key === key && now - prev.at < RING_REPOST_WINDOW_MS) return true;
  _lastRingPost.set(id, { key, at: now });
  // The map only ever holds live calls; clearRingPostMemory() wipes it when the
  // call ends, and this bound stops a long session from growing it unbounded.
  if (_lastRingPost.size > 20) {
    const oldest = _lastRingPost.keys().next().value;
    _lastRingPost.delete(oldest);
  }
  return false;
};
/** Forget a call's re-post memory so a LATER call from the same peer rings. */
const clearRingPostMemory = (callId) => {
  if (callId) _lastRingPost.delete(String(callId));
  else _lastRingPost.clear();
};

// ---- backend 1: ExpoCallUi (native CallStyle) ----
let _callUi;
let _callUiResolved = false;
const getCallUi = () => {
  if (_callUiResolved) return _callUi;
  _callUiResolved = true;
  try { _callUi = requireOptionalNativeModule('ExpoCallUi'); } catch (_) { _callUi = null; }
  return _callUi;
};
const isCallUi = () => Platform.OS === 'android' && !!getCallUi();

// Android builds whose native ring service plays the (looping) incoming
// ringtone + vibration for the whole ring — app open, backgrounded, locked or
// killed. The in-app ringtone must stay off there, or two ringtones play.
export const nativeOwnsIncomingRing = () => {
  if (!isCallUi()) return false;
  try { return getCallUi().ringsNatively?.() === true; } catch (_) { return false; }
};

// ---- backend 2: notifee ----
let _notifee = null;
let _consts = null;
let _notifeeResolved = false;
const getNotifee = () => {
  if (_notifeeResolved) return _notifee;
  _notifeeResolved = true;
  try {
    // eslint-disable-next-line global-require
    const mod = require('@notifee/react-native');
    _notifee = mod.default || mod;
    _consts = mod;
  } catch (err) {
    console.warn('[callNotif] notifee unavailable:', err?.message);
    _notifee = null;
  }
  return _notifee;
};

// ---- expo-notifications (iOS missed-call + Android fallback when notifee absent) ----
let _expoNotifications = null;
let _expoResolved = false;
const getExpoNotifications = () => {
  if (_expoResolved) return _expoNotifications;
  _expoResolved = true;
  try { _expoNotifications = require('expo-notifications'); } catch (_) { _expoNotifications = null; }
  return _expoNotifications;
};

// A full-screen call notifier exists on Android if EITHER backend is present.
export const isNotifeeCallAvailable = () => Platform.OS === 'android' && (isCallUi() || !!getNotifee());

// notifee requires EVERY notification.data value to be a string — one null
// (e.g. callerImage for an avatar-less caller) or number in the payload makes
// displayNotification throw and the whole notification fall back/vanish.
// Drop null/undefined, stringify the rest.
const strData = (obj) => {
  const out = {};
  Object.entries(obj || {}).forEach(([k, v]) => {
    if (v === null || v === undefined) return;
    out[k] = typeof v === 'string' ? v : String(v);
  });
  return out;
};

// Normalise a backend call payload → the FCM-style `data` shape CallProvider's
// push handlers expect, then fire the right CALL_PUSH_EVENT.
// Unknown (older RN without listenerCount) → assume a listener, i.e. the old
// emit-only behaviour.
const hasListener = (eventType) => {
  try {
    const count = DeviceEventEmitter.listenerCount?.(eventType);
    return typeof count === 'number' ? count > 0 : true;
  } catch (_) {
    return true;
  }
};

const rejectWithoutProvider = (payload) => {
  if (!payload?.callId) return;
  if (__DEV__) console.log('[CALL][APP][push] DECLINE with no CallProvider mounted → sending call:reject directly', { callId: payload.callId });
  try {
    // Lazy: keeps this module's import graph small (it also runs headless).
    const { rejectCallDetached } = require('../calls/services/callSignalService');
    rejectCallDetached({ callId: payload.callId, callerId: payload.callerId || null });
  } catch (err) {
    console.warn('[callNotif] direct reject failed:', err?.message);
  }
};

// An Answer that reached JS before CallProvider mounted (the app is still
// opening its activity) would be emitted to nobody and lost — the native side
// already consumed it. Park it; consumeInitialNotifeeCall replays it once the
// provider is listening. (A ring-body tap is not parked: the socket's pending
// pull already recovers a live ring, and replaying a stale one would re-ring.)
const PARKED_ACTION_MAX_AGE_MS = 60000;
let parkedAction = null;

const takeParkedAction = () => {
  const p = parkedAction;
  parkedAction = null;
  if (!p || Date.now() - p.at > PARKED_ACTION_MAX_AGE_MS) return null;
  return p;
};

const emitCallAction = (action, data) => {
  const payload = {
    type: 'call',
    callId: data?.callId || null,
    callerId: data?.callerId || null,
    callerName: data?.callerName || null,
    callerImage: data?.callerImage || null,
    callType: data?.callType || data?.media || 'audio',
    // Identity/privacy bits when the source has them (a replayed push does; the
    // native notification intent doesn't — CallProvider then reads an "@handle"
    // name as hidden). Dropping them made the ring resolve to a phonebook name.
    ...(data?.callerUserName ? { callerUserName: data.callerUserName } : {}),
    ...(data?.callerHideContact != null && data?.callerHideContact !== ''
      ? { callerHideContact: String(data.callerHideContact) } : {}),
    ...(data?.callerPushName ? { callerPushName: data.callerPushName } : {}),
    ...(data?.callerMobile ? { callerMobile: data.callerMobile } : {}),
    _fullScreen: true,
  };
  if (action === 'decline') {
    // Only a mounted CallProvider listens for REJECT. Removing the app from
    // Recents destroys the activity (and with it the React tree) while the
    // process and this module-level listener stay alive — the Decline then
    // went into an emitter nobody was listening on, the ring stopped locally,
    // and the caller rang the full ~40 s (A063 13:06:33, 2026-12-15). With no
    // provider to own the call, send the reject ourselves; the app socket is
    // module-level and queues the emit until it is authenticated.
    if (hasListener(CALL_PUSH_EVENTS.REJECT)) {
      DeviceEventEmitter.emit(CALL_PUSH_EVENTS.REJECT, payload);
    } else {
      rejectWithoutProvider(payload);
    }
  } else if (action === 'accept' && !hasListener(CALL_PUSH_EVENTS.ACCEPT)) {
    if (__DEV__) console.log('[CALL][APP][push] call action before CallProvider mounted → parked', { action, callId: payload.callId });
    parkedAction = { action, data, at: Date.now() };
  } else if (action === 'accept') {
    // ONLY ACCEPT — do NOT also emit INCOMING. onPushAccept builds the ringing
    // state itself (fromAccept → full connect path, NOT notification-only). The
    // old extra INCOMING raced ahead and, on a foreground cold-start (app killed,
    // tapped Answer), created a notification-only state that swallowed the accept
    // — the call never connected and the call screen didn't open.
    DeviceEventEmitter.emit(CALL_PUSH_EVENTS.ACCEPT, payload);
  } else if (action === 'hangup') { // End on the active-call ongoing notification
    DeviceEventEmitter.emit(CALL_PUSH_EVENTS.HANGUP, payload);
  } else if (action === 'ongoing') { // body tap on the active-call notification
    DeviceEventEmitter.emit(CALL_PUSH_EVENTS.RESUME, payload);
  } else { // 'incoming' (full-screen / body tap on the ringing notification)
    DeviceEventEmitter.emit(CALL_PUSH_EVENTS.INCOMING, payload);
  }
};

// ===== active-call ongoing foreground service (Android, CallStyle backend) =====
// A persistent call notification with a live duration timer + Hang up action,
// shown for the whole CONNECTED call. CallStyle.forOngoingCall is only available
// via the native ExpoCallUi backend; notifee can't render it, so this no-ops when
// the native module is absent (the in-app CallOverlay still shows everything).
const ONGOING_CHANNEL_ID = 'ongoing_calls';
const ONGOING_NOTIF_ID = 'ongoing-call';
let _ongoingChannelReady = false;

export const startOngoingCallNotification = (call) => {
  if (__DEV__) console.log('[CALL][notif] startOngoingCall requested', {
    callId: call?.callId || null, state: call?.state, nativeBackend: isCallUi(),
  });
  if (!call?.callId) return;
  if (isCallUi()) {
    try {
      getCallUi().startOngoingCall({
        callId: String(call.callId),
        callerName: call.callerName || 'Ongoing call',
        callerImage: call.callerImage || null,
        callType: call.callType === 'video' ? 'video' : 'audio',
        startedAt: call.startedAt || 0,
        // Pass 'connecting' through — collapsing it to 'ongoing' made the
        // native notification start its duration chronometer while the call
        // screen still showed "Connecting…" (timer must start at connect).
        state: ['ringing', 'connecting'].includes(call.state) ? call.state : 'ongoing',
      });
    } catch (err) {
      console.warn('[callNotif] startOngoingCall failed:', err?.message);
    }
    return;
  }
  // notifee FALLBACK (build without the native CallStyle module): a plain
  // silent ongoing notification. Not a foreground service, so it can post even
  // when the call connected in the BACKGROUND (where Android 12+ forbids a
  // mic-FGS start) — guaranteeing the user always has a "return to the call"
  // handle: body tap → app forward + call screen, Hang up → ends the call.
  if (Platform.OS !== 'android') return;
  const notifee = getNotifee();
  if (!notifee || !_consts) return;
  (async () => {
    try {
      const { AndroidImportance, AndroidVisibility } = _consts;
      if (!_ongoingChannelReady) {
        await notifee.createChannel({
          id: ONGOING_CHANNEL_ID,
          name: 'Ongoing calls',
          description: 'Persistent notification while a call is in progress',
          importance: AndroidImportance.LOW, // silent — the call is already audible
          visibility: AndroidVisibility.PUBLIC,
        });
        _ongoingChannelReady = true;
      }
      const connected = call.state !== 'ringing' && !!call.startedAt;
      await notifee.displayNotification({
        id: ONGOING_NOTIF_ID,
        title: call.callerName || 'Ongoing call',
        body: connected
          ? `Ongoing ${call.callType === 'video' ? 'video' : 'voice'} call — tap to return`
          : (call.state === 'connecting' ? 'Connecting…' : 'Calling…'),
        data: { type: 'call', kind: 'ongoing', callId: String(call.callId) },
        android: {
          channelId: ONGOING_CHANNEL_ID,
          ongoing: true,
          autoCancel: false,
          onlyAlertOnce: true,
          showTimestamp: connected,
          timestamp: connected ? call.startedAt : undefined,
          showChronometer: connected,
          pressAction: { id: 'ongoing', launchActivity: 'default' },
          actions: [{ title: 'Hang up', pressAction: { id: 'hangup' } }],
        },
      });
    } catch (err) {
      console.warn('[callNotif] ongoing fallback failed:', err?.message);
    }
  })();
};

export const stopOngoingCallNotification = () => {
  if (isCallUi()) {
    try { getCallUi().stopOngoingCall(); } catch (_) { /* best-effort */ }
    return;
  }
  const notifee = getNotifee();
  if (!notifee) return;
  try { notifee.cancelNotification(ONGOING_NOTIF_ID).catch(() => {}); } catch (_) { /* */ }
};

// ===== lock-screen security (Android) =====
// Is the device locked right now? Recorded when a call arrives so we only apply
// locked-call restrictions to calls that began on a locked device.
export const isDeviceLockedNow = () => {
  if (!isCallUi()) return false;
  try { return !!getCallUi().isDeviceLocked(); } catch (_) { return false; }
};

// Subscribe to native keyguard lock/unlock transitions. `cb(locked: boolean)`
// fires on screen-off (locked), screen-on-while-locked (locked) and user-present
// (unlocked). This is the only reliable lock signal: because MainActivity has
// showWhenLocked, waking a locked device resumes the app and AppState reports
// 'active' while the keyguard is still up — so the privacy overlay must key off
// THIS, not AppState alone. Returns an unsubscribe fn; no-op off Android.
export const addDeviceLockListener = (cb) => {
  if (!isCallUi()) return () => {};
  try {
    const sub = getCallUi().addListener('onLockStateChange', (e) => cb(!!e?.locked));
    return () => { try { sub?.remove(); } catch (_) { /* */ } };
  } catch (_) {
    return () => {};
  }
};

// Send the app behind the keyguard (revoke show-when-locked + move task to back)
// so the system lock screen reasserts. No-op off Android / without the module.
export const returnToLockScreen = () => {
  if (!isCallUi()) return;
  try { getCallUi().returnToLockScreen(); } catch (_) { /* best-effort */ }
};

// Runtime override of MainActivity's show-when-locked flag (kept for completeness;
// the content-protection path uses the privacy overlay rather than toggling this).
export const setShowWhenLockedNative = (show) => {
  if (!isCallUi()) return;
  try { getCallUi().setShowWhenLocked(!!show); } catch (_) { /* best-effort */ }
};

// Tell the native keyguard backstop a call is ringing/connecting/active (true) or
// fully idle (false). While active, the app is allowed to show over the lock screen
// (the call UI); while idle, any foreground-over-keyguard is bounced behind it.
export const setCallActiveNative = (active) => {
  if (!isCallUi()) return;
  try { getCallUi().setCallActive(!!active); } catch (_) { /* best-effort */ }
};

// Synchronous, NON-consuming peek: was the app cold-started by a call full-screen
// intent? Returns { action, callId, callerId, callerName, callerImage, callType } or
// null. Lets the UI paint the full-screen call screen from the first frame (no
// Splash/ChatList flash). null on iOS / no module / normal launch.
export const peekInitialCallLaunch = () => {
  if (!isCallUi()) return null;
  try { return getCallUi().peekInitialCallLaunch?.() || null; } catch (_) { return null; }
};

// Remove the NATIVE instant-call cover (drawn over MainActivity the moment it was
// launched/resumed for a call) once the real React-Native call overlay is up.
export const hideCallLaunchCover = () => {
  if (!isCallUi()) return;
  try { getCallUi().hideCallLaunchCover?.(); } catch (_) { /* best-effort */ }
};

// ===== notifee channel (only used by the notifee fallback) =====
export const ensureCallChannel = async () => {
  if (isCallUi()) return CALL_CHANNEL_ID; // native module creates its own channel
  const notifee = getNotifee();
  if (!notifee) return CALL_CHANNEL_ID;
  const { AndroidImportance, AndroidVisibility } = _consts;
  await notifee.createChannel({
    id: CALL_CHANNEL_ID,
    name: 'Incoming Calls',
    description: 'Full-screen incoming voice and video calls',
    importance: AndroidImportance.HIGH,
    sound: 'default',
    vibration: true,
    vibrationPattern: [300, 600, 300, 600],
    bypassDnd: true,
    visibility: AndroidVisibility.PUBLIC,
  });
  return CALL_CHANNEL_ID;
};

// ===== display =====
export const displayIncomingCallNotifee = async (data) => {
  // The OS-level call UI must obey the same rule as every in-app surface:
  // my saved contact name → the caller's number → only then the name the
  // caller set on their own account. The backend cannot know this device's
  // address book, so resolve against the local contacts DB here — this path
  // runs headless (killed app), hence the explicit load.
  await loadContactNames().catch(() => {});
  // FCM/VoIP data values are STRINGS, so the flag arrives as 'true' — compare as
  // text (`Boolean('false')` is true and would hide the number for everyone).
  const callerHidesContact = String(data?.callerHideContact ?? '') === 'true';
  const callerPush = data?.callerPushName || data?.callerName || data?.title;
  // This banner resolves the caller INDEPENDENTLY of the in-app ring (it runs
  // headless, off the push payload alone), so it has to reach the same answer
  // from less information. When the payload ships no `callerUserName`, take the
  // handle out of the redacted name: without it the chain fell through to my
  // SAVED contact name, and the Android CallStyle banner rang as "Test4422"
  // while the in-app full-screen UI — which gets the bits over the socket —
  // correctly said "@test4422441".
  const callerHandle = data?.callerUserName || handleFromRedactedName(callerPush);
  // `callerDisplayName` means "the app already resolved this, use it verbatim".
  // Only the IN-APP re-post sets it (CallProvider's pop-up effect), and there
  // the peer's identity is fully known — handle, privacy flag and all. Re-deriving
  // a name from the few fields that survive the hop is strictly lossier: it is
  // what made the CallStyle banner say "Test4422" (my saved contact name) next
  // to a full-screen UI that correctly said "@test4422441". The headless push
  // path below is the one that genuinely has to re-resolve.
  const resolvedCallerName = String(data?.callerDisplayName || '').trim()
    || resolveCanonicalName({
      userId: data?.callerId,
      phone: firstPhone(data?.callerMobile, data?.senderMobile),
      pushName: callerPush,
      // Without this the chain falls from a withheld number to `callerPushName`,
      // the caller's own account name — which is what the handle replaces. This is
      // the full-screen lock-screen ring, so it is the surface that matters most.
      username: callerHandle,
      hideContact: callerHidesContact,
      fallback: 'Incoming call',
    });
  if (__DEV__) console.log('[CALL][notif] posting call notification', {
    src: data?._src || 'fcm-push',
    callId: data?.callId,
    resolved: resolvedCallerName,
    in_displayName: data?.callerDisplayName,
    in_callerName: data?.callerName,
    in_pushName: data?.callerPushName,
    in_userName: data?.callerUserName,
    in_hideContact: data?.callerHideContact,
    in_mobile: data?.callerMobile,
  });
  const call = {
    callId: data?.callId,
    callerId: data?.callerId,
    callerName: resolvedCallerName,
    callerImage: data?.callerImage || null,
    callType: (data?.callType || data?.media) === 'video' ? 'video' : 'audio',
  };
  if (!call.callId) return false;
  // Caller already hung up (the native FCM service handled the `call_cancel`
  // while this JS copy of the `call` push was still cold-starting): posting now
  // would leave a stuck, undismissable ring for a dead call.
  try {
    const ui = isCallUi() ? getCallUi() : null;
    if (ui && typeof ui.wasIncomingCancelled === 'function' && ui.wasIncomingCancelled(String(call.callId))) {
      if (__DEV__) console.log('[CALL][notif] ring skipped — call already cancelled', { callId: call.callId });
      return true;
    }
  } catch (_) { /* best-effort */ }
  // Same call, same caller, same type, same surface → the OS already shows it.
  // Re-posting only makes Android mute the ringtone (see the note above).
  const ringKey = [
    call.callerName, call.callType, call.callerImage || '',
    String(data?._reminder ?? ''), String(data?.fullScreen ?? ''),
  ].join('|');
  if (shouldSkipIdenticalRing(call.callId, ringKey)) {
    if (__DEV__) console.log('[CALL][notif] identical ring re-post skipped', { callId: call.callId });
    return true;
  }
  shownCallIds.add(String(call.callId));

  // Preferred: native CallStyle (green Answer / red Decline).
  if (isCallUi()) {
    try { getCallUi().displayIncomingCall(call); return true; } catch (err) {
      console.warn('[callNotif] CallStyle display failed, trying notifee:', err?.message);
    }
  }

  // Fallback: notifee full-screen intent. Returns false so the FCM handler can
  // fall back again to the expo-notifications heads-up — a killed-app call must
  // NEVER end up showing nothing because one backend silently failed.
  const notifee = getNotifee();
  if (!notifee) return false;
  try {
    const channelId = await ensureCallChannel();
    const { AndroidImportance, AndroidVisibility, AndroidCategory } = _consts;
    const isVideo = call.callType === 'video';
    // WhatsApp-style heads-up: round caller avatar + brand-green accent. The
    // true CallStyle layout (split green Answer / red Decline) is only available
    // via the native ExpoCallUi backend above; notifee can't render CallStyle, so
    // this is the closest visual the library allows. Coloured emoji prefixes give
    // the plain action buttons a green/red affordance across OEM skins.
    await notifee.displayNotification({
      id: notifId(call.callId),
      title: call.callerName || 'Incoming call',
      body: isVideo ? '📹 Incoming video call' : '📞 Incoming voice call',
      data: strData({ ...(data || {}), type: 'call' }),
      android: {
        channelId,
        smallIcon: 'notification_icon',
        color: '#03b0a2',
        // Round caller photo, like WhatsApp. Falls back to no avatar when the
        // sender has no image — notifee ignores an undefined largeIcon.
        ...(call.callerImage ? { largeIcon: call.callerImage, circularLargeIcon: true } : {}),
        category: AndroidCategory.CALL,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        ongoing: true,
        autoCancel: false,
        loopSound: true,
        timeoutAfter: 45000,
        fullScreenAction: { id: 'default', launchActivity: 'default' },
        pressAction: { id: 'default', launchActivity: 'default' },
        actions: [
          { title: '❌ Decline', pressAction: { id: 'decline' } },
          { title: '📞 Accept', pressAction: { id: 'accept', launchActivity: 'default' } },
        ],
      },
    });
    return true;
  } catch (err) {
    console.warn('[callNotif] notifee display failed:', err?.message);
    return false;
  }
};

// ===== ring REMINDER (the ring screen was dismissed, the call is still ringing) =====
//
// The CallStyle banner the native backend posts carries a FULL-SCREEN intent —
// that is what makes a call take over a locked screen. Re-posting THAT one after
// the user pressed Home/Back re-launched the call screen they had just left (the
// app "flickering" back), and in that fight the tray ended up with nothing at
// all: the call kept ringing invisibly and landed as a missed call.
//
// So the reminder is a plain notification: same Answer / Decline actions, same
// ring channel, ongoing so it can't be swiped away — but NO full-screen intent,
// so it waits in the shade instead of grabbing the screen. `_reminder` marks it
// for the event router, which otherwise leaves call actions to the native
// CallStyle backend.
export const displayRingReminderNotification = async (data = {}) => {
  // Native backend: post the card THROUGH the call foreground service. A plain
  // notification posted while the app is backgrounded is dropped by Android —
  // which is exactly when this card matters (the user pressed Home, or locked
  // the phone, while the call was still ringing).
  if (isCallUi() && data?.callId) {
    try {
      getCallUi().startRingService({
        callId: String(data.callId),
        callerId: data.callerId || null,
        callerName: data.callerDisplayName || data.callerName || 'Incoming call',
        callerImage: data.callerImage || null,
        callType: (data.callType || data.media) === 'video' ? 'video' : 'audio',
        fullScreen: false,
      });
      shownCallIds.add(String(data.callId));
      return true;
    } catch (err) {
      console.warn('[callNotif] ring card via service failed:', err?.message);
    }
  }
  const notifee = getNotifee();
  if (!notifee || !data?.callId) return false;
  try {
    const channelId = await ensureCallChannel();
    const { AndroidImportance, AndroidVisibility, AndroidCategory } = _consts;
    const isVideo = (data.callType || data.media) === 'video';
    const id = String(data.callId);
    shownCallIds.add(id);
    await notifee.displayNotification({
      id,
      title: data.callerDisplayName || data.callerName || 'Incoming call',
      body: isVideo ? '📹 Incoming video call' : '📞 Incoming voice call',
      data: strData({ ...data, type: 'call', _reminder: 'true' }),
      android: {
        channelId,
        smallIcon: 'notification_icon',
        color: '#03b0a2',
        ...(data.callerImage ? { largeIcon: data.callerImage, circularLargeIcon: true } : {}),
        category: AndroidCategory.CALL,
        importance: AndroidImportance.HIGH,
        visibility: AndroidVisibility.PUBLIC,
        ongoing: true,
        autoCancel: false,
        pressAction: { id: 'default', launchActivity: 'default' },
        actions: [
          { title: '❌ Decline', pressAction: { id: 'decline' } },
          { title: '📞 Accept', pressAction: { id: 'accept', launchActivity: 'default' } },
        ],
      },
    });
    return true;
  } catch (err) {
    console.warn('[callNotif] ring reminder failed:', err?.message);
    return false;
  }
};

export const cancelIncomingCallNotifee = async (callId) => {
  if (!callId) return; // never cancel-all — would clear chat notifications too
  shownCallIds.delete(String(callId));
  // The call is over: a LATER call must be able to ring again immediately.
  clearRingPostMemory(callId);
  if (isCallUi()) {
    try { getCallUi().cancelIncomingCall(String(callId)); } catch (_) { /* */ }
  }
  const notifee = getNotifee();
  if (notifee) {
    try { await notifee.cancelNotification(notifId(callId)); } catch (_) { /* best-effort */ }
  }
};

/**
 * Dismiss EVERY incoming-call notification we've shown. Use this on answer/end —
 * it doesn't depend on the live call state's id matching the id the notification
 * was posted with, so the heads-up never lingers over the active-call screen.
 * Scoped to call notifications only (tracked ids / native call channel), so chat
 * notifications are untouched.
 */
export const cancelAllIncomingCallNotifee = async () => {
  if (__DEV__) console.log('[DIAG][ring] cancelAll');
  if (isCallUi()) {
    try { getCallUi().cancelAllIncomingCalls?.(); } catch (_) { /* */ }
  }
  const ids = Array.from(shownCallIds);
  shownCallIds.clear();
  clearRingPostMemory();
  const notifee = getNotifee();
  for (const id of ids) {
    if (isCallUi()) {
      try { getCallUi().cancelIncomingCall(String(id)); } catch (_) { /* */ }
    }
    if (notifee) {
      try { await notifee.cancelNotification(notifId(id)); } catch (_) { /* best-effort */ }
    }
  }
};

// Take every incoming ring down WITHOUT the 120s native "cancelled" memory
// (cancelIncomingCall marks the id dead). For an AGED push that is only being
// VERIFIED with the server: if the server says the call is still ringing, its
// re-ring must be allowed to post the notification again — with the dead-mark
// from cancelAllIncomingCallNotifee it was silently blocked (wasIncomingCancelled
// / native render / startRingService all refuse), so a live call rang on the
// caller's side with nothing on the callee's.
export const silenceIncomingCallNotifee = async () => {
  if (isCallUi()) {
    try { getCallUi().cancelAllIncomingCalls?.(); } catch (_) { /* */ }
  }
  const ids = Array.from(shownCallIds);
  shownCallIds.clear();
  clearRingPostMemory();
  const notifee = getNotifee();
  if (!notifee) return;
  for (const id of ids) {
    try { await notifee.cancelNotification(notifId(id)); } catch (_) { /* best-effort */ }
  }
};

// ===== missed-call notification (WhatsApp-style "Missed voice/video call") =====
// A normal, DISMISSIBLE notification (not CallStyle / not full-screen) left in the
// tray when an incoming call is never answered — ring timeout, caller cancelled,
// or the device was offline/killed. Tapping it opens the caller's chat (routed by
// the existing `type !== 'call'` + chatId branch in routeNotifeeEvent / fcmService).
const ensureMissedCallChannel = async () => {
  const notifee = getNotifee();
  if (!notifee || Platform.OS !== 'android' || !_consts) return MISSED_CALL_CHANNEL_ID;
  const { AndroidImportance, AndroidVisibility } = _consts;
  await notifee.createChannel({
    id: MISSED_CALL_CHANNEL_ID,
    name: 'Missed Calls',
    description: 'Missed voice and video calls',
    importance: AndroidImportance.DEFAULT, // dismissible; NOT a ringing channel
    visibility: AndroidVisibility.PUBLIC,
    vibration: true,
  });
  return MISSED_CALL_CHANNEL_ID;
};

/**
 * Show ONE "Missed {voice|video} call from {name}" notification. Cross-platform:
 * notifee on Android (round caller avatar + dedicated channel), expo-notifications
 * on iOS / when notifee isn't in the build. De-duped per call id so the live-app
 * path and the backend `call-missed` push never produce two.
 *
 * `data`: { callId|signalId, callerId, callerName, callerImage, callType|media,
 * chatId, senderId, senderName, groupId, groupName, isGroup }.
 */
export const displayMissedCallNotification = async (data = {}) => {
  const callId = data.callId || data.signalId || null;
  if (callId) {
    const key = String(callId);
    if (missedShownIds.has(key)) return; // already posted for this call
    missedShownIds.add(key);
  }
  const isGroup = !!(data.isGroup || data.groupId);
  // Same rule as the ringing notification: saved name → number → push name.
  await loadContactNames().catch(() => {});
  const name = isGroup
    ? (data.groupName || data.callerName || 'Group call')
    : resolveCanonicalName({
        userId: data.callerId || data.senderId,
        phone: firstPhone(data.callerMobile, data.senderMobile),
        pushName: data.callerPushName || data.callerName || data.senderName || data.title,
        // Same inference as the ringing notification above — a missed call must
        // not name the caller differently than the ring that produced it.
        username: data.callerUserName
          || data.senderUserName
          || handleFromRedactedName(
            data.callerPushName || data.callerName || data.senderName || data.title,
          ),
        hideContact: String(data.callerHideContact ?? data.senderHideContact ?? '') === 'true',
        fallback: 'Someone',
      });
  const isVideo = (data.callType || data.media) === 'video';
  const title = name;
  const body = isVideo ? 'Missed video call' : 'Missed voice call';
  // Tap payload → open the caller's / group's chat. type:'call-missed' so it's
  // never mistaken for a live incoming-call push by the routers.
  const tapData = {
    ...data,
    type: 'call-missed',
    chatId: data.chatId || (isGroup ? data.groupId : null) || null,
    senderId: data.senderId || data.callerId || null,
    senderName: data.senderName || (isGroup ? null : name) || null,
  };

  // Android: notifee (richer — avatar + dedicated dismissible channel).
  if (Platform.OS === 'android' && getNotifee() && _consts) {
    try {
      const notifee = getNotifee();
      const channelId = await ensureMissedCallChannel();
      const { AndroidImportance, AndroidVisibility } = _consts;
      await notifee.displayNotification({
        id: missedNotifId(callId),
        title,
        body,
        data: strData(tapData),
        android: {
          channelId,
          smallIcon: 'notification_icon',
          color: '#03b0a2',
          ...(data.callerImage ? { largeIcon: data.callerImage, circularLargeIcon: true } : {}),
          importance: AndroidImportance.DEFAULT,
          visibility: AndroidVisibility.PUBLIC,
          autoCancel: true,
          showTimestamp: true,
          pressAction: { id: 'default', launchActivity: 'default' },
        },
      });
      return;
    } catch (err) {
      console.warn('[callNotif] missed-call notifee failed, trying expo:', err?.message);
    }
  }

  // iOS / fallback: expo-notifications.
  const Notifications = getExpoNotifications();
  if (!Notifications) return;
  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        data: tapData,
        sound: Platform.OS === 'ios' ? 'default' : true,
        ...(Platform.OS === 'android' && { channelId: MISSED_CALL_CHANNEL_ID }),
      },
      trigger: null,
    });
  } catch (err) {
    console.warn('[callNotif] missed-call expo display failed:', err?.message);
  }
};

// Forget a call id so a later genuine missed-call for the SAME id can notify again.
export const forgetMissedCall = (callId) => {
  if (callId) missedShownIds.delete(String(callId));
};

// ===== foreground events (app open) =====
// The CallStyle action listener is installed ONCE and never removed. It used to
// be tied to the caller's cleanup (App.js unmount), which is wrong for a call
// that outlives the UI: swiping the app out of Recents mid-call unmounts the
// React tree while the foreground service keeps the process and the call alive
// — and with the listener gone, Hang up on the ongoing-call notification
// reached nothing, leaving live media with no way to end it. Registration is
// idempotent, so repeated calls (re-login, a remounted App) reuse the one
// listener rather than stacking duplicates that would fire each action twice.
let callUiActionSub = null;
export const registerNotifeeForeground = () => {
  // CallStyle backend: listen to the native module's action events.
  if (isCallUi()) {
    if (callUiActionSub) return () => {};
    try {
      callUiActionSub = getCallUi().addListener('onCallAction', (e) => {
        if (e?.action) emitCallAction(e.action, e);
      });
      return () => {};
    } catch (err) {
      console.warn('[callNotif] CallUi listener failed:', err?.message);
      return () => {};
    }
  }
  // notifee backend.
  const notifee = getNotifee();
  if (!notifee) return () => {};
  try {
    return notifee.onForegroundEvent(({ type, detail }) => routeNotifeeEvent(type, detail));
  } catch (err) {
    console.warn('[callNotif] notifee foreground registration skipped:', err?.message);
    return () => {};
  }
};

// Headless (process started by the call push, no React tree): App.js never ran
// registerNotifeeForeground, so a native Decline was only persisted and nothing
// in this process ever sent it — the caller rang the full ~40 s (A063 13:22:24,
// 2026-12-15). Listen for call actions here too, and send any decline that was
// already persisted. Returns the call ids whose decline was sent.
export const watchCallActionsHeadless = async () => {
  if (!isCallUi()) return [];
  registerNotifeeForeground();
  try {
    const { flushPersistedDeclines } = require('../calls/services/callSignalService');
    return await flushPersistedDeclines();
  } catch (_) {
    return [];
  }
};

// True once the user declined this ring or the caller cancelled it (native memory).
export const wasIncomingCallEnded = (callId) => {
  if (!callId || !isCallUi()) return false;
  try {
    const ui = getCallUi();
    return typeof ui?.wasIncomingCancelled === 'function' && !!ui.wasIncomingCancelled(String(callId));
  } catch (_) {
    return false;
  }
};

// ===== background events (killed/backgrounded) =====
export const registerNotifeeBackground = () => {
  // notifee REQUIRES a background event handler to be registered at the top level
  // whenever the library is in the build — otherwise it logs "no background event
  // handler has been set" the first time ANY notifee notification (incl. the
  // grouped MessagingStyle message notifications) raises a background event. So we
  // register unconditionally when notifee is present, even when the native
  // CallStyle (ExpoCallUi) backend handles call actions itself via a
  // BroadcastReceiver: in that case the call branch below simply never matches and
  // the handler is a harmless no-op for calls while still satisfying notifee.
  const notifee = getNotifee();
  if (!notifee) return;
  try {
    notifee.onBackgroundEvent(async ({ type, detail }) => {
      // Message-notification taps must navigate regardless of the call backend,
      // so route them BEFORE the CallStyle early-return below.
      const data = detail?.notification?.data || {};
      if (data?.type !== 'call') {
        // Inline Reply / Mark as read on a message notification (killed or
        // backgrounded app). AWAITED so the headless task stays alive until the
        // send / read has been handed off.
        if (_consts && type === _consts.EventType.ACTION_PRESS
            && (data?.chatId || data?.groupId)) {
          try { await require('./messageNotificationActions').handleMessageNotificationAction(detail); } catch (_) { /* */ }
          return;
        }
        routeNotifeeEvent(type, detail);
        return;
      }
      // CallStyle handles its own Answer/Decline natively; only route call
      // actions here when notifee is the active call backend — or when the
      // notification is OUR ring reminder, which notifee posted itself.
      if (isCallUi() && data?._reminder !== 'true') return;
      const action = routeNotifeeEvent(type, detail);
      if (action === 'decline' || action === 'accept') {
        await cancelIncomingCallNotifee(detail?.notification?.data?.callId);
      }
    });
  } catch (err) {
    console.warn('[callNotif] notifee background registration skipped:', err?.message);
  }
};

// ===== cold-start replay =====
export const consumeInitialNotifeeCall = async () => {
  // CallStyle backend: the launching action (Answer tap / full-screen / body).
  if (isCallUi()) {
    try {
      let action = getCallUi().getInitialCallAction();
      if (!action?.action) {
        const parked = takeParkedAction();
        if (parked) action = { ...(parked.data || {}), action: parked.action };
      }
      if (__DEV__) console.log('[callNotif] cold-start launch action', action ? { action: action.action, callId: action.callId, hasCaller: !!action.callerId } : null);
      if (action?.action) {
        // Fire on the next tick (not +800ms). CallProvider only calls this once
        // its listeners are attached and auth is restored, so the long defer just
        // made the full-screen call UI appear 1-2s LATE (chat list flashed first
        // on a killed/locked launch). 0ms = as instant as a cold start allows.
        setTimeout(() => emitCallAction(action.action, action), 0);
      }
    } catch (err) {
      console.warn('[callNotif] CallUi initial action skipped:', err?.message);
    }
    return;
  }
  // notifee backend.
  const notifee = getNotifee();
  if (!notifee || !_consts) return;
  try {
    const initial = await notifee.getInitialNotification();
    if (!initial || initial?.notification?.data?.type !== 'call') return;
    const { EventType } = _consts;
    const actionId = initial?.pressAction?.id;
    const detail = { notification: initial.notification, pressAction: initial.pressAction };
    const type = actionId && actionId !== 'default' ? EventType.ACTION_PRESS : EventType.PRESS;
    setTimeout(() => routeNotifeeEvent(type, detail, { launched: true }), 0);
  } catch (err) {
    console.warn('[callNotif] consume initial notification skipped:', err?.message);
  }
};

// notifee event → CALL_PUSH_EVENTS (only used by the notifee fallback).
const routeNotifeeEvent = (eventType, detail, { launched } = {}) => {
  if (!_consts) return null;
  const { EventType } = _consts;
  const data = detail?.notification?.data || {};

  // Message notification tapped (body press) → open the chat thread. Covers
  // foreground, background, and cold-start (launched) for Android notifee
  // MessagingStyle notifications. Lazy require avoids an import cycle.
  if (data?.type !== 'call' && (data?.chatId || data?.groupId)
      && (eventType === EventType.PRESS || launched)) {
    try { require('../Redux/Services/navigationService').navigateToChat(data); } catch (_) { /* */ }
    return 'message-press';
  }

  if (data?.type !== 'call') return null;
  const actionId = detail?.pressAction?.id;
  // Ongoing-call fallback notification (kind:'ongoing'): body tap returns the
  // user to the live call screen; Hang up ends it. Never route these into the
  // incoming-ring handlers — they'd try to build a ringing state over a LIVE call.
  if (data?.kind === 'ongoing') {
    if (eventType === EventType.ACTION_PRESS && actionId === 'hangup') {
      emitCallAction('hangup', data);
      return 'hangup';
    }
    if (eventType === EventType.PRESS || launched) {
      emitCallAction('ongoing', data);
      return 'ongoing';
    }
    return null;
  }
  if (eventType === EventType.ACTION_PRESS && actionId === 'decline') {
    cancelIncomingCallNotifee(data.callId);
    emitCallAction('decline', data);
    return 'decline';
  }
  if (eventType === EventType.ACTION_PRESS && actionId === 'accept') {
    emitCallAction('accept', data);
    cancelIncomingCallNotifee(data.callId);
    return 'accept';
  }
  if (eventType === EventType.PRESS || launched) {
    emitCallAction('incoming', data);
    return 'press';
  }
  return null;
};

export { CALL_PUSH_EVENTS };
