import React, { useState, useEffect, useCallback } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  Dimensions,
  StyleSheet,
  StatusBar,
  Linking,
  ScrollView,
  Switch,
  Alert,
} from "react-native";
import { useDispatch, useSelector } from "react-redux";
import { useTheme } from "../../contexts/ThemeContext";
import { useRealtimeChatActions, useRealtimeChatLists } from "../../contexts/RealtimeChatContext";
import { profileServices } from "../../Redux/Services/Profile/Profile.Services";
import { blockUser, unblockUser } from "../../Redux/Reducer/Block/Block.reducer";
import { getSocket } from "../../Redux/Services/Socket/socket";
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import ContactDatabase from "../../services/ContactDatabase";
import useSaveContact, { SAVE_CONTACT_STATUS } from "../../hooks/useSaveContact";
import { formatPhoneNumber } from "../../services/contactNameStore";
import { useCall } from "../../calls/useCall";
import ReportBottomSheet from "../../components/ReportBottomSheet";
import CopyFieldButton from "../../components/CopyFieldButton";
import { formatLastSeen } from "../../presence/services/lastSeenFormatter.service";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { getCommonGroups } from "../../Redux/Services/Group/Group.Services";
import useDisplayName from "../../hooks/useDisplayName";
import { getPeerProfileName } from "../../services/peerProfileNameStore";
import FadeScrim, { easedStops } from "../../components/FadeScrim";
import { avatarNameSource, getAvatarColor, getAvatarInitial, shouldShowAvatarInitial, UNSAVED_AVATAR_BG } from "../../utils/avatarIdentity";
import { isBusinessChat, isBusinessPeerInChats, looksLikeBusinessSender, BUSINESS_SUBTITLE } from "../../utils/businessChat";
import BusinessDetailsCard from "../../components/BusinessDetailsCard";
import AppImage from '../../components/AppImage';
import useChatAutoDownloadRule from "../../hooks/useChatAutoDownloadRule";
import MediaLinksDocsRow from "../../components/MediaLinksDocsRow";
import ChatToggleRow from "../../components/ChatToggleRow";
import ChatLockRow from "../../components/ChatLockRow";
import { navigateToChat } from "../../utils/navigateToChat";
import { privateChatIdFor } from "../../utils/mediaGallery";
import useChatLockState from '../../hooks/useChatLockState';

const { width } = Dimensions.get('window');
const HERO_HEIGHT = Math.min(width, 430);

// Dark fade at the bottom of the hero photo (name legibility) and a short one
// at the top (back button legibility). One SVG gradient each — the stacked 1dp
// <View> bands these used to be showed horizontal lines on Android.
const GRADIENT_HEIGHT = 200;
const BOTTOM_STOPS = easedStops((t) => Math.min(0.7, t * t * 0.8));
const TOP_STOPS = [
  { offset: 0, opacity: 0.5 },
  // the fade's first stop (t=0) is the 0.5 at offset 0.1 — the hard edge.
  ...easedStops((t) => 0.5 * (1 - t), 8).map((s) => ({ offset: 0.1 + s.offset * 0.9, opacity: s.opacity })),
];
function HeroGradient() {
  return <FadeScrim height={GRADIENT_HEIGHT} stops={BOTTOM_STOPS} style={styles.heroGradientWrap} />;
}
function HeroTopScrim() {
  return <FadeScrim height={60} stops={TOP_STOPS} style={styles.heroTopScrimWrap} />;
}

// Last server profile per peer, for the life of the app. Reopening a profile
// paints it instantly from here while a fresh copy loads in the background.
const peerProfileCache = new Map(); // peerId → profileDetails().data

export default function UserB({ navigation, route }) {
  const { item: routeItem } = route.params || {};
  // NOTE: this screen deliberately takes NO top inset of its own — the app-wide
  // <SafeAreaView> in RootNavigator already applies it. See the top bar below.
  const { theme, isDarkMode } = useTheme();
  const { startAudioCall, startVideoCall, callBusy } = useCall();
  const dispatch = useDispatch();
  const [peerProfile, setPeerProfile] = useState(() => {
    const p = route.params?.item;
    const id = (p?.peerUser || p)?._id || (p?.peerUser || p)?.userId || (p?.peerUser || p)?.id;
    return id ? (peerProfileCache.get(String(id)) || null) : null;
  });
  const [scrolledPastHeader, setScrolledPastHeader] = useState(false);
  const [reportVisible, setReportVisible] = useState(false);
  const [blockBusy, setBlockBusy] = useState(false);

  // Safe access to realtime context
  let muteChat, unmuteChat, pinChat, unpinChat, archiveChat, unarchiveChat, chatList, archivedChatList, lockedChatList;
  try {
    const actions = useRealtimeChatActions();
    muteChat = actions.muteChat;
    unmuteChat = actions.unmuteChat;
    pinChat = actions.pinChat;
    unpinChat = actions.unpinChat;
    archiveChat = actions.archiveChat;
    unarchiveChat = actions.unarchiveChat;
    const lists = useRealtimeChatLists();
    chatList = lists.chatList;
    archivedChatList = lists.archivedChatList || [];
    lockedChatList = lists.lockedChatList || [];
  } catch (e) {
    muteChat = () => {};
    unmuteChat = () => {};
    pinChat = () => {};
    unpinChat = () => {};
    archiveChat = () => {};
    unarchiveChat = () => {};
    chatList = [];
    archivedChatList = [];
    lockedChatList = [];
  }

  // Normalize peer object
  const peer = routeItem?.peerUser ? routeItem.peerUser : (routeItem || {});
  // A raw chat-list row (no peerUser) has the chat id in `_id`: its peer is
  // `peerUserId`. Reading `_id` there made the self chat miss "Message
  // yourself" and asked groups-in-common for a chat id.
  const peerId = (!routeItem?.peerUser && routeItem?.peerUserId)
    || peer?._id || peer?.userId || peer?.id || null;
  const chatId = routeItem?.chatId || routeItem?._id || null;
  // Business-API sender (docs/BUSINESS_CHAT_README.md §3.7): "Business account",
  // no Message / call actions, no number / email / username / groups in common,
  // a Business details card from `peerProfile.business` (read here, never stored).
  const isBusinessPeer = looksLikeBusinessSender(peerProfile) || isBusinessChat(routeItem)
    || peer?.isBusinessSender === true || isBusinessPeerInChats(chatList, peerId);
  const business = (isBusinessPeer && peerProfile?.business && typeof peerProfile.business === 'object')
    ? peerProfile.business
    : null;

  // Get mute state
  // Locked chats (Step 30) left both lists; their row is still this chat's row.
  const allChatRows = [...(chatList || []), ...(archivedChatList || []), ...(lockedChatList || [])];
  const chatItem = allChatRows.find(c => (c?.chatId || c?._id) === chatId) || routeItem || {};


  // Local device-saved contact (from SQLite). When present, its name/phone wins.
  const [localContact, setLocalContact] = useState(null);
  // ── Groups in common (WhatsApp parity, mirrors the web info drawer) ──
  const [commonGroups, setCommonGroups] = useState([]);
  const [commonGroupsLoading, setCommonGroupsLoading] = useState(false);
  const [selfUserId, setSelfUserId] = useState(null);
  const { resolveName: resolveMemberName, savedNameOf } = useDisplayName();
  const [reloadVersion, setReloadVersion] = useState(0);

  // Force the system status bar visible whenever this screen is focused. Some
  // other screens (e.g. the status viewer) hide it; declarative <StatusBar
  // hidden={false}> can lose to a leaked entry, so we also assert it
  // imperatively on focus to guarantee time/signal/battery are shown here.
  useEffect(() => {
    const show = () => StatusBar.setHidden(false, 'fade');
    show();
    const unsub = navigation.addListener('focus', show);
    return unsub;
  }, [navigation]);

  // Fetch peer profile into local state (not Redux) to avoid polluting shared profileData.
  // Background refresh only — the screen already renders from the route item
  // (chat row: name / avatar / handle / privacy) plus the local contact, and the
  // server copy only refines it (about, last seen, block state). The old
  // full-screen spinner hid all of that for the whole request (0.6–1.9s on
  // device, 2026-09-24) on EVERY open, even for a profile seen seconds ago.
  useEffect(() => {
    if (!peerId) return undefined;
    let cancelled = false;
    const cached = peerProfileCache.get(String(peerId));
    if (cached) setPeerProfile(cached);
    profileServices.profileDetails(peerId)
      .then((response) => {
        if (cancelled) return;
        const data = response?.data || null;
        if (data) peerProfileCache.set(String(peerId), data);
        // Keep what we have if the refresh comes back empty.
        setPeerProfile((prev) => data || prev);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [peerId, reloadVersion]);

  // Live patches (contact:updated) must survive a reopen too.
  useEffect(() => {
    if (peerId && peerProfile) peerProfileCache.set(String(peerId), peerProfile);
  }, [peerId, peerProfile]);

  // Realtime: when this peer changes their own profile (photo / name / about),
  // patch the displayed profile live — no reopen needed.
  useEffect(() => {
    if (!peerId) return undefined;
    let socket = null;
    const onContactUpdated = (payload) => {
      const data = payload?.data || payload || {};
      const updatedId = String(data?.contactUserId || data?.userId || data?._id || '');
      if (!updatedId || updatedId !== String(peerId)) return;
      const image = data?.profileImage ?? data?.profilePicture;
      setPeerProfile((prev) => ({
        ...(prev || {}),
        ...(image !== undefined ? { profileImage: image } : {}),
        ...(data?.about !== undefined ? { about: data.about } : {}),
        ...((data?.fullName || data?.name) ? { fullName: data.fullName || data.name } : {}),
        // Username + contact privacy ride the SAME event as every other profile
        // change, so this open profile screen flips from number to @handle (or
        // back) live, with no re-navigation and no restart.
        ...(data?.userName !== undefined ? { userName: data.userName } : {}),
        ...(data?.hideContact !== undefined
          ? { hideContact: Boolean(data.hideContact), privacySettings: { hideContact: Boolean(data.hideContact) } }
          : {}),
        // Server sends '' once the number is withheld — clear the cached copy
        // rather than letting a stale one keep rendering.
        ...(data?.phoneNumber !== undefined && !data.phoneNumber ? { mobile: null, email: '' } : {}),
      }));
    };
    const attach = () => {
      const s = getSocket?.();
      if (!s || socket === s) return;
      socket = s;
      s.on('contact:updated', onContactUpdated);
    };
    attach();
    const interval = setInterval(attach, 2000);
    return () => {
      clearInterval(interval);
      if (socket) socket.off('contact:updated', onContactUpdated);
    };
  }, [peerId]);

  // Look up the contact in our local SQLite store
  useEffect(() => {
    if (!peerId) { setLocalContact(null); return; }
    let cancelled = false;
    ContactDatabase.getContactByUserId(String(peerId))
      .then((row) => { if (!cancelled) setLocalContact(row || null); })
      .catch(() => { if (!cancelled) setLocalContact(null); });
    return () => { cancelled = true; };
  }, [peerId, reloadVersion]);

  // Phone: prefer device-saved number, then server's mobile
  const serverNumber = peerProfile?.mobile?.number || peer?.mobile?.number || '';
  const serverCode = peerProfile?.mobile?.code || peerProfile?.mobile?.countryCode || peer?.mobile?.code || peer?.mobile?.countryCode || '';
  const phoneNumber = localContact?.mobile?.number || localContact?.normalizedPhone || serverNumber;
  const countryCode = localContact?.mobile?.code || (localContact?.normalizedPhone ? '' : serverCode);
  // ── Contact privacy ───────────────────────────────────────────────────────
  // When this peer hides their contact details the number and the email must
  // not be rendered — their "@handle" takes the number's place and the email
  // row disappears.
  //
  // POLICY: the toggle hides them from EVERYONE, saved contacts included — a
  // locally-saved name must not defeat it. This screen used to exempt saved
  // contacts (`|| localContact?.fullName`), which is why a hidden peer still
  // showed as "Chetan · +91…" here while every other surface had switched to
  // "@handle". The exemption lives (or dies) in all four resolvers at once:
  // contactNameStore.js, chat-website displayName.js and the backend's
  // serializePublicUser.helper.js.
  const peerHandle = peerProfile?.userName || peer?.userName || null;
  const peerHidesContact = Boolean(
    peerProfile?.privacySettings?.hideContact
      ?? peerProfile?.hideContact
      ?? peer?.hideContact
  );
  const revealContact = !peerHidesContact;

  // One space between country code and number, never inside the number —
  // formatPhoneNumber is the single place that rule lives.
  const displayPhone = revealContact
    ? formatPhoneNumber(
        localContact?.normalizedPhone
          || (countryCode ? `${countryCode}${phoneNumber}` : phoneNumber),
      )
    : '';
  // What stands in for the number on the identifier line.
  const displayHandle = (!revealContact && peerHandle) ? `@${peerHandle}` : '';
  const peerEmail = revealContact ? (peerProfile?.email || peer?.email || '') : '';

  // Display info — apply the same rule used everywhere else:
  //   1. "@handle" when the peer hides their contact details (beats everything)
  //   2. Locally-saved contact name (device-saved wins)
  //   3. Server's saved-contact name when this viewer has them synced
  //      server-side (peerProfile.displayName + isSavedContact flag)
  //   4. Formatted phone number
  //   5. Server profile fullName (last-resort fallback)
  const serverDisplayName =
    peerProfile?.isSavedContact ? peerProfile?.displayName : null;
  const displayName =
    // A business is always shown by its own name (never a number).
    (isBusinessPeer && (String(business?.name || '').trim() || String(peerProfile?.fullName || peer?.fullName || '').trim())) ||
    // Privacy FIRST — `displayHandle` is non-empty only while the peer hides
    // their details, and then it outranks the saved name, exactly as in the
    // canonical resolver.
    displayHandle ||
    localContact?.fullName ||
    serverDisplayName ||
    displayPhone ||
    peerProfile?.fullName ||
    peer?.fullName ||
    peer?.name ||
    peerHandle ||
    "User";
  // Same avatar rule as the chat list row and profile popup: letter of my saved
  // name, else the peer's profile name (not the number / @username label), on a
  // per-user colour; person icon only when there is no name at all.
  const initialSource = avatarNameSource({
    savedName: localContact?.fullName
      || serverDisplayName
      || savedNameOf({ userId: peerId, phone: countryCode ? `${countryCode}${phoneNumber}` : phoneNumber }),
    // profile API name only — peer.fullName is the chat row's per-viewer label.
    profileName: peerProfile?.fullName || getPeerProfileName(peerId),
    displayName,
  });
  const initial = getAvatarInitial(initialSource);
  const isSavedPeer = shouldShowAvatarInitial(initialSource);
  const lastSeen = peerProfile?.lastSeen || peer?.lastSeen || '';
  const about = isBusinessPeer
    ? String(business?.about || peerProfile?.about || '').trim()
    : (peerProfile?.about || peer?.about || '');
  const businessDescription = isBusinessPeer ? String(business?.description || '').trim() : '';
  // Admin-granted verified badge (from the profile view endpoint / chat item).
  const isVerified = Boolean(peerProfile?.isVerified || peer?.isVerified);

  // Image source — the live server profile photo wins so profile-picture
  // changes show up immediately (the locally-saved contact image is only a
  // stale snapshot from save-time). Saved-contact NAME still wins above; only
  // the photo follows the server, matching WhatsApp.
  // A business's logo is its avatar.
  const peerProfileImage = (isBusinessPeer && business?.logoUrl) || peerProfile?.profileImage;
  const peerImage = peer?.profileImage || peer?.profilePicture || peer?.profilePictureUri;
  const localImage = localContact?.profileImage;
  const imageSource = peerProfileImage
    ? (typeof peerProfileImage === 'string' ? { uri: peerProfileImage } : peerProfileImage)
    : (localImage
        ? { uri: localImage }
        : (peerImage ? { uri: peerImage } : null));

  // Save Contact flow — only show button when not already in device
  const peerForSave = {
    _id: peerId,
    // Prefill for the Save-Contact form. A hidden peer's own account name is
    // exactly what the toggle withholds, so it must not be typed in for the
    // user — the handle is what they are allowed to see.
    fullName: peerHidesContact
      ? displayName
      : (peerProfile?.fullName || peer?.fullName || peer?.name || displayName),
    mobileNumber: serverNumber || phoneNumber,
    mobile: { code: serverCode || '', number: serverNumber || phoneNumber },
    profileImage: peerProfileImage || peerImage || '',
  };
  const {
    status: saveContactStatus,
    isSaving: isSavingContact,
    isSyncing: isSyncingContacts,
    saveError: saveContactError,
    savedSuccessfully: contactJustSaved,
    saveContact,
    syncNow: syncContactsNow,
    requestPermission: requestContactsAccess,
  } = useSaveContact(peerForSave);

  // After save succeeds, re-pull local contact + profile so UI reflects new state
  useEffect(() => {
    if (contactJustSaved) {
      const t = setTimeout(() => setReloadVersion((v) => v + 1), 600);
      return () => clearTimeout(t);
    }
  }, [contactJustSaved]);

  // "Contact saved" confirmation is a transient notice, not a permanent row —
  // it clears itself after 3s so the profile settles back to its normal layout.
  const [showSavedNotice, setShowSavedNotice] = useState(false);
  useEffect(() => {
    if (!contactJustSaved) return undefined;
    setShowSavedNotice(true);
    const t = setTimeout(() => setShowSavedNotice(false), 3000);
    return () => clearTimeout(t);
  }, [contactJustSaved]);

  const avatarBgColor = isSavedPeer ? getAvatarColor(peerId || displayName) : UNSAVED_AVATAR_BG;

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const raw = await AsyncStorage.getItem('userInfo');
        const me = raw ? JSON.parse(raw) : null;
        if (alive) setSelfUserId(me?._id || me?.id || null);
      } catch { /* self id is only used for the "You" label */ }
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!peerId) { setCommonGroups([]); return undefined; }
    let alive = true;
    setCommonGroupsLoading(true);
    getCommonGroups(peerId)
      .then((groups) => { if (alive) setCommonGroups(groups); })
      .catch(() => { if (alive) setCommonGroups([]); })
      .finally(() => { if (alive) setCommonGroupsLoading(false); });
    return () => { alive = false; };
  }, [peerId, reloadVersion]);

  // Member names go through the ONE display rule (saved name → number → push
  // name; @username when the member hides their contact); "You" last.
  const commonGroupMemberLine = useCallback((g) => {
    const names = [];
    let self = false;
    for (const m of g?.members || []) {
      const id = m?._id || m?.userId;
      if (selfUserId && String(id) === String(selfUserId)) { self = true; continue; }
      const mobileObj = m?.mobile && typeof m.mobile === 'object' ? m.mobile : null;
      const phone = m?.mobileNumber || (mobileObj?.number ? `${mobileObj.code || ''}${mobileObj.number}` : null);
      names.push(resolveMemberName({
        userId: id,
        phone,
        pushName: m?.fullName,
        username: m?.userName || null,
        hideContact: Boolean(m?.hideContact ?? m?.privacySettings?.hideContact),
        fallback: 'Member',
      }));
    }
    names.sort((a, b) => a.localeCompare(b));
    if (self) names.push('You');
    return names.join(', ');
  }, [selfUserId, resolveMemberName]);

  // Open the group's thread: prefer the live chat-list row (carries unread /
  // last-message state); otherwise hand ChatScreen a minimal group item.
  const openCommonGroup = useCallback((g) => {
    const gid = String(g?._id || '');
    if (!gid) return;
    const row = (chatList || []).find((c) => {
      const cid = c?.groupId || c?.group?._id || c?.chatId || c?._id;
      return cid && String(cid) === gid && (c?.chatType === 'group' || c?.isGroup);
    });
    navigation.navigate('ChatScreen', {
      item: row || {
        _id: gid, chatId: gid, groupId: gid, chatType: 'group', isGroup: true,
        chatName: g.name, groupName: g.name, chatAvatar: g.avatar || null,
        group: { _id: gid, name: g.name, avatar: g.avatar || null, memberCount: g.memberCount },
      },
    });
  }, [chatList, navigation]);

  // Handlers
  const handleMessage = useCallback(() => {
    navigation.navigate('ChatScreen', {
      item: routeItem,
      user: peer,
      chatId: chatId,
      hasExistingChat: !!chatId,
    });
  }, [navigation, routeItem, peer, chatId]);

  // Single-tap mute toggle (Always) — handleMutePress is defined below with
  // the resolved chat id (Step 28).

  // In-app audio/video calls (WhatsApp parity) via the call engine. Falls back
  // to the phone dialer only if we have no userId to place an in-app call.
  const handleCall = useCallback(() => {
    if (peerId && startAudioCall) {
      startAudioCall({ id: String(peerId), name: displayName, avatar: peerProfileImage || peerImage || null });
      return;
    }
    const fullPhone = countryCode ? `${countryCode}${phoneNumber}` : phoneNumber;
    if (fullPhone) Linking.openURL(`tel:${fullPhone}`).catch(() => {});
  }, [peerId, startAudioCall, displayName, peerProfileImage, peerImage, countryCode, phoneNumber]);

  const handleVideoCall = useCallback(() => {
    if (peerId && startVideoCall) {
      startVideoCall({ id: String(peerId), name: displayName, avatar: peerProfileImage || peerImage || null });
    }
  }, [peerId, startVideoCall, displayName, peerProfileImage, peerImage]);

  // ─── Block / Unblock (WhatsApp parity) ───
  const blockedIds = useSelector((s) => s?.block?.blockedIds || []);
  const blockedByIds = useSelector((s) => s?.block?.blockedByIds || []);
  // Prefer live Redux; fall back to the server's profile-view flag on first load.
  const isPeerBlocked = peerId
    ? blockedIds.includes(String(peerId)) || !!peerProfile?.isBlocked
    : false;
  // Calls are gone in BOTH directions of a block (I blocked them, or they me) —
  // disables the Audio/Video actions; the CallProvider gate enforces it too.
  const callBlocked = peerId
    ? isPeerBlocked
      || blockedByIds.includes(String(peerId))
      || !!peerProfile?.isBlockedBy
    : false;

  const handleToggleBlock = useCallback(() => {
    if (!peerId) return;
    if (isPeerBlocked) {
      Alert.alert(
        `Unblock ${displayName}?`,
        "They will be able to call you and send you messages.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Unblock",
            style: "default",
            onPress: async () => {
              setBlockBusy(true);
              const res = await dispatch(unblockUser(String(peerId)));
              setBlockBusy(false);
              if (!unblockUser.fulfilled.match(res)) {
                Alert.alert("Couldn't unblock", res.payload || "Please try again.");
              }
            },
          },
        ],
      );
    } else {
      Alert.alert(
        `Block ${displayName}?`,
        "Blocked contacts will no longer be able to:\n\n• Send you messages.\n• Call you.\n• See your profile updates.\n• See your online status.\n• See your last seen.\n• See your status updates.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Block",
            style: "destructive",
            onPress: async () => {
              setBlockBusy(true);
              const res = await dispatch(
                blockUser({
                  userId: String(peerId),
                  fullName: displayName,
                  phone: displayPhone,
                  profileImage: peerProfileImage || peerImage || null,
                }),
              );
              setBlockBusy(false);
              if (!blockUser.fulfilled.match(res)) {
                Alert.alert("Couldn't block", res.payload || "Please try again.");
              }
            },
          },
        ],
      );
    }
  }, [peerId, isPeerBlocked, displayName, displayPhone, peerProfileImage, peerImage, dispatch]);

  const onScroll = useCallback((e) => {
    const y = e.nativeEvent.contentOffset.y;
    setScrolledPastHeader(y > HERO_HEIGHT - 90);
  }, []);

  // Theme-driven grouped palette. The page uses the app's actual background
  // token (so this screen matches the chat list / settings / rest of the app in
  // any theme), and the inset cards sit on the elevated `surface` token a shade
  // in front of it. All values come from ThemeContext — no hardcoded colors —
  // so light / dark (and any future theme) stay consistent automatically.
  // The entire screen uses ONE uniform colour: cards/boxes and the collapsed
  // top bar all share the page `background` token, so nothing reads as a
  // different-shade surface. Cards stay delineated only by their hairline edge.
  const pageBg = theme.colors.background;
  // Step 27 gallery: the server's 1:1 chat id. Opened from a group member the
  // route item is the USER (its _id is not a chat id), so find the chat row
  // with this peer, else build u_<a>_<b>.
  const galleryChatRow = (() => {
    if (chatId && String(chatId).startsWith('u_')) return chatItem?.chatId ? chatItem : null;
    if (!peerId) return null;
    return allChatRows.find((c) => {
      if (c?.chatType === 'group' || c?.isGroup) return false;
      const p = c?.peerUser?._id || c?.peerUser?.userId || c?.peerUserId;
      return p && String(p) === String(peerId);
    }) || null;
  })();
  const galleryChatId = (chatId && String(chatId).startsWith('u_'))
    ? String(chatId)
    : (galleryChatRow?.chatId && String(galleryChatRow.chatId).startsWith('u_')
      ? String(galleryChatRow.chatId)
      : privateChatIdFor(selfUserId, peerId));
  // Step 28: Mute / Pin / Archive / auto-download act on THIS chat id (the
  // route's chatId is a user id when opened from a group member).
  const infoChatId = galleryChatId;
  const infoChatRow = galleryChatRow
    || allChatRows.find((c) => String(c?.chatId || c?._id || '') === String(infoChatId || ''))
    || null;
  const isMuted = Boolean(infoChatRow?.isMuted ?? chatItem?.isMuted);
  const isPinned = Boolean(infoChatRow?.isPinned);
  const isArchived = Boolean(infoChatRow?.isArchived);
  const { summary: autoDownloadSummary } = useChatAutoDownloadRule(infoChatId);
  // Step 30: a locked chat's media stays hidden until it is opened.
  const { hidden: chatContentHidden, locked: chatIsLocked } = useChatLockState(infoChatId, chatId);
  const isSelfPeer = routeItem?.isSelfChat === true
    || Boolean(selfUserId && peerId && String(selfUserId) === String(peerId));
  const handleMutePress = () => {
    if (!infoChatId) return;
    if (isMuted) unmuteChat(infoChatId, 'private');
    else muteChat(infoChatId, 0, 'private'); // 0 = Always
  };
  const handlePinPress = () => {
    if (!infoChatRow) return;
    if (isPinned) unpinChat(infoChatId, 'private');
    else pinChat(infoChatId, 'private');
  };
  const handleArchivePress = () => {
    if (!infoChatRow) return;
    if (isArchived) unarchiveChat(infoChatId, 'private');
    else archiveChat(infoChatId, 'private');
  };
  // Search: this chat with its search bar open (back to it when it is the
  // chat under us in the stack).
  const handleSearch = () => {
    navigateToChat(navigation, {
      chatKeys: [infoChatId, chatId].filter(Boolean),
      item: infoChatRow || routeItem,
      params: {
        openSearch: String(Date.now()),
        ...(infoChatRow ? {} : { user: peer, chatId: infoChatId, hasExistingChat: false }),
      },
    });
  };

  const cardBg = theme.colors.background;
  const dividerClr = theme.colors.borderColor;
  const headerBg = theme.colors.background;
  const primaryText = theme.colors.primaryTextColor;
  // WhatsApp's row sub-labels use the dedicated secondary text token
  // (#667781 / #8696a0) — not the lighter placeholder grey.
  const subText = theme.colors.secondaryTextColor || theme.colors.placeHolderTextColor;
  const themeColor = theme.colors.themeColor;
  const isOnline = Boolean(peerProfile?.isOnline || peer?.isOnline);
  // The backend hands back a raw ISO timestamp; never print it. This screen is
  // full-width, so it gets the long phrasing ("last seen today at 12:50 PM")
  // rather than the chat header's compact one.
  const statusLine = isBusinessPeer
    ? BUSINESS_SUBTITLE
    : isOnline
      ? 'online'
      : (lastSeen ? formatLastSeen(lastSeen, 'everyone', { style: 'long' }) : '');
  // The line under the hero name. The handle stands in for a hidden number —
  // but not when the handle IS the name above it (a hidden peer), which would
  // print "@handle" twice; presence takes the slot instead.
  const identifierLine = isBusinessPeer ? BUSINESS_SUBTITLE : (
    displayPhone
    || (displayHandle && displayHandle !== displayName ? displayHandle : '')
    || statusLine);

  return (
    <View style={[styles.container, { backgroundColor: pageBg }]}>
      {/* Status-bar icon colour follows the THEME, not the scroll position.
          The whole app is wrapped in a <SafeAreaView> (RootNavigator), whose top
          padding is painted with `theme.colors.background` — so the strip behind
          the clock/battery is ALWAYS the page background, never the hero photo.
          Keying the style off `scrolledPastHeader` meant that while the hero was
          expanded we asked for white ("light-content") icons on that white strip,
          and the time / signal / battery simply vanished on Android. */}
      <StatusBar
        hidden={false}
        translucent
        backgroundColor="transparent"
        barStyle={isDarkMode ? 'light-content' : 'dark-content'}
      />

      {/* Floating top bar — transparent over the photo, solid once scrolled */}
      <View
        style={[
          styles.topBarSafe,
          {
            // NO paddingTop here. This screen is already rendered INSIDE the
            // app-wide <SafeAreaView> in RootNavigator, which has consumed the
            // top inset. `useSafeAreaInsets()` still reports the raw window
            // inset (it cannot know the parent absorbed it), so adding it again
            // applied the notch inset TWICE — on this device 136px + 136px —
            // and pushed the back arrow and the collapsed name/last-seen far
            // down the screen, leaving a large empty band under the status bar.
            backgroundColor: scrolledPastHeader ? headerBg : 'transparent',
            borderBottomColor: scrolledPastHeader ? dividerClr : 'transparent',
            borderBottomWidth: scrolledPastHeader ? StyleSheet.hairlineWidth : 0,
          },
        ]}
      >
        <View style={styles.topBarRow}>
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={[styles.topBarBtn, !scrolledPastHeader && styles.topBarBtnFloating]}
            activeOpacity={0.7}
          >
            <Ionicons name="arrow-back" size={22} color={scrolledPastHeader ? primaryText : '#fff'} />
          </TouchableOpacity>

          {scrolledPastHeader && (
            <View style={styles.collapsedInfo}>
              <View style={styles.collapsedNameRow}>
                <Text style={[styles.collapsedName, { color: primaryText, flexShrink: 1 }]} numberOfLines={1}>
                  {displayName}
                </Text>
                {isVerified && (
                  <Ionicons name="checkmark-circle" size={15} color={themeColor} style={styles.collapsedVerified} />
                )}
              </View>
              {!!statusLine && (
                <Text style={[styles.collapsedSub, { color: subText }]} numberOfLines={1}>
                  {statusLine}
                </Text>
              )}
            </View>
          )}

          {/* <TouchableOpacity
            style={[styles.topBarBtn, !scrolledPastHeader && styles.topBarBtnFloating]}
            activeOpacity={0.7}
          >
            <MaterialCommunityIcons name="dots-vertical" size={22} color={scrolledPastHeader ? primaryText : '#fff'} />
          </TouchableOpacity> */}
        </View>
      </View>

      <ScrollView
        onScroll={onScroll}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: 36 }}
      >
        {/* ─── Hero photo with name overlaid (WhatsApp) ─── */}
        <View style={[styles.hero, { backgroundColor: imageSource ? '#000' : avatarBgColor }]}>
          {imageSource ? (
            <AppImage source={imageSource} style={styles.heroImage} resizeMode="cover" />
          ) : (
            <View style={styles.heroFallback}>
              {isSavedPeer ? (
                <Text style={styles.heroInitial}>{initial}</Text>
              ) : (
                <Ionicons name="person" size={140} color="rgba(255,255,255,0.95)" />
              )}
            </View>
          )}
          {/* The banded scrims only earn their place over a photo (name and
              back button legibility). Over the flat letter colour they drew
              visible horizontal lines — 1dp bands round unevenly to device
              pixels — so the letter hero stays a clean solid colour. */}
          {imageSource ? <HeroGradient /> : null}
          {imageSource ? <HeroTopScrim /> : null}
          <View style={styles.heroOverlay}>
            <View style={styles.heroNameRow}>
              <Text style={styles.heroName} numberOfLines={1}>{displayName}</Text>
              {isVerified && (
                <Ionicons name="checkmark-circle" size={18} color={themeColor} style={styles.heroVerified} />
              )}
              {isOnline && <View style={styles.heroOnlineDot} />}
            </View>
            {identifierLine ? (
              <Text style={styles.heroStatus} numberOfLines={1}>{identifierLine}</Text>
            ) : null}
          </View>
        </View>

        {/* ─── Action buttons (Message · Audio · Video) — WhatsApp grouped card ─── */}
        {/* A business: no Message / Audio / Video (read-only, takes no calls). */}
        {/* Step 28: + Search. "Message yourself" and a business: Search only. */}
        {(isBusinessPeer || isSelfPeer) ? (
        <View style={[styles.actionsCard, { backgroundColor: cardBg }]}>
          <ActionColumn icon="search" label="Search" color={themeColor} onPress={handleSearch} />
        </View>
        ) : (
        <View style={[styles.actionsCard, { backgroundColor: cardBg }]}>
          <ActionColumn icon="chatbubble" label="Message" color={themeColor} onPress={handleMessage} />
          <View style={[styles.actionDivider, { backgroundColor: dividerClr }]} />
          <ActionColumn icon="call" label="Audio" color={themeColor} onPress={handleCall} disabled={callBusy || callBlocked} />
          <View style={[styles.actionDivider, { backgroundColor: dividerClr }]} />
          <ActionColumn icon="videocam" label="Video" color={themeColor} onPress={handleVideoCall} disabled={callBusy || callBlocked} />
          <View style={[styles.actionDivider, { backgroundColor: dividerClr }]} />
          <ActionColumn icon="search" label="Search" color={themeColor} onPress={handleSearch} />
        </View>
        )}

        {/* ─── About ─── */}
        {(about || businessDescription) ? (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            <View style={styles.aboutRow}>
              {about ? (
                <Text style={[styles.aboutText, { color: primaryText }]} selectable>{about}</Text>
              ) : null}
              {businessDescription ? (
                <Text style={[styles.fieldLabel, { color: primaryText }]} selectable>{businessDescription}</Text>
              ) : null}
              <Text style={[styles.fieldLabel, { color: subText }]}>About</Text>
            </View>
          </View>
        ) : null}

        {/* ─── Business details (replaces phone / email / username) ─── */}
        {isBusinessPeer ? (
          <BusinessDetailsCard
            business={business}
            cardBg={cardBg}
            primaryText={primaryText}
            subText={subText}
            accent={themeColor}
            dividerColor={dividerClr}
          />
        ) : null}

        {/* ─── Phone (with inline mini actions) ─── */}
        {!isBusinessPeer && displayPhone ? (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            <View style={styles.phoneRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.phoneValue, { color: primaryText }]} selectable numberOfLines={1}>{displayPhone}</Text>
                <Text style={[styles.fieldLabel, { color: subText }]}>Mobile</Text>
              </View>
              {/* Copy the dial-able number, not the pretty-printed one. */}
              <CopyFieldButton
                value={countryCode ? `${countryCode}${phoneNumber}` : (phoneNumber || displayPhone)}
                label="Number"
              />
            </View>
          </View>
        ) : null}

        {/* ─── Email / Username ─── */}
        {!isBusinessPeer && (peerEmail || peerHandle) ? (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            {peerEmail ? (
              <InfoRow
                icon="mail-outline"
                iconColor={themeColor}
                value={peerEmail}
                label="Email"
                primary={primaryText}
                sub={subText}
                copyValue={peerEmail}
              />
            ) : null}
            {peerEmail && peerHandle ? (
              <View style={[styles.divider, { backgroundColor: dividerClr }]} />
            ) : null}
            {peerHandle ? (
              <InfoRow
                icon="at-outline"
                iconColor={themeColor}
                value={`@${peerHandle}`}
                label="Username"
                primary={primaryText}
                sub={subText}
                copyValue={peerHandle}
              />
            ) : null}
          </View>
        ) : null}

        {/* ─── Media, links and docs (Step 27) ─── */}
        {galleryChatId && !chatContentHidden ? (
          <MediaLinksDocsRow
            chatId={galleryChatId}
            myUserId={selfUserId}
            colors={{ primaryTextColor: primaryText, placeHolderTextColor: subText }}
            accent={themeColor}
            cardStyle={[styles.card, { backgroundColor: cardBg }]}
            onPress={() => navigation.navigate('ChatMediaGallery', {
              chatId: galleryChatId,
              title: displayName || '',
              chatItem: galleryChatRow,
            })}
          />
        ) : null}

        {/* ─── Groups in common (always shown; empty state like the web) ─── */}
        {peerId && !isBusinessPeer ? (() => {
          const n = commonGroups.length;
          const isSelfPage = selfUserId && String(selfUserId) === String(peerId);
          const plural = `${n} group${n === 1 ? '' : 's'}`;
          const title = commonGroupsLoading && !n
            ? (isSelfPage ? 'Groups' : 'Groups in common')
            : (isSelfPage ? `You are in ${plural}` : `${plural} in common`);
          return (
            <View style={[styles.card, { backgroundColor: cardBg }]}>
              <Text style={[styles.sectionTitle, { color: subText }]}>{title}</Text>
              {!n ? (
                <Text style={[styles.sectionEmpty, { color: subText }]}>
                  {commonGroupsLoading ? 'Loading…' : (isSelfPage ? 'You are not in any group yet.' : 'No groups in common.')}
                </Text>
              ) : commonGroups.map((g, i) => (
                <TouchableOpacity
                  key={g._id}
                  onPress={() => openCommonGroup(g)}
                  activeOpacity={0.6}
                  style={[styles.groupRow, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: dividerClr }]}
                >
                  {g.avatar ? (
                    <AppImage source={{ uri: g.avatar }} style={styles.groupAvatar} />
                  ) : (
                    <View style={[styles.groupAvatar, { backgroundColor: themeColor + '22', alignItems: 'center', justifyContent: 'center' }]}>
                      <Ionicons name="people" size={22} color={themeColor} />
                    </View>
                  )}
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.rowValue, { color: primaryText }]} numberOfLines={1}>{g.name || 'Group'}</Text>
                    <Text style={[styles.fieldLabel, { color: subText }]} numberOfLines={1}>{commonGroupMemberLine(g)}</Text>
                  </View>
                  <Ionicons name="chevron-forward" size={16} color={subText} />
                </TouchableOpacity>
              ))}
            </View>
          );
        })() : null}

        {/* ─── Notifications (Mute) + Pin / Archive (Step 28) ─── */}
        {infoChatId ? (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            <View style={styles.card_row}>
              <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '18' }]}>
                <Ionicons name={isMuted ? 'notifications-off-outline' : 'notifications-outline'} size={19} color={themeColor} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowValue, { color: primaryText }]}>Mute notifications</Text>
                <Text style={[styles.fieldLabel, { color: subText }]}>
                  {isMuted ? 'On' : 'Off'}
                </Text>
              </View>
              <Switch
                value={isMuted}
                onValueChange={handleMutePress}
                accessibilityLabel="Mute notifications"
                trackColor={{ false: isDarkMode ? '#3A4A54' : '#D1D7DB', true: themeColor + '99' }}
                thumbColor={isMuted ? themeColor : (isDarkMode ? '#cfd6da' : '#ffffff')}
                ios_backgroundColor={isDarkMode ? '#3A4A54' : '#D1D7DB'}
              />
            </View>
            {/* A locked chat lives only in "Locked chats": no Pin / Archive. */}
            {infoChatRow && !chatIsLocked ? (
              <>
                <ChatToggleRow icon="pin-outline" label="Pin chat" value={isPinned} onChange={handlePinPress}
                  accent={themeColor} primaryText={primaryText} subText={subText} isDarkMode={isDarkMode} divider={dividerClr} />
                <ChatToggleRow icon="archive-outline" label="Archive chat" value={isArchived} onChange={handleArchivePress}
                  accent={themeColor} primaryText={primaryText} subText={subText} isDarkMode={isDarkMode} divider={dividerClr} />
              </>
            ) : null}
            {/* Step 31: lock / change / remove / forgot */}
            <ChatLockRow locked={chatIsLocked} accent={themeColor} primaryText={primaryText} subText={subText} divider={dividerClr}
              onPress={() => navigation.navigate('ChatLockSettings', { chatId: infoChatId, title: displayName || '' })} />
            {/* Step 20: this chat's own media auto-download rule */}
            <TouchableOpacity
              activeOpacity={0.6}
              accessibilityRole="button"
              accessibilityLabel="Media auto-download"
              onPress={() => navigation.navigate('ChatAutoDownload', { chatId: infoChatId, title: displayName || "" })}
              style={[styles.card_row, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: dividerClr }]}
            >
              <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '18' }]}>
                <Ionicons name="download-outline" size={19} color={themeColor} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.rowValue, { color: primaryText }]}>Media auto-download</Text>
                <Text style={[styles.fieldLabel, { color: subText }]} numberOfLines={1}>{autoDownloadSummary}</Text>
              </View>
              <Ionicons name="chevron-forward" size={16} color={subText} />
            </TouchableOpacity>
          </View>
        ) : null}

        {/* ─── Encryption (informational, WhatsApp parity — not navigable) ─── */}
        <View style={[styles.card, { backgroundColor: cardBg }]}>
          <View style={styles.card_row}>
            <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '18' }]}>
              <Ionicons name="lock-closed-outline" size={18} color={themeColor} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.rowValue, { color: primaryText }]}>Encryption</Text>
              <Text style={[styles.fieldLabel, { color: subText }]}>
                Messages and calls are end-to-end encrypted.
              </Text>
            </View>
          </View>
        </View>

        {/* ─── Sync / Save Contact ───
            One row, three states in order: permission → sync → save. The sync
            state shows even for a number already in the phone book, because an
            unsynced device is exactly the case where the user cannot tell. Once
            the sync lands the row turns into "Save to contacts" in place. */}
        {/* Gated on the hook's status ALONE. The old extra `!isInDeviceBook`
            guard double-gated the row against a stale local flag (and against
            SQLite's original_id, which is not a device-saved marker), which is
            why unsaved numbers showed no button after a sync. */}
        {!isBusinessPeer
          && !contactJustSaved
          && saveContactStatus !== SAVE_CONTACT_STATUS.CHECKING
          && saveContactStatus !== SAVE_CONTACT_STATUS.SAVED && (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            <TouchableOpacity
              style={[styles.card_row, { opacity: isSavingContact || isSyncingContacts ? 0.6 : 1 }]}
              activeOpacity={0.6}
              disabled={isSavingContact || isSyncingContacts}
              onPress={
                saveContactStatus === SAVE_CONTACT_STATUS.PERMISSION
                  ? requestContactsAccess
                  : saveContactStatus === SAVE_CONTACT_STATUS.NEEDS_SYNC
                    ? syncContactsNow
                    : saveContact
              }
            >
              <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '18' }]}>
                {isSavingContact || isSyncingContacts ? (
                  <ActivityIndicator size="small" color={themeColor} />
                ) : (
                  <Ionicons
                    name={
                      saveContactStatus === SAVE_CONTACT_STATUS.PERMISSION
                        ? 'lock-closed-outline'
                        : saveContactStatus === SAVE_CONTACT_STATUS.NEEDS_SYNC
                          ? 'sync-outline'
                          : 'person-add-outline'
                    }
                    size={19}
                    color={themeColor}
                  />
                )}
              </View>
              <Text style={[styles.rowAction, { color: themeColor }]}>
                {isSavingContact
                  ? 'Saving…'
                  : isSyncingContacts
                    ? 'Syncing contacts…'
                    : saveContactStatus === SAVE_CONTACT_STATUS.PERMISSION
                      ? 'Allow contacts access'
                      : saveContactStatus === SAVE_CONTACT_STATUS.NEEDS_SYNC
                        ? 'Sync contacts'
                        : 'Save to contacts'}
              </Text>
            </TouchableOpacity>
            {saveContactStatus === SAVE_CONTACT_STATUS.NEEDS_SYNC && !isSyncingContacts && (
              <Text style={styles.errorText}>
                Contacts are not synced on this device yet — sync first to see saved names.
              </Text>
            )}
            {saveContactError && !isSavingContact && !isSyncingContacts && (
              <Text style={styles.errorText}>
                {saveContactError === 'permission_denied'
                  ? 'Contacts permission denied. Enable it from Settings.'
                  : saveContactError}
              </Text>
            )}
          </View>
        )}

        {/* Transient "saved" confirmation — theme surface + brand accent (never a
            hardcoded green), auto-dismissed after 3s. */}
        {showSavedNotice && (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            <View style={styles.card_row}>
              <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '18' }]}>
                <Ionicons name="checkmark-circle" size={20} color={themeColor} />
              </View>
              <Text style={[styles.rowAction, { color: themeColor }]}>Contact saved</Text>
            </View>
          </View>
        )}

        {/* ─── Block / Unblock + Report user ─── */}
        {peerId ? (
          <View style={[styles.card, { backgroundColor: cardBg }]}>
            <TouchableOpacity
              style={styles.card_row}
              activeOpacity={0.6}
              onPress={handleToggleBlock}
              disabled={blockBusy}
            >
              <View style={[styles.rowIconWrap, { backgroundColor: '#EF444418' }]}>
                {blockBusy ? (
                  <ActivityIndicator size="small" color="#EF4444" />
                ) : (
                  <MaterialCommunityIcons
                    name={isPeerBlocked ? "account-check-outline" : "account-cancel-outline"}
                    size={20}
                    color="#EF4444"
                  />
                )}
              </View>
              <Text style={[styles.rowAction, { color: '#EF4444' }]}>
                {isPeerBlocked ? `Unblock ${displayName}` : `Block ${displayName}`}
              </Text>
            </TouchableOpacity>
            <View style={[styles.separator, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.07)' : 'rgba(15,30,50,0.07)' }]} />
            <TouchableOpacity
              style={styles.card_row}
              activeOpacity={0.6}
              onPress={() => setReportVisible(true)}
            >
              <View style={[styles.rowIconWrap, { backgroundColor: '#EF444418' }]}>
                <Ionicons name="flag-outline" size={19} color="#EF4444" />
              </View>
              <Text style={[styles.rowAction, { color: '#EF4444' }]}>{isBusinessPeer ? 'Report business' : `Report ${displayName}`}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </ScrollView>

      <ReportBottomSheet
        visible={reportVisible}
        onClose={() => setReportVisible(false)}
        payload={{ reportType: 'user', reportedUserId: peerId, chatId }}
      />
    </View>
  );
}

// ─────────────────────────────────────────────
// Reusable bits
// ─────────────────────────────────────────────

const miniHit = { top: 8, bottom: 8, left: 6, right: 6 };

function ActionColumn({ icon, label, color, onPress, disabled }) {
  return (
    <TouchableOpacity
      style={[styles.actionCol, disabled && styles.actionColDisabled]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.6}
    >
      <Ionicons name={icon} size={24} color={color} />
      <Text style={[styles.actionColLabel, { color }]} numberOfLines={1}>{label}</Text>
    </TouchableOpacity>
  );
}

function InfoRow({ icon, iconColor, value, label, primary, sub, onPress, multiline, copyValue, copyLabel }) {
  const Wrapper = onPress ? TouchableOpacity : View;
  return (
    <Wrapper style={styles.card_row} onPress={onPress} activeOpacity={0.6}>
      <View style={[styles.rowIconWrap, { backgroundColor: iconColor + '18' }]}>
        <Ionicons name={icon} size={18} color={iconColor} />
      </View>
      <View style={{ flex: 1 }}>
        <Text
          style={[styles.rowValue, { color: primary }]}
          numberOfLines={multiline ? 0 : 1}
          selectable
        >
          {value}
        </Text>
        <Text style={[styles.fieldLabel, { color: sub }]}>{label}</Text>
      </View>
      {copyValue ? <CopyFieldButton value={copyValue} label={copyLabel || label} /> : null}
    </Wrapper>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  loadingContainer: { flex: 1, justifyContent: 'center', alignItems: 'center' },

  // ── Top bar (transparent over hero, solid when scrolled) ──
  topBarSafe: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 100,
  },
  topBarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 6,
  },
  topBarBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topBarBtnFloating: {
    backgroundColor: 'rgba(0,0,0,0.32)',
  },
  collapsedInfo: { flex: 1, paddingHorizontal: 8, justifyContent: 'center' },
  collapsedNameRow: { flexDirection: 'row', alignItems: 'center' },
  collapsedVerified: { marginLeft: 4 },
  collapsedName: { fontFamily: 'Roboto-SemiBold', fontSize: 16, lineHeight: 20 },
  collapsedSub: { fontFamily: 'Roboto-Regular', fontSize: 11, lineHeight: 14, marginTop: 1 },

  // ── Hero ──
  hero: {
    width: '100%',
    height: HERO_HEIGHT,
    position: 'relative',
    overflow: 'hidden',
    // Rounded bottom so the hero photo tucks into the themed page background.
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
  },
  heroImage: { width: '100%', height: '100%' },
  heroFallback: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  heroInitial: {
    color: '#fff',
    fontSize: 120,
    fontFamily: 'Roboto-SemiBold',
    includeFontPadding: false,
  },
  heroGradientWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'flex-end',
  },
  heroTopScrimWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
  },
  heroOverlay: {
    position: 'absolute',
    left: 20,
    right: 20,
    bottom: 18,
  },
  heroNameRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  heroName: {
    color: '#fff',
    fontFamily: 'Roboto-SemiBold',
    fontSize: 27,
    flexShrink: 1,
    letterSpacing: 0.2,
    textShadowColor: 'rgba(0,0,0,0.45)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 5,
  },
  heroVerified: {
    textShadowColor: 'rgba(0,0,0,0.45)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 4,
  },
  heroOnlineDot: {
    width: 11,
    height: 11,
    borderRadius: 6,
    backgroundColor: '#03b0a2',
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.9)',
  },
  heroStatus: {
    color: 'rgba(255,255,255,0.9)',
    fontFamily: 'Roboto-Regular',
    fontSize: 14,
    marginTop: 5,
    textShadowColor: 'rgba(0,0,0,0.45)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 3,
  },

  // ── Action buttons — single grouped card, WhatsApp style ──
  actionsCard: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 10,
    marginTop: 12,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(128,128,128,0.18)',
  },
  actionCol: {
    flex: 1,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  actionColDisabled: { opacity: 0.4 },
  actionDivider: {
    width: StyleSheet.hairlineWidth,
    alignSelf: 'stretch',
    marginVertical: 12,
  },
  actionColLabel: {
    fontFamily: 'Roboto-Medium',
    fontSize: 13,
    letterSpacing: 0.1,
  },

  // ── Inset grouped cards ──
  card: {
    marginHorizontal: 10,
    marginTop: 12,
    borderRadius: 14,
    overflow: 'hidden',
    // Neutral hairline edge so cards stay delineated from the page in BOTH
    // themes (in light mode `surface` and `background` are close in value).
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(128,128,128,0.18)',
  },
  sectionTitle: { fontFamily: 'Roboto-Medium', fontSize: 13, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4 },
  sectionEmpty: { fontFamily: 'Roboto-Regular', fontSize: 14, paddingHorizontal: 14, paddingVertical: 12 },
  groupRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, paddingHorizontal: 14 },
  groupAvatar: { width: 46, height: 46, borderRadius: 23 },
  card_row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 14,
    gap: 14,
  },
  rowIconWrap: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowValue: {
    fontFamily: 'Roboto-Regular',
    fontSize: 16.5,
  },
  rowAction: {
    fontFamily: 'Roboto-Medium',
    fontSize: 15.5,
    flex: 1,
  },
  separator: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 64,
  },
  fieldLabel: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13.5,
    marginTop: 3,
  },

  // About
  aboutRow: {
    paddingVertical: 16,
    paddingHorizontal: 12,
  },
  aboutText: {
    fontFamily: 'Roboto-Regular',
    fontSize: 16.5,
    lineHeight: 23,
  },

  // Phone
  phoneRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 12,
    gap: 6,
  },
  phoneValue: {
    fontFamily: 'Roboto-Regular',
    fontSize: 16.5,
  },
  miniAction: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },

  divider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 64,
  },

  // Encryption hint
  encryptionRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 30,
    paddingTop: 18,
    paddingBottom: 2,
  },
  encryptionText: {
    fontFamily: 'Roboto-Regular',
    fontSize: 12.5,
    textAlign: 'center',
    lineHeight: 17,
  },

  errorText: {
    color: '#FF3B30',
    fontSize: 12,
    paddingHorizontal: 18,
    paddingBottom: 10,
  },
});
