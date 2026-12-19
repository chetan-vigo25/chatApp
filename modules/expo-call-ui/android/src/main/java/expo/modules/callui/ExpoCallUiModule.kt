package expo.modules.callui

import android.app.KeyguardManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// Bumped to _v2 (APP-13): a notification channel is IMMUTABLE once created, so
// adding the ringtone sound + DND bypass requires a new channel id — the old
// "calls_fullscreen" channel keeps whatever settings it was first created with.
// _v3 (2026-12-11): the channel is SILENT — CallForegroundService plays the
// looping ringtone itself (the channel sound played once and was cut off as soon
// as the full-screen ring screen showed). A channel's sound can't be removed in
// place, hence the new id; the old one is deleted in ensureChannel.
const val CHANNEL_ID = "calls_fullscreen_v3"
private const val OLD_CHANNEL_ID = "calls_fullscreen_v2"
const val EVENT_NAME = "onCallAction"
// Emitted whenever the keyguard locks/unlocks (screen off, screen on while
// locked, or user-present unlock). Drives the privacy overlay: MainActivity
// carries showWhenLocked (for incoming calls), so waking a locked device makes
// AppState report 'active' even though the keyguard is still up — JS can't tell
// the device is locked from AppState alone, so we tell it natively.
const val LOCK_EVENT = "onLockStateChange"

const val ACTION_ANSWER = "expo.modules.callui.ANSWER"
const val ACTION_DECLINE = "expo.modules.callui.DECLINE"
const val ACTION_HANGUP = "expo.modules.callui.HANGUP"

const val EXTRA_CALL_ACTION = "callAction"
const val EXTRA_CALL_ID = "callId"
const val EXTRA_CALLER_ID = "callerId"
const val EXTRA_CALLER_NAME = "callerName"
const val EXTRA_CALLER_IMAGE = "callerImage"
const val EXTRA_CALL_TYPE = "callType"
const val EXTRA_CALL_LAUNCH_TS = "callLaunchTs"
const val EXTRA_STARTED_AT = "startedAt"
// "ringing" (outgoing call dialed, not yet answered) or "ongoing" (connected).
const val EXTRA_STATE = "state"

// Process-wide bridge from the (static) BroadcastReceiver to the live JS module.
// When JS isn't running yet (cold start from a killed app), the action is queued
// and replayed via getInitialCallAction() once the module mounts.
object CallUiBus {
  @Volatile var module: ExpoCallUiModule? = null
  @Volatile var pending: Map<String, Any?>? = null

  // True only when a live module has JS listening right now.
  fun isObserving(): Boolean = module?.isObservingActions == true

  fun dispatch(payload: Map<String, Any?>) {
    val m = module
    // Emit only when JS is actually LISTENING. A module instance exists long
    // before the JS subscribes (App.js registers after an async FCM setup), and
    // an event sent into that gap is silently dropped — park it instead; the JS
    // side collects it on subscribe (OnStartObserving) or via
    // getInitialCallAction, whichever comes first.
    if (m != null && m.isObservingActions) m.emit(payload) else pending = payload
  }
}

class ExpoCallUiModule : Module() {
  // Runtime receiver for screen/keyguard transitions. SCREEN_ON/OFF and
  // USER_PRESENT cannot be declared in the manifest — they must be registered
  // at runtime, which is why this lives in the module rather than a static
  // <receiver>.
  private var lockReceiver: BroadcastReceiver? = null

  // True while a call is ringing/connecting/active. Gates the keyguard backstop
  // (OnActivityEntersForeground) so app content is bounced behind the lock screen
  // when no call justifies showing over it.
  @Volatile private var callActive: Boolean = false
  fun isCallActive(): Boolean = callActive

  private var lifecycleCallbacks: android.app.Application.ActivityLifecycleCallbacks? = null

  // True while JS has a listener on EVENT_NAME. Anything emitted while this is
  // false is lost, so call actions are parked in CallUiBus.pending instead.
  @Volatile var isObservingActions: Boolean = false
    private set

  override fun definition() = ModuleDefinition {
    Name("ExpoCallUi")
    Events(EVENT_NAME, LOCK_EVENT)

    Function("isAvailable") { true }

    // True on builds whose ring service plays the incoming ringtone itself
    // (CallForegroundService.startRinger). JS skips its own incoming ringtone on
    // those so the two never ring together — and keeps it on older native builds
    // that a newer JS bundle may still run on.
    Function("ringsNatively") { true }

    // True while the keyguard is up (device locked) — used to keep the privacy
    // overlay on even when showWhenLocked has made AppState report 'active'.
    Function("isDeviceLocked") {
      val ctx = appContext.reactContext ?: return@Function false
      val km = ctx.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      // A phone with no PIN/pattern reports NO keyguard even with the screen off,
      // so callers asking "is the user away from the app?" got `false` and, on an
      // incoming call, cancelled the ring notification the user was about to need.
      // Screen off counts as locked here — same rule the lock receiver already
      // uses (ACTION_SCREEN_OFF → locked).
      val pm = ctx.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
      val screenOff = pm?.isInteractive == false
      (km?.isKeyguardLocked == true) || screenOff
    }

    // Put the RING notification under the call foreground service, so Android
    // keeps it alive while the app is backgrounded (a plain notification is
    // dropped and the call then rings invisibly). `fullScreen: false` posts the
    // quiet card — same Answer / Decline, no full-screen takeover — which is what
    // the app wants once the user has left the ring screen.
    // Fire the system share chooser for a file. Lives here because this module is
    // the app's own native surface; it is NOT call-specific.
    //
    // expo-sharing can't be used on Android: `shareAsync` keeps a pendingPromise
    // that is only cleared by an activity RESULT, and the share chooser routinely
    // returns none (the user taps WhatsApp and comes back through Recents). After
    // ONE share every later attempt failed with "Another share request is being
    // processed now" and no sheet opened at all. This keeps no state.
    Function("shareFile") { fileUri: String, mimeType: String?, title: String? ->
      val ctx = appContext.reactContext ?: return@Function false
      val activity = appContext.currentActivity
      val path = fileUri.removePrefix("file://")
      val file = java.io.File(path)
      if (!file.exists() || file.length() == 0L) return@Function false
      val uri = try {
        androidx.core.content.FileProvider.getUriForFile(
          ctx, "${ctx.packageName}.FileSystemFileProvider", file
        )
      } catch (e: Exception) {
        android.util.Log.w("ShareFile", "provider uri failed: ${e.message}")
        return@Function false
      }
      val send = Intent(Intent.ACTION_SEND).apply {
        type = mimeType ?: "*/*"
        putExtra(Intent.EXTRA_STREAM, uri)
        // ClipData is what makes the Android share sheet show the picture
        // PREVIEW (and it carries the read grant to every target in the list).
        // Without it the sheet lists apps with no thumbnail at all.
        clipData = android.content.ClipData.newUri(ctx.contentResolver, title ?: "Share", uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(send, title ?: "Share").apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (activity == null) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      try {
        (activity ?: ctx).startActivity(chooser)
        true
      } catch (e: Exception) {
        android.util.Log.w("ShareFile", "chooser failed: ${e.message}")
        false
      }
    }

    // True when this call was already cancelled (caller hung up / ring timed
    // out) — a late push for it must not ring again.
    Function("wasIncomingCancelled") { callId: String -> wasCancelled(callId) }

    Function("startRingService") { options: Map<String, Any?> ->
      val ctx = appContext.reactContext
      val callId = options["callId"] as? String
      if (ctx != null && !callId.isNullOrBlank() && !wasCancelled(callId)) {
        CallForegroundService.startForIncoming(
          ctx,
          callId,
          options["callerId"] as? String,
          (options["callerName"] as? String)?.takeIf { it.isNotBlank() } ?: "Incoming call",
          options["callerImage"] as? String,
          options["callType"] as? String ?: "audio",
          options["fullScreen"] as? Boolean ?: false
        )
      }
    }

    // Turn the activity's show-over-the-keyguard ability on/off at runtime. The
    // manifest sets it true (so a COLD-START incoming call can show over the lock
    // screen), but for a running app we keep it OFF whenever there is no call so
    // that locking the phone drops the app BEHIND the keyguard — the user sees the
    // normal system lock screen, never the app (or any overlay) over it. Turned
    // back on only while a call is in progress (LK6). API 27+ uses the proper
    // setShowWhenLocked/setTurnScreenOn; older devices fall back to window flags.
    Function("setShowWhenLocked") { show: Boolean ->
      // A ring is live natively but JS doesn't know yet: a cold-started app
      // mounts as IDLE and sends `false` before it has processed the call —
      // that hid the ring screen behind the lock screen for ~2s (A063
      // 2026-12-11 19:33:49.6 → 51.2). Call end still disarms: the cancel stops
      // the ring and setCallActive(false) runs disarmMain().
      if (!show && (isRingLive() || wasRecentCallLaunch())) return@Function
      val activity = appContext.currentActivity ?: return@Function
      activity.runOnUiThread {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
          activity.setShowWhenLocked(show)
          activity.setTurnScreenOn(show)
        } else {
          @Suppress("DEPRECATION")
          val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
            WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
          if (show) activity.window.addFlags(flags) else activity.window.clearFlags(flags)
        }
      }
    }

    Function("displayIncomingCall") { options: Map<String, Any?> ->
      appContext.reactContext?.let { display(it, options) }
    }

    Function("cancelIncomingCall") { callId: String ->
      markCancelled(callId)
      appContext.reactContext?.let {
        CallForegroundService.stop(it)
        NotificationManagerCompat.from(it).cancel(callId.hashCode())
      }
      postedIncomingIds.remove(callId.hashCode())
    }

    // Dismiss EVERY incoming-call notification we've posted (JS calls this on
    // answer/end). Because the live call state's id can drift from the id the
    // notification was posted with, cancelling one-by-one can miss — so we track
    // every posted incoming notification id and clear them all here (APP-3).
    Function("cancelAllIncomingCalls") {
      appContext.reactContext?.let { cancelAllIncoming(it) }
    }

    // Send the app behind the keyguard: drop show-when-locked + move the task to
    // back so the system lock screen reasserts. Used when a call that arrived /
    // ran on a LOCKED device ends or is minimized — the user must land on the lock
    // screen, never inside the app (APP-3).
    Function("returnToLockScreen") {
      appContext.currentActivity?.let { activity ->
        activity.runOnUiThread {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            activity.setShowWhenLocked(false)
            activity.setTurnScreenOn(false)
          } else {
            @Suppress("DEPRECATION")
            activity.window.clearFlags(
              WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            )
          }
          try { activity.moveTaskToBack(true) } catch (_: Exception) {}
        }
      }
      Unit
    }

    // Track whether a call is ringing/connecting/active. While true the app may
    // legitimately show over the lock screen (the call UI); while false (idle) the
    // keyguard backstop below bounces any over-keyguard foreground behind the lock
    // screen so app content never leaks over it (APP-3).
    Function("setCallActive") { active: Boolean ->
      // The call that justified the last launch is over: stop excusing
      // over-keyguard resumes for it (only on a real active→idle transition, so
      // a launch consumed before JS ever reported the call is still covered).
      if (callActive && !active) {
        clearCallLaunch()
        // The call that armed show-over-lock is over (see armForRing).
        disarmMain()
      }
      callActive = active
    }

    // Non-consuming peek of the launch intent: was the app cold-started by a call
    // full-screen intent? Returns the call payload WITHOUT clearing the marker or
    // dismissing the notification (unlike getInitialCallAction), so the JS
    // ColdStartCallCover can paint the incoming-call screen from the first frame
    // while getInitialCallAction still drives the real accept/incoming action once
    // CallProvider mounts (APP-3 / APP-14).
    Function("peekInitialCallLaunch") {
      peekCallIntent(appContext.currentActivity?.intent)
    }

    // The instant cold-start cover is a JS overlay (ColdStartCallCover); there is
    // no native cover view to remove, so this is a safe no-op kept for API
    // symmetry with the JS bridge (APP-3).
    Function("hideCallLaunchCover") {
      // no-op — the cover lives in React Native (ColdStartCallCover).
    }

    // ---- background-delivery reliability (OEM battery / autostart) ----
    // On many OEM skins (MIUI, FuntouchOS, ColorOS, …) a killed/rebooted app is
    // blocked from starting in the background, so the high-priority incoming-call
    // FCM push is dropped and the phone never rings until the app is opened once
    // ("device restart ke baad call/notification nahi aata"). The two user-grantable
    // escapes are (1) exempt the app from battery optimization and (2) enable OEM
    // "Autostart". These helpers let JS surface a one-time onboarding that takes the
    // user straight to those toggles.

    // True when the app is already exempt from Doze battery optimization (or on
    // pre-M where the concept doesn't exist). When false, background FCM delivery
    // can be throttled/killed and the onboarding should be offered.
    Function("isIgnoringBatteryOptimizations") {
      val ctx = appContext.reactContext ?: return@Function true
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return@Function true
      val pm = ctx.getSystemService(Context.POWER_SERVICE) as? PowerManager
      pm?.isIgnoringBatteryOptimizations(ctx.packageName) ?: true
    }

    // Open the system dialog asking the user to exempt THIS app from battery
    // optimization. Needs the REQUEST_IGNORE_BATTERY_OPTIMIZATIONS permission
    // (declared in this module's manifest). Returns true if a screen was launched.
    Function("requestDisableBatteryOptimization") {
      val ctx = appContext.reactContext ?: return@Function false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return@Function false
      try {
        launchExternal(ctx, Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
          data = Uri.parse("package:" + ctx.packageName)
        })
        true
      } catch (_: Exception) {
        // Some OEMs / Play builds reject the direct request — fall back to the
        // battery-optimization LIST so the user can still find the toggle.
        try {
          launchExternal(ctx, Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
          true
        } catch (_: Exception) { false }
      }
    }

    // Open the OEM "Autostart" / "Background start" manager when we can identify
    // one, else the app's system settings details page (where autostart usually
    // lives on stock-ish ROMs). Returns true if a manufacturer-specific autostart
    // screen was opened (so JS can tailor its instructions), false if it fell back.
    Function("openAutoStartSettings") {
      val ctx = appContext.reactContext ?: return@Function false
      val opened = tryOpenAutoStart(ctx)
      if (!opened) openAppDetails(ctx)
      opened
    }

    Function("getManufacturer") { Build.MANUFACTURER ?: "" }

    // ---- Phase 2 call-push hardening (P-C-04/06/08/10/16) ----

    // P-C-04: JS writes the signed-in user id here on login/bootstrap, "none" on
    // logout (null/blank clears it = unknown). The native FCM service reads it
    // BEFORE rendering a ring. Plain SharedPreferences: it is a user id, not a token.
    Function("setSessionMarker") { value: String? ->
      appContext.reactContext?.let { setSessionMarker(it, value) }
    }

    // P-C-16: server minus device clock (ms), learned by JS from a live socket
    // ring. Lets the native staleness check judge a push by SERVER time.
    Function("setServerClockOffset") { offsetMs: Double ->
      appContext.reactContext?.let { setServerClockOffset(it, offsetMs.toLong()) }
    }

    // P-C-06: Decline taps the receiver persisted while JS was not observing.
    Function("getPendingDeclines") {
      val ctx = appContext.reactContext ?: return@Function emptyList<Map<String, Any?>>()
      readPendingDeclines(ctx)
    }
    Function("clearPendingDeclines") {
      appContext.reactContext?.let { clearPendingDeclines(it) }
    }

    // P-C-10: nothing can ring while app notifications are off / the calls channel
    // is switched off. Both default to true when unknown.
    Function("areNotificationsEnabled") {
      val ctx = appContext.reactContext ?: return@Function true
      try { NotificationManagerCompat.from(ctx).areNotificationsEnabled() } catch (_: Exception) { true }
    }
    Function("isCallChannelEnabled") {
      val ctx = appContext.reactContext ?: return@Function true
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return@Function true
      try {
        ensureChannel(ctx)
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.getNotificationChannel(CHANNEL_ID)?.importance != NotificationManager.IMPORTANCE_NONE
      } catch (_: Exception) { true }
    }

    // P-C-08: Android 14+ can deny the full-screen intent (Play-declaration
    // dependent). False => a locked phone shows only a heads-up, not the call
    // screen. < 14 always true. The settings screen is the app's own
    // "Display over lock screen / full-screen notifications" page (existing
    // USE_FULL_SCREEN_INTENT permission, no new permission).
    Function("canUseFullScreenIntent") {
      val ctx = appContext.reactContext ?: return@Function true
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return@Function true
      try {
        (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).canUseFullScreenIntent()
      } catch (_: Exception) { true }
    }
    Function("openFullScreenIntentSettings") {
      val ctx = appContext.reactContext ?: return@Function false
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return@Function false
      try {
        launchExternal(ctx, Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT).apply {
          data = Uri.parse("package:" + ctx.packageName)
        })
        true
      } catch (_: Exception) {
        openAppDetails(ctx)
        false
      }
    }

    // ---- active-call ongoing foreground service (CallStyle.forOngoingCall) ----
    Function("startOngoingCall") { options: Map<String, Any?> ->
      val ctx = appContext.reactContext ?: return@Function
      val callId = (options["callId"] as? String)?.takeIf { it.isNotBlank() } ?: return@Function
      val name = options["callerName"] as? String
      val image = options["callerImage"] as? String
      val type = options["callType"] as? String ?: "audio"
      val startedAtMs = (options["startedAt"] as? Number)?.toLong() ?: 0L
      val state = options["state"] as? String ?: "ongoing"
      CallForegroundService.start(ctx, callId, name, image, type, startedAtMs, state)
    }

    Function("stopOngoingCall") {
      // The service is holding an INCOMING ring, not an ongoing call: leave it.
      // A cold-started app mounts IDLE and its "no ongoing call" cleanup stopped
      // the ring service (ring silent + notification gone for ~2s, A063
      // 19:33:49.588). Rings end through cancelIncoming / cancelAllIncoming.
      if (!(CallForegroundService.ringingCallId != null && isRingLive())) {
        appContext.reactContext?.let { CallForegroundService.stop(it) }
      }
      Unit
    }

    Function("getInitialCallAction") {
      // 1) An action queued by the Decline receiver (best-effort, rarely used).
      CallUiBus.pending?.let { CallUiBus.pending = null; return@Function it }
      // 2) Cold start: the launch intent extras (Answer / full-screen / body tap —
      //    all are getActivity intents, so the activity launch is system-trusted
      //    and reliable, unlike a BroadcastReceiver startActivity which Android 10+
      //    blocks as a background activity start).
      readCallIntent(appContext.currentActivity?.intent)
    }

    // Alive app (e.g. backgrounded) re-launched by an Answer / body / full-screen
    // tap → the new intent is delivered here; route it straight into JS.
    OnNewIntent { intent ->
      // Re-arm show-over-lock BEFORE readCallIntent strips the marker (see
      // showOverLockForCall). onNewIntent precedes onResume, so the window is
      // eligible over the keyguard by the time WM decides its visibility.
      if (intent.getStringExtra(EXTRA_CALL_ACTION) != null) {
        appContext.currentActivity?.let { showOverLockForCall(it) }
      }
      // readCallIntent CONSUMES the action (strips it from the intent), so if JS
      // is not listening yet — the app is still booting after the full-screen
      // intent opened it, and the user taps Answer — emitting here drops the
      // Answer for good and getInitialCallAction later finds nothing: the call
      // rang out although the user answered it (reproduced on device). Park it.
      readCallIntent(intent)?.let { CallUiBus.dispatch(it) }
    }

    // JS subscribed to call actions → deliver anything parked while it wasn't.
    OnStartObserving(EVENT_NAME) {
      isObservingActions = true
      CallUiBus.pending?.let { CallUiBus.pending = null; emit(it) }
    }
    OnStopObserving(EVENT_NAME) {
      isObservingActions = false
    }

    // Keyguard backstop (APP-3): if the activity comes to the foreground OVER the
    // lock screen while NO call is active, bounce it back behind the keyguard so
    // app content can't leak over the lock screen (MainActivity carries
    // showWhenLocked so it can resume over the keyguard for calls). During a call
    // (callActive) the over-keyguard foreground is legitimate — leave it.
    OnActivityEntersForeground {
      appContext.currentActivity?.let { a ->
        if (callActive || isFreshCallLaunch(a.intent) || isRingLive() || wasRecentCallLaunch()) {
          showOverLockForCall(a)
        } else {
          // Visible with no call: DISARM, so locking the phone drops the app
          // behind the keyguard (LK6). It was armed when it last stopped.
          setOverLock(a, false)
        }
      }
      if (callActive) return@OnActivityEntersForeground
      // A call is RINGING right now (natively known) or a call launch was just
      // consumed: the over-keyguard foreground is the ring screen itself. Both
      // checks are native on purpose — JS's setCallActive(true) arrives tens of
      // ms after the full-screen intent resumes us (an alive app gets the FSI via
      // onNewIntent, which strips the marker BEFORE onResume), and that gap is
      // where a locked phone's ring screen was bounced behind the lock screen:
      // "banner nahi aata, call bajti rehti hai" (A063, 2026-12-11).
      if (isRingLive() || wasRecentCallLaunch()) return@OnActivityEntersForeground
      val activity = appContext.currentActivity ?: return@OnActivityEntersForeground
      // COLD-START full-screen call launch: on a killed app + locked phone, the
      // full-screen intent brings this activity over the keyguard BEFORE the JS
      // runtime has booted — callActive is still false at that moment, and the
      // unconditional bounce below shoved the very call UI we just launched
      // back behind the lock screen. That was the "first call shows no full
      // screen, second/third call works" bug (by the 2nd call JS was alive and
      // had already set callActive). A FRESH call-launch intent is a legitimate
      // over-keyguard foreground — let it through; the marker is stripped when
      // JS consumes it (readCallIntent) and the timestamp bounds staleness, so
      // a later recents resume with leftover extras is still bounced.
      if (isFreshCallLaunch(activity.intent)) return@OnActivityEntersForeground
      val km = activity.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        ?: return@OnActivityEntersForeground
      if (!km.isKeyguardLocked) return@OnActivityEntersForeground
      // UNLOCK RACE: right after the user unlocks, the keyguard's exit animation
      // (~150–200ms) resumes this showWhenLocked activity while isKeyguardLocked
      // still reads true — bouncing then sent the app to the background the
      // moment the user unlocked ("app closes on unlock"). isDeviceLocked turns
      // false as soon as the credential is accepted, so only a genuinely locked
      // device is bounced at once; a keyguard that is merely on its way out (or
      // a non-secure swipe keyguard) is re-checked once it has had time to go.
      if (km.isDeviceLocked) {
        try { activity.moveTaskToBack(true) } catch (_: Exception) {}
        return@OnActivityEntersForeground
      }
      activity.window?.decorView?.postDelayed({
        if (!callActive && !isRingLive() && !wasRecentCallLaunch() && km.isKeyguardLocked) {
          try { activity.moveTaskToBack(true) } catch (_: Exception) {}
        }
      }, 700)
    }

    OnCreate {
      CallUiBus.module = this@ExpoCallUiModule
      registerLockReceiver()
      registerStopArm()
    }
    OnDestroy {
      if (CallUiBus.module === this@ExpoCallUiModule) CallUiBus.module = null
      unregisterLockReceiver()
      unregisterStopArm()
    }
  }

  fun emit(payload: Map<String, Any?>) = sendEvent(EVENT_NAME, payload)

  // Make the activity eligible to show over the keyguard + wake the screen for a
  // call, natively. JS turns showWhenLocked OFF whenever it is idle, and that
  // runtime value lives in system_server's ActivityRecord — it SURVIVES the
  // process being killed. A killed app's call launch therefore restarted the
  // activity with show-when-locked still false (the manifest flag is ignored for
  // a restored record): WM paused it at once ("sleep"), so a locked phone showed
  // no call screen, only the shade card (A063, 2026-12-11, 18:46:28). JS would
  // turn it back on only after booting (30s in debug) — far too late.
  private fun showOverLockForCall(activity: android.app.Activity) = setOverLock(activity, true)

  // turnScreenOn defaults to `on`. The stop-arm passes false: an activity armed
  // with turnScreenOn is RESUMED over the keyguard on the next wake (measured
  // A063 19:08:34 — resumed, bounced by the backstop 60ms later). Show-when-
  // locked alone keeps it behind the keyguard until a launch brings it up, and
  // the call's full-screen intent wakes the screen by itself.
  private fun setOverLock(activity: android.app.Activity, on: Boolean, turnScreenOn: Boolean = on) {
    activity.runOnUiThread {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
        activity.setShowWhenLocked(on)
        activity.setTurnScreenOn(turnScreenOn)
      } else {
        @Suppress("DEPRECATION")
        val swl = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
        @Suppress("DEPRECATION")
        val tso = WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        if (on) activity.window.addFlags(swl) else activity.window.clearFlags(swl)
        if (turnScreenOn) activity.window.addFlags(tso) else activity.window.clearFlags(tso)
      }
    }
  }

  // Track the live MainActivity instance (companion mainActivityRef) so the
  // NATIVE ring path can arm it before posting the full-screen intent — see
  // armForRing. No arming happens here: an armed activity left on top behind
  // the keyguard is RESUMED over it on the next wake (measured A063 19:25:23).
  private fun registerStopArm() {
    val app = appContext.reactContext?.applicationContext as? android.app.Application ?: return
    if (lifecycleCallbacks != null) return
    val cb = object : android.app.Application.ActivityLifecycleCallbacks {
      private fun isMain(a: android.app.Activity) = a.javaClass.simpleName == "MainActivity"
      private fun track(a: android.app.Activity) { if (isMain(a)) mainActivityRef = java.lang.ref.WeakReference(a) }
      override fun onActivityCreated(a: android.app.Activity, b: android.os.Bundle?) = track(a)
      override fun onActivityStarted(a: android.app.Activity) = track(a)
      override fun onActivityResumed(a: android.app.Activity) = track(a)
      override fun onActivityStopped(a: android.app.Activity) = track(a)
      override fun onActivityPaused(a: android.app.Activity) {}
      override fun onActivitySaveInstanceState(a: android.app.Activity, b: android.os.Bundle) {}
      override fun onActivityDestroyed(a: android.app.Activity) {
        if (mainActivityRef?.get() === a) mainActivityRef = null
      }
    }
    app.registerActivityLifecycleCallbacks(cb)
    lifecycleCallbacks = cb
    appContext.currentActivity?.let { if (it.javaClass.simpleName == "MainActivity") mainActivityRef = java.lang.ref.WeakReference(it) }
  }

  private fun unregisterStopArm() {
    val app = appContext.reactContext?.applicationContext as? android.app.Application
    lifecycleCallbacks?.let { cb -> try { app?.unregisterActivityLifecycleCallbacks(cb) } catch (_: Exception) {} }
    lifecycleCallbacks = null
  }

  private fun emitLock(locked: Boolean) = sendEvent(LOCK_EVENT, mapOf("locked" to locked))

  private fun registerLockReceiver() {
    val ctx = appContext.reactContext ?: return
    if (lockReceiver != null) return
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(c: Context?, intent: Intent?) {
        val km = c?.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        val locked = when (intent?.action) {
          // Screen turned off → about to be locked: protect immediately.
          Intent.ACTION_SCREEN_OFF -> true
          // Successful unlock → safe to reveal.
          Intent.ACTION_USER_PRESENT -> false
          // Woken while still locked (the showWhenLocked-over-keyguard case):
          // keep protecting until USER_PRESENT.
          Intent.ACTION_SCREEN_ON -> km?.isKeyguardLocked ?: false
          else -> km?.isKeyguardLocked ?: false
        }
        emitLock(locked)
      }
    }
    val filter = IntentFilter().apply {
      addAction(Intent.ACTION_SCREEN_OFF)
      addAction(Intent.ACTION_SCREEN_ON)
      addAction(Intent.ACTION_USER_PRESENT)
    }
    ctx.registerReceiver(receiver, filter)
    lockReceiver = receiver
  }

  private fun unregisterLockReceiver() {
    val ctx = appContext.reactContext
    val r = lockReceiver ?: return
    if (ctx != null) {
      try { ctx.unregisterReceiver(r) } catch (_: Exception) { /* already gone */ }
    }
    lockReceiver = null
  }

  // Launch an external settings/system intent from a (possibly non-activity)
  // context — prefers the current activity, else adds NEW_TASK so it still starts.
  private fun launchExternal(ctx: Context, intent: Intent) {
    val activity = appContext.currentActivity
    if (activity != null) {
      activity.startActivity(intent)
    } else {
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      ctx.startActivity(intent)
    }
  }

  // Best-effort: try the known OEM autostart components for this device and launch
  // the FIRST that actually resolves (guarded by resolveActivity + try/catch so an
  // unexported/absent component on another brand just falls through). Returns true
  // when one opened.
  private fun tryOpenAutoStart(ctx: Context): Boolean {
    val components = listOf(
      // Xiaomi / MIUI / Redmi / POCO
      "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
      // Vivo / FuntouchOS / iQOO
      "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
      "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity",
      "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
      // Oppo / ColorOS / realme
      "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.StartupAppListActivity",
      "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
      "com.oppo.safe" to "com.oppo.safe.permission.startup.StartupAppListActivity",
      "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.FakeActivity",
      // OnePlus / OxygenOS (dontkillmyapp.com)
      "com.oneplus.security" to "com.oneplus.security.chainlaunch.view.ChainLaunchAppListActivity",
      "com.oplus.battery" to "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity",
      // Huawei / Honor
      "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
      "com.huawei.systemmanager" to "com.huawei.systemmanager.optimize.process.ProtectActivity",
      // Letv
      "com.letv.android.letvsafe" to "com.letv.android.letvsafe.AutobootManageActivity",
      // Asus
      "com.asus.mobilemanager" to "com.asus.mobilemanager.MainActivity"
    )
    for ((pkg, cls) in components) {
      try {
        val intent = Intent().apply {
          component = ComponentName(pkg, cls)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        // Attempt the launch directly rather than gating on resolveActivity():
        // Android 11+ package-visibility filtering hides these OEM security-center
        // components, so resolveActivity() returns null even when the screen is
        // launchable. The package names are brand-specific (com.miui.* only on
        // Xiaomi, com.vivo.* only on vivo, …) so there is no cross-brand false
        // match; a missing/unexported component just throws and we try the next.
        launchExternal(ctx, intent)
        return true
      } catch (_: Exception) { /* not this OEM / not launchable — try the next */ }
    }
    return false
  }

  // Fallback: the app's own system settings page (App info), where "Autostart" /
  // "Battery" / "Allow background activity" toggles live on most ROMs.
  private fun openAppDetails(ctx: Context) {
    try {
      launchExternal(ctx, Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
        data = Uri.parse("package:" + ctx.packageName)
      })
    } catch (_: Exception) {}
  }

  // Extract a call action from a launch/new intent (Answer → "accept",
  // full-screen / body → "incoming"), consume the marker so it can't replay, and
  // dismiss the notification now that its action is being handled.
  private fun readCallIntent(intent: Intent?): Map<String, Any?>? {
    if (intent == null) return null
    val action = intent.getStringExtra(EXTRA_CALL_ACTION) ?: return null
    val callId = intent.getStringExtra(EXTRA_CALL_ID) ?: return null
    intent.removeExtra(EXTRA_CALL_ACTION)
    // A Recents re-launch / long-dead ring must not replay as a call action.
    if (isStaleCallIntent(intent)) return null
    // Stripping the marker hides this launch from isFreshCallLaunch, so remember
    // it here for the keyguard backstop (wasRecentCallLaunch).
    noteCallLaunch(callId)
    appContext.reactContext?.let { NotificationManagerCompat.from(it).cancel(callId.hashCode()) }
    return mapOf(
      "action" to action,
      "callId" to callId,
      "callerId" to intent.getStringExtra(EXTRA_CALLER_ID),
      "callerName" to intent.getStringExtra(EXTRA_CALLER_NAME),
      "callerImage" to intent.getStringExtra(EXTRA_CALLER_IMAGE),
      "callType" to intent.getStringExtra(EXTRA_CALL_TYPE)
    )
  }

  // True when the activity's current intent is a RECENT call launch (Answer /
  // full-screen / body tap, ≤90s old — comfortably past the 40s ring window).
  // Pre-timestamp launches (older builds' pending intents) count as fresh only
  // while the un-consumed action marker is still present.
  // A call launch intent that no longer means "a ring is happening now":
  // re-delivered from Recents (process restart restores the original intent)
  // or stamped longer ago than the 90 s ring backstop.
  private fun isStaleCallIntent(intent: Intent): Boolean {
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return true
    val ts = intent.getLongExtra(EXTRA_CALL_LAUNCH_TS, 0L)
    return ts != 0L && System.currentTimeMillis() - ts > 90_000L
  }

  private fun isFreshCallLaunch(intent: Intent?): Boolean {
    if (intent?.getStringExtra(EXTRA_CALL_ACTION) == null) return false
    val ts = intent.getLongExtra(EXTRA_CALL_LAUNCH_TS, 0L)
    return ts == 0L || System.currentTimeMillis() - ts < 90_000L
  }

  // NON-consuming read of a launch intent's call action — same fields as
  // readCallIntent but it does NOT strip the marker or dismiss the notification,
  // so the cold-start cover can peek repeatedly until the real call state mounts
  // (APP-3). Returns null when the launch wasn't a call.
  private fun peekCallIntent(intent: Intent?): Map<String, Any?>? {
    if (intent == null) return null
    val action = intent.getStringExtra(EXTRA_CALL_ACTION) ?: return null
    val callId = intent.getStringExtra(EXTRA_CALL_ID) ?: return null
    // Only a LIVE ring paints the "Incoming call" cover. A stale intent — the
    // task re-launched from Recents (Android re-delivers the ORIGINAL launch
    // intent, extras and all, after the process died), a ring older than the
    // ring window, a call already cancelled/declined, or an ongoing-call tap —
    // painted a button-less "Incoming voice call" screen for a call that no
    // longer existed (user report 2026-12-19).
    if (action != "incoming" && action != "accept") return null
    if (isStaleCallIntent(intent)) return null
    if (wasCancelled(callId)) return null
    return mapOf(
      "action" to action,
      "callId" to callId,
      "callerId" to intent.getStringExtra(EXTRA_CALLER_ID),
      "callerName" to intent.getStringExtra(EXTRA_CALLER_NAME),
      "callerImage" to intent.getStringExtra(EXTRA_CALLER_IMAGE),
      "callType" to intent.getStringExtra(EXTRA_CALL_TYPE)
    )
  }

  // Instance entry (JS `displayIncomingCall`) — delegates to the static renderer
  // so the SAME CallStyle notification can be posted from a native FCM service
  // (CallMessagingService) WITHOUT the React Native JS runtime being up. Both
  // paths key the notification on callId.hashCode(), so a later JS re-render just
  // refreshes the same notification — never a duplicate.
  private fun display(ctx: Context, options: Map<String, Any?>) {
    render(
      ctx,
      options["callId"] as? String ?: return,
      options["callerId"] as? String,
      (options["callerName"] as? String)?.takeIf { it.isNotBlank() } ?: "Incoming call",
      options["callerImage"] as? String,
      options["callType"] as? String ?: "audio"
    )
  }

  companion object {
    // ---- native-readable state (SharedPreferences "expo_call_ui_state") ----
    // Phase 2 call-push hardening. Everything here is a plain id / number / timestamp,
    // never a token. Mirrors src/calls/callPushGuards.js (keep the rules in step).
    private const val PREFS = "expo_call_ui_state"
    private const val PREF_SESSION = "sessionMarker"
    private const val PREF_OFFSET = "serverOffsetMs"
    private const val PREF_DECLINES = "pendingDeclines"
    const val SESSION_SIGNED_OUT = "none"
    private const val STALE_CALL_PUSH_MS = 60_000L
    // Without a learned server offset the device clock may be minutes off, so only
    // drop a push that is stale by more than this (see callPushGuards.classifyCallPush).
    private const val UNKNOWN_OFFSET_HARD_STALE_MS = 10 * 60_000L
    private const val PENDING_DECLINE_MAX = 10
    private val prefsLock = Any()

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    // ---- keyguard-backstop allowances (native, so no JS round-trip race) ----
    // Longer than the 40s ring window + push latency; bounds a ring whose cancel
    // never reached us (JS dead, no call_cancel push).
    private const val RING_LIVE_MAX_MS = 75_000L
    private const val CALL_LAUNCH_GRACE_MS = 90_000L
    @Volatile private var lastLaunchCallId: String? = null
    @Volatile private var lastLaunchAt: Long = 0L

    // The call foreground service is holding an incoming RING for a call that
    // was not cancelled. Cleared by every cancel/answer path (stop()/start()).
    fun isRingLive(): Boolean {
      val id = CallForegroundService.ringingCallId ?: return false
      if (wasCancelled(id)) return false
      val since = CallForegroundService.ringingSince
      return since > 0L && System.currentTimeMillis() - since < RING_LIVE_MAX_MS
    }

    fun noteCallLaunch(callId: String) {
      lastLaunchCallId = callId
      lastLaunchAt = System.currentTimeMillis()
    }

    // The live MainActivity, if this process has one (null after a kill: the FCM
    // service then runs in a fresh process with no activity instance).
    @Volatile var mainActivityRef: java.lang.ref.WeakReference<android.app.Activity>? = null
    private val mainHandler by lazy { android.os.Handler(android.os.Looper.getMainLooper()) }

    private fun applyOverLock(a: android.app.Activity, on: Boolean) {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
        a.setShowWhenLocked(on)
        a.setTurnScreenOn(on)
      } else {
        @Suppress("DEPRECATION")
        val flags = WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
          WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        if (on) a.window.addFlags(flags) else a.window.clearFlags(flags)
      }
    }

    // Run on the main thread and WAIT (bounded) — the full-screen intent must
    // not be posted before WM knows the activity may show over the keyguard.
    private fun onMainSync(block: () -> Unit) {
      if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) { block(); return }
      val latch = java.util.concurrent.CountDownLatch(1)
      mainHandler.post { try { block() } finally { latch.countDown() } }
      try { latch.await(400, java.util.concurrent.TimeUnit.MILLISECONDS) } catch (_: InterruptedException) {}
    }

    // Arm the live MainActivity to show over the keyguard + turn the screen on,
    // BEFORE the ring's full-screen intent is posted. JS keeps show-when-locked
    // OFF while idle (so locking drops the app behind the keyguard), and WM
    // judges the launched activity by that value — JS turning it on only after
    // it has processed the call was a race the native FCM path could lose.
    // Returns false when there is no live instance (killed app): the caller then
    // launches a FRESH activity record, which takes the manifest's
    // showWhenLocked=true instead of the stale runtime false that system_server
    // kept for the old record (A063 2026-12-11 18:56:18: restored record paused
    // "sleep" → no call screen on a locked phone).
    fun armForRing(): Boolean {
      val a = mainActivityRef?.get() ?: return false
      if (a.isFinishing || a.isDestroyed) return false
      onMainSync { applyOverLock(a, true) }
      return true
    }

    fun disarmMain() {
      val a = mainActivityRef?.get() ?: return
      if (a.isFinishing || a.isDestroyed) return
      mainHandler.post { try { applyOverLock(a, false) } catch (_: Exception) {} }
    }

    fun clearCallLaunch() {
      lastLaunchCallId = null
      lastLaunchAt = 0L
    }

    // A call launch (full-screen / body / Answer) was consumed moments ago and
    // its call was not cancelled since — the marker is gone, but this resume is
    // still that launch (or a re-post of the same ring).
    fun wasRecentCallLaunch(): Boolean {
      val id = lastLaunchCallId ?: return false
      if (wasCancelled(id)) return false
      return System.currentTimeMillis() - lastLaunchAt < CALL_LAUNCH_GRACE_MS
    }

    fun setSessionMarker(ctx: Context, value: String?) {
      val v = value?.trim()
      prefs(ctx).edit().apply {
        if (v.isNullOrEmpty()) remove(PREF_SESSION) else putString(PREF_SESSION, v)
      }.apply()
    }

    // P-C-04: should this device ring for a call addressed to recipientId? No
    // recipientId (old server) or no marker (never written / unknown) => ring as before.
    fun shouldRingFor(ctx: Context, recipientId: String?): Boolean {
      val rid = recipientId?.trim()
      if (rid.isNullOrEmpty()) return true
      val marker = prefs(ctx).getString(PREF_SESSION, null)?.trim()
      if (marker.isNullOrEmpty()) return true
      return marker != SESSION_SIGNED_OUT && marker == rid
    }

    fun setServerClockOffset(ctx: Context, offsetMs: Long) {
      prefs(ctx).edit().putLong(PREF_OFFSET, offsetMs).apply()
    }

    private fun serverClockOffset(ctx: Context): Long? {
      val p = prefs(ctx)
      return if (p.contains(PREF_OFFSET)) p.getLong(PREF_OFFSET, 0L) else null
    }

    // P-C-16: is a call push (backend `ts`, SENDER clock) still worth ringing for?
    fun isFreshCallPush(ctx: Context, ts: Long, nowMs: Long = System.currentTimeMillis()): Boolean {
      if (ts <= 0L) return true
      val off = serverClockOffset(ctx)
      val age = nowMs + (off ?: 0L) - ts
      if (age <= STALE_CALL_PUSH_MS) return true
      return off == null && age <= UNKNOWN_OFFSET_HARD_STALE_MS
    }

    // P-C-06: persist a Decline the JS side could not observe. commit() (sync):
    // the process may be reclaimed right after the receiver returns.
    fun persistPendingDecline(ctx: Context, callId: String, callerId: String?) {
      synchronized(prefsLock) {
        try {
          val arr = org.json.JSONArray(prefs(ctx).getString(PREF_DECLINES, "[]"))
          arr.put(org.json.JSONObject().apply {
            put("callId", callId)
            put("callerId", callerId ?: org.json.JSONObject.NULL)
            put("ts", System.currentTimeMillis())
          })
          val trimmed = org.json.JSONArray()
          for (i in maxOf(0, arr.length() - PENDING_DECLINE_MAX) until arr.length()) trimmed.put(arr.get(i))
          prefs(ctx).edit().putString(PREF_DECLINES, trimmed.toString()).commit()
        } catch (_: Exception) { /* best-effort */ }
      }
    }

    fun readPendingDeclines(ctx: Context): List<Map<String, Any?>> {
      synchronized(prefsLock) {
        return try {
          val arr = org.json.JSONArray(prefs(ctx).getString(PREF_DECLINES, "[]"))
          (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            mapOf(
              "callId" to o.optString("callId"),
              "callerId" to (if (o.isNull("callerId")) null else o.optString("callerId")),
              "ts" to o.optLong("ts", 0L).toDouble()
            )
          }
        } catch (_: Exception) { emptyList() }
      }
    }

    fun clearPendingDeclines(ctx: Context) {
      synchronized(prefsLock) { prefs(ctx).edit().remove(PREF_DECLINES).commit() }
    }

    // Notification ids (callId.hashCode()) of every incoming-call notification
    // currently posted, so cancelAllIncomingCalls can dismiss them all even when
    // the live call state's id has drifted from the posted id (APP-3).
    private val postedIncomingIds = java.util.Collections.synchronizedSet(mutableSetOf<Int>())

    // Dismiss every posted incoming-call notification and clear the tracking set.
    fun cancelAllIncoming(ctx: Context) {
      // The ring is now held up by the call foreground service (see render) —
      // dropping only the notification would leave that service running.
      CallForegroundService.stop(ctx)
      val nm = NotificationManagerCompat.from(ctx)
      val ids = synchronized(postedIncomingIds) { postedIncomingIds.toList() }
      ids.forEach { try { nm.cancel(it) } catch (_: Exception) {} }
      postedIncomingIds.clear()
    }

    fun pendingFlags(): Int =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      else PendingIntent.FLAG_UPDATE_CURRENT

    // Dismiss the incoming-call notification natively (caller hung up / timed
    // out). Called by the FCM service on a `type:'call_cancel'` push so a
    // killed/backgrounded callee's ringing notification clears INSTANTLY, without
    // waiting for the JS bridge to cold-start.
    fun cancelIncoming(ctx: Context, callId: String?) {
      if (callId.isNullOrBlank()) return
      markCancelled(callId)
      try { NotificationManagerCompat.from(ctx).cancel(callId.hashCode()) } catch (_: Exception) {}
      postedIncomingIds.remove(callId.hashCode())
      // The ring is held up by the call foreground service — cancelling only the
      // notification left an undismissable "Incoming call" behind. Stop the
      // service only when it is ringing THIS call, never a different live one.
      if (CallForegroundService.ringingCallId == callId) CallForegroundService.stop(ctx)
      if (CallUiBus.module?.isCallActive() != true) disarmMain()
    }

    // Calls cancelled in the last CANCEL_MEMORY_MS. A killed callee handles the
    // FCM `call` push twice — natively at once, and again in JS once the RN
    // runtime has cold-started (1–7 s later). If the caller hung up in between,
    // the JS copy re-posted the ring for a dead call: a stuck, undismissable
    // "Incoming voice call" (reproduced 2026-09-25). Every render path checks this.
    private const val CANCEL_MEMORY_MS = 120_000L
    private val cancelledCalls = java.util.concurrent.ConcurrentHashMap<String, Long>()

    fun markCancelled(callId: String?) {
      if (callId.isNullOrBlank()) return
      val now = System.currentTimeMillis()
      cancelledCalls[callId] = now
      cancelledCalls.entries.removeIf { now - it.value > CANCEL_MEMORY_MS }
    }

    fun wasCancelled(callId: String?): Boolean {
      if (callId.isNullOrBlank()) return false
      val t = cancelledCalls[callId] ?: return false
      return System.currentTimeMillis() - t <= CANCEL_MEMORY_MS
    }

    // Map a raw FCM `data` payload to a native CallStyle render. Called by the
    // native FirebaseMessagingService the instant a `type:'call'` push arrives —
    // BEFORE the RN bridge cold-starts — so a killed/locked phone rings WhatsApp-
    // fast instead of waiting seconds for JS. Defensive: any missing field falls
    // back; a blank callId is ignored.
    fun renderIncoming(ctx: Context, data: Map<String, String?>) {
      val callId = data["callId"]?.takeIf { it.isNotBlank() } ?: return
      // P-C-12: a group/conference keeps ONE callId for its whole life, so the
      // 120 s "cancelled" memory must not swallow a genuine RE-INVITE. Only an
      // invite minted AFTER the cancel is let through (mirrors
      // callPushGuards.canReInviteAfterCancel); a stale re-delivery of the old
      // ring was minted before it and stays blocked.
      val multiParty = data["isConference"] == "true" || data["isConference"] == "1" ||
        data["isGroup"] == "true" || data["isGroup"] == "1"
      if (multiParty && wasCancelled(callId)) {
        val cancelledAt = cancelledCalls[callId] ?: 0L
        val ts = data["ts"]?.toLongOrNull() ?: 0L
        val off = serverClockOffset(ctx)
        val margin = if (off != null) 1_000L else 5_000L
        if (ts > 0L && (ts - (off ?: 0L)) > cancelledAt + margin) cancelledCalls.remove(callId)
      }
      render(
        ctx,
        callId,
        data["callerId"],
        // Group / conference ring: label it with the group (additive groupName),
        // like the JS notification does; otherwise the caller.
        (if (multiParty) (data["groupName"]?.takeIf { it.isNotBlank() } ?: "Group call")
         else data["callerName"]?.takeIf { it.isNotBlank() }) ?: "Incoming call",
        data["callerImage"],
        data["callType"] ?: "audio"
      )
    }

    // The actual CallStyle (green Answer / red Decline) notification + full-screen
    // intent. Static so both the JS module and the native FCM service can post it.
    fun render(
      ctx: Context, callId: String, callerId: String?, callerName: String,
      callerImage: String?, callType: String
    ) {
      if (wasCancelled(callId)) return // caller already hung up — never re-ring a dead call
      val freshTask = !armForRing()
      // Backstop: never leave the activity armed after the ring window if no
      // end/cancel ever reached us (JS dead, no call_cancel push).
      mainHandler.postDelayed({
        if (CallUiBus.module?.isCallActive() != true && !isRingLive()) disarmMain()
      }, RING_LIVE_MAX_MS + 5_000L)
      val notification = buildIncomingNotification(ctx, callId, callerId, callerName, callerImage, callType, true, freshTask)
      try {
        NotificationManagerCompat.from(ctx).notify(callId.hashCode(), notification)
        postedIncomingIds.add(callId.hashCode())
      } catch (_: SecurityException) {
        // POST_NOTIFICATIONS not granted — nothing we can do; ignore.
      }
      // Hand the SAME notification to the call foreground service. A notification
      // nothing keeps alive is dropped by the OS as soon as the app leaves the
      // foreground: the user pressed Home over the lock screen and the ring
      // vanished from the tray while the call was still ringing (it then landed
      // as a missed call). The service re-posts it under the same id, so this
      // never shows a second banner; if the FGS start is refused, the plain
      // notification above still stands.
      CallForegroundService.startForIncoming(ctx, callId, callerId, callerName, callerImage, callType, true, freshTask)
    }

    // The CallStyle (green Answer / red Decline) notification + full-screen intent.
    // Built here so BOTH the plain post above and the foreground service show the
    // exact same banner.
    fun buildIncomingNotification(
      ctx: Context, callId: String, callerId: String?, callerName: String,
      callerImage: String?, callType: String, withFullScreen: Boolean = true,
      freshTask: Boolean = false
    ): android.app.Notification {
      // freshTask: no live activity (killed app) → launch a NEW activity record
      // (see armForRing). Separate request codes so the alive-app variant of the
      // same call keeps its own, non-clearing PendingIntents.
      val rc = if (freshTask) "fresh" else ""
      val isVideo = callType == "video"
      ensureChannel(ctx)

      val person = Person.Builder().setName(callerName).setImportant(true).build()

      // Answer LAUNCHES the app directly (getActivity) — the same system-trusted
      // path as the body/full-screen tap — so it reliably navigates to the call
      // screen. (A getBroadcast→startActivity trampoline is blocked by Android 10+
      // background-activity-start limits, which is why the Answer button used to
      // not open the app.)
      val answerIntent = PendingIntent.getActivity(
        ctx, (callId + "answer" + rc).hashCode(),
        launchIntent(ctx, "accept", callId, callerId, callerName, callerImage, callType, freshTask),
        pendingFlags()
      )
      // Decline does NOT open the app — just dismiss + reject (best-effort).
      val declineIntent = PendingIntent.getBroadcast(
        ctx, (callId + "decline").hashCode(),
        receiverIntent(ctx, ACTION_DECLINE, callId, callerId, callerName, callerImage, callType),
        pendingFlags()
      )
      val fullScreenIntent = PendingIntent.getActivity(
        ctx, (callId + "fsi" + rc).hashCode(),
        launchIntent(ctx, "incoming", callId, callerId, callerName, callerImage, callType, freshTask),
        pendingFlags()
      )

      var smallIcon = ctx.resources.getIdentifier("notification_icon", "drawable", ctx.packageName)
      if (smallIcon == 0) smallIcon = android.R.drawable.sym_action_call

      val builder = NotificationCompat.Builder(ctx, CHANNEL_ID)
        .setSmallIcon(smallIcon)
        .setContentTitle(callerName)
        .setContentText(if (isVideo) "Incoming video call" else "Incoming voice call")
        .setCategory(NotificationCompat.CATEGORY_CALL)
        .setPriority(NotificationCompat.PRIORITY_MAX)
        // Caller name + Answer / Decline on the LOCK SCREEN (WhatsApp parity).
        // Default is PRIVATE, and with "hide sensitive content" (the default on
        // many phones, e.g. A063) the locked user saw only a bare app card.
        .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
        .setOngoing(true)
        .setAutoCancel(false)
        // Hard cap on ringing: a push delivered late (Doze / offline backlog) is
        // accepted up to 10 min old to survive device clock skew, so without a
        // timeout a call that already ended could ring until a call_cancel push
        // arrives — or forever if none does. Longer than the 40s ring window.
        .setTimeoutAfter(60_000L)
        .setContentIntent(fullScreenIntent)
        .apply {
          // The card variant keeps the same body tap (opens the call screen) but
          // no full-screen intent: re-posting one after the user left the ring
          // screen dragged them straight back into it.
          if (withFullScreen) setFullScreenIntent(fullScreenIntent, true)
        }
        .setStyle(
          NotificationCompat.CallStyle.forIncomingCall(person, declineIntent, answerIntent)
            .setIsVideo(isVideo)
        )

      // No sound here: the channel is silent and CallForegroundService rings
      // (looping, until answer / decline / cancel / timeout).
      return builder.build()
    }

    private fun ensureChannel(ctx: Context) {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
      val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (nm.getNotificationChannel(CHANNEL_ID) != null) return
      try { nm.deleteNotificationChannel(OLD_CHANNEL_ID) } catch (_: Exception) {}
      val channel = NotificationChannel(CHANNEL_ID, "Incoming Calls", NotificationManager.IMPORTANCE_HIGH).apply {
        description = "Full-screen incoming voice and video calls"
        setShowBadge(false)
        // Silent + no vibration: the ring service plays both, for as long as
        // the call rings (see CallForegroundService.startRinger).
        enableVibration(false)
        setSound(null, null)
        lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        // Still allowed to show (heads-up / full-screen) in Do-Not-Disturb.
        setBypassDnd(true)
      }
      nm.createNotificationChannel(channel)
    }

    private fun receiverIntent(
      ctx: Context, action: String, callId: String, callerId: String?,
      name: String, image: String?, type: String
    ) = Intent(ctx, CallActionReceiver::class.java).apply {
      this.action = action
      putExtra(EXTRA_CALL_ID, callId)
      putExtra(EXTRA_CALLER_ID, callerId)
      putExtra(EXTRA_CALLER_NAME, name)
      putExtra(EXTRA_CALLER_IMAGE, image)
      putExtra(EXTRA_CALL_TYPE, type)
    }

    // Intent that (re)launches the app's main activity carrying the call action,
    // read back by getInitialCallAction() once JS boots.
    fun launchIntent(
      ctx: Context, action: String, callId: String, callerId: String?,
      name: String, image: String?, type: String, freshTask: Boolean = false
    ): Intent {
      val launch = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName) ?: Intent()
      return launch.apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (freshTask) addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK)
        putExtra(EXTRA_CALL_ACTION, action)
        putExtra(EXTRA_CALL_ID, callId)
        putExtra(EXTRA_CALLER_ID, callerId)
        putExtra(EXTRA_CALLER_NAME, name)
        putExtra(EXTRA_CALLER_IMAGE, image)
        putExtra(EXTRA_CALL_TYPE, type)
        // Stamp the launch so the keyguard backstop can tell a FRESH call
        // launch (legitimate over the lock screen) from a stale recents resume
        // still carrying old call extras.
        putExtra(EXTRA_CALL_LAUNCH_TS, System.currentTimeMillis())
      }
    }
  }
}
