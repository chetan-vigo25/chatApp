/**
 * StatusViewer — full-screen status story player.
 * Uses only react-native Animated (no react-native-reanimated worklets).
 *
 * Features:
 *  • Animated.timing progress bars per slide
 *  • TouchableOpacity tap L/R to navigate, long-press to pause
 *  • Floating hearts on socket `status_like_animation` (Animated.Value)
 *  • Socket: status_reaction_update, status_expired / status_deleted
 *  • Owner bottom bar: views count + expandable viewers list
 *  • Viewer bottom bar: like/dislike reactions, reply modal, more options ActionSheet
 *  • expo-haptics on slide navigation
 */
import React, {
  useState, useEffect, useRef, useCallback,
} from 'react';
import {
  View, Text, Image, TouchableOpacity, StyleSheet,
  Dimensions, StatusBar, Alert, FlatList, TextInput,
  Platform, ActionSheetIOS, ToastAndroid,
  Modal, ActivityIndicator, Animated, Easing, Linking, AppState, Keyboard,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Video, ResizeMode } from '../../components/ExpoAvVideoCompat';
import { useDispatch, useSelector } from 'react-redux';
import { Ionicons } from '@expo/vector-icons';
import {
  viewStatusAction, deleteStatusAction, fetchStatusViewers, fetchStatusLikers,
  removeLocalStatus, reactToStatusAction, replyToStatusAction, optimisticReact,
  reportStatusAction, hideStatusAction, removeStatusFromSocket,
  handleReactionUpdateFromSocket, triggerLikeAnimation,
  clearLikeAnimation, seedReactionCache, fetchMyStatuses,
} from '../../Redux/Reducer/Status/Status.reducer';
import { statusServices } from '../../Redux/Services/Status/Status.Services';
import StatusAudienceSheet, { statusAudienceErrText } from '../../components/StatusAudienceSheet';
import useStatusAudience from '../../hooks/useStatusAudience';
import {
  audienceError, audiencePayload, canReshareStatus, isResharedStatus,
} from '../../utils/statusAudience';
import { getSocket } from '../../Redux/Services/Socket/socket';
import useContactDirectory from '../../hooks/useContactDirectory';
import { toSecureMediaUri } from '../../utils/mediaService';
import { Image as ExpoImage } from 'expo-image';
import { cachedImageSource } from '../../utils/imageSource';
import { profileDetail } from '../../Redux/Reducer/Profile/Profile.reducer';
import ReportBottomSheet from '../../components/ReportBottomSheet';
// Same avatar rule as the chat list: photo, else the first letter of the
// person's OWN profile name (never the @username / saved label).
import PersonAvatar from '../../components/GroupSenderAvatar';
import { useTheme } from '../../contexts/ThemeContext';
import { resolveStatusContent, formatStatusFileSize, statusFileLabel, expandStatusSlides } from '../../utils/statusContent';

const { width: SW, height: SH } = Dimensions.get('window');
// Full-SCREEN height (incl. system bars). The keyboard's endCoordinates.screenY
// is measured in full-screen coordinates, so deriving keyboard height as
// (screenY − top) must use the SCREEN height — not the window height, which in
// Android edge-to-edge mode is smaller and made (window − screenY) go negative
// → kbHeight clamped to 0 → the composer never lifted ("input box bottom pe").
const SCREEN_H = Dimensions.get('screen').height;
const STORY_DURATION = 5000;
const PROGRESS_H     = 3;
const HEART_COUNT    = 6;

const timeAgo = (date) => {
  if (!date) return '';
  const d = Date.now() - new Date(date).getTime();
  if (d < 60000)   return 'Just now';
  if (d < 3600000) return `${Math.floor(d / 60000)}m ago`;
  return `${Math.floor(d / 3600000)}h ago`;
};

// ── Floating heart (pure react-native Animated) ───────────────────────────────

function FloatingHeart({ delay, x, onDone }) {
  const translateY = useRef(new Animated.Value(0)).current;
  const opacity    = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    const t = setTimeout(() => {
      Animated.parallel([
        Animated.timing(translateY, { toValue: -200, duration: 1500, useNativeDriver: true }),
        Animated.timing(opacity,    { toValue: 0,    duration: 1500, useNativeDriver: true }),
      ]).start(() => onDone?.());
    }, delay);
    return () => clearTimeout(t);
  }, []);

  return (
    <Animated.View
      style={{ position: 'absolute', bottom: 120, left: x, transform: [{ translateY }], opacity }}
      pointerEvents="none"
    >
      <Text style={{ fontSize: 28 }}>❤️</Text>
    </Animated.View>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

export default function StatusViewer({ navigation, route }) {
  const {
    statuses: initialStatuses = [],
    startIndex = 0,
    isMine = false,
    userName = '',
    userImage = '',
    userId = null,
    isBroadcast = false,
  } = route.params || {};

  const dispatch = useDispatch();
  const { viewers, likers, reactionCache, likeAnimationStatusId, contactStatuses = [] } = useSelector(s => s.status);
  const { user }  = useSelector(s => s.authentication);
  const { profileData } = useSelector(s => s.profile);
  // Saved-contact resolver for the viewers/likers lists. Saved name → phone
  // number → server-provided name. Same rule used across the status list.
  const { resolveName: resolveContactName, peerPrivacyOf } = useContactDirectory();

  // Step 22: one slide per file (a status holding several files shows each).
  // startIndex counts STATUSES, so map it to that status's first slide.
  const [statuses, setStatuses]           = useState(() => expandStatusSlides(initialStatuses));
  const [currentIndex, setCurrentIndex]   = useState(() => {
    const target = initialStatuses[Math.min(startIndex, Math.max(0, initialStatuses.length - 1))];
    const slides = expandStatusSlides(initialStatuses);
    const at = target ? slides.findIndex((s) => String(s._id) === String(target._id)) : 0;
    return Math.max(0, at);
  });
  // Server status ids already marked viewed / fetched in this viewer — the
  // slides of one status must not send the view (or fetch viewers) twice.
  const seenIdsRef = useRef(new Set());
  const [paused, setPaused]               = useState(false);
  // Video playback errors fall back to a timed slide instead of hanging/skipping.
  const [videoFailed, setVideoFailed]     = useState(false);
  const [showViewers, setShowViewers]     = useState(false);
  const [reportVisible, setReportVisible] = useState(false);
  // Height of the bottom bar (reply / views+delete) — the caption sits just
  // above it instead of at a fixed offset that the bar overlapped.
  const [bottomBarH, setBottomBarH] = useState(0);
  const onBottomBarLayout = useCallback((e) => {
    const h = Math.round(e?.nativeEvent?.layout?.height || 0);
    setBottomBarH((prev) => (Math.abs(prev - h) > 1 ? h : prev));
  }, []);
  // Step 23 — "Share to my status" (reshare) for a status whose owner allowed it.
  const [reshareOpen, setReshareOpen]       = useState(false);
  const reshareAudience = useStatusAudience('contacts', { enabled: reshareOpen });
  const [reshareAllow, setReshareAllow]     = useState(false);
  const [reshareCaption, setReshareCaption] = useState('');
  const [reshareBusy, setReshareBusy]       = useState(false);
  const [reshareError, setReshareError]     = useState('');
  const [activeTab, setActiveTab]         = useState('views'); // 'views' | 'likes'
  const panelSlide = useRef(new Animated.Value(SH)).current;
  const [showReply, setShowReply]         = useState(false);
  const [replyText, setReplyText]         = useState('');
  const [sending, setSending]             = useState(false);
  const insets = useSafeAreaInsets();
  // The reply composer lives inside a <Modal>, which on Android renders in a
  // separate dialog window that does NOT inherit the activity's adjustResize.
  // So KeyboardAvoidingView can't lift it — we track the keyboard height
  // ourselves and offset the sheet above the keyboard manually.
  const [kbHeight, setKbHeight] = useState(0);
  const { isDarkMode } = useTheme();
  // Keep the system status bar (time/signal/battery) VISIBLE over the viewer.
  // The viewer is always dark, so while it's focused we force light icons on
  // a transparent, translucent bar; on blur/unmount we hand back the app's
  // theme style. Hiding the bar also left a black band over the display
  // cutout on Android, which made the dark-theme viewer look broken.
  useEffect(() => {
    const applyViewerBar = () => {
      StatusBar.setHidden(false, 'fade');
      StatusBar.setBarStyle('light-content', true);
      if (Platform.OS === 'android') {
        StatusBar.setTranslucent(true);
        StatusBar.setBackgroundColor('transparent', true);
      }
    };
    const restoreAppBar = () => {
      StatusBar.setHidden(false, 'fade');
      StatusBar.setBarStyle(isDarkMode ? 'light-content' : 'dark-content', true);
    };
    applyViewerBar();
    const focusSub = navigation.addListener('focus', applyViewerBar);
    const blurSub = navigation.addListener('blur', restoreAppBar);
    return () => {
      restoreAppBar();
      focusSub();
      blurSub();
    };
  }, [navigation, isDarkMode]);

  // Attached for the SCREEN's lifetime — deliberately NOT gated on showReply.
  // The reply input autoFocuses, so the keyboard's show event can fire before
  // a showReply-gated effect had attached its listener; the missed event left
  // kbHeight at 0 and the composer sat hidden BEHIND the keyboard ("keyboard
  // khul gaya par input box bottom pe hi reh gaya").
  useEffect(() => {
    const onShow = (e) => {
      const coords = e?.endCoordinates;
      // Prefer the reported height, but ALSO derive it from screenY (FULL-screen
      // height − keyboard top): Android in edge-to-edge mode reports height 0
      // for some translucent-Modal configurations, and screenY still holds.
      // Must use SCREEN_H (not window height SH) — screenY is in full-screen
      // coords, so window − screenY under-counted / went negative in edge-to-edge
      // and the lift collapsed to 0.
      const derived = coords?.screenY != null ? SCREEN_H - coords.screenY : 0;
      setKbHeight(Math.max(0, coords?.height ?? 0, derived));
    };
    const onHide = () => setKbHeight(0);
    const subs = [];
    if (Platform.OS === 'ios') {
      subs.push(Keyboard.addListener('keyboardWillShow', onShow));
      subs.push(Keyboard.addListener('keyboardWillHide', onHide));
    }
    // Android only emits the did* pair; kept on iOS too as a safety net for a
    // will* event missed during a modal presentation transition.
    subs.push(Keyboard.addListener('keyboardDidShow', onShow));
    subs.push(Keyboard.addListener('keyboardDidHide', onHide));
    return () => subs.forEach((s) => s.remove());
  }, []);
  // Opening the composer while the keyboard is ALREADY up (e.g. it never
  // animated away between two replies) fires no new show event — seed the
  // offset from the live keyboard metrics so the sheet starts lifted.
  useEffect(() => {
    if (!showReply) return;
    const m = typeof Keyboard.metrics === 'function' ? Keyboard.metrics() : null;
    if (m && m.height > 0) setKbHeight(m.height);
  }, [showReply]);
  const [hearts, setHearts]               = useState([]);
  // Mute toggle for video / audio statuses (top-right speaker icon). Default
  // to unmuted; the user can tap to silence — preference persists across
  // slides within the same viewer session.
  const [isMuted, setIsMuted]             = useState(false);
  // WhatsApp-style: hold the progress bar until the slide's media has actually
  // loaded, and show a blurred placeholder until then. Reset for every slide.
  const [mediaLoaded, setMediaLoaded]     = useState(false);
  // The spinner only appears if the media is genuinely slow. A re-opened
  // status paints from the expo-image cache within a frame or two, and showing
  // the spinner for that blink made seen statuses look like they reloaded.
  const [showSpinner, setShowSpinner]     = useState(false);

  const progressAnim = useRef(new Animated.Value(0)).current;
  const animRef      = useRef(null);
  const videoRef     = useRef(null);
  const socketRef    = useRef(null);
  const pausedRef    = useRef(false);

  const currentStatus = statuses[currentIndex];
  const reactionData  = currentStatus ? (reactionCache[String(currentStatus._id)] || {}) : {};

  // Media fields live under `mediaItems[0]` for OWN statuses (/my endpoint) but at
  // the TOP LEVEL of the status object for OTHER users' statuses (/feed endpoint
  // and the socket fan-out). Resolve from BOTH shapes so others' statuses render
  // and gate the progress bar correctly instead of being skipped over a blank.
  // Step 21: ONE reading of the slide (utils/statusContent) — type, urls,
  // file details — from both shapes.
  const currentContent = resolveStatusContent(currentStatus);
  const currentMediaType = currentStatus ? currentContent.kind : null;
  const currentMediaUrl = currentContent.mediaUrl || currentContent.thumbUrl || null;
  const currentThumbUrl = currentContent.thumbUrl || (currentMediaType === 'image' ? currentContent.mediaUrl : null) || null;
  // Video/audio need a REAL media url — a webp thumbnail fed into <Video>
  // errors instantly, which is exactly the "video status gets skipped" bug.
  const currentVideoUrl = currentContent.mediaUrl || null;
  const currentIsPlayable = currentContent.playable;
  const videoUnplayable = currentIsPlayable && (!currentVideoUrl || videoFailed);
  // Image slide with NO url at all (e.g. a pre-fix statusPreview snapshot that
  // stored null URLs) — render an "unavailable" card on a normal 5s timed
  // slide instead of an infinite black screen with a stuck progress bar.
  const imageUnrenderable = currentMediaType === 'image' && !currentMediaUrl && !currentThumbUrl;

  // ── Progress bar ─────────────────────────────────────────────────────────
  const startProgress = useCallback((duration) => {
    progressAnim.setValue(0);
    if (animRef.current) animRef.current.stop();
    animRef.current = Animated.timing(progressAnim, {
      toValue: 1,
      duration,
      useNativeDriver: false,
    });
    animRef.current.start(({ finished }) => {
      if (finished && !pausedRef.current) goNext();
    });
  }, []);

  // Video progress glide bookkeeping — the bar animates smoothly toward the
  // end over the video's REMAINING time and re-syncs against the real
  // playback position on every status update (buffering/seeks stay honest).
  const videoSyncRef = useRef({ active: false, startedAt: 0, fromPos: 0, durMs: 0 });

  useEffect(() => {
    if (mediaLoaded) { setShowSpinner(false); return undefined; }
    const t = setTimeout(() => setShowSpinner(true), 350);
    return () => clearTimeout(t);
  }, [mediaLoaded, currentIndex]);

  // Every slide starts "not loaded" so the bar waits for its own media.
  useEffect(() => {
    setMediaLoaded(false);
    setShowSpinner(false);
    setVideoFailed(false);
    animRef.current?.stop();
    progressAnim.setValue(0);
    videoSyncRef.current = { active: false, startedAt: 0, fromPos: 0, durMs: 0 };
  }, [currentIndex]);

  useEffect(() => {
    if (pausedRef.current) {
      animRef.current?.stop();
      return;
    }
    // Audio plays through the same player as video: wait for it, then play
    // to the end (Step 21).
    const isVideo = currentMediaType === 'video' || currentMediaType === 'audio';
    const needsMedia = currentMediaType === 'image' || isVideo;
    // A broken/missing video url falls back to a normal 5s timed slide (with
    // the thumbnail showing) — never an instant skip, never a forever-hang.
    if ((isVideo && videoUnplayable) || imageUnrenderable) {
      startProgress(STORY_DURATION);
      return () => animRef.current?.stop();
    }
    // WhatsApp behaviour: for image/video slides, DON'T advance the progress bar
    // until the media has actually loaded (onLoad / playback isLoaded). Hold it at
    // 0 so a slow-loading photo/video is never skipped over a blank screen.
    // Text / link / audio have nothing to wait for.
    if (needsMedia && !mediaLoaded) {
      animRef.current?.stop();
      progressAnim.setValue(0);
      return;
    }
    if (isVideo) {
      // Videos play to COMPLETION: the bar is driven by real playback
      // (onPlaybackStatusUpdate glide) and the slide advances ONLY on
      // didJustFinish. IMPORTANT: no animRef.stop() here and no cleanup —
      // this effect re-runs on mediaLoaded/paused flips and used to kill the
      // playback-driven animation the moment it started (bar looked frozen).
      return undefined;
    }
    startProgress(STORY_DURATION);
    return () => animRef.current?.stop();
  }, [currentIndex, paused, mediaLoaded, videoUnplayable, imageUnrenderable, currentMediaType]);

  // Safe back — always works even if StatusViewer is the root screen
  const safeGoBack = useCallback(() => {
    if (navigation.canGoBack()) {
      navigation.goBack();
    } else {
      navigation.navigate('ChatList');
    }
  }, [navigation]);

  // ── Navigate ──────────────────────────────────────────────────────────────
  // Note: navigation calls must NEVER happen inside a setState updater —
  // React may invoke the updater during render, which triggers
  // "Cannot update a component while rendering a different component"
  // and can also abort in-flight network requests (iOS surfaces this as ERR_NETWORK).
  // Reset the bar SYNCHRONOUSLY with the index change. The index-reset
  // useEffect runs AFTER the next paint, so navigating (especially BACK) left
  // one frame where the new current segment rendered with the OLD progress
  // value — the bar flashed full/partial and then jumped to 0 (broken-looking
  // UI when tapping back through statuses).
  const resetBarForSlideChange = useCallback(() => {
    animRef.current?.stop();
    progressAnim.setValue(0);
    videoSyncRef.current = { active: false, startedAt: 0, fromPos: 0, durMs: 0 };
  }, []);

  const goNext = useCallback(() => {
    setCurrentIndex(i => {
      if (i < statuses.length - 1) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        resetBarForSlideChange();
        return i + 1;
      }
      setTimeout(() => safeGoBack(), 0);
      return i;
    });
  }, [statuses.length, safeGoBack, resetBarForSlideChange]);

  const goPrev = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCurrentIndex(i => {
      if (i > 0) {
        resetBarForSlideChange();
        return i - 1;
      }
      setTimeout(() => safeGoBack(), 0);
      return i;
    });
  }, [safeGoBack, resetBarForSlideChange]);

  const pause  = useCallback(() => { pausedRef.current = true;  setPaused(true);  animRef.current?.stop(); }, []);
  const resume = useCallback(() => { pausedRef.current = false; setPaused(false); }, []);

  const openPanel = useCallback((tab) => {
    setActiveTab(tab);
    setShowViewers(true);
    pausedRef.current = true; setPaused(true); animRef.current?.stop();
    panelSlide.setValue(SH);
    Animated.timing(panelSlide, { toValue: 0, duration: 300, useNativeDriver: true }).start();
  }, [panelSlide]);

  const closePanel = useCallback(() => {
    Animated.timing(panelSlide, { toValue: SH, duration: 250, useNativeDriver: true }).start(() => {
      setShowViewers(false);
      pausedRef.current = false; setPaused(false);
    });
  }, [panelSlide]);

  // Ensure the current user's profile image is loaded for the "My Status"
  // header avatar — the profile slice may be empty if the user hasn't opened
  // the Profile/Settings screen this session.
  useEffect(() => {
    if (isMine && !profileData?.profileImage) {
      dispatch(profileDetail()).catch?.(() => {});
    }
  }, [isMine, profileData?.profileImage, dispatch]);

  // ── View + seed reactions on index change ──────────────────────────────────
  useEffect(() => {
    if (!currentStatus) return;
    const sid = String(currentStatus._id);
    if (seenIdsRef.current.has(sid)) return;
    seenIdsRef.current.add(sid);
    if (!isMine) {
      dispatch(viewStatusAction(currentStatus._id));
      dispatch(seedReactionCache({
        statusId:    String(currentStatus._id),
        myReaction:  currentStatus.myReaction   || null,
        likeCount:   currentStatus.likeCount    || 0,
        dislikeCount:currentStatus.dislikeCount || 0,
      }));
    } else {
      dispatch(fetchStatusViewers(currentStatus._id));
      dispatch(fetchStatusLikers(currentStatus._id));
    }
  }, [currentIndex, currentStatus?._id, isMine, dispatch]);

  // ── Pause auto-progress when app backgrounded ─────────────────────────────
  // Without this the progress timer keeps running while the user is in
  // another app, then snaps several slides forward on return.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        pausedRef.current = false; setPaused(false);
      } else {
        pausedRef.current = true;  setPaused(true);
        animRef.current?.stop();
      }
    });
    return () => sub.remove();
  }, []);

  // ── Socket listeners ──────────────────────────────────────────────────────
  useEffect(() => {
    const attach = () => {
      const socket = getSocket?.();
      if (!socket || socketRef.current === socket) return;

      const onExpired = ({ statusId }) => {
        dispatch(removeStatusFromSocket({ statusId }));
        // Don't call safeGoBack here — useEffect on `!currentStatus` handles
        // navigating back once the list becomes empty.
        setStatuses(prev => prev.filter(s => String(s._id) !== String(statusId)));
      };
      const onReactionUpdate = (payload) => dispatch(handleReactionUpdateFromSocket(payload));
      const onLikeAnim = ({ statusId }) => {
        if (currentStatus && String(statusId) === String(currentStatus._id)) {
          dispatch(triggerLikeAnimation({ statusId }));
        }
      };

      // Canonical backend event is `status:deleted` (colon); underscore
      // variants kept as legacy aliases.
      socket.on('status:deleted',        onExpired);
      socket.on('status_deleted',        onExpired);
      socket.on('status_expired',        onExpired);
      // Only owner needs live reaction counts via socket; viewer gets it from API response
      if (isMine) socket.on('status_reaction_update', onReactionUpdate);
      socket.on('status_like_animation', onLikeAnim);
      socketRef.current = socket;

      return () => {
        socket.off('status:deleted',        onExpired);
        socket.off('status_deleted',        onExpired);
        socket.off('status_expired',        onExpired);
        if (isMine) socket.off('status_reaction_update', onReactionUpdate);
        socket.off('status_like_animation', onLikeAnim);
      };
    };

    const cleanup  = attach();
    const interval = setInterval(() => { if (!socketRef.current) attach(); }, 2000);
    return () => { clearInterval(interval); cleanup?.(); socketRef.current = null; };
  }, [dispatch, currentStatus?._id, navigation]);

  // ── Floating hearts ───────────────────────────────────────────────────────
  useEffect(() => {
    if (!likeAnimationStatusId || !currentStatus) return;
    if (String(likeAnimationStatusId) !== String(currentStatus._id)) return;
    dispatch(clearLikeAnimation());
    const newHearts = Array.from({ length: HEART_COUNT }, (_, i) => ({
      id: Date.now() + i,
      delay: i * 120,
      x: 30 + Math.random() * (SW - 80),
    }));
    setHearts(h => [...h, ...newHearts]);
  }, [likeAnimationStatusId, currentStatus?._id, dispatch]);

  const removeHeart = useCallback((id) => {
    setHearts(h => h.filter(hh => hh.id !== id));
  }, []);

  // ── Handlers ──────────────────────────────────────────────────────────────
  const handleDelete = useCallback(() => {
    pause();
    Alert.alert(
      'Delete Status',
      currentStatus?.slideOf?.total > 1
        ? `These ${currentStatus.slideOf.total} files were posted together as one status, so all of them will be deleted for everyone.`
        : 'This status will be deleted for everyone.',
      [
        { text: 'Cancel', style: 'cancel', onPress: resume },
        {
          text: 'Delete', style: 'destructive',
          onPress: () => {
            dispatch(deleteStatusAction(currentStatus._id));
            dispatch(removeLocalStatus(currentStatus._id));
            setStatuses(prev => prev.filter(s => s._id !== currentStatus._id));
          },
        },
      ],
      { cancelable: false },
    );
  }, [currentStatus?._id, currentStatus?.slideOf?.total, dispatch, pause, resume, safeGoBack]);

  const handleReport = useCallback(() => {
    pause();
    setReportVisible(true);
  }, [pause]);

  const handleHide = useCallback(() => {
    dispatch(hideStatusAction(currentStatus._id));
    setStatuses(prev => prev.filter(s => s._id !== currentStatus._id));
  }, [currentStatus?._id, dispatch]);

  const reshareAllowed = canReshareStatus(currentStatus, { isMine, isBroadcast });
  const reshareHasMedia = !!(currentStatus?.mediaItems || []).some((m) => m?.mediaUrl);

  const openReshare = useCallback(() => {
    pause();
    // A multi-file status is one server status — start from its own caption.
    const original = (initialStatuses || []).find((st) => String(st?._id) === String(currentStatus?._id));
    setReshareCaption(String((original || currentStatus)?.caption || ''));
    setReshareAllow(false);
    setReshareError('');
    setReshareOpen(true);
  }, [pause, currentStatus, initialStatuses]);

  const closeReshare = useCallback(() => {
    if (reshareBusy) return;
    setReshareOpen(false);
    resume();
  }, [reshareBusy, resume]);

  const submitReshare = useCallback(async () => {
    if (!currentStatus?._id || reshareBusy) return;
    const err = audienceError(reshareAudience.audience);
    if (err) { setReshareError(err); return; }
    setReshareBusy(true);
    setReshareError('');
    try {
      await statusServices.reshareStatus(String(currentStatus._id), {
        ...audiencePayload(reshareAudience.audience),
        allowSharing: reshareAllow,
        ...(reshareHasMedia ? { caption: reshareCaption.trim() } : {}),
      });
      dispatch(fetchMyStatuses());
      if (Platform.OS === 'android') ToastAndroid.show('Shared to your status', ToastAndroid.SHORT);
      else Alert.alert('', 'Shared to your status');
      setReshareOpen(false);
      resume();
    } catch (e) {
      setReshareError(statusAudienceErrText(e, "Couldn't share this status"));
    } finally {
      setReshareBusy(false);
    }
  }, [currentStatus?._id, reshareBusy, reshareAudience.audience, reshareAllow, reshareHasMedia, reshareCaption, dispatch, resume]);

  const openOptions = useCallback(() => {
    pause();
    if (isMine) {
      if (Platform.OS === 'ios') {
        ActionSheetIOS.showActionSheetWithOptions(
          { options: ['Cancel', 'Delete Status', 'View Viewers'], cancelButtonIndex: 0, destructiveButtonIndex: 1 },
          (idx) => {
            // handleDelete/handleReport manage their own pause; resume for all other paths
            if (idx === 1) { handleDelete(); return; }
            if (idx === 2) { resume(); openPanel('views'); return; }
            resume(); // Cancel
          },
        );
      } else {
        Alert.alert('Status Options', '', [
          { text: 'Delete Status', style: 'destructive', onPress: handleDelete },
          { text: 'View Viewers', onPress: () => { resume(); openPanel('views'); } },
          { text: 'Cancel', style: 'cancel', onPress: resume },
        ], { cancelable: false });
      }
    } else {
      if (Platform.OS === 'ios') {
        const opts = reshareAllowed ? ['Cancel', 'Share to my status', 'Report'] : ['Cancel', 'Report'];
        ActionSheetIOS.showActionSheetWithOptions(
          { options: opts, cancelButtonIndex: 0, destructiveButtonIndex: opts.length - 1 },
          (idx) => {
            if (opts[idx] === 'Share to my status') { openReshare(); return; }
            if (opts[idx] === 'Report') { handleReport(); return; }
            resume(); // Cancel
          },
        );
      } else {
        Alert.alert('Status Options', '', [
          ...(reshareAllowed ? [{ text: 'Share to my status', onPress: openReshare }] : []),
          { text: 'Report', style: 'destructive', onPress: handleReport },
          { text: 'Cancel', style: 'cancel',     onPress: resume },
        ], { cancelable: false });
      }
    }
  }, [isMine, pause, resume, handleDelete, handleReport, openPanel, reshareAllowed, openReshare]);

  const handleReact = useCallback((reactionType) => {
    if (!currentStatus) return;
    // Optimistic flip first so the heart/icon updates instantly; the thunk's
    // .rejected handler rolls back from the snapshot if the request fails.
    dispatch(optimisticReact({ statusId: currentStatus._id, reactionType }));
    dispatch(reactToStatusAction({ statusId: currentStatus._id, reactionType }));
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
  }, [currentStatus?._id, dispatch]);

  const handleReply = useCallback(async () => {
    if (!replyText.trim() || !currentStatus) return;
    setSending(true);
    const body = replyText.trim();
    try {
      const res = await dispatch(replyToStatusAction({
        statusId: currentStatus._id,
        message:  body,
      })).unwrap();

      // Optimistically write the chat-side message into local SQLite so the
      // sender immediately sees it in their chat thread with the status
      // preview attached. Server has already created the canonical record;
      // this just keeps the local DB in sync without waiting for a sync round.
      try {
        // ESM default-export interop: a bare require() returns the module
        // namespace ({ default: ... }) — reading upsertMessage off it was
        // undefined, so this whole optimistic write silently no-oped and the
        // reply only appeared after the next (15s-throttled) sync round.
        const dbModule = require('../../services/ChatDatabase');
        const ChatDatabase = dbModule?.default || dbModule;
        const chatMessage = res?.data?.chatMessage;
        if (chatMessage && ChatDatabase?.upsertMessage) {
          const firstMedia = currentStatus?.mediaItems?.[0] || {};
          const canonicalId = String(chatMessage.messageId || chatMessage._id);
          await ChatDatabase.upsertMessage({
            // Key by the UUID messageId (realtime/sync canonical form) — the
            // Mongo _id form used to create a twin row when the echo landed.
            id:               canonicalId,
            serverMessageId:  canonicalId,
            mongoId:          chatMessage._id ? String(chatMessage._id) : null,
            clientMessageId:  chatMessage.clientMessageId || null,
            seq:              (chatMessage.seq != null && !Number.isNaN(Number(chatMessage.seq)))
              ? Number(chatMessage.seq) : null,
            chatId:           chatMessage.chatId,
            // The server response carries the authoritative senderId (us) —
            // the redux auth `user` shape isn't guaranteed to expose _id, and
            // String(undefined) produced "undefined", which made the bubble
            // fail the isMyMessage check and render LEFT (as a received
            // message). senderType pins the side explicitly either way.
            senderId:         String(chatMessage.senderId || user?._id || user?.id || ''),
            senderType:       'self',
            senderName:       user?.fullName || null,
            receiverId:       String(chatMessage.receiverId || userId || currentStatus.ownerId),
            text:             body,
            type:             'text',
            status:           'sent',
            timestamp:        Date.parse(chatMessage.createdAt) || Date.now(),
            createdAt:        chatMessage.createdAt || new Date().toISOString(),
            synced:           true,
            statusRef:        String(currentStatus._id),
            statusPreview:    chatMessage.statusPreview || {
              statusId:        String(currentStatus._id),
              ownerId:         String(currentStatus.ownerId || userId),
              ownerName:       userName || null,
              mediaType:       firstMedia.mediaType || 'text',
              mediaUrl:        firstMedia.mediaUrl || null,
              thumbnailUrl:    firstMedia.thumbnailUrl || firstMedia.mediaUrl || null,
              text:            currentStatus.caption || currentStatus.textContent || null,
              backgroundColor: currentStatus.bgColor || null,
              createdAt:       currentStatus.createdAt || null,
            },
          });
        }
      } catch (e) {
        // Local optimistic write is best-effort — chat will pick it up on sync
      }

      setReplyText('');
      setShowReply(false);
      resume();
    } catch {
      Alert.alert('Error', 'Could not send reply. Please try again.');
    } finally {
      setSending(false);
    }
  }, [replyText, currentStatus, dispatch, resume, user, userId, userName]);

  const onPlaybackStatusUpdate = useCallback((status) => {
    if (!status.isLoaded) {
      // Load error → flip to the timed-slide fallback (thumbnail + 5s),
      // never a silent instant skip and never a stuck bar.
      if (status.error) {
        setVideoFailed(true);
        setMediaLoaded(true);
      }
      return;
    }
    // Video is ready → release the hold (WhatsApp behaviour).
    setMediaLoaded(true);

    const durMs = Number(status.durationMillis || 0);
    if (durMs > 0) {
      const posMs = Number(status.positionMillis || 0);
      const pos   = Math.max(0, Math.min(1, posMs / durMs));
      const sync  = videoSyncRef.current;

      if (status.isPlaying && !pausedRef.current && !status.didJustFinish) {
        // Smooth glide: animate to 1 over the REMAINING video time, so the
        // bar moves continuously in perfect proportion to the video's length.
        // Re-anchor only when reality drifts (buffer stall, seek) — restarting
        // the animation on every 250ms tick would stutter.
        const expected = sync.active
          ? sync.fromPos + (Date.now() - sync.startedAt) / sync.durMs
          : -1;
        if (!sync.active || Math.abs(expected - pos) > 0.06) {
          animRef.current?.stop();
          progressAnim.setValue(pos);
          animRef.current = Animated.timing(progressAnim, {
            toValue: 1,
            duration: Math.max(50, durMs - posMs),
            easing: Easing.linear,
            useNativeDriver: false,
          });
          animRef.current.start();
          videoSyncRef.current = { active: true, startedAt: Date.now(), fromPos: pos, durMs };
        }
      } else if (!status.didJustFinish) {
        // Paused / buffering — freeze the bar at the honest position.
        if (sync.active) {
          animRef.current?.stop();
          videoSyncRef.current.active = false;
        }
        progressAnim.setValue(pos);
      }
    }

    if (status.didJustFinish) {
      animRef.current?.stop();
      videoSyncRef.current.active = false;
      progressAnim.setValue(1);
      goNext();
    }
  }, [goNext]);

  // Guard: if statuses list becomes empty (e.g. all expired), go back.
  // Must be in useEffect — calling navigation during render causes the
  // "Cannot update a component while rendering a different component" error.
  useEffect(() => {
    if (!currentStatus) safeGoBack();
  }, [currentStatus, navigation]);

  if (!currentStatus) return null;

  const displayName  = isMine ? (user?.fullName || 'My Status') : userName;
  // For "My Status" show the current user's real avatar in the header instead
  // of the app logo. The reliable source is the profile slice (same one the
  // Profile screen uses); fall back to whatever the auth slice happens to hold.
  // Run it through toSecureMediaUri so an http URL still loads on iOS (ATS).
  const displayImage = isMine
    ? (toSecureMediaUri(
        profileData?.profileImage
        || profileData?.profileImageThumbnailUrl
        || user?.profileImage
        || user?.profilePicture
        || user?.profilePic
        || user?.avatar
        || user?.image
      ) || null)
    : (toSecureMediaUri(
        userImage
        // Route param can be empty (opened from a caller that didn't have the
        // avatar hydrated yet) — fall back to the feed group in Redux, then to
        // owner fields stamped on the status documents themselves.
        || contactStatuses.find(c => String(c.userId) === String(userId))?.avatar
        || contactStatuses.find(c => String(c.userId) === String(userId))?.profileImage
        || currentStatus?.ownerAvatar
        || currentStatus?.owner?.profileImage
      ) || null);
  const likeActive = reactionData.myReaction === 'like';

  // Does the currently-visible slide play audio? Used to gate the mute icon.
  const currentSlideIsAudible = currentContent.audible && !videoUnplayable;

  // ── Render content ────────────────────────────────────────────────────────
  // Backend schema:  status.mediaItems[0].mediaType / mediaUrl
  //                  status.textContent  (text statuses)
  //                  status.bgColor      (text background)
  // There is NO top-level `type`, `text`, `backgroundColor`, or `mediaUrl`.
  const renderContent = () => {
    // Resolved from BOTH the nested (own) and top-level (others) shapes above.
    const statusType = currentMediaType;
    const mediaUrl   = toSecureMediaUri(currentMediaUrl);

    switch (statusType) {
      case 'text':
        return (
          <View style={[styles.textContent, { backgroundColor: currentStatus.bgColor || '#026158' }]}>
            <Text style={styles.textBody}>{currentStatus.textContent}</Text>
          </View>
        );
      case 'image': {
        const thumbUrl = toSecureMediaUri(currentThumbUrl);
        if (imageUnrenderable) {
          return (
            <View style={styles.unavailableWrap}>
              <Ionicons name="image-outline" size={44} color="rgba(255,255,255,0.45)" />
              <Text style={styles.unavailableText}>This status is no longer available</Text>
              {currentStatus.caption || currentStatus.textContent ? (
                <Text style={styles.unavailableCaption} numberOfLines={3}>
                  {currentStatus.caption || currentStatus.textContent}
                </Text>
              ) : null}
            </View>
          );
        }
        return (
          <View style={styles.mediaFill}>
            {/* Blurred low-res placeholder (WhatsApp blur-up) — visible until the
                full-resolution image finishes loading, then it clears sharp. */}
            {!mediaLoaded && thumbUrl ? (
              <ExpoImage
                source={cachedImageSource(thumbUrl)}
                style={StyleSheet.absoluteFill}
                contentFit="cover"
                cachePolicy="memory-disk"
                blurRadius={18}
                transition={0}
              />
            ) : null}
            {/* WhatsApp-style: media fills the whole screen edge-to-edge with
                `cover` — no black letterbox bars on the sides/top/bottom.
                expo-image keyed on the object path: status urls are presigned
                and re-signed on every fetch, so RN <Image> re-downloaded a
                status the user had already seen (spinner + bar stuck at 0). */}
            <ExpoImage
              source={cachedImageSource(mediaUrl)}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              cachePolicy="memory-disk"
              transition={0}
              onLoad={() => setMediaLoaded(true)}
              // Never hang the progress bar forever on a broken URL.
              onError={() => setMediaLoaded(true)}
            />
            {showSpinner && !mediaLoaded ? (
              <View
                style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}
                pointerEvents="none"
              >
                <ActivityIndicator color="#fff" size="large" />
              </View>
            ) : null}
          </View>
        );
      }
      case 'video': {
        const videoUrl = toSecureMediaUri(currentVideoUrl);
        const thumbUrl = toSecureMediaUri(currentThumbUrl);
        // Broken/missing video url → timed slide showing the poster (the
        // progress effect runs the 5s fallback). Never feed a thumbnail into
        // <Video> — it errors instantly and the slide got skipped.
        if (!videoUrl || videoFailed) {
          return (
            <View style={styles.mediaFill}>
              {thumbUrl ? (
                <ExpoImage source={cachedImageSource(thumbUrl)} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="memory-disk" />
              ) : null}
              <View
                style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}
                pointerEvents="none"
              >
                <Ionicons name="videocam-off" size={42} color="rgba(255,255,255,0.8)" />
              </View>
            </View>
          );
        }
        return (
          <View style={styles.mediaFill}>
            {/* Poster blur-up while the video buffers — same as images. */}
            {!mediaLoaded && thumbUrl ? (
              <ExpoImage
                source={cachedImageSource(thumbUrl)}
                style={StyleSheet.absoluteFill}
                contentFit="cover"
                cachePolicy="memory-disk"
                blurRadius={18}
                transition={0}
              />
            ) : null}
            {/* WhatsApp-style: video fills the whole screen edge-to-edge with
                `cover` — no black letterbox bars on the sides/top/bottom. */}
            <Video
              ref={videoRef}
              source={{ uri: videoUrl }}
              style={StyleSheet.absoluteFill}
              resizeMode={ResizeMode.COVER}
              shouldPlay={!paused}
              isLooping={false}
              isMuted={isMuted}
              progressUpdateIntervalMillis={250}
              onPlaybackStatusUpdate={onPlaybackStatusUpdate}
              onError={() => { setVideoFailed(true); setMediaLoaded(true); }}
              useNativeControls={false}
            />
            {showSpinner && !mediaLoaded ? (
              <View
                style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center' }]}
                pointerEvents="none"
              >
                <ActivityIndicator color="#fff" size="large" />
              </View>
            ) : null}
          </View>
        );
      }
      case 'audio': {
        const audioUrl = toSecureMediaUri(currentVideoUrl);
        const sizeLabel = formatStatusFileSize(currentContent.fileSize);
        return (
          <View style={[styles.textContent, styles.audioContent]}>
            <View style={styles.audioDisc}>
              <Ionicons name="musical-notes" size={52} color="#fff" />
            </View>
            <Text style={styles.audioLabel}>Audio</Text>
            {currentContent.fileName ? (
              <Text style={styles.fileMeta} numberOfLines={1}>{currentContent.fileName}</Text>
            ) : null}
            {videoUnplayable ? (
              <Text style={styles.fileMeta}>This audio can't be played</Text>
            ) : (
              <Ionicons
                name={paused ? 'play-circle' : 'pause-circle'}
                size={38}
                color="rgba(255,255,255,0.85)"
                style={styles.audioState}
              />
            )}
            {sizeLabel ? <Text style={styles.fileMetaDim}>{sizeLabel}</Text> : null}
            {/* Same player as video (expo-av plays audio files too), so the
                progress bar, pause and mute behave exactly like a video. */}
            {audioUrl && !videoFailed ? (
              <Video
                ref={videoRef}
                source={{ uri: audioUrl }}
                style={styles.hiddenPlayer}
                shouldPlay={!paused}
                isLooping={false}
                isMuted={isMuted}
                progressUpdateIntervalMillis={250}
                onPlaybackStatusUpdate={onPlaybackStatusUpdate}
                onError={() => { setVideoFailed(true); setMediaLoaded(true); }}
                useNativeControls={false}
              />
            ) : null}
            {showSpinner && !mediaLoaded && !videoUnplayable ? (
              <ActivityIndicator color="#fff" style={styles.audioSpinner} />
            ) : null}
          </View>
        );
      }
      case 'document': {
        const sizeLabel = formatStatusFileSize(currentContent.fileSize);
        const label = statusFileLabel(currentContent.fileName, currentContent.mimeType);
        return (
          <View style={[styles.textContent, styles.docContent]}>
            <View style={styles.docCard}>
              <View style={styles.docIcon}>
                <Ionicons name="document-text" size={34} color="#fff" />
                <Text style={styles.docExt}>{label}</Text>
              </View>
              <Text style={styles.docName} numberOfLines={2}>{currentContent.fileName || 'Document'}</Text>
              {sizeLabel ? <Text style={styles.fileMetaDim}>{sizeLabel}</Text> : null}
            </View>
          </View>
        );
      }
      case 'link': {
        // Pure visual card — the actual tap target is rendered AFTER the
        // touchZones overlay (see openLinkOverlay below) so navigation taps
        // don't swallow the Open Link button.
        return (
          <View style={styles.linkContent}>
            {currentStatus.ogMetadata?.image
              ? <Image source={{ uri: toSecureMediaUri(currentStatus.ogMetadata.image) }} style={styles.linkImage} resizeMode="cover" />
              : null
            }
            <View style={styles.linkBody}>
              <Text style={styles.linkTitle} numberOfLines={2}>
                {currentStatus.ogMetadata?.title || currentStatus.textContent}
              </Text>
              {currentStatus.ogMetadata?.description
                ? <Text style={styles.linkDesc} numberOfLines={3}>{currentStatus.ogMetadata.description}</Text>
                : null
              }
              {currentStatus.ogMetadata?.siteName
                ? <Text style={styles.linkSite} numberOfLines={1}>{currentStatus.ogMetadata.siteName}</Text>
                : null
              }
              <View style={styles.linkUrlRow}>
                <Ionicons name="link-outline" size={12} color="#60a5fa" style={{ marginRight: 4 }} />
                <Text style={styles.linkUrl} numberOfLines={1}>
                  {currentStatus.ogMetadata?.url || currentStatus.textContent}
                </Text>
              </View>
            </View>
          </View>
        );
      }
      default:
        // A type this app can't show (the helper already turned plain text
        // without a type into 'text'): say so on a normal timed slide — never
        // an endless spinner, and never dressed up as a text status.
        return (
          <View style={styles.unavailableWrap}>
            <Ionicons name="help-circle-outline" size={44} color="rgba(255,255,255,0.45)" />
            <Text style={styles.unavailableText}>This status can't be shown in this version of the app</Text>
            {/* caption has its own overlay below — only the body text here */}
            {currentStatus.textContent ? (
              <Text style={styles.unavailableCaption} numberOfLines={3}>{currentStatus.textContent}</Text>
            ) : null}
          </View>
        );
    }
  };

  // WhatsApp-style status bar strip: content starts BELOW the system bar, and
  // the strip takes the slide's colour — the text status background for text
  // slides, solid black (the dark-theme ground) for photos/videos/links.
  const isTextSlide = currentMediaType === 'text'
    || (!currentMediaType && !!currentStatus?.textContent);
  const statusBarTint = isTextSlide ? (currentStatus?.bgColor || '#026158') : '#000000';

  return (
    <View style={[styles.root, { paddingTop: insets.top, backgroundColor: statusBarTint }]}>

      {/* Content — wrapped so the absolute-fill media sits BELOW the system
          bar strip (absolute children ignore the root's paddingTop). */}
      <View style={styles.contentArea}>{renderContent()}</View>

      {/* Caption */}
      {currentStatus.caption && (
        <View
          style={[styles.captionOverlay, { bottom: (bottomBarH || Math.max(26, insets.bottom + 12) + 60) + 8 }]}
          pointerEvents="none"
        >
          <Text style={styles.captionText}>{currentStatus.caption}</Text>
        </View>
      )}

      {/* Floating hearts */}
      {hearts.map(h => (
        <FloatingHeart key={h.id} delay={h.delay} x={h.x} onDone={() => removeHeart(h.id)} />
      ))}

      {/* Tap zones — WhatsApp asymmetric: left 30% prev, right 70% next */}
      <View style={styles.touchZones}>
        <TouchableOpacity
          style={styles.leftZone}
          onPress={goPrev}
          onLongPress={pause}
          onPressOut={resume}
          activeOpacity={1}
        />
        <TouchableOpacity
          style={styles.rightZone}
          onPress={goNext}
          onLongPress={pause}
          onPressOut={resume}
          activeOpacity={1}
        />
      </View>

      {/* Open-link CTA — rendered AFTER touchZones so the navigation overlay
          doesn't steal the tap. Only shown for link-type statuses. */}
      {currentMediaType === 'link' && (() => {
        const linkHref = currentContent.linkUrl;
        if (!linkHref) return null;
        const openLink = () => {
          pause();
          Linking.openURL(linkHref).catch(() => Alert.alert('Cannot open link', linkHref));
        };
        return (
          <View style={styles.openLinkOverlay} pointerEvents="box-none">
            <TouchableOpacity
              style={styles.openLinkBtn}
              activeOpacity={0.85}
              onPress={openLink}
              accessibilityLabel="Open link"
            >
              <Ionicons name="open-outline" size={16} color="#fff" />
              <Text style={styles.openLinkBtnText}>Open Link</Text>
            </TouchableOpacity>
          </View>
        );
      })()}

      {/* Document "Open" — same placement as Open Link (above the tap zones).
          Opens the file in the phone's viewer/browser and pauses the story. */}
      {currentMediaType === 'document' && currentContent.mediaUrl ? (
        <View style={styles.openLinkOverlay} pointerEvents="box-none">
          <TouchableOpacity
            style={styles.openLinkBtn}
            activeOpacity={0.85}
            onPress={() => {
              pause();
              Linking.openURL(toSecureMediaUri(currentContent.mediaUrl))
                .catch(() => Alert.alert('Cannot open file', "This file can't be opened on this phone."));
            }}
            accessibilityLabel="Open document"
          >
            <Ionicons name="open-outline" size={16} color="#fff" />
            <Text style={styles.openLinkBtnText}>Open</Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Progress bars */}
      <View style={[styles.progressContainer, { top: insets.top + 6 }]}>
        {statuses.map((_, i) => (
          <View key={i} style={styles.progressTrack}>
            <Animated.View style={[styles.progressFill, {
              width: i < currentIndex
                ? '100%'
                : i === currentIndex
                  ? progressAnim.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] })
                  : '0%',
            }]} />
          </View>
        ))}
      </View>

      {/* Header */}
      <View style={[styles.header, { top: insets.top + 16 }]}>
        <TouchableOpacity onPress={() => safeGoBack()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={24} color="#fff" />
        </TouchableOpacity>

        {/* Avatar + name — tappable to open profile */}
        <TouchableOpacity
          style={styles.headerProfile}
          activeOpacity={0.8}
          onPress={() => {
            pause();
            if (isMine) {
              // Own status — go to the ProfileTab inside the bottom-tab
              // navigator. UserB is the "other user" profile screen and
              // doesn't make sense for the logged-in user.
              navigation.navigate('ChatList', { screen: 'ProfileTab' });
              return;
            }
            if (userId) {
              navigation.navigate('UserB', {
                item: { _id: userId, fullName: displayName, profileImage: displayImage },
              });
            }
          }}
        >
          <PersonAvatar
            userId={isMine ? (user?._id || user?.id) : userId}
            uri={displayImage}
            label={displayName}
            // My own name lives in the profile slice (same as the You tab);
            // the auth slice's user.fullName is often empty → "M" of "My Status".
            senderName={isMine ? (profileData?.fullName || user?.fullName) : null}
            size={38}
            style={{ marginRight: 10 }}
          />
          <View style={styles.headerText}>
            <View style={styles.headerNameRow}>
              <Text style={styles.headerName}>{displayName}</Text>
              {isBroadcast && (
                <View style={styles.headerVerified}>
                  <Ionicons name="checkmark-circle" size={15} color="#03b0a2" />
                </View>
              )}
            </View>
            <Text style={styles.headerTime}>
              {isBroadcast ? 'Official update' : ''}{isBroadcast ? '  ·  ' : ''}{timeAgo(currentStatus.createdAt)}
              {isResharedStatus(currentStatus) ? ' · Reshared' : ''}
            </Text>
          </View>
        </TouchableOpacity>

        {/* Mute toggle — only shown when the current slide has audio */}
        {currentSlideIsAudible && (
          <TouchableOpacity
            onPress={() => setIsMuted(m => !m)}
            style={styles.muteBtn}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityLabel={isMuted ? 'Unmute' : 'Mute'}
          >
            <Ionicons
              name={isMuted ? 'volume-mute' : 'volume-high'}
              size={20}
              color="#fff"
            />
          </TouchableOpacity>
        )}

        {/* Options: owner (delete / viewers) and others (share to my status /
            report). Official broadcasts have no menu, like the web app. */}
        {(isMine || !isBroadcast) && (
          <TouchableOpacity
            onPress={openOptions}
            style={styles.moreBtn}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityLabel="Status options"
          >
            <Ionicons name="ellipsis-vertical" size={20} color="#fff" />
          </TouchableOpacity>
        )}
      </View>

      {/* Bottom bar — WhatsApp-style: no dark scrim, no pill tabs */}
      {isMine ? (
        /* ── Owner bottom: single-row Views/Likes summary + delete ── */
        <View style={[styles.ownerBar, { paddingBottom: Math.max(26, insets.bottom + 12) }]} onLayout={onBottomBarLayout}>
          <TouchableOpacity
            style={styles.ownerSummary}
            activeOpacity={0.7}
            onPress={() => showViewers ? closePanel() : openPanel('views')}
            accessibilityLabel="Open viewers list"
          >
            <View style={styles.ownerStat}>
              <Ionicons name="eye" size={18} color="#fff" />
              <Text style={styles.ownerStatText}>
                {viewers?.viewCount ?? currentStatus.viewCount ?? 0}
              </Text>
            </View>
            <View style={styles.ownerStat}>
              <Ionicons
                name={(likers?.total ?? currentStatus.likeCount ?? 0) > 0 ? 'heart' : 'heart-outline'}
                size={18}
                color={(likers?.total ?? currentStatus.likeCount ?? 0) > 0 ? '#FF3B5C' : '#fff'}
              />
              <Text style={styles.ownerStatText}>
                {likers?.total ?? currentStatus.likeCount ?? 0}
              </Text>
            </View>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={handleDelete}
            style={styles.ownerIconBtn}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            accessibilityLabel="Delete status"
          >
            <Ionicons name="trash-outline" size={22} color="#fff" />
          </TouchableOpacity>
        </View>
      ) : (
        /* ── Viewer bottom: rounded reply + heart, no background scrim ── */
        <View style={[styles.viewerBar, { paddingBottom: Math.max(26, insets.bottom + 12) }]} onLayout={onBottomBarLayout}>
          {/* Reply: hidden entirely for official admin broadcasts; for normal
              statuses it respects the per-status allowReplies flag. */}
          {isBroadcast ? (
            <View style={styles.replySpacer} />
          ) : currentStatus?.allowReplies !== false ? (
            <TouchableOpacity
              style={styles.replyInputTrigger}
              activeOpacity={0.85}
              onPress={() => { pause(); setShowReply(true); }}
              accessibilityLabel={`Reply to ${displayName}`}
            >
              <Text style={styles.replyPlaceholder}>Reply…</Text>
            </TouchableOpacity>
          ) : (
            <View style={styles.replyInputTrigger}>
              <Text style={styles.replyPlaceholder}>Replies are off</Text>
            </View>
          )}
          {currentStatus?.allowReactions !== false && (
            <TouchableOpacity
              style={styles.reactBtn}
              onPress={() => handleReact('like')}
              accessibilityLabel={likeActive ? 'Unlike' : 'Like'}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            >
              <Ionicons
                name={likeActive ? 'heart' : 'heart-outline'}
                size={28}
                color={likeActive ? '#FF3B5C' : '#fff'}
              />
            </TouchableOpacity>
          )}
        </View>
      )}

      {/* Viewers / Likers bottom-sheet */}
      {showViewers && isMine && (
        <>
          {/* Backdrop — tap anywhere above the panel to dismiss */}
          <TouchableOpacity
            style={styles.panelBackdrop}
            activeOpacity={1}
            onPress={closePanel}
          />

          {/* Animated slide-up panel */}
          <Animated.View style={[styles.viewersList, { transform: [{ translateY: panelSlide }] }]}>
            {/* Drag handle / close tap */}
            <TouchableOpacity style={styles.viewersHandle} onPress={closePanel} activeOpacity={0.7}>
              <View style={styles.viewersHandleBar} />
            </TouchableOpacity>

            {/* Tab switcher */}
            <View style={styles.panelTabs}>
              <TouchableOpacity
                style={[styles.panelTab, activeTab === 'views' && styles.panelTabActive]}
                onPress={() => setActiveTab('views')}
              >
                <Text style={[styles.panelTabText, activeTab === 'views' && styles.panelTabTextActive]}>
                  Viewed · {viewers?.viewCount || 0}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.panelTab, activeTab === 'likes' && styles.panelTabActive]}
                onPress={() => setActiveTab('likes')}
              >
                <Text style={[styles.panelTabText, activeTab === 'likes' && styles.panelTabTextActive]}>
                  Liked · {likers?.total || 0}
                </Text>
              </TouchableOpacity>
            </View>

            {activeTab === 'views' ? (
              (() => {
                // Build a Set of userIds who liked, so even an older backend
                // that doesn't enrich /viewers with reactionType still gets a
                // heart rendered next to viewers who appear in the likers list.
                const likedSet = new Set(
                  (likers?.likedBy || []).map(l => String(l.userId || l._id || ''))
                );
                return (
                  <FlatList
                    data={viewers?.viewers || []}
                    keyExtractor={(item, i) => item?.viewerId?._id || item?.userId?._id || String(i)}
                    renderItem={({ item }) => {
                      const viewer = item.viewerId || item.userId;
                      const viewerIdStr = String(viewer?._id || viewer || '');
                      const liked = item.reactionType === 'like' || likedSet.has(viewerIdStr);
                      // Resolve label using local saved-contacts first, then
                      // server's phone field, then server-supplied name.
                      const serverName = viewer?.fullName || viewer?.userName;
                      const phone      = item.phone || viewer?.phone
                        || (viewer?.mobile?.code && viewer?.mobile?.number
                              ? `${viewer.mobile.code} ${viewer.mobile.number}`
                              : viewer?.mobile?.number);
                      // Contact privacy: the server already withholds the number
                      // for a viewer who hides it, and sends the handle instead.
                      const displayName = resolveContactName(
                        viewerIdStr, serverName, phone, peerPrivacyOf(viewer || item),
                      );
                      const openProfile = () => {
                        if (!viewerIdStr) return;
                        closePanel();
                        navigation.navigate('UserB', {
                          item: {
                            _id:          viewerIdStr,
                            fullName:     displayName,
                            profileImage: viewer?.profileImage || null,
                          },
                        });
                      };
                      return (
                        <TouchableOpacity
                          style={styles.viewerItem}
                          activeOpacity={0.7}
                          onPress={openProfile}
                          accessibilityLabel={`Open ${displayName}'s profile`}
                        >
                          <PersonAvatar
                            userId={viewerIdStr}
                            uri={viewer?.profileImage || null}
                            label={displayName}
                            senderName={serverName}
                            size={42}
                          />
                          <View style={{ flex: 1 }}>
                            <Text style={styles.viewerName}>{displayName}</Text>
                            <Text style={styles.viewerTime}>{timeAgo(item.viewedAt)}</Text>
                          </View>
                          {liked && (
                            <Ionicons name="heart" size={18} color="#FF3B5C" />
                          )}
                        </TouchableOpacity>
                      );
                    }}
                    ListEmptyComponent={<Text style={styles.noViewers}>No views yet</Text>}
                  />
                );
              })()
            ) : (
              <FlatList
                data={likers?.likedBy || []}
                keyExtractor={(item, i) => item?.userId || String(i)}
                renderItem={({ item }) => {
                  const likerIdStr = String(item?.userId || item?._id || '');
                  const phone      = item.phone
                    || (item.mobile?.code && item.mobile?.number
                          ? `${item.mobile.code} ${item.mobile.number}`
                          : item.mobile?.number);
                  const displayName = resolveContactName(
                    likerIdStr, item.name, phone, peerPrivacyOf(item),
                  );
                  const openProfile = () => {
                    if (!likerIdStr) return;
                    closePanel();
                    navigation.navigate('UserB', {
                      item: {
                        _id:          likerIdStr,
                        fullName:     displayName,
                        profileImage: item.avatar || null,
                      },
                    });
                  };
                  return (
                    <TouchableOpacity
                      style={styles.viewerItem}
                      activeOpacity={0.7}
                      onPress={openProfile}
                      accessibilityLabel={`Open ${displayName}'s profile`}
                    >
                      <PersonAvatar
                        userId={likerIdStr}
                        uri={item.avatar || null}
                        label={displayName}
                        senderName={item.name}
                        size={42}
                      />
                      <View style={{ flex: 1 }}>
                        <Text style={styles.viewerName}>{displayName}</Text>
                        <Text style={styles.viewerTime}>{timeAgo(item.likedAt)}</Text>
                      </View>
                      <Ionicons name="heart" size={18} color="#FF3B5C" />
                    </TouchableOpacity>
                  );
                }}
                ListEmptyComponent={<Text style={styles.noViewers}>No likes yet</Text>}
              />
            )}
          </Animated.View>
        </>
      )}

      {/* Reply modal — WhatsApp-style composer pinned above the keyboard */}
      <Modal visible={showReply} transparent statusBarTranslucent animationType="slide" onRequestClose={() => { setShowReply(false); resume(); }}>
        <View style={styles.replyModal}>
          {/* Tap anywhere on the dim backdrop to dismiss — status stays
              faintly visible behind it like WhatsApp does. */}
          <TouchableOpacity
            style={styles.replyBackdrop}
            activeOpacity={1}
            onPress={() => { setShowReply(false); resume(); }}
          />

          <View
            style={[
              styles.replySheet,
              // Lift above the keyboard when open; otherwise clear the nav bar.
              { marginBottom: kbHeight, paddingBottom: kbHeight > 0 ? 14 : insets.bottom + 14 },
            ]}
          >
            {/* Drag handle hints "swipe to dismiss" */}
            <View style={styles.replyHandle} />

            {/* "Replying to {name}" header strip with the status thumbnail
                so the recipient sees the context of what they're answering. */}
            <View style={styles.replyContext}>
              <View style={styles.replyContextThumb}>
                {currentStatus?.mediaItems?.[0]?.thumbnailUrl || currentStatus?.mediaItems?.[0]?.mediaUrl ? (
                  <Image
                    source={{ uri: toSecureMediaUri(currentStatus.mediaItems[0].thumbnailUrl || currentStatus.mediaItems[0].mediaUrl) }}
                    style={styles.replyContextThumbImg}
                  />
                ) : (
                  <View
                    style={[
                      styles.replyContextThumbImg,
                      styles.replyContextThumbFallback,
                      { backgroundColor: currentStatus?.bgColor || '#026158' },
                    ]}
                  >
                    <Ionicons name="chatbubble-ellipses" size={14} color="#fff" />
                  </View>
                )}
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.replyContextLabel}>Replying to</Text>
                <Text style={styles.replyContextName} numberOfLines={1}>{displayName}</Text>
              </View>
              <TouchableOpacity
                onPress={() => { setShowReply(false); resume(); }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              >
                <Ionicons name="close" size={20} color="rgba(255,255,255,0.7)" />
              </TouchableOpacity>
            </View>

            {/* Composer — emoji + pill input + green circular send (WhatsApp) */}
            <View style={styles.replyRow}>
              <View style={styles.replyInputPill}>
                <Ionicons name="happy-outline" size={22} color="rgba(255,255,255,0.55)" />
                <TextInput
                  style={styles.replyInput}
                  placeholder="Message"
                  placeholderTextColor="rgba(255,255,255,0.45)"
                  value={replyText}
                  onChangeText={setReplyText}
                  autoFocus
                  multiline
                  maxLength={500}
                />
              </View>
              <TouchableOpacity
                style={[
                  styles.replySend,
                  { opacity: replyText.trim() ? 1 : 0.55 },
                ]}
                onPress={handleReply}
                disabled={sending || !replyText.trim()}
                accessibilityLabel="Send reply"
              >
                {sending
                  ? <ActivityIndicator size="small" color="#fff" />
                  : <Ionicons name="send" size={18} color="#fff" />
                }
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      <StatusAudienceSheet
        visible={reshareOpen}
        onClose={closeReshare}
        title="Share to my status"
        audienceState={reshareAudience}
        allowSharing={reshareAllow}
        onAllowSharing={setReshareAllow}
        footer={(
          <View>
            {reshareError ? <Text style={styles.reshareError}>{reshareError}</Text> : null}
            <TouchableOpacity
              style={[styles.reshareBtn, reshareBusy && styles.reshareBtnBusy]}
              onPress={submitReshare}
              disabled={reshareBusy}
              accessibilityLabel="Share to my status"
            >
              {reshareBusy ? <ActivityIndicator color="#fff" /> : <Text style={styles.reshareBtnText}>Share</Text>}
            </TouchableOpacity>
          </View>
        )}
      >
        {(sheetColors) => (reshareHasMedia ? (
          <TextInput
            value={reshareCaption}
            onChangeText={setReshareCaption}
            placeholder="Add a caption…"
            placeholderTextColor="#8696A0"
            maxLength={500}
            style={[styles.reshareCaption, { color: sheetColors.txt }]}
            accessibilityLabel="Reshare caption"
          />
        ) : null)}
      </StatusAudienceSheet>

      <ReportBottomSheet
        visible={reportVisible}
        onClose={() => { setReportVisible(false); resume(); }}
        payload={{
          reportType: 'status',
          statusId: currentStatus?._id,
          reportedUserId: currentStatus?.ownerId || userId,
        }}
      />
    </View>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000000' },

  textContent: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 30 },
  textBody:    { fontSize: 24, color: '#fff', textAlign: 'center', fontFamily: 'Roboto-Medium', lineHeight: 34 },
  audioLabel:  { color: '#fff', marginTop: 12, fontSize: 16 },
  audioContent: { backgroundColor: '#2d3436' },
  audioDisc: {
    width: 120, height: 120, borderRadius: 60,
    backgroundColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center', justifyContent: 'center',
  },
  audioState: { marginTop: 18 },
  audioSpinner: { marginTop: 14 },
  hiddenPlayer: { width: 1, height: 1, opacity: 0, position: 'absolute' },
  fileMeta: { color: 'rgba(255,255,255,0.85)', fontSize: 14, marginTop: 8, paddingHorizontal: 32, textAlign: 'center' },
  fileMetaDim: { color: 'rgba(255,255,255,0.6)', fontSize: 12, marginTop: 6 },
  docContent: { backgroundColor: '#1f2a33' },
  docCard: {
    width: SW * 0.72,
    borderRadius: 18,
    paddingVertical: 28,
    paddingHorizontal: 20,
    backgroundColor: 'rgba(255,255,255,0.08)',
    alignItems: 'center',
  },
  docIcon: {
    width: 72, height: 84, borderRadius: 12,
    backgroundColor: '#3b82f6',
    alignItems: 'center', justifyContent: 'center',
  },
  docExt: { color: '#fff', fontSize: 11, fontWeight: '700', marginTop: 2 },
  docName: { color: '#fff', fontSize: 16, fontWeight: '600', marginTop: 14, textAlign: 'center' },
  // Kept for legacy references (e.g. link type if extended later).
  mediaContent:{ flex: 1, width: SW },
  // WhatsApp-style full-bleed media container. Absolutely fills the screen so
  // the image/video touches every edge (no side gaps, no letterbox bars).
  // All overlays (progress, header, caption, bars) render on top as siblings.
  mediaFill:   { ...StyleSheet.absoluteFillObject },
  contentArea: { flex: 1 },

  captionOverlay: {
    position: 'absolute', left: 12, right: 12,
    backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 12,
    paddingVertical: 10, paddingHorizontal: 14,
  },
  captionText:    { color: '#fff', fontSize: 15, textAlign: 'center' },

  // Tap zones — WhatsApp asymmetric (30 % prev / 70 % next)
  touchZones: { ...StyleSheet.absoluteFillObject, flexDirection: 'row' },
  leftZone:   { width: SW * 0.30 },
  rightZone:  { flex: 1 },

  // ── Progress bars — WhatsApp top edge ────────────────────────────────────
  progressContainer: { position: 'absolute', top: 6, left: 8, right: 8, flexDirection: 'row', gap: 3 },
  progressTrack:     { flex: 1, height: 2.5, backgroundColor: 'rgba(255,255,255,0.35)', borderRadius: 2, overflow: 'hidden' },
  progressFill:      { height: '100%', backgroundColor: '#fff', borderRadius: 2 },

  // ── Header — WhatsApp style: compact, transparent, text-shadow for legibility ──
  header: {
    position: 'absolute', top: 16, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12,
  },
  backBtn:       { padding: 4, marginRight: 6 },
  headerProfile: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  headerText:    { flex: 1 },
  headerNameRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  headerVerified: { marginLeft: 1 },
  headerName: {
    color: '#fff', fontSize: 16, fontFamily: 'Roboto-SemiBold',
    textShadowColor: 'rgba(0,0,0,0.55)',
    textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 3,
  },
  headerTime: {
    color: 'rgba(255,255,255,0.85)', fontSize: 12,
    marginTop: 1,
    textShadowColor: 'rgba(0,0,0,0.55)',
    textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 3,
  },
  moreBtn:     { padding: 8 },
  muteBtn:     { padding: 8, marginRight: 2 },
  deleteBtn:   { padding: 8 },

  // ── Owner bar — counts pill on the left, delete pill on the right ───────
  ownerBar: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingTop: 12, paddingBottom: 26,
    gap: 10,
  },
  // Tinted pill behind the views/likes counts so they stay legible on
  // bright media without darkening the whole bottom band.
  ownerSummary: {
    flexDirection: 'row', alignItems: 'center', gap: 18,
    paddingVertical: 10, paddingHorizontal: 12,
    backgroundColor: 'rgba(0,0,0,0.45)',
    borderRadius: 999,
  },
  ownerStat: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
  },
  ownerStatText: {
    color: '#fff', fontSize: 14, fontFamily: 'Roboto-SemiBold',
  },
  // Matching circular pill for the delete affordance — same surface tone
  // so the two controls read as one row visually.
  ownerIconBtn: {
    width: 40, height: 40, borderRadius: 20,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },

  // ── Panel tabs (inside slide-up sheet) — small caps + accent underline ───
  panelTabs:        {
    flexDirection: 'row', marginHorizontal: 4, marginBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.12)',
  },
  panelTab:         { flex: 1, paddingVertical: 14, alignItems: 'center' },
  panelTabActive:   { borderBottomWidth: 2, borderBottomColor: '#fff' },
  panelTabText:     {
    color: 'rgba(255,255,255,0.55)', fontSize: 11, fontFamily: 'Roboto-Bold',
    letterSpacing: 1.6, textTransform: 'uppercase',
  },
  panelTabTextActive: { color: '#fff' },

  // ── Viewer bar (non-owner) — WhatsApp style: transparent, rounded reply ──
  viewerBar: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 12, paddingTop: 10, paddingBottom: 26,
  },
  reactBtn:          { alignItems: 'center', paddingHorizontal: 6 },
  reactCount:        { color: '#fff', fontSize: 11, marginTop: 2 },
  // WhatsApp-style reply input: full-width rounded field with a left-aligned
  // "Reply…" placeholder. It LOOKS like a TextInput; tapping it opens the
  // composer modal whose real input autofocuses (keyboard slides up).
  replyInputTrigger: {
    flex: 1, marginRight: 10, height: 44,
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.35)',
    backgroundColor: 'rgba(0,0,0,0.45)',
    flexDirection: 'row',
    alignItems: 'center', justifyContent: 'flex-start',
    paddingHorizontal: 16,
  },
  replyPlaceholder: {
    color: 'rgba(255,255,255,0.7)', fontSize: 15, fontFamily: 'Roboto-Regular',
  },
  // Keeps the heart button pinned right when the reply trigger is hidden
  // (official admin broadcasts).
  replySpacer: { flex: 1 },

  // ── Viewers panel — editorial sheet ──────────────────────────────────────
  panelBackdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: 'transparent' },
  viewersList:   {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    height: SH * 0.58,
    backgroundColor: '#10171B',
    borderTopLeftRadius: 28, borderTopRightRadius: 28,
    paddingHorizontal: 22, paddingBottom: 32,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.08)',
  },
  viewersHandle:    { alignItems: 'center', paddingVertical: 14 },
  viewersHandleBar: { width: 40, height: 3, backgroundColor: 'rgba(255,255,255,0.3)', borderRadius: 2 },
  viewersTitle:     {
    color: '#fff', fontSize: 13, fontFamily: 'Roboto-Bold', marginBottom: 6,
    letterSpacing: 1.6, textTransform: 'uppercase',
  },
  viewerItem:   {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, gap: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.06)',
  },
  viewerName:   {
    color: '#fff', fontSize: 15, fontWeight: '500', marginBottom: 2,
    fontFamily: Platform.select({ ios: 'Georgia', android: 'serif', default: 'serif' }),
    letterSpacing: -0.2,
  },
  viewerTime:   {
    color: 'rgba(255,255,255,0.55)', fontSize: 11,
    fontFamily: Platform.select({ ios: 'Georgia', android: 'serif', default: 'serif' }),
    fontStyle: 'italic',
  },
  noViewers:    {
    color: 'rgba(255,255,255,0.45)', textAlign: 'center', paddingVertical: 32,
    fontSize: 13, letterSpacing: 0.3,
  },

  // Link status
  linkContent: { flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#1a1a2e', padding: 20 },
  linkImage:   { width: SW, height: 220 },
  unavailableWrap: {
    flex: 1,
    width: SW,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 40,
  },
  unavailableText: {
    color: 'rgba(255,255,255,0.75)',
    fontSize: 15,
    fontFamily: 'Roboto-Regular',
    marginTop: 12,
    textAlign: 'center',
  },
  unavailableCaption: {
    color: 'rgba(255,255,255,0.55)',
    fontSize: 13,
    fontFamily: 'Roboto-Regular',
    marginTop: 8,
    textAlign: 'center',
  },
  linkBody:    { padding: 20, width: '100%' },
  linkTitle:   { color: '#fff', fontSize: 18, fontFamily: 'Roboto-Bold', marginBottom: 8 },
  linkDesc:    { color: 'rgba(255,255,255,0.7)', fontSize: 14, marginBottom: 8 },
  linkUrlRow:  { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  linkUrl:     { color: '#60a5fa', fontSize: 12, flex: 1 },
  linkSite:    { color: 'rgba(255,255,255,0.7)', fontSize: 11, fontFamily: 'Roboto-Bold', marginBottom: 2 },
  // Centred floating CTA layered on top of the tap-zones overlay so the
  // navigation taps can't steal it. `pointerEvents: 'box-none'` on the
  // parent lets background taps still go through to the navigation zones.
  openLinkOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingBottom: 160, // sits above the bottom action bar
  },
  openLinkBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    backgroundColor: '#3b82f6',
    paddingHorizontal: 22, paddingVertical: 12,
    borderRadius: 24,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 6,
  },
  openLinkBtnText: { color: '#fff', fontSize: 14, fontFamily: 'Roboto-Bold' },

  // ── Reply modal — WhatsApp composer ──────────────────────────────────────
  replyModal:    { flex: 1, justifyContent: 'flex-end' },
  // Transparent backdrop — only catches taps to dismiss; the status stays
  // fully visible behind the composer (no dimming).
  replyBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'transparent',
  },
  // Floating composer sheet pinned to the bottom edge.
  replySheet: {
    backgroundColor: '#0B141A',           // WhatsApp dark chat bg
    borderTopLeftRadius: 18, borderTopRightRadius: 18,
    paddingHorizontal: 12,
    paddingTop: 10,
    // paddingBottom is applied inline (keyboard height vs. nav-bar inset).
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255,255,255,0.08)',
  },
  replyHandle: {
    alignSelf: 'center',
    width: 38, height: 4, borderRadius: 2,
    backgroundColor: 'rgba(255,255,255,0.22)',
    marginBottom: 12,
  },
  // "Replying to" context row — small thumb + label + close.
  replyContext: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 4, paddingBottom: 10, gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255,255,255,0.06)',
    marginBottom: 10,
  },
  replyContextThumb:    { width: 34, height: 34 },
  replyContextThumbImg: { width: 34, height: 34, borderRadius: 6, resizeMode: 'cover' },
  replyContextThumbFallback: { alignItems: 'center', justifyContent: 'center' },
  replyContextLabel:    { color: 'rgba(255,255,255,0.5)', fontSize: 11, marginBottom: 1 },
  replyContextName:     { color: '#fff', fontSize: 14, fontFamily: 'Roboto-SemiBold' },

  // Composer row: pill input + circular send (matches WhatsApp chat).
  replyRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: 4 },
  replyInputPill: {
    flex: 1,
    flexDirection: 'row', alignItems: 'flex-end',
    gap: 8,
    backgroundColor: '#1F2C33',
    borderRadius: 24,
    paddingHorizontal: 14, paddingVertical: Platform.OS === 'ios' ? 10 : 6,
    minHeight: 44,
    maxHeight: 130,
  },
  replyInput: {
    flex: 1,
    color: '#fff', fontSize: 15, lineHeight: 20,
    paddingVertical: Platform.OS === 'ios' ? 0 : 4,
    maxHeight: 110,
  },
  replySend: {
    width: 44, height: 44, borderRadius: 22,
    backgroundColor: '#03b0a2', alignItems: 'center', justifyContent: 'center',
    shadowColor: '#03b0a2', shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.35, shadowRadius: 6,
    elevation: 4,
  },
  reshareCaption: {
    borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10,
    backgroundColor: 'rgba(134,150,160,0.16)', fontSize: 15,
    marginBottom: 4,
  },
  reshareError: { color: '#f15c6d', fontSize: 12.5, marginTop: 8 },
  reshareBtn: {
    marginTop: 10, marginBottom: 4, height: 48, borderRadius: 24,
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#03b0a2',
  },
  reshareBtnBusy: { opacity: 0.6 },
  reshareBtnText: { color: '#fff', fontSize: 15, fontFamily: 'Roboto-SemiBold' },
});