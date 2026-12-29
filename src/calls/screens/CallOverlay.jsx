import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, BackHandler, StatusBar, Alert, Platform, Animated,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Ionicons, MaterialIcons } from '@expo/vector-icons';
import { useCall } from '../useCall';
import { useTheme } from '../../contexts/ThemeContext';
import { useAuth } from '../../contexts/AuthContext';
import useContactDirectory from '../../hooks/useContactDirectory';
import useCallRoster from '../useCallRoster';
import { publicHandleLabel } from '../../services/contactNameStore';
import { CALL_STATUS, joinedCount } from '../state/callMachine';
import ChatWallpaper from '../../components/ChatWallpaper';
import CallAvatar from '../components/CallAvatar';
import CallControls from '../components/CallControls';
import CallTimer from '../components/CallTimer';
import IncomingCallCard from '../components/IncomingCallCard';
import CallParticipantsGrid from '../components/CallParticipantsGrid';
import PulsingRing from '../components/PulsingRing';
import CallMiniBanner from '../components/CallMiniBanner';
import AddParticipantSheet from '../components/AddParticipantSheet';
import ConferenceAddPeopleSheet from '../components/ConferenceAddPeopleSheet';
import { setChromeVisible, useChromeVisible, useStageFocused } from './callChromeStore';
import { firstPhone } from '../../utils/phoneText';

// Soft dark fade behind the video call's top bar (WhatsApp style), so the
// white name / timer / buttons read on any picture without a hard-edged band
// cutting across the video. Stacked bands instead of an SVG gradient: an
// absolutely-filled <Svg> did not stretch to its parent on Android and ended in
// a visible line. (The control row is its own dark pill and needs no scrim.)
// `fromTop` = darkest at the top edge.
const SCRIM_BANDS = 16;
const SCRIM_MAX = 0.6;
function VideoScrim({ fromTop }) {
  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none">
      {Array.from({ length: SCRIM_BANDS }, (_, i) => {
        const t = (i + 0.5) / SCRIM_BANDS;            // 0 = top, 1 = bottom
        const k = fromTop ? 1 - t : t;                // 1 = darkest edge
        return <View key={i} style={{ flex: 1, backgroundColor: `rgba(0,0,0,${(SCRIM_MAX * k * k).toFixed(3)})` }} />;
      })}
    </View>
  );
}

const END_TEXT = {
  completed: 'Call ended',
  rejected: 'Call declined',
  cancelled: 'Call cancelled',
  no_answer: 'No answer',
  missed: 'Missed call',
  failed: 'Call failed',
  busy: 'User is busy on another call',
};

// Live video call: the top bar + control row fade out after this long without
// a touch (WhatsApp-style); a tap on the video brings them back.
const CONTROLS_AUTO_HIDE_MS = 8000;

export default function CallOverlay() {
  const {
    call, accept, reject, hangup,
    toggleMic, toggleCamera, switchCamera, toggleScreenShare, toggleSpeaker, resumeAudio,
    minimize, maximize,
    expandIncoming, collapseIncoming, dismissIncomingBanner, selfId,
    inviteMoreToCall,
    removeFromCall,
    isCallHost,
    audioRouteSupported,
    lockedCall, leaveToLock,
  } = useCall();

  // Mid-call "Add participant" member picker (group calls).
  const [showAddSheet, setShowAddSheet] = useState(false);

  const insets = useSafeAreaInsets();
  const { theme, isDarkMode } = useTheme();
  // Resolve the caller/callee name to the device's saved contact name (then
  // mobile number, then backend name) — same priority as the chat list.
  const { resolveName, peerPrivacyOf } = useContactDirectory();
  // Your own tile in the group grid ("You") — the roster only carries other people.
  const { user } = useAuth();
  const selfAvatar = user?.profileImage || user?.profilePicture
    || user?.profilePic || user?.avatar || null;
  const c = theme.colors;
  // Palette for the opaque (audio / incoming / outgoing / ended) call screen,
  // which now sits on the WhatsApp chat wallpaper — so text/icons must read on a
  // light beige (light mode) or deep teal (dark mode) doodle background.
  const onBg = isDarkMode ? '#FFFFFF' : c.primaryTextColor;        // primary text
  const onBgSoft = isDarkMode ? 'rgba(255,255,255,0.75)' : c.secondaryTextColor; // secondary
  const ringColor = isDarkMode ? 'rgba(255,255,255,0.16)' : 'rgba(3,176,162,0.18)';
  const avatarBorder = isDarkMode ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.10)';
  const minBtnBg = isDarkMode ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.06)';
  const minBtnIcon = isDarkMode ? '#FFFFFF' : c.iconColor;
  // Matches the ChatWallpaper base so there's no flash before the SVG paints.
  const screenBg = isDarkMode ? '#0B141A' : '#EAE1D6';
  const status = call?.status || CALL_STATUS.IDLE;
  const visible = status !== CALL_STATUS.IDLE;
  const isVideo = call?.media === 'video';
  const accepted0 = !!call?.accepted;
  // Show the camera/video stage (transparent layer over the WebView) whenever we
  // have local camera media to show: the CALLER while ringing (OUTGOING), and once
  // answered (accepted / ACTIVE). Incoming-not-yet-accepted stays on the opaque
  // ring screen (Accept/Decline) — the callee's camera only starts on accept.
  const isVideoActive = isVideo && (
    status === CALL_STATUS.ACTIVE
    || status === CALL_STATUS.OUTGOING
    || (status === CALL_STATUS.INCOMING && accepted0)
  );
  const isGroup = !!call?.isGroup;
  const accepted = !!call?.accepted; // callee tapped Accept / caller got the accept signal — media may still be connecting
  // "Connected" for the UI means REAL remote media is flowing — status === ACTIVE,
  // which is driven ONLY by the SDK's remote-media `stream` (ontrack) event, never
  // by the accept signal. `connecting` is the answered-but-not-yet-connected gap
  // (accept signal received, no remote media yet): we show "Connecting…" then, so
  // the screen never claims "connected"/shows a running timer before media exists.
  // The post-answer connect watchdog (CallProvider) ends this gap as "Couldn't
  // connect" if media never arrives (e.g. the callee accepted then lost internet).
  const mediaConnected = status === CALL_STATUS.ACTIVE;
  const connecting = accepted
    && status !== CALL_STATUS.ACTIVE
    && status !== CALL_STATUS.ENDED;
  // The TIMER starts only once the connection is COMPLETE (remote media
  // flowing → status ACTIVE, counted from connectedAt). The accepted→media gap
  // (ICE/DTLS, 1-8s on weak networks) shows "Connecting…" instead of a silent
  // running timer — a ticking timer with no audio reads as "call is broken".
  // The 30s connect watchdog still fails the call honestly if media never
  // arrives, and a mid-call drop replaces the timer with "Reconnecting…".
  const timerRunning = mediaConnected
    && status !== CALL_STATUS.ENDED
    && !call?.reconnecting;
  // Show the incoming Accept/Decline card only until the user answers.
  const showIncomingActions = status === CALL_STATUS.INCOMING && !accepted;
  // A ring pulse while genuinely ringing (stops once either side has answered).
  const ringing = !accepted && (status === CALL_STATUS.OUTGOING || status === CALL_STATUS.INCOMING);
  // An end button is needed while dialing out and while connecting after accept.
  const showEndButton = status === CALL_STATUS.OUTGOING
    || (status === CALL_STATUS.INCOMING && accepted);

  const minimized = !!call?.minimized;

  // ---- Video controls auto-hide ----
  // Only once media is live and nothing on screen needs the controls up
  // (dialing/connecting, reconnecting, the add-people sheet, the unmute
  // prompt). The tap-to-toggle surface lives in NativeVideoStage, under this
  // overlay; touching the controls themselves restarts the countdown.
  const chromeShown = useChromeVisible();
  // A group gallery keeps its chrome: the grid is already laid out between the
  // bars. Only the spotlight view (one tile big) hides it — see setStageFocused.
  const stageFocused = useStageFocused();
  const autoHideChrome = isVideoActive && mediaConnected && !minimized && !showAddSheet
    && !call?.reconnecting && !call?.needsUnmuteGesture
    && (!isGroup || stageFocused);
  const [chromeTouch, setChromeTouch] = useState(0);
  const keepChrome = () => setChromeTouch((n) => n + 1);
  useEffect(() => {
    if (!autoHideChrome) { setChromeVisible(true); return undefined; }
    if (!chromeShown) return undefined;
    const t = setTimeout(() => setChromeVisible(false), CONTROLS_AUTO_HIDE_MS);
    return () => clearTimeout(t);
  }, [autoHideChrome, chromeShown, chromeTouch]);
  useEffect(() => () => setChromeVisible(true), []);
  const chromeFade = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    Animated.timing(chromeFade, {
      toValue: chromeShown ? 1 : 0, duration: 220, useNativeDriver: true,
    }).start();
  }, [chromeShown, chromeFade]);
  const chromePointer = chromeShown ? 'box-none' : 'none';

  // What the group roster grid actually SHOWS:
  //  • receiver, once answered → ONLY people actually connected (no
  //    "Connecting…" ghosts for members who never picked up);
  //  • caller (and the pre-answer incoming ring) → the invited roster, with
  //    "Ringing…" until each member joins — the ring-window sweep removes
  //    non-answerers so nothing rings forever.
  // Names are resolved through the device contact directory (roster entries
  // from the socket payload only carry ids). useCallRoster is shared with the
  // VIDEO tile grid (NativeVideoStage), so a conference shows the same names on
  // voice and on video.
  // The connected-only filter is a GROUP rule; a 1:1 call still passes its raw
  // roster straight through (ConferenceAddPeopleSheet reads it to count who is
  // already connected when a 1:1 is being converted into a conference).
  const receiverConnectedOnly = isGroup
    && call?.direction === 'incoming'
    && (accepted0 || status === CALL_STATUS.ACTIVE);
  const gridParticipants = useCallRoster(
    call?.participants,
    { connectedOnly: receiverConnectedOnly },
  );
  // The grid only renders once someone else is on the roster (see
  // CallParticipantsGrid) — only then does the header compact to make room.
  const hasGrid = Object.values(gridParticipants || {}).some((p) => p && p.id);

  // "Add participant" is available on a LIVE group call (host ringing included —
  // the host is already in the room while others ring) — AND on a live 1:1
  // call, where adding someone CONVERTS it into a conference (host = original
  // caller). Group-origin calls keep the group-member picker; ad-hoc calls use
  // the registered-contacts "Add people" sheet.
  const canAddParticipants = (isGroup
    && (status === CALL_STATUS.ACTIVE || accepted || status === CALL_STATUS.OUTGOING))
    || (!isGroup && status === CALL_STATUS.ACTIVE);
  const addSheet = canAddParticipants ? (
    call?.groupId ? (
      <AddParticipantSheet
        visible={showAddSheet}
        onClose={() => setShowAddSheet(false)}
        groupId={call?.groupId}
        // Live roster only (joined or still ringing) — NOT the original invite
        // list, so a member who declined/missed/dropped can be re-added.
        existingIds={Object.keys(call?.participants || {})}
        onInvite={(members) => inviteMoreToCall?.(members)}
      />
    ) : (
      <ConferenceAddPeopleSheet
        visible={showAddSheet}
        onClose={() => setShowAddSheet(false)}
        participants={gridParticipants}
        existingIds={Object.keys(call?.participants || {})}
        onInvite={(members) => inviteMoreToCall?.(members)}
      />
    )
  ) : null;
  // The minimize affordance shows once a call is connecting/active or dialing
  // out (same gate as the controls) — NOT on an unanswered incoming ring, which
  // stays full-screen with Accept/Decline like WhatsApp.
  // Minimizing reveals the app behind the call — forbidden when the call arrived on
  // a LOCKED device (it would expose the app over the keyguard). No minimize then;
  // leaving the call returns to the lock screen.
  const canMinimize = (status === CALL_STATUS.ACTIVE || accepted || status === CALL_STATUS.OUTGOING)
    && !lockedCall;

  // An unanswered incoming call first rings as the compact top heads-up banner
  // (IncomingCallBanner) so the user can keep using the app — WhatsApp-style.
  // Stay hidden until they tap it to expand (incomingExpanded) or answer it
  // (accepted0 → the connecting screen below). Suppressing the full-screen ring
  // here is what lets the banner show in its place. A call that lived its whole
  // life as the banner (never expanded, never answered) also skips the terminal
  // full-screen "Call declined"/"Missed" flash on ENDED — it just dismisses.
  const ranAsBannerOnly = call?.direction === 'incoming' && !accepted0 && !call?.incomingExpanded;
  const incomingCollapsed = ranAsBannerOnly
    && (status === CALL_STATUS.INCOMING || status === CALL_STATUS.ENDED);

  // Android hardware back while a call is FULL-SCREEN must NOT end the call
  // (WhatsApp behaviour): instead it MINIMIZES the call to the floating banner/
  // PiP so the user can keep browsing the app, call still running. On an
  // unanswered incoming ring (no minimize affordance yet) back is swallowed so
  // it can't accidentally decline the call either. When already minimized the
  // overlay isn't full-screen, so back works normally for the app behind it.
  // (iOS has no hardware back, and the call UI is an overlay — not a navigation
  // screen — so the swipe-back gesture can never reach or dismiss it.)
  useEffect(() => {
    // While only the compact banner is up (collapsed incoming) the overlay isn't
    // full-screen, so back must work normally for the app behind it.
    if (!visible || minimized || incomingCollapsed) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      // Call arrived on a locked device → back returns to the system lock screen,
      // never the app (the call keeps running; the ongoing notification brings it back).
      if (lockedCall) { leaveToLock(); return true; }
      if (canMinimize) { minimize(); return true; }
      // Unanswered incoming ring, expanded to full screen → collapse it back to
      // the persistent top strip (the call keeps ringing and stays reachable),
      // instead of swallowing back and trapping the user on the ring screen.
      if (status === CALL_STATUS.INCOMING && !accepted) collapseIncoming();
      return true;
    });
    return () => sub.remove();
  }, [visible, minimized, incomingCollapsed, canMinimize, minimize, lockedCall, leaveToLock, status, accepted, collapseIncoming]);

  // A short haptic when an incoming call appears (in addition to the ringtone +
  // vibration loop) so the device "kicks" the moment the screen comes up.
  useEffect(() => {
    if (status === CALL_STATUS.INCOMING) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
    }
  }, [status]);

  // Why the banner is (or is not) on screen. One line, only while a call is
  // ringing — this is the exact set of flags the render below branches on, so a
  // "banner nahi aaya" report can be answered from the log instead of guessed at.
  if (__DEV__ && status === CALL_STATUS.INCOMING) {
    console.log('[CALL][UI] incoming render', {
      self: selfId || 'unknown',
      platform: Platform.OS,
      willRender: !visible ? 'NOTHING (idle)'
        : (incomingCollapsed
          ? (call?.bannerDismissed ? 'NOTHING (banner swiped away)' : 'BANNER')
          : 'FULL-SCREEN'),
      accepted: accepted0,
      incomingExpanded: !!call?.incomingExpanded,
      bannerDismissed: !!call?.bannerDismissed,
      notificationOnly: !!call?.notificationOnly,
      minimized,
    });
  }

  if (!visible) return null;

  const peer = call?.peer || {};
  // Saved contact name > mobile number > backend name.
  const peerDisplayName = resolveName(peer?.id, peer?.name, firstPhone(peer?.mobile, peer?.phone, peer?.mobileNumber), peerPrivacyOf(peer)) || peer?.name || 'Unknown';
  // The peer's public "@handle", shown as a secondary line under their name.
  // Null when they have none, or when the name IS the handle already — a peer
  // who hides their details resolves to it, and printing it twice says nothing.
  const peerHandle = (() => {
    const h = publicHandleLabel(peerPrivacyOf(peer).username);
    if (!h) return null;
    return h.toLowerCase() === String(peerDisplayName).trim().toLowerCase() ? null : h;
  })();
  const joined = isGroup ? joinedCount(call?.participants) : 0;
  const isConference = !!call?.isConference;
  // Conference title: "<name> & N other(s)" (host/first peer + everyone else).
  const conferenceTitle = (() => {
    const others = Object.values(call?.participants || {}).filter((p) => p && p.id);
    const first = others.find((p) => call?.hostId && String(p.id) === String(call.hostId)) || others[0] || peer;
    const firstName = resolveName(first?.id, first?.name, null) || first?.name || peerDisplayName;
    const n = Math.max(others.length - 1, 0);
    return n > 0 ? `${firstName} & ${n} other${n > 1 ? 's' : ''}` : firstName;
  })();
  // A call that came from a GROUP keeps the group's name even when the server
  // runs it as a conference (it does for every group ring); only an ad-hoc
  // conference (a 1:1 people were added to) has no name and lists the people.
  const groupTitle = isConference && !call?.groupName
    ? conferenceTitle
    : (call?.groupName || (isGroup ? `Group ${isVideo ? 'video ' : ''}call` : peerDisplayName));

  const subtitle = (() => {
    // Mid-call network drop (APP-6): while the media layer is re-establishing,
    // surface "Reconnecting…" over the normal timer/status until it recovers.
    if (call?.reconnecting && status !== CALL_STATUS.ENDED && call?.answeredAt) {
      return 'Reconnecting…';
    }
    // Answered but remote media hasn't arrived — the media path (ICE/DTLS,
    // TURN fallback on strict networks) is still forming. A call that never
    // connects still fails via the connect watchdog.
    if (connecting && !timerRunning) return 'Connecting…';
    if (status === CALL_STATUS.OUTGOING) {
      // "Ringing…" only once a callee DEVICE confirmed its ring (call:ringing
      // ring-ack) — the media-plane callId only meant the SFU accepted the dial.
      if (isGroup) return call?.ringingConfirmed ? 'Ringing…' : 'Calling group…';
      return call?.ringingConfirmed ? 'Ringing…' : 'Calling…';
    }
    if (status === CALL_STATUS.INCOMING) {
      // Conference invites must NEVER read as a normal 1:1/group call.
      if (isConference) return 'Conference call';
      if (isGroup) return `Incoming group ${isVideo ? 'video' : 'voice'} call`;
      return isVideo ? 'Incoming video call' : 'Incoming voice call';
    }
    if (status === CALL_STATUS.ACTIVE && isGroup) {
      return isConference ? `Conference call · ${joined + 1} connected` : `${joined + 1} in call`;
    }
    // A specific server/engine message (e.g. "User is unavailable right now.")
    // wins over the generic per-reason label.
    if (status === CALL_STATUS.ENDED) return call?.errorMessage || END_TEXT[call?.endReason] || 'Call ended';
    return null;
  })();

  // ---- Collapsed incoming ring: the persistent in-app call strip ----
  // The ring itself is presented by the OS (Android CallStyle notification /
  // iOS CallKit). That surface can be swiped away or time out while the call is
  // still ringing, and this screen used to render NOTHING in that state — the
  // live call simply vanished from the app with no way to get back to it. The
  // strip is the in-app fallback: it sits above every screen (CallContentInset
  // pushes the navigator down for it), shows who is calling and the call state,
  // and opens the full-screen ring screen on tap.
  //
  // A call that lived its whole life as the strip and then ENDED still dismisses
  // silently — no terminal "Missed"/"Declined" flash over the app, as before.
  if (incomingCollapsed) {
    if (status !== CALL_STATUS.INCOMING) return null;
    // Swiped away by the user — stay out of the way until the app is reopened.
    if (call?.bannerDismissed) return null;
    return (
      <CallMiniBanner
        ringing
        onDismiss={dismissIncomingBanner}
        onAnswer={accept}
        onDecline={reject}
        peer={peer}
        displayName={peerDisplayName}
        isGroup={isGroup}
        groupName={groupTitle}
        media={call?.media}
        statusText={subtitle || 'Incoming call'}
        showTimer={false}
        onExpand={expandIncoming}
      />
    );
  }

  // ---- Minimized: WhatsApp-style floating call window ----
  // A still-live minimized VIDEO call shows its video feed in the draggable
  // engine PiP rendered by CallProvider, so there's nothing to draw here. Voice
  // calls (and a video call that just ended) show the WhatsApp-style top banner.
  if (minimized) {
    if (isVideo && status !== CALL_STATUS.ENDED) return null;
    return (
      <CallMiniBanner
        peer={peer}
        displayName={peerDisplayName}
        isGroup={isGroup}
        groupName={call?.groupName}
        media={call?.media}
        statusText={subtitle || ''}
        showTimer={timerRunning}
        answeredAt={call?.connectedAt || call?.answeredAt}
        micOn={call?.micOn}
        onToggleMic={toggleMic}
        onExpand={maximize}
        onHangup={hangup}
      />
    );
  }

  // ---- Video active: transparent overlay over the WebView video stage ----
  if (isVideoActive) {
    return (
      <View style={styles.videoRoot} pointerEvents="box-none">
        {/* video call surface is always dark by design */}
        <StatusBar barStyle="light-content" />
        <Animated.View
          style={[styles.videoTopBar, { paddingTop: insets.top + 8, opacity: chromeFade }]}
          pointerEvents={chromePointer}
          onTouchStart={keepChrome}
        >
          <VideoScrim fromTop />
          {canMinimize ? (
            <TouchableOpacity
              onPress={minimize}
              style={styles.minBtn}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            >
              <Ionicons name="chevron-down" size={26} color="#fff" />
            </TouchableOpacity>
          ) : null}
          <View style={styles.videoTitleCol}>
            <Text style={styles.videoName} numberOfLines={1}>{groupTitle}</Text>
            {isGroup ? (
              <Text style={styles.videoSub}>{joined + 1} in call</Text>
            ) : timerRunning ? (
              <CallTimer startMs={call?.connectedAt || call?.answeredAt} style={styles.videoSub} />
            ) : (
              <Text style={styles.videoSub}>{subtitle}</Text>
            )}
          </View>
          {canAddParticipants ? (
            <TouchableOpacity
              onPress={() => setShowAddSheet(true)}
              style={styles.minBtn}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            >
              <Ionicons name="person-add" size={22} color="#fff" />
            </TouchableOpacity>
          ) : null}
        </Animated.View>

        {call?.needsUnmuteGesture ? (
          <TouchableOpacity style={styles.unmuteBanner} onPress={resumeAudio} activeOpacity={0.9}>
            <Ionicons name="volume-high" size={16} color="#fff" />
            <Text style={styles.unmuteText}>Tap to enable audio</Text>
          </TouchableOpacity>
        ) : null}

        {addSheet}

        <Animated.View
          style={[styles.videoControls, { paddingBottom: insets.bottom + 22, opacity: chromeFade }]}
          pointerEvents={chromePointer}
          onTouchStart={keepChrome}
        >
          <CallControls
            isVideo
            forceDark
            micOn={call?.micOn}
            cameraOn={call?.cameraOn}
            screenSharing={call?.screenSharing}
            speakerOn={call?.speakerOn}
            speakerSupported={audioRouteSupported}
            onToggleMic={toggleMic}
            onToggleCamera={toggleCamera}
            onSwitchCamera={switchCamera}
            onToggleScreenShare={toggleScreenShare}
            onToggleSpeaker={toggleSpeaker}
            onHangup={hangup}
          />
        </Animated.View>
      </View>
    );
  }

  // ---- Audio / incoming / outgoing / ended: opaque full-screen ----
  return (
    <View style={[styles.root, { backgroundColor: screenBg, paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <StatusBar barStyle={isDarkMode ? 'light-content' : 'dark-content'} />
      {/* WhatsApp chat wallpaper as the call backdrop (theme-aware doodle SVG). */}
      <ChatWallpaper isDarkMode={isDarkMode} />

      {/* Minimize to a floating window (WhatsApp-style) — hidden on an
          unanswered incoming ring, which stays full-screen with Accept/Decline. */}
      {canMinimize ? (
        <TouchableOpacity
          onPress={minimize}
          style={[styles.minimizeFloating, { top: insets.top + 6, backgroundColor: minBtnBg }]}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          <Ionicons name="chevron-down" size={26} color={minBtnIcon} />
        </TouchableOpacity>
      ) : null}

      {/* Add participant (group calls) — mirrors the minimize button, top-right. */}
      {canAddParticipants ? (
        <TouchableOpacity
          onPress={() => setShowAddSheet(true)}
          style={[styles.addFloating, { top: insets.top + 6, backgroundColor: minBtnBg }]}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          <Ionicons name="person-add" size={22} color={minBtnIcon} />
        </TouchableOpacity>
      ) : null}
      {addSheet}

      {showIncomingActions && !isGroup ? (
        <IncomingCallCard
          peer={peer}
          displayName={peerDisplayName}
          handle={peerHandle}
          media={call?.media}
          onAccept={accept}
          onReject={reject}
        />
      ) : isGroup ? (
        // ----- GROUP (audio, or pre-video ringing/ended) -----
        <>
          <View style={[styles.identity, hasGrid && styles.identityGrid]}>
            <Text style={[styles.subtitle, hasGrid && styles.subtitleGrid, { color: onBgSoft }]}>{subtitle}</Text>
            <Text style={[styles.groupName, hasGrid && styles.groupNameGrid, { color: onBg }]} numberOfLines={1}>{groupTitle}</Text>
            {/* The grid only claims the flexible space once there is actually
                someone to show — before anyone joins, the title/status stays
                vertically centred instead of being pushed up by an empty box. */}
            <View style={hasGrid ? styles.gridWrap : null}>
              <CallParticipantsGrid
                participants={gridParticipants}
                ringing={ringing}
                activeSpeakerId={call?.activeSpeakerId || null}
                selfId={selfId}
                selfAvatar={selfAvatar}
                micOn={call?.micOn !== false}
                // HOST-ONLY: long-press a tile → Remove from call (backend
                // re-validates, so this is UI gating only). `isCallHost` already
                // means "multi-party call AND I am the host", so a plain GROUP
                // call gets the same host controls a conference does.
                onParticipantLongPress={isCallHost ? (p) => {
                  Alert.alert(
                    'Remove from call',
                    `Remove ${p?.name || 'this participant'} from the call?`,
                    [
                      { text: 'Cancel', style: 'cancel' },
                      { text: 'Remove', style: 'destructive', onPress: () => removeFromCall?.(p.id) },
                    ]
                  );
                } : null}
              />
            </View>
            {timerRunning ? (
              <CallTimer startMs={call?.connectedAt || call?.answeredAt} style={[styles.activeTimer, hasGrid && styles.activeTimerGrid, { color: onBg }]} />
            ) : null}
          </View>

          {call?.needsUnmuteGesture && status === CALL_STATUS.ACTIVE ? (
            <TouchableOpacity style={styles.unmuteBanner} onPress={resumeAudio} activeOpacity={0.9}>
              <Ionicons name="volume-high" size={16} color="#fff" />
              <Text style={styles.unmuteText}>Tap to enable audio</Text>
            </TouchableOpacity>
          ) : null}

          <View style={[styles.bottom, hasGrid && styles.bottomGrid]}>
            {(status === CALL_STATUS.ACTIVE || accepted || status === CALL_STATUS.OUTGOING) ? (
              <CallControls
                isVideo={isVideo}
                micOn={call?.micOn}
                cameraOn={call?.cameraOn}
                screenSharing={call?.screenSharing}
                speakerOn={call?.speakerOn}
                speakerSupported={audioRouteSupported}
                onToggleMic={toggleMic}
                onToggleCamera={toggleCamera}
                onSwitchCamera={switchCamera}
                onToggleScreenShare={toggleScreenShare}
                onToggleSpeaker={toggleSpeaker}
                onHangup={hangup}
              />
            ) : showIncomingActions ? (
              <View style={styles.incomingActions}>
                <View style={styles.actionItem}>
                  <TouchableOpacity activeOpacity={0.85} onPress={reject} style={[styles.action, styles.decline]}>
                    <MaterialIcons name="call-end" size={32} color="#fff" />
                  </TouchableOpacity>
                  <Text style={[styles.actionLabel, { color: onBgSoft }]}>Decline</Text>
                </View>
                <View style={styles.actionItem}>
                  <TouchableOpacity activeOpacity={0.85} onPress={accept} style={[styles.action, styles.accept]}>
                    <Ionicons name={isVideo ? 'videocam' : 'call'} size={30} color="#fff" />
                  </TouchableOpacity>
                  <Text style={[styles.actionLabel, { color: onBgSoft }]}>Accept</Text>
                </View>
              </View>
            ) : showEndButton ? (
              <View style={styles.singleEndWrap}>
                <TouchableOpacity activeOpacity={0.85} onPress={hangup} style={styles.endBtn}>
                  <MaterialIcons name="call-end" size={34} color="#fff" />
                </TouchableOpacity>
              </View>
            ) : null}
          </View>
        </>
      ) : (
        // ----- 1:1 (audio, or pre-video ringing/ended) -----
        <>
          {/* WhatsApp-style header: NAME centered at the top, with the status
              line under it — "Ringing…" (or Calling…/Reconnecting…/ended text)
              until the call is ANSWERED, then ONLY the running timer. Never
              both at once. */}
          <View style={styles.header}>
            <Text style={[styles.headerName, { color: onBg }]} numberOfLines={1}>{peerDisplayName}</Text>
            {peerHandle ? (
              <Text style={[styles.headerHandle, { color: onBgSoft }]} numberOfLines={1}>{peerHandle}</Text>
            ) : null}
            {timerRunning ? (
              <CallTimer startMs={call?.connectedAt || call?.answeredAt} style={[styles.headerStatus, { color: onBgSoft }]} />
            ) : (
              <Text style={[styles.headerStatus, { color: onBgSoft }]}>
                {subtitle || (isVideo ? 'Video call' : 'Voice call')}
              </Text>
            )}
          </View>

          {/* Large centered avatar (WhatsApp active-call stage). */}
          <View style={styles.avatarStage}>
            <View style={styles.avatarStack}>
              <PulsingRing size={170} active={ringing} color={ringColor} />
              <View style={[styles.avatarWrap, { borderColor: avatarBorder }]}>
                <CallAvatar uri={peer?.avatar} name={peer?.name} id={peer?.id} size={170} />
              </View>
            </View>
          </View>

          {call?.needsUnmuteGesture && status === CALL_STATUS.ACTIVE ? (
            <TouchableOpacity style={styles.unmuteBanner} onPress={resumeAudio} activeOpacity={0.9}>
              <Ionicons name="volume-high" size={16} color="#fff" />
              <Text style={styles.unmuteText}>Tap to enable audio</Text>
            </TouchableOpacity>
          ) : null}

          <View style={styles.bottom}>
            {(status === CALL_STATUS.ACTIVE || accepted || status === CALL_STATUS.OUTGOING) ? (
              <CallControls
                isVideo={isVideo}
                micOn={call?.micOn}
                cameraOn={call?.cameraOn}
                screenSharing={call?.screenSharing}
                speakerOn={call?.speakerOn}
                speakerSupported={audioRouteSupported}
                onToggleMic={toggleMic}
                onToggleCamera={toggleCamera}
                onSwitchCamera={switchCamera}
                onToggleScreenShare={toggleScreenShare}
                onToggleSpeaker={toggleSpeaker}
                onHangup={hangup}
              />
            ) : showEndButton ? (
              <View style={styles.singleEndWrap}>
                <TouchableOpacity activeOpacity={0.85} onPress={hangup} style={styles.endBtn}>
                  <MaterialIcons name="call-end" size={34} color="#fff" />
                </TouchableOpacity>
              </View>
            ) : null}
          </View>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: '#0B141A',
    zIndex: 999,
    elevation: 999,
  },
  identity: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 40 },
  // Once the roster grid is up, the header hugs the top (level with the
  // minimize / add buttons) so every pixel below goes to the tiles.
  identityGrid: { justifyContent: 'flex-start', paddingTop: 12 },
  subtitleGrid: { marginBottom: 4, paddingHorizontal: 64 },
  groupNameGrid: { fontSize: 20, marginBottom: 10, maxWidth: '70%' },
  activeTimerGrid: { marginTop: 8, marginBottom: 2 },
  // WhatsApp-style 1:1 active-call header: name centered at the top (between
  // the floating minimize / add-participant corner buttons), status/timer under.
  header: { alignItems: 'center', paddingTop: 14, paddingHorizontal: 64 },
  headerName: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 22,
    textAlign: 'center',
    maxWidth: '100%',
  },
  headerHandle: {
    fontFamily: 'Roboto-Regular',
    fontSize: 14,
    textAlign: 'center',
    maxWidth: '100%',
    marginTop: 1,
  },
  headerStatus: {
    fontFamily: 'Roboto-Regular',
    fontSize: 14,
    marginTop: 5,
  },
  avatarStage: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  subtitle: {
    color: 'rgba(255,255,255,0.75)',
    fontFamily: 'Roboto-Medium',
    fontSize: 14,
    marginBottom: 26,
  },
  avatarStack: { alignItems: 'center', justifyContent: 'center' },
  // Content is the 170dp avatar + 3 padding + 3 border per side (182dp box) —
  // the radius must be half of THAT or the ring renders as a rounded square.
  avatarWrap: {
    borderRadius: 91,
    borderWidth: 3,
    borderColor: 'rgba(255,255,255,0.16)',
    padding: 3,
  },
  name: {
    color: '#fff',
    fontFamily: 'Roboto-SemiBold',
    fontSize: 27,
    marginTop: 22,
    maxWidth: '82%',
    textAlign: 'center',
  },
  groupName: {
    color: '#fff',
    fontFamily: 'Roboto-SemiBold',
    fontSize: 24,
    marginBottom: 28,
    maxWidth: '82%',
    textAlign: 'center',
  },
  // The tiled grid sizes its rows as a PERCENTAGE of this box, so it needs a
  // real height — flex:1 gives it everything left between the title and the
  // controls. Without it every tile would collapse to zero.
  gridWrap: { width: '100%', flex: 1, paddingHorizontal: 8, overflow: 'hidden' },
  mediaRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10 },
  mediaText: { color: 'rgba(255,255,255,0.8)', fontFamily: 'Roboto-Regular', fontSize: 13 },
  activeTimer: { marginTop: 18, fontSize: 16 },
  bottom: { paddingBottom: 30, paddingTop: 10 },
  bottomGrid: { paddingBottom: 16, paddingTop: 6 },
  singleEndWrap: { alignItems: 'center' },
  endBtn: {
    width: 64, height: 64, borderRadius: 32,
    backgroundColor: '#EA0038',
    alignItems: 'center', justifyContent: 'center',
  },
  // group incoming accept/decline
  incomingActions: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    width: '100%',
    paddingHorizontal: 40,
  },
  actionItem: { alignItems: 'center', gap: 10 },
  action: {
    width: 70, height: 70, borderRadius: 35,
    alignItems: 'center', justifyContent: 'center',
  },
  decline: { backgroundColor: '#EA0038' },
  accept: { backgroundColor: '#00C853' },
  actionLabel: { color: 'rgba(255,255,255,0.85)', fontFamily: 'Roboto-Regular', fontSize: 13 },
  // video overlay
  videoRoot: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'transparent',
    zIndex: 999,
    elevation: 999,
    justifyContent: 'space-between',
  },
  videoTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    // The scrim fades out over this extra space instead of ending in a line.
    paddingBottom: 30,
  },
  videoTitleCol: { flex: 1 },
  minBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 6,
  },
  addFloating: {
    position: 'absolute',
    right: 14,
    zIndex: 2,
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  minimizeFloating: {
    position: 'absolute',
    left: 14,
    zIndex: 2,
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  videoName: {
    color: '#fff', fontFamily: 'Roboto-SemiBold', fontSize: 18,
    textShadowColor: 'rgba(0,0,0,0.45)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 3,
  },
  videoSub: {
    color: 'rgba(255,255,255,0.9)', fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 2,
    textShadowColor: 'rgba(0,0,0,0.45)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 3,
  },
  videoControls: {
    paddingTop: 16,
  },
  unmuteBanner: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: 'rgba(0,0,0,0.6)',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 22,
  },
  unmuteText: { color: '#fff', fontFamily: 'Roboto-Medium', fontSize: 13 },
});
