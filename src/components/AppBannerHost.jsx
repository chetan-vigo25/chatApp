import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, AppState, Dimensions, PanResponder, Platform, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Audio } from 'expo-av';
import { useTheme } from '../contexts/ThemeContext';
import { useRealtimeChatStateRef } from '../contexts/RealtimeChatContext';
import ChatDatabase from '../services/ChatDatabase';
import ContactDatabase from '../services/ContactDatabase';
import { getSocket, isSocketConnected } from '../Redux/Services/Socket/socket';
import {
  getActiveChatFromRoute,
  getCurrentRouteSnapshot,
  navigationRef,
  subscribeNavigationSnapshot,
} from '../Redux/Services/navigationService';
import { subscribeSessionReset } from '../services/sessionEvents';
import { previewFor, buildNotificationModel } from '../firebase/notificationModel';
import { onlyDigits } from '../utils/savedContactName';
import {
  formatPhoneNumber, peerHidesContact, getPeerIdentity, handleFromRedactedName,
} from '../services/contactNameStore';
import { claimNotification, markNotified, releaseNotification, wasNotified } from '../firebase/notificationDedupe';
import { displayGroupedMessage, isMessageGroupingAvailable } from '../firebase/messageNotification';
import { translateNotificationBody } from './Translate';
import AppImage from './AppImage';
import { isChatLocked } from '../services/chatLockStore';
import { firstPhone } from '../utils/phoneText';

// Preload the notification sound once at module level
// Fallback only — the banner plays the DEVICE DEFAULT notification tone
// (user rule Aug-11). Android exposes it via the system content URI; if that
// fails (or on iOS, where the system tone isn't accessible), the bundled
// sound is used instead.
const FALLBACK_MESSAGE_SOUND = require('../../assets/sounds/message-sound-001.mp3');
const ANDROID_DEFAULT_NOTIFICATION_URI = 'content://settings/system/notification_sound';

// App icon shown in the banner's header row (mirrors the OS push header).
const APP_ICON = require('../../assets/icon.png');

const AUTO_DISMISS_MS = 4000;
// Absolute upper bound a banner may stay visible, regardless of interaction /
// dropped timers. Pure safety net — normal dismissal happens at AUTO_DISMISS_MS.
const MAX_VISIBLE_MS = 12000;
const ATTACH_RETRY_MS = 800;
const DND_KEYS = ['do_not_disturb', 'dnd_enabled', 'notifications_dnd_enabled'];

const normalizeId = (value) => {
  if (value == null) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    const candidate = value?._id || value?.id || value?.userId || value?.$oid || null;
    return candidate == null ? null : String(candidate);
  }
  return null;
};

const isTruthyString = (value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value === 1;
  if (typeof value !== 'string') return false;
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
};

const buildBannerModel = (payload = {}) => {
  // Route the banner CONTENT through the SAME canonical model the OS push uses
  // (firebase/notificationModel.buildNotificationModel) so the foreground in-app
  // banner and the background/killed push render identically — same title/body,
  // same media-preview text, same avatar and group rules. Before this the banner
  // had its own divergent copy of that logic.
  const model = buildNotificationModel(payload);

  // Legacy fallbacks for the few fields the canonical model doesn't carry, and
  // for routing-only payloads where it returns null.
  const notification = payload?.notificationData?.notification || {};
  const data = payload?.notificationData?.data || {};

  const chatId = model?.chatId
    || normalizeId(payload?.chatId)
    || normalizeId(data?.groupId || payload?.groupId);
  if (!chatId) return null;

  const isGroup = !!model?.isGroup;
  const groupId = model?.groupId || normalizeId(data?.groupId || payload?.groupId);

  // Bare preview WITHOUT the "Sender: " prefix — kept so a group banner's sender
  // prefix can be re-resolved against this device's own contacts in enqueueBanner.
  const lineBody = model?.lineBody
    || notification?.body || data?.text || payload?.text || '';

  return {
    id: String(payload?.notificationId || model?.messageId || payload?.messageId
      || `${chatId}_${payload?.timestamp || model?.timestamp || Date.now()}`),
    notificationId: payload?.notificationId || null,
    messageId: model?.messageId || payload?.messageId || null,
    chatId,
    groupId,
    senderId: model?.senderId || normalizeId(payload?.senderId),
    senderName: model?.senderName || data?.senderName || notification?.title
      || payload?.senderName || 'New Message',
    // Sender's number so this device can resolve its OWN saved-contact name and
    // fall back to the number when the sender isn't saved (matches the push).
    senderMobile: firstPhone(model?.senderMobile, data?.senderMobile, payload?.senderMobile),
    groupName: model?.groupName || data?.groupName || payload?.groupName
      || data?.chatName || payload?.chatName || '',
    groupAvatar: model?.groupAvatar || data?.groupAvatar || payload?.groupAvatar
      || data?.chatAvatar || payload?.chatAvatar || null,
    title: model?.title || notification?.title || 'New Message',
    body: model?.body || notification?.body || lineBody || '',
    lineBody,
    avatarUrl: model?.avatar || data?.profileImage || payload?.profileImage || null,
    timestamp: Number(payload?.timestamp || payload?.sentAt || model?.timestamp || Date.now()),
    isGroup,
    chatType: model?.chatType || (isGroup ? 'group' : 'private'),
    metadata: payload?.metadata || {},
    raw: payload,
  };
};

export default function WhatsAppBannerHost() {
  const { theme, isDarkMode } = useTheme();
  // Realtime state is read ONLY inside callbacks below, never during render,
  // so take the ref: this always-mounted host now re-renders zero times for
  // typing ticks, presence heartbeats and unread bumps.
  const realtimeStateRef = useRealtimeChatStateRef();
  const insets = useSafeAreaInsets();
  const [banner, setBanner] = useState(null);
  const [screenWidth, setScreenWidth] = useState(Dimensions.get('window').width);

  const translateY = useRef(new Animated.Value(-120)).current;
  const dragY = useRef(new Animated.Value(0)).current;
  const autoDismissRef = useRef(null);
  const attachTimerRef = useRef(null);
  // Backstops so a banner can NEVER get stuck on screen (the "K + blur card on
  // every screen until restart" bug): a guaranteed fallback for the exit
  // animation's dropped completion callback, and an absolute max-visible cap.
  const dismissFallbackRef = useRef(null);
  const maxVisibleRef = useRef(null);
  const dismissCurrentRef = useRef(null);
  const queueRef = useRef([]);
  const currentRef = useRef(null);
  const listenerSocketRef = useRef(null);
  const seenRef = useRef(new Set());
  const appStateRef = useRef(AppState.currentState);

  // Keep a ref to realtime state so socket handlers can read latest chatMap/currentUserId

  // Notification sound — preload once, reuse on every banner
  const soundRef = useRef(null);

  const playNotificationSound = useCallback(async () => {
    try {
      // Unload previous instance to avoid memory leak
      if (soundRef.current) {
        try { await soundRef.current.unloadAsync(); } catch {}
        soundRef.current = null;
      }
      await Audio.setAudioModeAsync({
        playsInSilentModeIOS: true,
        shouldDuckAndroid: true,
        staysActiveInBackground: false,
      });
      let sound = null;
      if (Platform.OS === 'android') {
        // Device default tone. Two constraints:
        //  - androidImplementation 'MediaPlayer': ExoPlayer (expo-av default)
        //    cannot open the settings content:// provider; MediaPlayer can.
        //  - downloadFirst false: expo-av otherwise tries to cache the
        //    content:// URI to a file first, which always fails.
        try {
          ({ sound } = await Audio.Sound.createAsync(
            { uri: ANDROID_DEFAULT_NOTIFICATION_URI },
            { shouldPlay: true, volume: 1.0, androidImplementation: 'MediaPlayer' },
            null,
            false
          ));
        } catch {
          sound = null;
        }
        if (!sound) {
          // Retry with the default player before giving up on the system tone.
          try {
            ({ sound } = await Audio.Sound.createAsync(
              { uri: ANDROID_DEFAULT_NOTIFICATION_URI },
              { shouldPlay: true, volume: 1.0 },
              null,
              false
            ));
          } catch {
            sound = null;
          }
        }
      }
      if (!sound) {
        // Last resort (and the iOS path — system tone isn't accessible from
        // JS there): bundled sound, so the banner is never silent.
        ({ sound } = await Audio.Sound.createAsync(FALLBACK_MESSAGE_SOUND, {
          shouldPlay: true,
          volume: 1.0,
        }));
      }
      soundRef.current = sound;
      // Auto-unload when playback finishes
      sound.setOnPlaybackStatusUpdate((status) => {
        if (status.didJustFinish) {
          sound.unloadAsync().catch(() => {});
          if (soundRef.current === sound) soundRef.current = null;
        }
      });
    } catch {}
  }, []);

  // Cleanup sound on unmount
  useEffect(() => {
    return () => {
      if (soundRef.current) {
        soundRef.current.unloadAsync().catch(() => {});
        soundRef.current = null;
      }
      if (dismissFallbackRef.current) { clearTimeout(dismissFallbackRef.current); dismissFallbackRef.current = null; }
      if (maxVisibleRef.current) { clearTimeout(maxVisibleRef.current); maxVisibleRef.current = null; }
    };
  }, []);

  const clearAutoDismiss = useCallback(() => {
    if (autoDismissRef.current) {
      clearTimeout(autoDismissRef.current);
      autoDismissRef.current = null;
    }
  }, []);

  const startAutoDismiss = useCallback(() => {
    clearAutoDismiss();
    autoDismissRef.current = setTimeout(() => {
      const current = currentRef.current;
      if (!current) return;
      dismissCurrent('timeout');
    }, AUTO_DISMISS_MS);
  }, [clearAutoDismiss]);

  const shouldRespectDnd = useCallback(async () => {
    try {
      const values = await AsyncStorage.multiGet(DND_KEYS);
      return values.some(([, value]) => isTruthyString(value));
    } catch {
      return false;
    }
  }, []);

  const shouldSuppressForActiveRoute = useCallback((item) => {
    const route = getCurrentRouteSnapshot();
    const active = getActiveChatFromRoute(route);

    if (active.routeName !== 'ChatScreen') {
      return false;
    }

    if (active.chatId && item.chatId && active.chatId === item.chatId) {
      return true;
    }

    // For group chats, also check if active chat matches the groupId
    if (active.chatId && item.groupId && active.chatId === item.groupId) {
      return true;
    }

    if (!active.chatId && active.peerUserId && item.senderId && active.peerUserId === item.senderId) {
      return true;
    }

    return false;
  }, []);

  const animateIn = useCallback(() => {
    translateY.setValue(-120);
    dragY.setValue(0);
    Animated.spring(translateY, {
      toValue: 0,
      useNativeDriver: true,
      damping: 16,
      stiffness: 220,
      mass: 0.9,
    }).start(() => {
      startAutoDismiss();
    });
  }, [dragY, startAutoDismiss, translateY]);

  const showNext = useCallback(() => {
    if (currentRef.current) return;
    if (queueRef.current.length === 0) return;

    while (queueRef.current.length > 0) {
      const next = queueRef.current.shift();
      if (!next) continue;
      if (shouldSuppressForActiveRoute(next)) {
        continue;
      }

      currentRef.current = next;
      setBanner(next);
      // Absolute backstop: force this banner away after MAX_VISIBLE_MS no matter
      // what (a dropped onPressOut, a cleared auto-dismiss, a swallowed animation
      // callback). Uses a ref to the latest dismissCurrent to avoid a dep cycle.
      if (maxVisibleRef.current) clearTimeout(maxVisibleRef.current);
      maxVisibleRef.current = setTimeout(() => {
        if (currentRef.current) dismissCurrentRef.current?.('max_visible');
      }, MAX_VISIBLE_MS);
      animateIn();
      // Arm the 4s auto-dismiss HERE — directly, not only inside animateIn's
      // entrance-animation completion callback. On iOS that native callback can
      // be dropped (app inactive/detached mid-animation), which left auto-dismiss
      // unarmed and the banner parked on screen. Arming it here guarantees the
      // normal 4s dismissal independent of the animation firing its callback.
      startAutoDismiss();
      return;
    }
  }, [animateIn, shouldSuppressForActiveRoute, startAutoDismiss]);

  const dismissCurrent = useCallback((reason = 'manual', onDone) => {
    clearAutoDismiss();
    if (maxVisibleRef.current) { clearTimeout(maxVisibleRef.current); maxVisibleRef.current = null; }
    // The state reset MUST NOT depend solely on the native animation's completion
    // callback — on iOS that callback can be dropped (app goes inactive/background
    // mid-animation, or the animated node detaches), which left `banner` set and
    // the blurred card stuck on every screen until an app restart. Run the reset
    // through a guarded `finish()` invoked by BOTH the animation callback AND a
    // guaranteed fallback timer, so whichever fires first clears the banner.
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (dismissFallbackRef.current) { clearTimeout(dismissFallbackRef.current); dismissFallbackRef.current = null; }
      dragY.setValue(0);
      currentRef.current = null;
      setBanner(null);
      if (typeof onDone === 'function') onDone(reason);
      requestAnimationFrame(() => {
        showNext();
      });
    };
    Animated.timing(translateY, {
      toValue: -130,
      duration: 180,
      useNativeDriver: true,
    }).start(finish);
    if (dismissFallbackRef.current) clearTimeout(dismissFallbackRef.current);
    dismissFallbackRef.current = setTimeout(finish, 320);
  }, [clearAutoDismiss, dragY, showNext, translateY]);

  // Keep a live ref to dismissCurrent so backstop timers (armed in showNext) can
  // call the latest version without creating a useCallback dependency cycle.
  useEffect(() => {
    dismissCurrentRef.current = dismissCurrent;
  }, [dismissCurrent]);

  // BULLETPROOF backstop — keyed on the RENDERED `banner` state, so it covers
  // EVERY path that can put a banner up (showNext, the same-chat in-place
  // `setBanner` update, or anything added later), not just the ones that arm
  // their own timer. Whenever a banner is on screen it is guaranteed to be torn
  // down after MAX_VISIBLE_MS regardless of dropped animation callbacks or
  // cleared auto-dismiss timers. This is what makes the stuck "K + blur" card
  // impossible: no set-path can escape a state-driven effect.
  useEffect(() => {
    if (!banner) return undefined;
    const killTimer = setTimeout(() => {
      clearAutoDismiss();
      if (dismissFallbackRef.current) { clearTimeout(dismissFallbackRef.current); dismissFallbackRef.current = null; }
      if (maxVisibleRef.current) { clearTimeout(maxVisibleRef.current); maxVisibleRef.current = null; }
      currentRef.current = null;
      setBanner(null);
      dragY.setValue(0);
      translateY.setValue(-120);
    }, MAX_VISIBLE_MS);
    return () => clearTimeout(killTimer);
  }, [banner, clearAutoDismiss, dragY, translateY]);

  // Is this chat currently muted FOR THIS USER? Checks the in-memory chatMap
  // first (cheap, kept fresh by mute:updated), then falls back to SQLite. A null
  // mute_until on a muted row = indefinite ("Always"); a past value has expired.
  const isMutedNow = useCallback(async (item) => {
    // muteUntil may be a number (live chatMap) or a string (SQLite TEXT) holding
    // either epoch ms ("253370764800000") or an ISO date. Coerce both robustly.
    const toMs = (v) => {
      if (v == null) return null;
      if (typeof v === 'number') return Number.isFinite(v) ? v : null;
      const s = String(v).trim();
      if (/^\d+$/.test(s)) return Number(s);
      const t = new Date(s).getTime();
      return Number.isFinite(t) ? t : null;
    };
    const isActive = (isMuted, muteUntil) => {
      if (!isMuted) return false;
      const until = toMs(muteUntil);
      return until == null || until > Date.now();
    };
    const id = item?.chatId || item?.groupId;
    if (!id) return false;
    const entry = realtimeStateRef.current?.chatMap?.[String(id)]
      || (item?.groupId ? realtimeStateRef.current?.chatMap?.[String(item.groupId)] : null);
    if (entry && entry.isMuted != null) {
      return isActive(entry.isMuted, entry.muteUntil);
    }
    try {
      const row = await ChatDatabase.getChatById(String(id));
      return row ? isActive(row.isMuted, row.muteUntil) : false;
    } catch {
      return false;
    }
  }, []);

  const enqueueBanner = useCallback(async (rawPayload) => {
    // Backgrounded (but still connected): the in-app banner has nowhere to
    // show, and the server sends NO push while this device holds a live socket
    // — so the message used to arrive completely silently and the user only
    // found it on the next app open. Raise the same WhatsApp-style tray
    // notification the push path builds; it shares the dedupe claim below, so a
    // push for the same message can't double it.
    const inBackground = appStateRef.current !== 'active';

    // Call-log entries (the in-thread "call" message the backend writes when a
    // call ends) still fan out as a normal message:new so the call bubble renders
    // in the thread — but they must NEVER raise a chat banner. Suppress here, the
    // single chokepoint every banner path funnels through.
    const msgType = rawPayload?.notificationData?.data?.messageType
      || rawPayload?.notificationData?.data?.type
      || rawPayload?.messageType
      || rawPayload?.type
      || 'text';
    if (String(msgType).toLowerCase() === 'call') return;

    const dndEnabled = await shouldRespectDnd();
    if (dndEnabled) return;

    const item = buildBannerModel(rawPayload);
    if (!item?.id || !item?.chatId) return;

    if (seenRef.current.has(item.id)) return;
    seenRef.current.add(item.id);

    // Cross-path dedupe: if a push already notified this messageId (common across
    // a background→foreground transition where the OS showed the push and the
    // socket then re-flushes the same message), suppress the banner. Keyed on
    // messageId so it matches what the OS push path claims; payloads without a
    // messageId fall back to the in-session seenRef guard above.
    //
    // This is only a READ. The CLAIM is taken further down, at the moment
    // something is actually rendered — every `return` between here and there
    // shows the user nothing, and a claim taken before them silences the OS
    // push for the same message for the next 60s. That is a message that
    // arrives with no banner and no notification at all.
    if (item.messageId && wasNotified(item.messageId)) return;

    // Only when the app is ON SCREEN: in the background the route snapshot is
    // whatever chat was last open, which must not silence its notifications.
    if (!inBackground && shouldSuppressForActiveRoute(item)) {
      return;
    }

    // ── Mute gate ──────────────────────────────────────────────────
    // WhatsApp-style mute suppresses the ALERT only (in-app banner + sound) for
    // THIS chat — the message has already been persisted + unread-bumped by the
    // realtime pipeline; we only withhold the notification here. Source of truth
    // is the local mute mirror (SQLite is_muted/mute_until), hydrated by
    // mute:sync / mute:updated. Lazy expiry: a timed mute that has passed no
    // longer suppresses. getChatById matches on chat_id OR group_id, so one
    // lookup covers both 1:1 and group banners.
    // A muted chat is suppressed on BOTH surfaces, so record the id as notified
    // even though nothing is shown — otherwise the push path (which has no mute
    // check of its own) would raise a tray notification for a chat the user
    // muted. This is the one `return` that deliberately keeps the claim.
    if (await isMutedNow(item)) {
      markNotified(item.messageId);
      return;
    }

    // ── Chat lock (Step 30) ─────────────────────────────────────────────
    // A locked chat's banner is "Locked chat / New message": no name, photo,
    // group name or text, and no saved-name lookup. The real names are kept
    // aside (never rendered) only so a tap still opens the right chat.
    const lockedChat = isChatLocked(item.chatId) || isChatLocked(item.groupId);
    if (lockedChat) {
      item._nav = {
        groupName: item.groupName, title: item.title, senderName: item.senderName, avatarUrl: item.avatarUrl,
      };
      Object.assign(item, {
        isLockedChat: true,
        senderName: 'Locked chat',
        title: 'Locked chat',
        body: 'New message',
        lineBody: 'New message',
        avatarUrl: null,
        groupName: '',
        groupAvatar: null,
      });
    }

    // ── Display-name resolution (matches the chat list AND the OS push) ─────
    // The sender is shown exactly as THIS DEVICE knows them, applying the
    // product rule:
    //   • saved / registered contact   → show the saved name
    //   • unsaved sender               → show the mobile number
    //   • mobile number missing        → fall back to whatever name we have
    // The device-saved contact name is authoritative (the chat list reads the
    // same contacts table) so the banner stays correct even when the server's
    // contact sync is stale. Best-effort: any failure keeps the canonical name.
    // Resolved inside the try below, needed after it to rebuild a group body
    // around the translated text.
    let groupSenderName = null;

    if (!lockedChat) try {
      const local = (item.senderId || item.senderMobile)
        ? await ContactDatabase.getContactDisplay({ userId: item.senderId, phone: item.senderMobile })
        : null;
      const localName = local?.fullName || null;

      const mobile = item.senderMobile ? String(item.senderMobile) : null;
      const rawName = (item.senderName && item.senderName !== 'New Message') ? item.senderName : null;
      // The server name can itself BE the mobile number (the backend uses it for
      // unsaved senders) — don't treat a bare number as a "registered" name.
      const serverRealName = rawName && (!mobile || onlyDigits(rawName) !== onlyDigits(mobile))
        ? rawName : null;

      // ONE rule: my saved name → the sender's NUMBER → only then any server
      // name. The server name is the sender's own account name (a push name);
      // promoting it above the number is what made banners show a name for
      // people the user never saved.
      // A sender who hides their details is their "@handle" and nothing else —
      // above my saved name and never their number (contactNameStore rule 1).
      // The server marks it by sending the handle AS the name.
      const redactedHandle = handleFromRedactedName(rawName);
      const liveHandle = getPeerIdentity(item.senderId)?.userName || null;
      const hiddenHandle = redactedHandle
        || (peerHidesContact(item.senderId) && liveHandle ? liveHandle : null);
      const resolvedName = (hiddenHandle ? `@${hiddenHandle}` : null)
        || localName
        || formatPhoneNumber(mobile)
        || serverRealName
        || item.senderName
        || 'New Message';
      groupSenderName = resolvedName;

      if (item.isGroup) {
        // Group: the title stays the group name — only the "Sender: " body
        // prefix uses the resolved sender name.
        if (resolvedName && resolvedName !== 'New Message') {
          item.body = `${resolvedName}: ${item.lineBody || ''}`.trim();
        }
      } else {
        item.senderName = resolvedName;
        item.title = resolvedName;
      }
      if (!item.avatarUrl && local?.profileImage) item.avatarUrl = local.profileImage;
    } catch {
      // keep whatever buildNotificationModel resolved
    }

    // ── Translated body ───────────────────────────────────────────────────
    //
    // The banner shows the sender's words in the language the reader picked —
    // the same translation the chat itself shows, out of the same cache, so the
    // banner and the chat can never disagree.
    //
    // Only `lineBody` (the bare message) goes through the translator. The
    // sender's NAME is re-attached afterwards: a name through a translator comes
    // back as a person who does not exist. Media previews are excluded inside
    // translateNotificationBody — those are our words, not the sender's.
    //
    // Bounded by a deadline, so a slow translation can never delay the banner;
    // it just shows the original instead.
    if (!lockedChat) try {
      const translated = await translateNotificationBody(item.lineBody, {
        messageType: item.messageType,
      });
      if (translated) {
        item.lineBody = translated;
        item.body = (item.isGroup && groupSenderName && groupSenderName !== 'New Message')
          ? `${groupSenderName}: ${translated}`.trim()
          : translated;
      }
    } catch {
      // keep the original text
    }

    if (inBackground) {
      // Tray notification instead of the (invisible) banner. notifee owns the
      // sound here, so don't play our own on top of it.
      if (item.messageId && !claimNotification(item.messageId)) return;
      let shown = false;
      try { shown = await displayGroupedMessage(item); } catch (_) { /* best effort */ }
      // displayGroupedMessage returns false when it rendered nothing (no
      // notifee, no chatId, empty preview, a rejected displayNotification).
      // Hand the claim back so the push path can still announce the message.
      if (!shown && item.messageId) releaseNotification(item.messageId);
      return;
    }

    // The banner is about to be shown — now the claim is real, so a push for
    // the same message doesn't stack an OS notification on top of it.
    if (item.messageId && !claimNotification(item.messageId)) return;

    // Play notification sound for every new banner
    playNotificationSound();

    if (currentRef.current?.chatId && currentRef.current.chatId === item.chatId) {
      currentRef.current = item;
      setBanner(item);
      startAutoDismiss();
      return;
    }

    const existingIndex = queueRef.current.findIndex((entry) => entry.chatId === item.chatId);
    if (existingIndex >= 0) {
      queueRef.current[existingIndex] = item;
    } else {
      queueRef.current.push(item);
    }

    showNext();
  }, [shouldRespectDnd, shouldSuppressForActiveRoute, showNext, startAutoDismiss, playNotificationSound, isMutedNow]);

  const handleBannerPress = useCallback(() => {
    const current = currentRef.current;
    if (!current) return;

    dismissCurrent('navigate', () => {
      if (!navigationRef.isReady()) return;

      if (current.isGroup) {
        // Navigate as group chat — pass item with group metadata so ChatScreen/useChatLogic recognizes it
        navigationRef.navigate('ChatScreen', {
          item: {
            chatId: current.chatId,
            _id: current.chatId,
            chatType: 'group',
            isGroup: true,
            groupId: current.groupId || current.chatId,
            chatName: current._nav?.groupName || current._nav?.title || current.groupName || current.title || 'Group',
            chatAvatar: current.groupAvatar || null,
            group: {
              _id: current.groupId || current.chatId,
              name: current._nav?.groupName || current._nav?.title || current.groupName || current.title || 'Group',
              avatar: current.groupAvatar || null,
            },
          },
        });
      } else {
        // Navigate as 1-on-1 chat
        navigationRef.navigate('ChatScreen', {
          chatId: current.chatId,
          user: {
            _id: current.senderId,
            fullName: current._nav?.senderName || current.senderName,
            profileImage: current._nav?.avatarUrl || current.avatarUrl || null,
          },
        });
      }
    });
  }, [dismissCurrent]);

  const panResponder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, gestureState) => Math.abs(gestureState.dy) > 8,
    onPanResponderGrant: () => {
      clearAutoDismiss();
    },
    onPanResponderMove: (_, gestureState) => {
      if (gestureState.dy < 0) {
        dragY.setValue(gestureState.dy);
      }
    },
    onPanResponderRelease: (_, gestureState) => {
      if (gestureState.dy < -42 || gestureState.vy < -0.65) {
        dismissCurrent('swipe');
        return;
      }

      Animated.spring(dragY, {
        toValue: 0,
        useNativeDriver: true,
        damping: 16,
        stiffness: 180,
      }).start(() => startAutoDismiss());
    },
    onPanResponderTerminate: () => {
      Animated.spring(dragY, {
        toValue: 0,
        useNativeDriver: true,
      }).start(() => startAutoDismiss());
    },
  }), [clearAutoDismiss, dismissCurrent, dragY, startAutoDismiss]);

  useEffect(() => {
    const onAppState = (next) => {
      appStateRef.current = next;
      if (next !== 'active') {
        // Hard-clear any visible banner on leaving the foreground. A transient
        // message banner must never survive a background→foreground cycle: the
        // exit-animation callback that normally clears it can be dropped while
        // backgrounding, which is exactly what left the blurred "K" card stuck on
        // every screen until a restart. Dropping a stale banner here is harmless.
        clearAutoDismiss();
        if (dismissFallbackRef.current) { clearTimeout(dismissFallbackRef.current); dismissFallbackRef.current = null; }
        if (maxVisibleRef.current) { clearTimeout(maxVisibleRef.current); maxVisibleRef.current = null; }
        if (currentRef.current) {
          currentRef.current = null;
          setBanner(null);
          dragY.setValue(0);
          translateY.setValue(-120);
        }
      } else if (currentRef.current) {
        startAutoDismiss();
      }
    };

    const appSub = AppState.addEventListener('change', onAppState);
    return () => appSub.remove();
  }, [clearAutoDismiss, startAutoDismiss]);

  useEffect(() => {
    const unsubscribeNav = subscribeNavigationSnapshot(() => {
      const current = currentRef.current;
      if (!current) return;
      if (shouldSuppressForActiveRoute(current)) {
        dismissCurrent('route_match');
      }
    });

    const unsubscribeReset = subscribeSessionReset(() => {
      queueRef.current = [];
      currentRef.current = null;
      setBanner(null);
      clearAutoDismiss();
      dragY.setValue(0);
      translateY.setValue(-120);
      seenRef.current.clear();
    });

    return () => {
      unsubscribeNav();
      unsubscribeReset();
    };
  }, [clearAutoDismiss, dismissCurrent, dragY, shouldSuppressForActiveRoute, translateY]);

  useEffect(() => {
    const onDimensionChange = ({ window }) => {
      setScreenWidth(window.width);
    };
    const dimensionSub = Dimensions.addEventListener('change', onDimensionChange);
    return () => {
      dimensionSub?.remove?.();
    };
  }, []);

  useEffect(() => {
    // 1-on-1 messages arrive as `message:new` / `message:received` — the events
    // the backend actually emits (and RealtimeChatContext consumes). The old
    // binding to `notification:message:new` never fired because nothing emits it,
    // so direct-message banners never showed. Transform the raw message payload
    // into the banner shape here (mirrors groupMessageHandler).
    const directMessageHandler = (payload) => {
      // Mirror RealtimeChatContext.normalizeMessagePayload: the actual message may
      // be nested under `message`/`data`, and chatId can arrive as `roomId`/`chat`.
      // This handler previously read only `data.chatId`, so 1-1 payloads that nested
      // the message or used a roomId/chat alias were silently dropped (no banner),
      // while groups still worked because groupId sits at the top level.
      const source = payload?.data || payload;
      const data = source?.message || source?.data || source;

      // Groups are handled by groupMessageHandler; only treat as group when the
      // message explicitly targets a group (chatType 'group' AND a groupId), so a
      // 1-on-1 message that merely references a groupId isn't dropped.
      if ((data?.chatType === 'group' || source?.chatType === 'group')
        && (data?.groupId || source?.groupId)) return;

      const chatId = data?.chatId || data?.roomId || data?.chat
        || source?.chatId || source?.roomId || source?.chat;
      const senderId = data?.senderId || data?.sender?._id || data?.sender?.id
        || source?.senderId || source?.from;
      if (!chatId) return;

      // Skip our own messages.
      const currentUserId = realtimeStateRef.current?.currentUserId;
      if (currentUserId && senderId && String(senderId) === String(currentUserId)) return;

      // `senderName` is already receiver-resolved by the backend (saved name →
      // "@handle" when they hide their number → number). The rest are fallbacks
      // for older payloads; a bare handle gets its "@" so it never reads as a name.
      const senderHandle = data?.sender?.userName || data?.sender?.username || null;
      const senderName = data?.senderName || data?.sender?.fullName || data?.sender?.name
        || (senderHandle ? `@${senderHandle}` : null)
        || source?.senderName || 'New Message';
      // Backend attaches the receiver-resolved number on the receiver-bound emit
      // as `senderMobile` so this device can show it for an unsaved sender.
      const senderMobile = firstPhone(data?.senderMobile, source?.senderMobile);
      const avatar = data?.sender?.profileImage || data?.sender?.profileImageUrl
        || data?.profileImage || data?.senderProfileImage || data?.senderImage
        || source?.profileImage || null;

      // Preview text per message type (WhatsApp-style) — shared with the OS push
      // path so the banner and the notification show identical text.
      const messageType = data?.messageType || data?.type || 'text';
      const bodyText = previewFor(messageType, data?.text || data?.content || '');

      enqueueBanner({
        messageId: data?.messageId || data?._id,
        chatId,
        senderId,
        senderName,
        senderMobile,
        chatType: 'private',
        isGroup: false,
        text: bodyText,
        profileImage: avatar,
        timestamp: data?.timestamp || data?.sentAt || data?.createdAt || Date.now(),
        notificationData: {
          notification: { title: senderName, body: bodyText },
          data: { ...data, chatType: 'private', senderName, senderMobile, profileImage: avatar },
        },
      });
    };

    // Handler for group:message:received / group:message:new — look up names from chatMap
    const groupMessageHandler = (payload) => {
      const data = payload?.data || payload;
      const groupId = data?.groupId;
      if (!groupId) return;

      // Skip groups the user has left or been removed from — no banner for an ex-member.
      const inactiveGroupIds = realtimeStateRef.current?.inactiveGroupIds || {};
      if (inactiveGroupIds[String(groupId)] || (data?.chatId && inactiveGroupIds[String(data.chatId)])) return;

      // Skip own messages
      const currentUserId = realtimeStateRef.current?.currentUserId;
      if (currentUserId && data?.senderId && String(data.senderId) === String(currentUserId)) return;

      // Look up group name and sender name from chatMap
      const chatMap = realtimeStateRef.current?.chatMap || {};
      const groupEntry = chatMap[groupId] || chatMap[data?.chatId] || {};
      const groupName = groupEntry?.chatName || groupEntry?.group?.name || groupEntry?.groupName || data?.groupName || '';
      const groupAvatar = groupEntry?.chatAvatar || groupEntry?.group?.avatar || groupEntry?.groupAvatar || data?.groupAvatar || null;

      // Look up sender name from group members/participants
      let senderName = data?.senderName || '';
      if (!senderName && data?.senderId) {
        const members = Array.isArray(groupEntry?.members) ? groupEntry.members : (Array.isArray(groupEntry?.participants) ? groupEntry.participants : []);
        const member = members.find((m) => {
          const mId = normalizeId(m?.userId || m?._id || m?.id);
          return mId && String(mId) === String(data.senderId);
        });
        senderName = member?.fullName || member?.username || member?.name || '';
      }

      // Build preview text based on message type — shared with the OS push path
      // so the banner and the notification show identical text.
      const messageType = data?.messageType || 'text';
      const bodyText = previewFor(messageType, data?.text || '');

      const senderPrefix = senderName ? `${senderName}: ` : '';

      enqueueBanner({
        messageId: data?.messageId || data?._id,
        chatId: data?.chatId || groupId,
        groupId,
        senderId: data?.senderId,
        senderName: senderName || 'New Message',
        chatType: 'group',
        isGroup: true,
        groupName,
        groupAvatar,
        text: bodyText,
        timestamp: data?.timestamp || data?.sentAt || Date.now(),
        notificationData: {
          notification: {
            title: groupName || 'Group',
            body: `${senderPrefix}${bodyText}`,
          },
          data: {
            ...data,
            isGroup: 'true',
            chatType: 'group',
            senderName,
            groupName,
            groupAvatar,
          },
        },
      });
    };

    const attach = () => {
      const socket = getSocket();
      if (!socket || !isSocketConnected()) {
        return false;
      }

      if (listenerSocketRef.current === socket) {
        return true;
      }

      if (listenerSocketRef.current) {
        listenerSocketRef.current.off('message:new', directMessageHandler);
        listenerSocketRef.current.off('message:received', directMessageHandler);
        listenerSocketRef.current.off('group:message:received', groupMessageHandler);
        listenerSocketRef.current.off('group:message:new', groupMessageHandler);
      }

      socket.on('message:new', directMessageHandler);
      socket.on('message:received', directMessageHandler);
      socket.on('group:message:received', groupMessageHandler);
      socket.on('group:message:new', groupMessageHandler);
      listenerSocketRef.current = socket;
      return true;
    };

    attach();
    attachTimerRef.current = setInterval(attach, ATTACH_RETRY_MS);

    return () => {
      clearAutoDismiss();
      if (attachTimerRef.current) {
        clearInterval(attachTimerRef.current);
        attachTimerRef.current = null;
      }
      if (listenerSocketRef.current) {
        listenerSocketRef.current.off('message:new', directMessageHandler);
        listenerSocketRef.current.off('message:received', directMessageHandler);
        listenerSocketRef.current.off('group:message:received', groupMessageHandler);
        listenerSocketRef.current.off('group:message:new', groupMessageHandler);
        listenerSocketRef.current = null;
      }
    };
  }, [clearAutoDismiss, enqueueBanner]);

  if (!banner) return null;

  const topOffset = Math.max(insets.top + 4, Platform.OS === 'android' ? 10 : 8);

  // System-notification palette (matches the Android push card): near-white
  // card + dark text in light theme, dark-gray card + light text in dark theme.
  const cardBg = isDarkMode ? '#2A2A2E' : '#FFFFFF';
  const primaryText = isDarkMode ? '#F2F2F2' : '#1C1B1F';
  const secondaryText = isDarkMode ? '#B8B8BD' : '#5F5B66';

  const BannerBody = (
    <View
      style={{
        borderRadius: 26,
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 14,
        overflow: 'hidden',
        backgroundColor: cardBg,
        shadowColor: theme.colors.shadow,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.22,
        shadowRadius: 18,
        elevation: 8,
      }}
    >
      {/* Header row — mirrors the OS push: app icon, "TalksTry • now", bell */}
      <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 8 }}>
        <AppImage
          source={APP_ICON}
          style={{ width: 16, height: 16, borderRadius: 8, marginRight: 6 }}
          resizeMode="cover"
        />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: secondaryText, fontFamily: 'Roboto-Medium', fontSize: 12 }}>
          TalksTry
        </Text>
        <Text style={{ color: secondaryText, fontFamily: 'Roboto-Regular', fontSize: 12 }}>
          {'  •  now  🔔'}
        </Text>
      </View>

      {/* Content row — avatar + title + body, like the expanded push */}
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        <View style={{ width: 42, height: 42, borderRadius: 21, overflow: 'hidden', marginRight: 12, backgroundColor: theme.colors.themeColor, alignItems: 'center', justifyContent: 'center' }}>
          {banner.avatarUrl ? (
            <AppImage source={{ uri: banner.avatarUrl }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
          ) : (
            <Text style={{ color: theme.colors.textWhite, fontFamily: 'Roboto-SemiBold', fontSize: 16 }}>
              {(banner.senderName || 'U').charAt(0).toUpperCase()}
            </Text>
          )}
        </View>

        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={{ color: primaryText, fontFamily: 'Roboto-SemiBold', fontSize: 14.5 }}>
            {banner.title || banner.senderName}
          </Text>
          <Text numberOfLines={2} style={{ marginTop: 1, color: primaryText, fontSize: 13.5, fontFamily: 'Roboto-Regular', opacity: 0.85 }}>
            {banner.body || 'New message'}
          </Text>
        </View>
      </View>
    </View>
  );

  return (
    <Animated.View
      pointerEvents="box-none"
      style={{
        position: 'absolute',
        top: topOffset,
        left: 10,
        right: 10,
        width: screenWidth - 20,
        zIndex: 9999,
        transform: [{ translateY }, { translateY: dragY }],
      }}
      {...panResponder.panHandlers}
    >
      <TouchableOpacity
        activeOpacity={0.96}
        onPressIn={clearAutoDismiss}
        onPressOut={startAutoDismiss}
        onPress={handleBannerPress}
      >
        {BannerBody}
      </TouchableOpacity>
    </Animated.View>
  );
}