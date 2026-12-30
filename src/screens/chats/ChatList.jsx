import React, { useState, useEffect, useRef, useCallback, useMemo, memo } from 'react';
import {
  FlatList,
  View,
  Text,
  StatusBar,
  TouchableOpacity,
  ActivityIndicator,
  Modal,
  Animated,
  Platform,
  Alert,
  StyleSheet,
  Dimensions,
  BackHandler,
  Keyboard,
  DeviceEventEmitter,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useTheme } from '../../contexts/ThemeContext';
import { useDispatch, useSelector } from 'react-redux';
import { chatListData } from '../../Redux/Reducer/Chat/Chat.reducer';
import { useFocusEffect } from '@react-navigation/native';
import { FontAwesome6, AntDesign, MaterialCommunityIcons, Ionicons } from '@expo/vector-icons';
import { useRealtimeChatActions, useRealtimeChatLists } from '../../contexts/RealtimeChatContext';
import ChatCard from '../../components/ChatCard';
import { isSelfChat, selfChatLabel, selfIdentityOf } from '../../utils/selfChat';
import ProfilePreviewModal from '../../components/ProfilePreviewModal';
import useStatusIndicators from '../../hooks/useStatusIndicators';
import useContactDirectory, { peerPrivacyOf } from '../../hooks/useContactDirectory';
import useDisplayName from '../../hooks/useDisplayName';
import {
  resolveDisplayName as resolveCanonicalName, getSavedName, peerHidesContact, getPeerIdentity,
} from '../../services/contactNameStore';
import { getPeerProfileName } from '../../services/peerProfileNameStore';
import { avatarNameSource, getAvatarColor, getAvatarInitial, shouldShowAvatarInitial, UNSAVED_AVATAR_BG } from '../../utils/avatarIdentity';
import { useCall } from '../../calls/useCall';
import { viewGroup as viewGroupApi } from '../../Redux/Services/Group/Group.Services';
import ChatCache from '../../services/ChatCache';
import ChatDatabase from '../../services/ChatDatabase';
import { clearChatDraft } from '../../services/chatDraftStore';
import ContactDatabase from '../../services/ContactDatabase';
import { primeDeviceContactsIndex } from '../../services/SaveContactService';
import { subscribeSessionReset } from '../../services/sessionEvents';
import { prewarmChat, prewarmChats } from '../../services/ChatPrewarm';
import { apiCall } from '../../Config/Https';
import { normalizeChatStorageId, removeMessagesByChatId, CHAT_RESTORED_EVENT } from '../../utils/chatClearStorage';
import { orderChatsForDisplay } from '../../utils/chatOrder';
import { buildQuery, contactMatchScore } from '../../utils/contactSearch';
import useUserDirectorySearch from '../../hooks/useUserDirectorySearch';
import { requestContactsPermission } from '../../contexts/useContactSync';
import useOpenUserChat from '../../hooks/useOpenUserChat';
import UserSearchRow from '../../components/UserSearchRow';
import AppSearchBar from '../../components/AppSearchBar';
import GlobalMessageResults from '../../components/GlobalMessageResults';
import { SearchFilterChips } from '../../components/ChatSearchPanel';
import useGlobalMessageSearch from '../../hooks/useGlobalMessageSearch';
import { resultChatKey } from '../../utils/chatSearch';
import { getUserSettings } from '../../Redux/Services/Profile/Settings.Services';
import {
  DELETED_PWD_SET_KEY,
  getDeletedChatConfig,
  saveDeletedChatConfig,
  markDeletedPasswordSet,
} from '../../utils/deletedChatConfig';
import { APP_TAG_NAME } from '@env';
import { ImageZoom } from '@likashefqet/react-native-image-zoom';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ChatListTick } from '../../components/MessageTicks';
import AppImage from '../../components/AppImage';
import { isChatLocked } from '../../services/chatLockStore';
import { takeCallLocationConsentPrompt, subscribeCallLocationConsent } from '../../utils/callLocationConsent';
import {
  loadChatVaultIndex, hasAnySavedChatPassword, canUseChatLockBiometrics, isChatVaultOpen, openChatVault,
} from '../../services/chatLockVault';
const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get('window');

// Debug switch for tracing WHERE the chat list comes from (SQLite cache vs the
// REST API). The list renders from SQLite (via the realtime context); the API
// is hit once per launch to reconcile that snapshot with the server, when
// SQLite is empty (first login), on pull-to-refresh, and to hydrate a
// brand-new chat missing its name/avatar. Flip to false to silence.
const DEBUG_CHAT_SOURCE = true;
const cllog = (...args) => { if (DEBUG_CHAT_SOURCE) console.log('[CHAT-SOURCE]', ...args); };

// iOS: presenting a Modal (or Alert) while another Modal is still dismissing
// wedges UIKit's presentation stack — every touch dies and the app looks hung
// (the reported "delete a chat → device stuck" freeze). Always let the outgoing
// modal finish dismissing before presenting the next one. Android has no such
// race, so the delay is 0 there and behavior is unchanged.
const MODAL_TRANSITION_MS = Platform.OS === 'ios' ? 450 : 0;
const afterModalDismiss = (fn) => setTimeout(fn, MODAL_TRANSITION_MS);

/**
 * Which user's chat list has already been reconciled with the SERVER in this
 * app process (see the cold-start effect in the component).
 *
 * Module scope on purpose: ChatList mounts and unmounts as the user moves
 * around the tabs, and a per-instance ref would refetch the whole list every
 * time they came back to Chats.
 */
let coldStartReconciledFor = null;
/**
 * Let the local-first paint land before asking the server anything. The point
 * of the cold-start refresh is to be invisible — the list is already on screen
 * by the time it runs.
 */
const COLD_START_REFRESH_DELAY_MS = 700;
/** Post-launch networks are flaky (token just written, socket still coming up). */
const COLD_START_REFRESH_MAX_ATTEMPTS = 3;
const waitModalDismiss = () => new Promise((resolve) => setTimeout(resolve, MODAL_TRANSITION_MS));

const MUTE_OPTIONS = [
  { key: '8h', label: '8 hours', icon: 'clock-time-eight-outline', duration: 8 * 60 * 60 * 1000 },
  { key: '1w', label: '1 week', icon: 'calendar-week', duration: 7 * 24 * 60 * 60 * 1000 },
  { key: 'always', label: 'Always', icon: 'bell-off-outline', duration: 0 },
];

const name = APP_TAG_NAME

// Resolve the peer's registered user id for a private chat. Prefer the explicit
// peerUser id, then peerUserId, and finally fall back to parsing it out of a
// canonical chatId (`u_<idA>_<idB>`) — that last case catches half-hydrated rows
// (e.g. an incoming-message stub) that carry only a chatId. Returns '' for
// groups or when nothing resolves.
const peerIdOf = (chat, currentUserId) => {
  const isGroup = chat?.chatType === 'group' || chat?.isGroup;
  if (isGroup) return '';
  const direct = String(chat?.peerUser?._id || chat?.peerUserId || '');
  if (direct) return direct;
  const cid = String(chat?.chatId || chat?._id || '');
  if (currentUserId && cid.startsWith('u_')) {
    const parts = cid.slice(2).split('_');
    if (parts.length === 2) {
      // Self chat (`u_<id>_<id>`): both halves are me, so there is no "other" —
      // the peer IS me. Without this the row resolved to no peer at all and fell
      // out of dedupe/name resolution entirely.
      if (parts[0] === parts[1]) return String(currentUserId);
      const other = parts.find((p) => p && p !== String(currentUserId));
      if (other) return other;
    }
  }
  return '';
};

// One place that turns a chat row into the string the UI shows. Private rows go
// through the canonical rule (saved name → number → server push name); groups
// and channels keep their server-side name. Used by search + the action-sheet
// title so they can never disagree with the row itself (ChatCard).
// `me` is the owner's profile slice — only the self-chat branch needs it, to
// apply the owner's own contact-privacy toggle (see selfChatLabel).
const chatRowLabel = (item, me = null) => {
  if (!item) return '';
  const isGroupItem = item?.chatType === 'group' || item?.isGroup;
  const isBroadcastItem = item?.chatType === 'broadcast' || item?.isBroadcast;
  if (isBroadcastItem) return item?.chatName || item?.broadcastChannel?.name || 'Channel';
  if (isGroupItem) return item?.chatName || item?.group?.name || item?.groupName || 'Group';
  const selfMobile =
    item?.mobileNumber
    || item?.peerUser?.mobileNumber
    || (item?.peerUser?.mobile?.number
      ? `${item.peerUser.mobile.code || ''}${item.peerUser.mobile.number}`
      : '');
  if (isSelfChat(item)) {
    return selfChatLabel({
      mobileNumber: selfMobile,
      name: item?.peerUser?.fullName || item?.chatName,
      ...selfIdentityOf(me),
    });
  }
  const peerMobile =
    item?.mobileNumber
    || item?.peerUser?.mobileNumber
    || (item?.peerUser?.mobile?.number
      ? `${item.peerUser.mobile.code || ''}${item.peerUser.mobile.number}`
      : (typeof item?.peerUser?.mobile === 'string' ? item.peerUser.mobile : ''));
  return resolveCanonicalName({
    userId: item?.peerUser?._id || item?.peerUser?.userId || item?.peerUserId,
    phone: peerMobile,
    pushName: item?.peerUser?.fullName || item?.chatName || item?.peerUser?.userName,
    // Contact privacy. This label feeds the row title, the profile-preview
    // popup, the image viewer caption and the action sheet header — so without
    // these the popup kept showing the number even after the row itself had
    // switched to the "@handle".
    username: item?.peerUser?.userName || item?.peerUser?.publicUsername || item?.userName || null,
    hideContact: Boolean(item?.peerUser?.hideContact ?? item?.hideContact),
    fallback: 'Unknown',
  });
};

// Every number we know for a chat row — so search matches a number the user
// types even when the row currently displays a saved name.
const chatRowNumbers = (item) => [
  item?.mobileNumber,
  item?.peerUser?.mobileNumber,
  item?.peerUser?.mobile?.number,
  item?.peerUser?.phone,
].filter(Boolean).map(String);

// Every @handle we know for a chat's peer, lower-cased and without the "@".
const chatRowUsernames = (item) => [
  item?.peerUser?.userName,
  item?.peerUser?.username,
  item?.peerUser?.publicUsername,
  item?.otherUser?.userName,
].filter(Boolean).map((u) => String(u).replace(/^@+/, '').toLowerCase());

// Force the chat row's displayed name to match the user's saved contact name.
// `contactMap` is userId -> { fullName, profileImage } built from the locally
// synced registered-contacts (ContactDatabase). When the peer is a saved
// contact we override peerUser.fullName so the chat list name is ALWAYS the
// same as the name in the registered contact list — regardless of which path
// (socket / api / sqlite) delivered the row or what name it shipped. The
// account profile image is kept (only used as a fallback). Unsaved peers and
// groups are returned unchanged.
const applyContactName = (chat, peerId, contactMap) => {
  if (!contactMap || !peerId) return chat;
  const saved = contactMap[peerId];
  const savedName = saved && String(saved.fullName || '').trim();
  if (!savedName) return chat;
  return {
    ...chat,
    peerUser: {
      ...(chat?.peerUser || {}),
      _id: peerId,
      fullName: savedName,
      profileImage: chat?.peerUser?.profileImage || saved.profileImage || null,
    },
  };
};

// Collapse any private chats that resolve to the SAME peer user into ONE row,
// so the chat list is always unique per contact. The in-memory state can
// momentarily hold two rows for one peer — e.g. an old number-only row plus a
// freshly saved-contact row, or a legacy unsorted chatId alongside the canonical
// sorted one. We key strictly by the peer's registered user id. When a peer has
// duplicates the CANONICAL (sorted-id) row wins, else the most recently active
// one; name/avatar/unread are merged so the surviving row never loses data.
// Groups and rows with no resolved peer id pass through untouched. The surviving
// row's name is then forced to the saved-contact name via `contactMap`.
const dedupeChatsByPeer = (list, currentUserId, contactMap) => {
  if (!Array.isArray(list) || list.length === 0) return [];
  const canonicalId = (peerId) =>
    currentUserId && peerId ? `u_${[String(currentUserId), String(peerId)].sort().join('_')}` : null;
  const tsOf = (c) => new Date(c?.lastMessageAt || c?.updatedAt || 0).getTime() || 0;

  const indexByPeer = new Map();
  const result = [];
  for (const chat of list) {
    const peerId = peerIdOf(chat, currentUserId);
    if (!peerId) { result.push(chat); continue; }

    if (!indexByPeer.has(peerId)) {
      indexByPeer.set(peerId, result.length);
      result.push(applyContactName(chat, peerId, contactMap));
      continue;
    }

    const idx = indexByPeer.get(peerId);
    const keeper = result[idx];
    const cid = canonicalId(peerId);
    const chatCanon = Boolean(cid && String(chat?.chatId || chat?._id) === cid);
    const keeperCanon = Boolean(cid && String(keeper?.chatId || keeper?._id) === cid);

    let winner = keeper;
    let loser = chat;
    if (chatCanon && !keeperCanon) { winner = chat; loser = keeper; }
    else if (chatCanon === keeperCanon && tsOf(chat) > tsOf(keeper)) { winner = chat; loser = keeper; }

    const merged = {
      ...loser,
      ...winner,
      peerUser: {
        ...(loser?.peerUser || {}),
        ...(winner?.peerUser || {}),
        _id: peerId,
        fullName: winner?.peerUser?.fullName || loser?.peerUser?.fullName || '',
        profileImage: winner?.peerUser?.profileImage || loser?.peerUser?.profileImage || null,
      },
      unreadCount: Math.max(Number(winner?.unreadCount || 0), Number(loser?.unreadCount || 0)),
    };
    result[idx] = applyContactName(merged, peerId, contactMap);
  }
  return result;
};

// Module-level warm cache for the saved-contact name map (userId ->
// { fullName, profileImage }). It lives OUTSIDE the component so it survives the
// ChatList unmount/remount that `detachInactiveScreens` triggers on tab switches.
// Re-entering the Chats tab seeds names synchronously from this cache — no
// "Unknown" name flash, and no blocking ContactDatabase read on the render path.
// A non-blocking background refresh on focus still keeps it fresh, and it is
// cleared on session reset so contact names never leak across account switches.
let _contactMapCache = null;
/**
 * The same read, kept as ROWS rather than a name map — that is what search
 * needs. A row carries the number and the local name, so a saved contact you
 * have never messaged can still be found by typing either. Same lifetime and
 * the same session-reset wipe as the map above; they are filled together.
 */
let _registeredContactsCache = null;
subscribeSessionReset(() => {
  _contactMapCache = null;
  _registeredContactsCache = null;
});

// Shallow content equality so a background refresh that produced an identical
// map does not create a new reference (which would needlessly re-run the
// dedupe/derivation memo on the warm chat list).
const isSameContactMap = (a, b) => {
  if (a === b) return true;
  if (!a || !b) return false;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    const av = a[k];
    const bv = b[k];
    if (!bv || av.fullName !== bv.fullName || av.profileImage !== bv.profileImage) return false;
  }
  return true;
};

// Memoized chat-row wrapper. The FlatList renderItem previously inlined the row,
// minting fresh onPress/onLongPress/onAvatarPress closures (and getter props) for
// EVERY row on EVERY parent render (presence/typing/status/list ticks), which
// defeated memo(ChatCard) → the whole visible list re-rendered each tick ("slow
// to update" warning, jank, OOM crash on large lists). This component is memo'd on
// stable props (item ref, theme, booleans, stable callbacks/getters), so only rows
// whose own data actually changed re-render. The per-row closures are built HERE,
// inside a component that re-renders only when its props change — not in the parent.
const ChatListRow = memo(function ChatListRow({
  item,
  theme,
  isSelected,
  statusInfo,
  selectionMode,
  onOpen,
  onToggleSelect,
  onEnterSelection,
  onOpenStatusViewer,
  onOpenProfile,
  getUserColor,
  getPreviewText,
  getRelativeTime,
  getLastMessageText,
  renderMessageStatus,
}) {
  const itemChatId = item?.chatId || item?._id;
  return (
    <View>
      <ChatCard
        item={item}
        theme={theme}
        isSelected={isSelected}
        statusInfo={statusInfo}
        onPress={() => {
          if (selectionMode) onToggleSelect(itemChatId);
          else onOpen(item);
        }}
        onLongPress={() => {
          if (selectionMode) onToggleSelect(itemChatId);
          else onEnterSelection(itemChatId);
        }}
        onAvatarPress={() => {
          if (selectionMode) onToggleSelect(itemChatId);
          else if (statusInfo && statusInfo.count > 0) onOpenStatusViewer(statusInfo.group);
          else onOpenProfile(item);
        }}
        getUserColor={getUserColor}
        getPreviewText={getPreviewText}
        getRelativeTime={getRelativeTime}
        getLastMessageText={getLastMessageText}
        renderMessageStatus={renderMessageStatus}
      />
      {isSelected && (
        <View style={styles.selectionCheckOverlay} pointerEvents="none">
          <View style={[styles.selectionCheckCircle, { backgroundColor: theme.colors.themeColor }]}>
            <Ionicons name="checkmark" size={14} color="#fff" />
          </View>
        </View>
      )}
    </View>
  );
});

export default function ChatList({ navigation }) {
  // Contacts permission is asked HERE, on the chat list, before the Select
  // Contact screen opens — that screen only reads the status on focus and never
  // prompts. It opens whatever the answer: granted → it syncs and shows the
  // contacts; denied / blocked → it shows its Refresh Contacts button, which
  // asks again. Resolves at once, with no dialog, when access is already held.
  const openingContactsRef = useRef(false);
  const openContacts = useCallback(async () => {
    if (openingContactsRef.current) return; // a second tap while the dialog is up
    openingContactsRef.current = true;
    try {
      await requestContactsPermission({ prompt: true });
    } finally {
      openingContactsRef.current = false;
    }
    navigation.navigate('ContactsTab');
  }, [navigation]);

  const { theme, isDarkMode } = useTheme();
  const fadeAnim = useRef(new Animated.Value(0)).current;
  const openSwipeableRef = useRef(null);
  const dispatch = useDispatch();
  const { chatsData, isLoading } = useSelector((state) => state.chat);
  // My own handle + privacy toggle — the self-chat row is labelled from it.
  const myProfile = useSelector((state) => state.profile?.profileData);

  // WhatsApp-style status rings on chat rows: a userId → indicator map kept live
  // via the status feed + realtime sockets (see the hook for data-source order).
  const statusByUserId = useStatusIndicators();
  const { resolveName } = useContactDirectory();
  // Canonical resolver + a version counter that changes whenever the address
  // book changes, so search/derived memos re-run with the new names.
  const { namesVersion } = useDisplayName();
  const { startAudioCall, startVideoCall, startGroupAudioCall, startGroupVideoCall } = useCall();

  const [visible, setVisible] = useState(false);
  // Overflow (3-dots) menu anchor. Custom Modal dropdown replaces the flaky
  // react-native-paper Menu, which got STUCK on rapid taps (options stopped
  // appearing). We measure the button and pin the dropdown under it.
  const menuBtnRef = useRef(null);
  const [menuPos, setMenuPos] = useState({ top: 0, right: 12 });
  const openHeaderMenu = useCallback(() => {
    const node = menuBtnRef.current;
    if (node && node.measureInWindow) {
      node.measureInWindow((x, y, w, h) => {
        // The dropdown is inside a statusBarTranslucent Modal, whose coordinate
        // space starts at the very top of the screen — but measureInWindow
        // reports the button BELOW the status bar. Without adding that height
        // back, the card is drawn a status bar too high and crowds the header.
        const statusBarOffset = Platform.OS === 'android' ? (StatusBar.currentHeight || 0) : 0;
        setMenuPos({
          // 12dp of air under the button, not 6 — the card reads as its own
          // layer instead of hanging off the header.
          top: y + h + 2 + statusBarOffset,
          right: Math.max(8, SCREEN_WIDTH - (x + w)),
        });
        setVisible(true);
      });
    } else {
      setVisible(true);
    }
  }, []);
  const [refreshing, setRefreshing] = useState(false);
  // timeTick drives the 30s relative-time refresh. With memoized rows it must be
  // threaded into renderItem so visible rows re-render and recompute "Today" /
  // "Yesterday" etc. (only the ~10-15 mounted rows re-render — negligible).
  const [timeTick, setTimeTick] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  // Global message search (Step 26): type / date chips under the search bar.
  // With a chip on, only matching MESSAGES are listed (chats/people hidden).
  const [msgType, setMsgType] = useState(null);
  const [msgDateFilter, setMsgDateFilter] = useState(null);
  const [searchFocused, setSearchFocused] = useState(false);
  const msgFiltersOn = Boolean(msgType || msgDateFilter);
  // Read by the (earlier-declared) Back handler without re-subscribing.
  const searchFocusedRef = useRef(false);
  const searchQueryRef = useRef('');
  const msgFiltersOnRef = useRef(false);
  const exitSearchModeRef = useRef(null);
  searchFocusedRef.current = searchFocused;
  searchQueryRef.current = searchQuery;
  msgFiltersOnRef.current = msgFiltersOn;
  const [activeFilter, setActiveFilter] = useState('all');
  const [actionSheetVisible, setActionSheetVisible] = useState(false);
  const [muteSheetVisible, setMuteSheetVisible] = useState(false);
  const [selectedChatItem, setSelectedChatItem] = useState(null);
  const [profilePreviewVisible, setProfilePreviewVisible] = useState(false);
  const [deleteModalVisible, setDeleteModalVisible] = useState(false);
  const [deleteForEveryone, setDeleteForEveryone] = useState(false);
  const [currentUserId, setCurrentUserId] = useState(null);
  // userId -> { fullName, profileImage } for locally-synced registered contacts.
  // Used to force each chat row's name to the saved-contact name (the same name
  // shown in the contact list). Refreshed whenever the screen regains focus, so
  // a contact saved/renamed elsewhere is reflected on return.
  const [contactMap, setContactMap] = useState(_contactMapCache);
  // Saved contacts as rows — the pool chat-list search offers people from when
  // they have no chat yet (see userSearchResults).
  const [registeredContacts, setRegisteredContacts] = useState(_registeredContactsCache || []);

  // Multi-select state (WhatsApp-style "delete for me" of multiple chats)
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedChatIds, setSelectedChatIds] = useState([]);
  // "Add to deleted chats" (panic-password automation). The header action only
  // appears when a deleted-chats password actually exists — arming chats with no
  // password to trigger them would be a dead switch. `armedChatIds` is the set
  // already armed, so re-adding the same chat is a no-op instead of a duplicate.
  const [deletedPwdSet, setDeletedPwdSet] = useState(false);
  const [armedChatIds, setArmedChatIds] = useState([]);
  const [armedScope, setArmedScope] = useState('me');
  // Phase 10 Step 2: the account's deleteAllChats — every chat is already armed.
  const [armedAll, setArmedAll] = useState(false);
  const [isArming, setIsArming] = useState(false);
  const [bulkDeleteModalVisible, setBulkDeleteModalVisible] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  // Visible during the entire blocking delete (server call + local cleanup).
  // Prevents the user from interacting with the list mid-delete.
  const [bulkDeleteProgress, setBulkDeleteProgress] = useState({ visible: false, label: '' });

  const exitSelectionMode = useCallback(() => {
    setSelectionMode(false);
    setSelectedChatIds([]);
  }, []);

  const toggleChatSelection = useCallback((chatId) => {
    if (!chatId) return;
    setSelectedChatIds((prev) => {
      if (prev.includes(chatId)) {
        const next = prev.filter((id) => id !== chatId);
        if (next.length === 0) setSelectionMode(false);
        return next;
      }
      return [...prev, chatId];
    });
  }, []);

  const enterSelectionMode = useCallback((chatId) => {
    if (!chatId) return;
    setSelectionMode(true);
    setSelectedChatIds((prev) => (prev.includes(chatId) ? prev : [...prev, chatId]));
  }, []);

  // Android hardware back clears the selection first (WhatsApp behavior).
  // Without this the back press fell through to the navigator and — this being
  // the root tab — closed the app while chats were still selected. Only
  // swallowed WHILE something is selected; with an empty selection back keeps
  // its default meaning (leave the app).
  // Step 39: "Save your location on calls?" once per launch while the account's
  // answer is not_asked (it may land after this screen is already showing).
  useFocusEffect(useCallback(() => {
    let t = null;
    const tryAsk = () => {
      if (t) return;
      t = setTimeout(() => {
        t = null;
        if (takeCallLocationConsentPrompt()) navigation.navigate('CallLocationConsent');
      }, 900);
    };
    tryAsk();
    const unsub = subscribeCallLocationConsent(tryAsk);
    return () => { unsub(); if (t) clearTimeout(t); };
  }, [navigation]));

  useFocusEffect(useCallback(() => {
    const onBack = () => {
      if (selectionMode || selectedChatIds.length > 0) {
        exitSelectionMode();
        return true;
      }
      // Back closes search mode (text + message filters) before the app.
      if (searchFocusedRef.current || searchQueryRef.current || msgFiltersOnRef.current) {
        exitSearchModeRef.current?.();
        return true;
      }
      return false;
    };
    const sub = BackHandler.addEventListener('hardwareBackPress', onBack);
    return () => sub.remove();
  }, [selectionMode, selectedChatIds.length, exitSelectionMode]));

  // Load current user id once — used to gate tick rendering to outgoing last-messages only
  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem('userInfo');
        const u = raw ? JSON.parse(raw) : null;
        const id = u?._id || u?.id || null;
        if (id) setCurrentUserId(String(id));
      } catch {}
    })();
  }, []);

  // Navigate IMMEDIATELY. The previous version awaited SQLite reads first,
  // which on a freshly-updated app would block behind expo-sqlite schema
  // migrations — making the chat list look unresponsive until migrations
  // finished. The preload is now fire-and-forget; ChatScreen has its own
  // SQLite load fallback if the cache is cold when it mounts.
  const openChat = useCallback((item) => {
    const chatId = item?.chatId || item?._id;
    // Always navigate first — never let a tap depend on async work completing.
    navigation.navigate('ChatScreen', { item });

    if (!chatId) return;

    // Last-resort warm. The list-level prewarm below normally has this thread
    // in memory well before the tap, so this is usually a no-op hit; it only
    // does real work for a chat below the prewarm cut-off (deep in the list, or
    // reached from search). It still races ChatScreen's own mount and will
    // usually lose that race — which is fine, ChatScreen reads SQLite itself.
    // The point is that the row is warm for the NEXT open.
    prewarmChat(chatId);
  }, [navigation]);
  const [isDeletingChat, setIsDeletingChat] = useState(false);
  const [imageViewerVisible, setImageViewerVisible] = useState(false);
  // Profile modal animations
  const profileOpacityAnim = useRef(new Animated.Value(0)).current;
  const profileScaleAnim = useRef(new Animated.Value(0)).current;
  // Action sheet slide animation
  const sheetSlideAnim = useRef(new Animated.Value(300)).current;
  const sheetBgAnim = useRef(new Animated.Value(0)).current;

  const {
    hydrateChats,
    requestChatInfo,
    pinChat,
    unpinChat,
    muteChat,
    unmuteChat,
    archiveChat,
    unarchiveChat,
    applyChatClearedPreview,
    removeChat,
  } = useRealtimeChatActions();
  const {
    chatList: realtimeChatList,
    archivedChatList: realtimeArchivedChatList,
    lockedChatList: realtimeLockedChatList = [],
  } = useRealtimeChatLists();

  // Locked chats (Step 30) never appear here — not even from the Redux
  // fallback; they live behind the "Locked chats" row.
  const notLocked = (chat) => !isChatLocked(chat?.chatId || chat?._id) && chat?.isLocked !== true;
  const effectiveChatList = Array.isArray(realtimeChatList)
    ? realtimeChatList
    : (Array.isArray(chatsData) ? chatsData.filter((chat) => !chat?.isArchived && notLocked(chat)) : []);

  const effectiveArchivedChatList = Array.isArray(realtimeArchivedChatList)
    ? realtimeArchivedChatList
    : (Array.isArray(chatsData) ? chatsData.filter((chat) => Boolean(chat?.isArchived) && notLocked(chat)) : []);

  // Guarantee a unique-per-contact list — never render two rows for the same
  // peer user id. (Defensive: the realtime reducer alias-merges on updates, but
  // this collapses any residual duplicates, e.g. a legacy unsorted-id row.)
  const dedupedChatList = useMemo(
    () => dedupeChatsByPeer(effectiveChatList, currentUserId, contactMap),
    [effectiveChatList, currentUserId, contactMap]
  );

  const getLastMessageText = useCallback((item) => item?.lastMessageDisplay?.fullText || item?.lastMessageDisplay?.text || item?.lastMessage?.text || 'No messages yet', []);

  // LayoutAnimation disabled — causes frame drops on low-end Android devices

  const filteredChats = useMemo(() => {
    if (dedupedChatList.length === 0) return [];
    let chats = dedupedChatList;
    if (activeFilter === 'groups') {
      chats = chats.filter((item) => item?.chatType === 'group' || item?.isGroup);
    } else if (activeFilter === 'chats') {
      chats = chats.filter((item) => item?.chatType !== 'group' && !item?.isGroup);
    } else if (activeFilter === 'unread') {
      chats = chats.filter((item) => Number(item?.unreadCount || 0) > 0);
    }
    if (searchQuery.trim() === '') return orderChatsForDisplay(chats);
    const query = searchQuery.toLowerCase().trim();
    chats = chats.filter((item) => {
      const isGroupItem = item?.chatType === 'group' || item?.isGroup;
      const isBroadcastItem = item?.chatType === 'broadcast' || item?.isBroadcast;
      const chatDisplayName = (isGroupItem || isBroadcastItem)
        ? (item?.chatName || item?.group?.name || '').toLowerCase()
        // Search the RESOLVED name (what the row actually shows), not the
        // server's profile name — otherwise a saved contact renamed on this
        // device is unfindable.
        : chatRowLabel(item, myProfile).toLowerCase();
      const lastMessage = getLastMessageText(item).toLowerCase();
      // Also match on the peer's number, digits-only, so "7742" finds them.
      const queryDigits = query.replace(/\D/g, '');
      const numberHit = queryDigits.length >= 3
        && chatRowNumbers(item).some((n) => n.replace(/\D/g, '').includes(queryDigits));
      // And on the peer's @handle, even when the row shows a saved name — the
      // same three keys (name, @username, number) the contact picker takes.
      const handleQuery = query.replace(/^@+/, '');
      const usernameHit = !isGroupItem && !isBroadcastItem && handleQuery.length > 0
        && chatRowUsernames(item).some((u) => u.includes(handleQuery));
      return chatDisplayName.includes(query) || lastMessage.includes(query) || numberHit || usernameHit;
    });
    // Ordered LAST, after every filter, so the visible list is always
    // pinned-first / newest-first regardless of where the rows came from. The
    // realtime context already sorts, but the `chatsData` fallback (the raw
    // REST payload rendered while SQLite hydration is still in flight) does
    // not — that is the path that showed freshly-auto-loaded chats in server
    // order right after a login.
    return orderChatsForDisplay(chats);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchQuery, dedupedChatList, activeFilter, namesVersion, myProfile]);

  const isSearching = searchQuery.trim() !== '';

  /* ── Search that reaches past the chats you already have ──────────────────
   *
   * The box used to filter the existing rows and stop there: to message someone
   * new you had to leave, open the contact picker, and search again — the same
   * query, in a second place. So the results now continue past the last chat
   * with the people you could start one WITH, and tapping one lands in the
   * thread exactly as the picker does (see useOpenUserChat — it is literally
   * the same call, which is what keeps a second chat from being minted).
   *
   * Two pools, because no single one covers all three identifiers:
   *   • SAVED CONTACTS, matched locally — the only pool that can match a NAME,
   *     since the server directory has no idea what this device calls people.
   *     Free: it is a filter over rows already in memory.
   *   • THE SERVER DIRECTORY — @username and mobile number, i.e. people who are
   *     not in this phonebook at all. Debounced, ≥3 chars, cached.
   *
   * Anyone already showing as a chat row is dropped from both, so the list
   * never offers the same person twice.
   */
  const LOCAL_USER_RESULT_LIMIT = 8;

  // Every peer this account already has a thread with — archived included, so a
  // chat you archived does not come back as a "new" person.
  const chatPeerIds = useMemo(() => {
    const ids = new Set();
    if (currentUserId) ids.add(String(currentUserId));
    const collect = (list) => {
      (Array.isArray(list) ? list : []).forEach((chat) => {
        if (!chat || chat.chatType === 'group' || chat.isGroup) return;
        [
          chat?.peerUser?._id,
          chat?.peerUser?.userId,
          chat?.otherUser?._id,
          chat?.otherUser?.userId,
          peerIdOf(chat, currentUserId),
        ].forEach((id) => { if (id) ids.add(String(id)); });
      });
    };
    collect(effectiveChatList);
    collect(effectiveArchivedChatList);
    return ids;
  }, [effectiveChatList, effectiveArchivedChatList, currentUserId]);

  const localUserMatches = useMemo(() => {
    if (!isSearching || registeredContacts.length === 0) return [];
    const q = buildQuery(searchQuery);
    const scored = [];
    registeredContacts.forEach((c) => {
      const id = String(c?.userId || '');
      if (!id || chatPeerIds.has(id)) return;
      // Same ranking the contact picker uses, so one query orders both screens
      // the same way. No username field here — a saved contact row has a name
      // and numbers; the directory pass below is what matches @handles.
      const score = contactMatchScore(
        { name: c.fullName || c.name, phones: [c.phone, c.phoneNumber, c.number, c.mobile?.number] },
        q,
      );
      if (score > 0) scored.push({ score, contact: c });
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, LOCAL_USER_RESULT_LIMIT).map(({ contact }) => {
      // A peer who hides their details shows as their "@handle" only — same
      // rule as every other surface (contactNameStore), phonebook name included.
      const hidden = peerHidesContact(contact.userId, contact);
      const handle = getPeerIdentity(contact.userId)?.userName;
      return {
        id: String(contact.userId),
        name: hidden && handle ? `@${handle}` : (contact.fullName || contact.name || (hidden ? '' : contact.phone) || ''),
        subtitle: hidden ? '' : (contact.phone || contact.phoneNumber || ''),
        avatarUri: contact.profileImage || contact.profilePicture || '',
        isVerified: Boolean(contact.isVerified),
        contact,
      };
    });
    // namesVersion: a privacy toggle recorded in the store re-derives the rows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSearching, searchQuery, registeredContacts, chatPeerIds, namesVersion]);

  // Chat peers are NOT excluded from the lookup: a directory hit on someone you
  // already talk to is how an @username search finds their chat when the row
  // shows a saved name and the chat object carries no handle (see
  // directoryChatHits). They are routed to the chat list instead of the
  // "Not in your chats" section below.
  const directoryExcludeIds = useMemo(() => {
    const ids = new Set();
    if (currentUserId) ids.add(String(currentUserId));
    localUserMatches.forEach((u) => ids.add(String(u.id)));
    return ids;
  }, [currentUserId, localUserMatches]);

  const { results: directoryResults, loading: directoryLoading } = useUserDirectorySearch(
    searchQuery,
    { enabled: isSearching, excludeIds: directoryExcludeIds },
  );

  // Existing chats the server matched by @username / number — shown as chat
  // rows, the way WhatsApp surfaces a thread for any key that identifies it.
  const displayedChats = useMemo(() => {
    if (msgFiltersOn) return [];
    if (!isSearching || !(directoryResults || []).length) return filteredChats;
    const hitIds = new Set(
      directoryResults.map((u) => String(u?.userId || '')).filter((id) => id && chatPeerIds.has(id)),
    );
    if (hitIds.size === 0) return filteredChats;
    const shown = new Set(filteredChats.map((c) => String(c?.chatId || c?._id)));
    const extra = dedupedChatList.filter((c) => {
      if (!c || c.chatType === 'group' || c.isGroup) return false;
      if (activeFilter === 'groups') return false;
      if (activeFilter === 'unread' && !(Number(c?.unreadCount || 0) > 0)) return false;
      if (shown.has(String(c?.chatId || c?._id))) return false;
      return hitIds.has(String(peerIdOf(c, currentUserId) || c?.peerUser?._id || ''));
    });
    return extra.length ? [...filteredChats, ...extra] : filteredChats;
  }, [msgFiltersOn, isSearching, directoryResults, filteredChats, chatPeerIds, dedupedChatList, activeFilter, currentUserId]);

  const userSearchResults = useMemo(() => {
    if (!isSearching) return [];
    const rows = [...localUserMatches];
    (directoryResults || []).forEach((u) => {
      const id = String(u?.userId || '');
      if (!id || chatPeerIds.has(id)) return;
      const handle = u?.userName ? `@${String(u.userName).replace(/^@+/, '')}` : '';
      // With no profile name the server sends the number AS the name; leading
      // with that put a "+" in the avatar and buried the @handle that matched.
      const digitsOf = (s) => String(s || '').replace(/\D/g, '');
      const nameIsNumber = !u?.name || (digitsOf(u.name).length >= 6 && digitsOf(u.name) === digitsOf(u.mobileNumber))
        || /^[+\d][\d\s()+-]*$/.test(String(u.name).trim());
      const realName = nameIsNumber ? '' : u.name;
      const label = realName || handle || u?.mobileNumber || 'Unknown';
      rows.push({
        id,
        name: label,
        // Show the OTHER identifier below the name — the handle when we led
        // with the name, the number when the handle is all there is.
        subtitle: (realName && handle) ? handle : (label === handle ? (u?.hideContact ? '' : (u?.mobileNumber || '')) : handle),
        avatarUri: u?.avatar || '',
        isVerified: Boolean(u?.isVerified),
        contact: {
          _id: id,
          userId: id,
          type: 'registered',
          fullName: realName,
          name: label,
          profileImage: u?.avatar || '',
          profilePicture: u?.avatar || '',
          mobileNumber: u?.mobileNumber || '',
          userName: u?.userName || '',
          isVerified: Boolean(u?.isVerified),
        },
      });
    });
    return rows;
  }, [isSearching, localUserMatches, directoryResults]);

  // Tapping one of those rows opens (or creates) the chat — the contact
  // picker's flow, unchanged. Archived chats are in the pool too, so an
  // archived thread is reopened rather than duplicated.
  const openChatSearchPool = useMemo(
    () => [...(effectiveChatList || []), ...(effectiveArchivedChatList || [])],
    [effectiveChatList, effectiveArchivedChatList],
  );
  const { openUserChat, openingUserId } = useOpenUserChat({ chats: openChatSearchPool });

  // ── Messages across every chat (message:search:global) ──────────────────
  const groupChatIds = useMemo(() => {
    const set = new Set();
    openChatSearchPool.forEach((c) => {
      if (!(c?.chatType === 'group' || c?.isGroup)) return;
      [c?.groupId, c?.group?._id, c?.chatId, c?._id].forEach((v) => { if (v) set.add(String(v)); });
    });
    return set;
  }, [openChatSearchPool]);
  const isGroupChatId = useCallback((id) => groupChatIds.has(String(id)), [groupChatIds]);
  const messageSearch = useGlobalMessageSearch({
    query: searchQuery,
    type: msgType,
    dateFilter: msgDateFilter,
    enabled: true,
    myUserId: currentUserId,
    isGroupChatId,
  });
  // chat-list row for a result: groups by group id, 1:1 by chat id or peer.
  const getRelativeTime = useCallback((value) => {
    const ts = value ? new Date(value).getTime() : 0;
    if (!ts) return '';
    const msgDate = new Date(ts);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const yesterdayStart = todayStart - 86400000;
    const weekAgoStart = todayStart - 6 * 86400000;
    const formatTime = (d) => {
      let h = d.getHours();
      const m = String(d.getMinutes()).padStart(2, '0');
      const ampm = h >= 12 ? 'PM' : 'AM';
      h = h % 12 || 12;
      return `${h}:${m} ${ampm}`;
    };
    if (ts >= todayStart) return formatTime(msgDate);
    if (ts >= yesterdayStart) return 'Yesterday';
    if (ts >= weekAgoStart) return msgDate.toLocaleDateString(undefined, { weekday: 'long' });
    return `${String(msgDate.getDate()).padStart(2, '0')}/${String(msgDate.getMonth() + 1).padStart(2, '0')}/${String(msgDate.getFullYear()).slice(-2)}`;
  }, []);

  const chatForResult = useCallback((row) => {
    const { key, isGroup, peerUserId } = resultChatKey(row, currentUserId);
    if (!key) return null;
    return openChatSearchPool.find((c) => {
      const ids = [c?.chatId, c?._id, c?.groupId, c?.group?._id].filter(Boolean).map(String);
      if (ids.includes(String(key))) return true;
      if (!isGroup && peerUserId && !(c?.chatType === 'group' || c?.isGroup)) {
        return String(peerIdOf(c, currentUserId) || c?.peerUser?._id || '') === String(peerUserId);
      }
      return false;
    }) || null;
  }, [openChatSearchPool, currentUserId]);
  const describeMessageResult = useCallback((row) => {
    const chat = chatForResult(row);
    let title;
    let avatarUri = null;
    if (chat) {
      title = chatRowLabel(chat, myProfile);
      avatarUri = (chat?.chatType === 'group' || chat?.isGroup)
        ? (chat?.chatAvatar || chat?.group?.avatar || chat?.groupAvatar || null)
        : (chat?.peerUser?.profileImage || null);
    } else if (row.isGroup) {
      title = 'Group';
    } else {
      title = row.isMine ? 'Chat' : resolveCanonicalName({
        userId: row.senderId, pushName: row.senderName, username: row.senderUserName || null,
        hideContact: row.senderHidesContact, fallback: row.senderUserName ? `@${row.senderUserName}` : 'Unknown',
      });
    }
    let prefix = null;
    if (row.isMine) prefix = 'You';
    else if (row.isGroup) {
      prefix = resolveCanonicalName({
        userId: row.senderId, pushName: row.senderName, username: row.senderUserName || null,
        hideContact: row.senderHidesContact, fallback: row.senderUserName ? `@${row.senderUserName}` : 'Member',
      });
    }
    // Same avatar identity as the chat row (ChatCard): letter of my saved
    // name, else the peer's own profile name; person icon only for a bare
    // number; colour keyed by the peer's user id.
    const { peerUserId } = resultChatKey(row, currentUserId);
    const peerId = chat?.peerUser?._id || chat?.peerUser?.userId || chat?.peerUserId || peerUserId;
    let letter = null;
    let personIcon = false;
    let color;
    if (row.isGroup) {
      color = getAvatarColor(title || row.groupId);
    } else {
      const phone = chat?.mobileNumber || chat?.peerUser?.mobileNumber || '';
      const source = avatarNameSource({
        savedName: getSavedName({ userId: peerId, phone }),
        profileName: getPeerProfileName(peerId),
        displayName: title,
      });
      const showInitial = shouldShowAvatarInitial(source);
      personIcon = !showInitial;
      letter = showInitial ? getAvatarInitial(source) : null;
      color = showInitial ? getAvatarColor(peerId || title) : UNSAVED_AVATAR_BG;
    }
    return {
      title,
      avatarUri,
      prefix,
      personIcon,
      letter,
      color,
      time: getRelativeTime(row.createdAt),
    };
    // namesVersion: saved-contact names changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatForResult, myProfile, currentUserId, namesVersion, getRelativeTime]);
  const openMessageResult = useCallback((row) => {
    if (!row?.messageId) return;
    Keyboard.dismiss();
    const focus = { focusMessageId: row.messageId, ...(row.seq ? { focusSeq: row.seq } : {}) };
    const chat = chatForResult(row);
    if (chat) {
      navigation.navigate('ChatScreen', { item: chat, ...focus });
      const cid = chat?.chatId || chat?._id;
      if (cid) prewarmChat(cid);
      return;
    }
    // Not in the list (e.g. removed from it): open by id.
    const { key, isGroup, peerUserId } = resultChatKey(row, currentUserId);
    if (!key) return;
    const item = isGroup
      ? { chatId: key, _id: key, groupId: key, chatType: 'group', isGroup: true }
      : { chatId: key, _id: key, chatType: 'private', peerUserId, peerUser: peerUserId ? { _id: peerUserId } : undefined };
    navigation.navigate('ChatScreen', { item, ...focus });
  }, [chatForResult, currentUserId, navigation]);

  const handleUserResultPress = useCallback(async (row) => {
    if (!row?.contact) return;
    await openUserChat(row.contact);
    // The thread is the destination now — leaving the query behind means
    // coming back to the full list, not to a stale search.
    setSearchQuery('');
  }, [openUserChat]);

  // ── PREWARM THE TOP THREADS ───────────────────────────────────────────────
  // ChatScreen paints instantly only on a ChatCache HIT (a synchronous Map
  // lookup it can use on its very first render). Warming at tap time — what
  // openChat used to do — always lost the race against ChatScreen's own mount,
  // so the cache was cold on exactly the open it was meant to accelerate.
  //
  // Do the read HERE instead, while the user is still scanning the list. The
  // pass waits for interactions to settle and yields between chats, so it costs
  // nothing visible; by the time a row is tapped its messages are in memory.
  //
  // Keyed on the top ids only (not the chat objects) so unrelated churn —
  // typing flags, presence, unread counts, the 30s timeTick — doesn't re-run
  // it. Not run while searching: the filtered order isn't what the user will
  // return to, and prewarmChat's own recency memo skips repeat work anyway.
  const prewarmKey = useMemo(
    () => (isSearching ? '' : filteredChats.slice(0, 10).map((c) => c?.chatId || c?._id).filter(Boolean).join(',')),
    [filteredChats, isSearching]
  );
  useEffect(() => {
    if (!prewarmKey) return;
    prewarmChats(prewarmKey.split(','));
  }, [prewarmKey]);

  // listOrderSignature + LayoutAnimation removed — causes jank on low-end devices

  useEffect(() => {
    const id = setInterval(() => setTimeTick((prev) => prev + 1), 30000);
    return () => clearInterval(id);
  }, []);

  // Warm the device phone-book index in the background. Reading the address
  // book takes seconds on a large device; doing it here means the profile
  // screen's "Save to contacts" button can render instantly instead of after a
  // multi-second lookup. Best effort — no permission, no work.
  useEffect(() => { primeDeviceContactsIndex(); }, []);

  useEffect(() => {
    if (effectiveChatList.length > 0) {
      Animated.timing(fadeAnim, {
        toValue: 1,
        duration: 120,
        useNativeDriver: true,
      }).start();
    } else {
      fadeAnim.setValue(1); // No animation if no chats
    }
  }, [fadeAnim, effectiveChatList]);

  // Build the saved-contact name map from the locally-synced registered
  // contacts (ContactDatabase). The current map is already seeded synchronously
  // from `_contactMapCache` (so a tab re-entry shows names instantly with no DB
  // read on the render path); this focus effect only does a NON-BLOCKING
  // background refresh so a contact saved or renamed while away is reflected on
  // return. The warm cache is updated and state is set only when the map content
  // actually changed, avoiding a needless re-derivation of the chat list.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      let retryTimer = null;

      const loadOnce = async () => {
        const registered = await ContactDatabase.loadRegisteredContacts();
        const rows = Array.isArray(registered) ? registered.filter((c) => c?.userId) : [];
        const map = {};
        for (const c of rows) {
          const fullName = String(c.fullName || c.name || '').trim();
          if (!fullName) continue;
          map[String(c.userId)] = { fullName, profileImage: c.profileImage || c.profilePicture || null };
        }
        // The rows ride along with the map: one read, two consumers (row names
        // and search). Length is a good enough change test — the map comparison
        // below already covers a rename.
        if (rows.length !== (_registeredContactsCache?.length || 0)) {
          _registeredContactsCache = rows;
          setRegisteredContacts(rows);
        }
        return map;
      };

      // COLD-START RACE FIX ("kabhi name, kabhi number"): on a cold open the
      // ContactDatabase can still be initializing/syncing — the old one-shot
      // read landed on an EMPTY table, cached {} and never retried, so rows
      // showed phone numbers until a manual refresh. Retry with backoff until
      // names arrive (or attempts run out), and NEVER overwrite a non-empty
      // cached map with a transiently-empty read.
      const run = async (attempt = 0) => {
        let map = null;
        try {
          map = await loadOnce();
        } catch { map = null; }
        if (!active) return;

        const gotNames = map && Object.keys(map).length > 0;
        const haveNames = _contactMapCache && Object.keys(_contactMapCache).length > 0;

        if (gotNames) {
          if (!isSameContactMap(_contactMapCache, map)) {
            _contactMapCache = map;
            setContactMap(map);
          }
          return;
        }
        // Empty/failed read while we already have names → keep what we have.
        if (haveNames) return;
        // Nothing yet — retry (DB init / first contact sync still running).
        if (attempt < 5) {
          retryTimer = setTimeout(() => run(attempt + 1), Math.min(4000, 500 * 2 ** attempt));
        } else if (!_contactMapCache) {
          setContactMap({});
        }
      };

      run();
      return () => { active = false; if (retryTimer) clearTimeout(retryTimer); };
    }, [])
  );

  // Keep the "add to deleted chats" action in sync with the panic-password state:
  // the cached flag paints immediately, the server settings call corrects it (the
  // password can be cleared from another device), and the armed config tells us
  // which chats are already in the list so we never add one twice.
  useFocusEffect(
    useCallback(() => {
      let active = true;
      (async () => {
        try {
          const [cached, config] = await Promise.all([
            AsyncStorage.getItem(DELETED_PWD_SET_KEY),
            getDeletedChatConfig(),
          ]);
          if (!active) return;
          setDeletedPwdSet(cached === '1');
          setArmedChatIds(config?.chatIds || []);
          setArmedScope(config?.scope || 'me');
          setArmedAll(config?.all === true);
        } catch {}

        try {
          const settings = await getUserSettings();
          if (!active) return;
          const isSet = !!settings?.chat?.hasDeletedPassword;
          setDeletedPwdSet(isSet);
          if (typeof settings?.chat?.deleteAllChats === 'boolean') setArmedAll(settings.chat.deleteAllChats);
          await markDeletedPasswordSet(isSet);
        } catch {
          /* offline — keep the cached flag */
        }
      })();
      return () => { active = false; };
    }, [])
  );

  // Arm the currently-selected chats for the panic purge. Chats already armed are
  // skipped, so selecting a mix of new + already-added chats only adds the new
  // ones. Nothing is deleted here — the purge runs at the login gate when the
  // deleted-chats password is entered.
  const onBulkAddToDeletedChats = useCallback(async () => {
    if (isArming || selectedChatIds.length === 0) return;
    if (armedAll) {
      Alert.alert('Already included', 'All chats are already included, including new ones.');
      return;
    }

    const already = new Set(armedChatIds.map(String));
    const picked = selectedChatIds.map((id) => String(id)).filter(Boolean);
    const fresh = picked.filter((id) => !already.has(id));

    if (fresh.length === 0) {
      Alert.alert(
        'Already added',
        picked.length === 1
          ? 'This chat is already in your deleted-chats list.'
          : 'These chats are already in your deleted-chats list.'
      );
      return;
    }

    setIsArming(true);
    try {
      const merged = [...armedChatIds.map(String), ...fresh];
      const saved = await saveDeletedChatConfig({ scope: armedScope, all: false, chatIds: merged });
      if (!saved) throw new Error('save failed');

      setArmedChatIds(saved.chatIds);
      const skipped = picked.length - fresh.length;
      Alert.alert(
        'Added to deleted chats',
        `${fresh.length} chat${fresh.length === 1 ? '' : 's'} added${skipped > 0 ? ` (${skipped} already there)` : ''}. ` +
        `${saved.chatIds.length} chat${saved.chatIds.length === 1 ? '' : 's'} will be deleted ` +
        `(${saved.scope === 'everyone' ? 'for everyone' : 'for me'}) when the deleted-chats password is entered at login.`
      );
      exitSelectionMode();
    } catch {
      Alert.alert('Could not add', 'Please try again.');
    } finally {
      setIsArming(false);
    }
  }, [isArming, selectedChatIds, armedChatIds, armedScope, armedAll, exitSelectionMode]);

  // ── First load after login: fetch until the list is actually there ────────
  //
  // This used to be a ONE-SHOT guard: the first focus decided "list is empty →
  // fetch once" and then latched itself off forever. Right after a login that
  // single attempt is exactly the one most likely to fail — the socket and the
  // network stack are still coming up, the token was written moments ago — and
  // when it did, the user sat on an empty list until they pulled to refresh.
  //
  // Now it RETRIES with backoff until one of two things is true:
  //   • rows arrived (from this fetch, from SQLite hydration, or over the
  //     socket) — whichever wins, we stop; or
  //   • the server answered successfully with an empty list, which means the
  //     account genuinely has no chats and there is nothing to wait for.
  // A rejected fetch settles nothing, so it is tried again.
  const FIRST_LOAD_MAX_ATTEMPTS = 6;
  const firstLoadAttemptsRef = useRef(0);
  const firstLoadSettledRef = useRef(false);
  const firstLoadTimerRef = useRef(null);
  const [firstLoadTick, setFirstLoadTick] = useState(0);

  useEffect(() => {
    if (firstLoadSettledRef.current) return undefined;

    // Rows are on screen — nothing to chase.
    if (Array.isArray(realtimeChatList) && realtimeChatList.length > 0) {
      firstLoadSettledRef.current = true;
      if (firstLoadAttemptsRef.current === 0) {
        cllog('📂 CHAT LIST rendered from SQLite cache (no API call)', {
          rows: realtimeChatList.length,
          source: 'SQLite via RealtimeChatContext — NOT a REST API call',
        });
      }
      return undefined;
    }

    const attempt = firstLoadAttemptsRef.current;
    if (attempt >= FIRST_LOAD_MAX_ATTEMPTS) return undefined;

    // First try immediately; then 600ms, 1.2s, 2.4s, 4.8s, capped at 8s — long
    // enough to outlive a slow post-login network, short enough that the user
    // never sits looking at an empty screen wondering what to do.
    const delay = attempt === 0 ? 0 : Math.min(8000, 600 * Math.pow(2, attempt - 1));
    firstLoadTimerRef.current = setTimeout(async () => {
      firstLoadTimerRef.current = null;
      firstLoadAttemptsRef.current += 1;
      cllog('🌐 CHAT LIST: empty → auto-fetching from REST API (chatListData)', {
        attempt: firstLoadAttemptsRef.current,
      });
      try {
        const result = await dispatch(chatListData('')).unwrap();
        if (Array.isArray(result?.docs) && result.docs.length === 0) {
          // A successful, genuinely empty account — stop here instead of
          // hammering the endpoint for chats that do not exist.
          firstLoadSettledRef.current = true;
          cllog('📭 CHAT LIST: server returned no chats — nothing to sync');
          return;
        }
      } catch (err) {
        cllog('⚠️ CHAT LIST: auto-fetch failed, will retry', { message: err?.message || String(err) });
      }
      // Re-run the effect even when the list reference did not change (a failed
      // fetch changes nothing — without this the retry chain would stall).
      setFirstLoadTick((t) => t + 1);
    }, delay);

    return () => {
      if (firstLoadTimerRef.current) {
        clearTimeout(firstLoadTimerRef.current);
        firstLoadTimerRef.current = null;
      }
    };
  }, [realtimeChatList, firstLoadTick, dispatch]);

  // If the retry chain ran itself out (device was offline the whole time),
  // coming back to this screen starts it again — the user's "reload" gesture is
  // just walking back into the list, not a deliberate pull-to-refresh.
  useFocusEffect(
    useCallback(() => {
      if (firstLoadSettledRef.current) return;
      if (Array.isArray(realtimeChatList) && realtimeChatList.length > 0) return;
      if (firstLoadAttemptsRef.current < FIRST_LOAD_MAX_ATTEMPTS) return;
      firstLoadAttemptsRef.current = 0;
      setFirstLoadTick((t) => t + 1);
    }, [realtimeChatList])
  );

  // ── Cold start: paint local, then reconcile with the server ───────────────
  //
  // The list is local-first, which is what makes it appear instantly. But the
  // local snapshot is only as good as whatever last wrote it, and rows can be
  // created WITHOUT server identity — a socket message for a chat this install
  // has never fetched creates a row with no group/channel name, no avatar, no
  // pin state and no delivery ticks. That is the "Group" / "Channel" list with
  // missing ticks users saw on a fresh install.
  //
  // Nothing ever corrected it, because the first-load effect above settles the
  // moment ANY rows exist — its job is only "the list must not be empty". So
  // the sole path to server truth was the user pulling to refresh, which is
  // exactly why pulling fixed everything.
  //
  // This runs the SAME call pull-to-refresh makes, once per app launch, a beat
  // after first paint and with NO spinner: the user's own gesture is the only
  // thing that should ever show one. It is keyed by user id, so a different
  // account logging in on this device reconciles again.
  useEffect(() => {
    if (!currentUserId) return undefined;                    // wait until we know who we are
    if (coldStartReconciledFor === currentUserId) return undefined;
    // The empty-list chain above is already fetching the very same thing —
    // don't ask twice on a cold start that had nothing cached at all.
    if (firstLoadAttemptsRef.current > 0) {
      coldStartReconciledFor = currentUserId;
      return undefined;
    }

    let cancelled = false;
    let attempts = 0;
    let timer = null;

    const run = async () => {
      timer = null;
      attempts += 1;
      try {
        cllog('🌐 CHAT LIST: cold start → background REST reconcile (chatListData)', {
          attempt: attempts,
        });
        await dispatch(chatListData('')).unwrap();
        if (!cancelled) coldStartReconciledFor = currentUserId;
        return;
      } catch (err) {
        cllog('⚠️ CHAT LIST: cold-start reconcile failed', { message: err?.message || String(err) });
      }
      if (cancelled || attempts >= COLD_START_REFRESH_MAX_ATTEMPTS) return;
      timer = setTimeout(run, 1500 * attempts);            // 1.5s, 3s
    };

    timer = setTimeout(run, COLD_START_REFRESH_DELAY_MS);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [currentUserId, dispatch]);

  // When a chat appears without a resolved peer (e.g. a brand-new chat created
  // by an incoming message, which arrives over the socket with no name/avatar),
  // refetch the chat list so the row is fully hydrated (name / number / avatar)
  // instead of showing "Unknown". This is gated on MISSING IDENTITY rather than
  // on "first population", so it also fixes the very first chat a user ever
  // receives (the old `size === 0` early-return skipped it).
  // Attempts are tracked PER CHAT with a cap + backoff, instead of the old
  // "once per chatId ever" gate. That gate stranded rows as "Unknown" forever:
  // when the app is opened FROM a notification the very first refetch usually
  // races a network/socket that is still coming up — the fetch fails silently,
  // the id is already marked known, and no retry ever happens.
  const HYDRATION_MAX_ATTEMPTS = 4;
  const hydrationAttemptsRef = useRef({});
  const newChatRefetchTimerRef = useRef(null);
  const [hydrationTick, setHydrationTick] = useState(0);
  useEffect(() => {
    if (!Array.isArray(realtimeChatList) || realtimeChatList.length === 0) return undefined;

    // Collect private rows that still have NO displayable identity — no saved/
    // profile name, no chatName, and no number to fall back on ("Unknown").
    // Groups and broadcast channels are named server-side (chatName) and must
    // NOT trigger peer hydration (they have no peerUser to resolve).
    const namelessIds = [];
    realtimeChatList.forEach((c) => {
      const id = String(c?.chatId || c?._id || '');
      if (!id) return;
      const isGroupItem = c?.chatType === 'group' || c?.isGroup;
      const isBroadcastItem = c?.chatType === 'broadcast' || c?.isBroadcast;
      const isNamedNonPrivate = isGroupItem || isBroadcastItem;
      const hasName = isNamedNonPrivate
        ? Boolean(c?.chatName || c?.group?.name || c?.groupName)
        : Boolean(
            c?.peerUser?.fullName
            || c?.chatName
            || c?.mobileNumber
            || c?.peerUser?.mobileNumber
            || c?.peerUser?.userName
          );
      if (!isNamedNonPrivate && !hasName) namelessIds.push(id);
    });

    if (!namelessIds.length) return undefined;

    // Backoff off the least-attempted nameless row; stop once every nameless
    // row has exhausted its attempts (server genuinely has no identity for it —
    // ChatCard then degrades to number/username, never a permanent blank).
    const attempt = Math.min(
      ...namelessIds.map((id) => hydrationAttemptsRef.current[id] || 0)
    );
    if (attempt >= HYDRATION_MAX_ATTEMPTS) return undefined;

    if (newChatRefetchTimerRef.current) clearTimeout(newChatRefetchTimerRef.current);
    newChatRefetchTimerRef.current = setTimeout(() => {
      newChatRefetchTimerRef.current = null;
      namelessIds.forEach((id) => {
        hydrationAttemptsRef.current[id] = (hydrationAttemptsRef.current[id] || 0) + 1;
      });
      cllog('🌐 CHAT LIST: chats missing identity → REST refetch to hydrate name/avatar', {
        chats: namelessIds.length, attempt: attempt + 1,
      });
      dispatch(chatListData(''));
      // Re-evaluate after the fetch settles even if the list reference didn't
      // change (a failed fetch changes nothing — without this tick the effect
      // would never re-run and the row would stay "Unknown" until pull-refresh).
      setTimeout(() => setHydrationTick((t) => t + 1), 2000);
    }, 400 * Math.pow(2, attempt)); // 400ms, 800ms, 1.6s, 3.2s
  }, [realtimeChatList, hydrationTick, dispatch]);

  useEffect(() => () => {
    if (newChatRefetchTimerRef.current) clearTimeout(newChatRefetchTimerRef.current);
  }, []);

  // Pull-to-refresh: the user's own "get me the truth" gesture. It is no longer
  // the ONLY server call after the initial sync — the cold-start effect above
  // makes the same one, silently, once per launch.
  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      cllog('🌐 CHAT LIST: pull-to-refresh → REST API call (chatListData)');
      await dispatch(chatListData(''));
      // This IS the reconcile — don't have the cold-start effect repeat it.
      if (currentUserId) coldStartReconciledFor = currentUserId;
    } catch (err) {
      console.warn('Failed to refresh chats:', err);
    } finally {
      setRefreshing(false);
    }
  };

  const clearSearch = () => {
    setSearchQuery('');
    if (!msgFiltersOn) setSearchFocused(false);
  };
  // Leave search mode completely: text, message filters and the chips row.
  const exitSearchMode = useCallback(() => {
    setSearchQuery('');
    setMsgType(null);
    setMsgDateFilter(null);
    setSearchFocused(false);
    Keyboard.dismiss();
  }, []);
  exitSearchModeRef.current = exitSearchMode;
  // Leaving the screen with nothing typed and no filter ends search mode, so
  // coming back doesn't show a lone chips row.
  useFocusEffect(useCallback(() => () => {
    if (!searchQueryRef.current && !msgFiltersOnRef.current) setSearchFocused(false);
  }, []));

  const getPreviewText = useCallback((text, maxLength = 20) => {
    if (!text) return '';
    if (text.length <= maxLength) return text;
    return `${text.substring(0, maxLength)}... `;
  }, []);


  const renderMessageStatus = useCallback((item) => {
    // Hide ticks on chat summary when the last message is incoming (receiver side).
    const senderId = item?.lastMessage?.senderId
      || item?.lastMessageSender
      || item?.lastMessageSenderId
      || item?.lastMessage?.createdBy
      || item?.lastSenderId;
    const isMine = currentUserId && senderId && String(senderId) === currentUserId;
    if (!isMine) return null;
    const status = String(item?.lastMessageStatus || item?.lastMessage?.status || item?.status || '').toLowerCase();
    if (!status) return null;
    return <ChatListTick status={status} theme={theme} />;
  }, [theme, currentUserId]);

  const getUserColor = useCallback((str) => {
    const colors = ['#833AB4', '#1DB954', '#02958a', '#026158', '#777737', '#F56040', '#34B7F1', '#03b0a2'];
    if (!str) return colors[0];
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      hash = str.charCodeAt(i) + ((hash << 5) - hash);
    }
    return colors[Math.abs(hash) % colors.length];
  }, []);

  // ─── ACTION SHEET (animated) ───

  const openActionMenu = useCallback((item) => {
    setSelectedChatItem(item);
    setActionSheetVisible(true);
    sheetSlideAnim.setValue(300);
    sheetBgAnim.setValue(0);
    Animated.parallel([
      Animated.timing(sheetSlideAnim, {
        toValue: 0,
        duration: 150,
        useNativeDriver: true,
      }),
      Animated.timing(sheetBgAnim, {
        toValue: 1,
        duration: 150,
        useNativeDriver: true,
      }),
    ]).start();
  }, [sheetSlideAnim, sheetBgAnim]);

  const closeActionMenu = useCallback(() => {
    Animated.parallel([
      Animated.timing(sheetSlideAnim, {
        toValue: 300,
        duration: 120,
        useNativeDriver: true,
      }),
      Animated.timing(sheetBgAnim, {
        toValue: 0,
        duration: 120,
        useNativeDriver: true,
      }),
    ]).start(() => {
      setActionSheetVisible(false);
      setMuteSheetVisible(false);
      setSelectedChatItem(null);
    });
  }, [sheetSlideAnim, sheetBgAnim]);

  // ─── PROFILE PREVIEW ───

  // The preview card (ProfilePreviewModal) owns its own enter/exit animation,
  // so these just toggle visibility + remember which row was tapped.
  const openProfilePreview = useCallback((item) => {
    setSelectedChatItem(item);
    setProfilePreviewVisible(true);
  }, []);

  // WhatsApp behaviour: tapping a contact's avatar that has a live status opens
  // the Status Viewer (oldest → newest); viewing marks each status seen, which
  // clears the ring automatically (Redux viewedStatusIds → statusByUserId).
  const openContactStatusViewer = useCallback((group) => {
    if (!group) return;
    const serverName = group.name || group.fullName || group.userName;
    const phone = group.phone || group.number || group.mobile?.number || group.mobileNumber;
    // The feed group carries the owner's privacy bits (`userName` /
    // `hideContact`) — they MUST be passed. Without them the resolver treats
    // the peer as public, discards the server's "@handle" as a stale redaction,
    // finds no number (the server withholds it) and lands on "Unknown".
    const label = resolveName(group.userId, serverName, phone, peerPrivacyOf(group));
    navigation.navigate('StatusViewer', {
      statuses: group.statuses || [],
      startIndex: 0,
      isMine: false,
      userName: label,
      userImage: group.avatar || group.profileImage || group.userAvatar,
      userId: group.userId,
    });
  }, [navigation, resolveName]);

  const closeProfilePreview = useCallback(() => {
    setProfilePreviewVisible(false);
    // Don't clear selectedChatItem here — image viewer may need it
  }, []);

  // Stable renderItem → memoized ChatListRow. Per-row derived values (isSelected,
  // statusInfo) are computed here from primitives; everything passed to the row is
  // either a stable ref or a stable callback, so memo(ChatListRow) holds and only
  // changed rows re-render. Defined AFTER all its dependencies so the deps array
  // never references a const in the temporal dead zone.
  const renderChatRow = useCallback(({ item }) => {
    const itemChatId = item?.chatId || item?._id;
    const isSelected = selectionMode && selectedChatIds.includes(itemChatId);
    const isGroupRow = item?.chatType === 'group' || item?.isGroup;
    const peerId = !isGroupRow ? String(item?.peerUser?._id || item?.peerUserId || '') : '';
    const statusInfo = peerId ? (statusByUserId[peerId] || null) : null;
    return (
      <ChatListRow
        item={item}
        theme={theme}
        isSelected={isSelected}
        statusInfo={statusInfo}
        selectionMode={selectionMode}
        timeTick={timeTick}
        onOpen={openChat}
        onToggleSelect={toggleChatSelection}
        onEnterSelection={enterSelectionMode}
        onOpenStatusViewer={openContactStatusViewer}
        onOpenProfile={openProfilePreview}
        getUserColor={getUserColor}
        getPreviewText={getPreviewText}
        getRelativeTime={getRelativeTime}
        getLastMessageText={getLastMessageText}
        renderMessageStatus={renderMessageStatus}
      />
    );
  }, [
    selectionMode, selectedChatIds, statusByUserId, theme, timeTick,
    openChat, toggleChatSelection, enterSelectionMode, openContactStatusViewer, openProfilePreview,
    getUserColor, getPreviewText, getRelativeTime, getLastMessageText, renderMessageStatus,
  ]);

  // Start an audio/video call from the preview popup — 1-1 contact, or a GROUP
  // (rings every other member, WhatsApp parity). Chat-list rows don't carry the
  // group roster, so the group path fetches it via group/view before dialing;
  // the call engine trims the list to its participant cap.
  const startPreviewCall = useCallback((media) => {
    const item = selectedChatItem;
    if (!item) return;
    const isGroup = item?.chatType === 'group' || item?.isGroup;
    if (isGroup) {
      const groupId = item?.groupId || item?.group?._id || item?.chatId || item?._id;
      const groupName = item?.chatName || item?.group?.name || item?.groupName || 'Group';
      if (!groupId) return;
      closeProfilePreview();
      setTimeout(async () => {
        try {
          const res = await viewGroupApi({ groupId });
          const members = res?.data?.members || [];
          const seen = new Set();
          const peers = [];
          members.forEach((m) => {
            if (!m || m.status === 'removed' || m.isDeleted) return;
            const u = (typeof m.userId === 'object' && m.userId !== null) ? m.userId : {};
            const id = u._id || (typeof m.userId === 'string' ? m.userId : null) || m._id || m.id;
            if (!id) return;
            const sid = String(id);
            if (sid === String(currentUserId) || seen.has(sid)) return;
            seen.add(sid);
            const memberMobile = u?.mobileNumber
              || (u?.mobile?.number ? `${u.mobile.code || ''}${u.mobile.number}` : null);
            peers.push({
              id: sid,
              name: resolveCanonicalName({
                userId: sid,
                phone: memberMobile,
                pushName: u.fullName || m.fullName || m.name,
                fallback: 'Member',
              }),
              // Server profile name rides along as the push name so call UI can
              // show "~name" for unsaved participants without ever promoting it.
              pushName: u.fullName || m.fullName || m.name || null,
              mobile: memberMobile,
              avatar: u.profileImage || m.profileImage || null,
            });
          });
          if (!peers.length) return;
          const opts = { groupId, groupName, isGroup: true };
          if (media === 'video') startGroupVideoCall?.(peers, opts);
          else startGroupAudioCall?.(peers, opts);
        } catch (e) {
          // group/view already surfaces its own failure toast
        }
      }, 220);
      return;
    }
    const peer = item?.peerUser;
    const peerId = peer?._id || item?.peerUserId;
    if (!peerId) return;
    const peerMobile = item?.mobileNumber
      || peer?.mobileNumber
      || (peer?.mobile?.number ? `${peer.mobile.code || ''}${peer.mobile.number}` : null);
    const peerObj = {
      id: String(peerId),
      name: chatRowLabel(item, myProfile),
      pushName: peer?.fullName || null,
      mobile: peerMobile,
      avatar: peer?.profileImage || null,
    };
    closeProfilePreview();
    // Let the modal dismiss before the call engine takes over the screen.
    setTimeout(() => {
      if (media === 'video') startVideoCall?.(peerObj);
      else startAudioCall?.(peerObj);
    }, 220);
  }, [
    selectedChatItem, closeProfilePreview, startVideoCall, startAudioCall,
    startGroupVideoCall, startGroupAudioCall, currentUserId,
  ]);

  const openPreviewInfo = useCallback(() => {
    const isGroup = selectedChatItem?.chatType === 'group' || selectedChatItem?.isGroup;
    const isBroadcast = selectedChatItem?.chatType === 'broadcast' || selectedChatItem?.isBroadcast;
    if (selectedChatItem) {
      if (isBroadcast) {
        navigation.navigate('ChannelInfo', {
          channelId: selectedChatItem?.broadcastChannelId || selectedChatItem?.chatId || selectedChatItem?._id,
          item: selectedChatItem,
        });
      } else if (isGroup) {
        navigation.navigate('GroupInfo', {
          groupId: selectedChatItem?.groupId || selectedChatItem?.group?._id || selectedChatItem?.chatId,
          item: selectedChatItem,
        });
      } else {
        navigation.navigate('UserB', { item: selectedChatItem });
      }
    }
    closeProfilePreview();
  }, [selectedChatItem, navigation, closeProfilePreview]);

  // ─── CHAT ACTIONS ───

  const onTogglePin = useCallback(() => {
    const chatId = selectedChatItem?.chatId || selectedChatItem?._id;
    if (!chatId) return;
    const ct = selectedChatItem?.chatType || 'private';

    if (selectedChatItem?.isPinned) unpinChat(chatId, ct);
    else pinChat(chatId, ct);
    closeActionMenu();
  }, [selectedChatItem, pinChat, unpinChat, closeActionMenu]);

  const onPressMute = useCallback(() => {
    const chatId = selectedChatItem?.chatId || selectedChatItem?._id;
    if (!chatId) return;
    const ct = selectedChatItem?.chatType || 'private';
    if (selectedChatItem?.isMuted) {
      unmuteChat(chatId, ct);
      closeActionMenu();
      return;
    }
    // Dismiss the action-sheet Modal before presenting the mute sheet —
    // presenting one Modal over another mid-transition freezes touches on iOS.
    // (selectedChatItem is kept — only closeActionMenu clears it.)
    setActionSheetVisible(false);
    afterModalDismiss(() => setMuteSheetVisible(true));
  }, [selectedChatItem, unmuteChat, closeActionMenu]);

  const onSelectMuteDuration = useCallback((duration) => {
    // Multi-select: mute every selected chat for the chosen duration.
    if (selectionMode && selectedChatIds.length) {
      getSelectedChats().forEach(c => {
        if (!c?.isMuted) muteChat(c?.chatId || c?._id, duration, c?.chatType || 'private');
      });
      setMuteSheetVisible(false);
      exitSelectionMode();
      return;
    }
    const chatId = selectedChatItem?.chatId || selectedChatItem?._id;
    if (!chatId) return;
    const ct = selectedChatItem?.chatType || 'private';
    muteChat(chatId, duration, ct);
    closeActionMenu();
  }, [selectionMode, selectedChatIds, getSelectedChats, selectedChatItem, muteChat, closeActionMenu, exitSelectionMode]);

  const onToggleArchive = useCallback(() => {
    const chatId = selectedChatItem?.chatId || selectedChatItem?._id;
    if (!chatId) return;
    const ct = selectedChatItem?.chatType || 'private';

    if (selectedChatItem?.isArchived) unarchiveChat(chatId, ct);
    else archiveChat(chatId, ct);
    closeActionMenu();
  }, [selectedChatItem, archiveChat, unarchiveChat, closeActionMenu]);

  // ─── BULK ACTIONS (multi-select selection mode) ───
  const getSelectedChats = useCallback(
    () => (dedupedChatList || []).filter(c => selectedChatIds.includes(c?.chatId || c?._id)),
    [dedupedChatList, selectedChatIds]
  );

  const onBulkTogglePin = useCallback(() => {
    const chats = getSelectedChats();
    if (!chats.length) return;
    const allPinned = chats.every(c => c?.isPinned);
    chats.forEach(c => {
      const id = c?.chatId || c?._id;
      const ct = c?.chatType || 'private';
      if (allPinned) unpinChat(id, ct);
      else if (!c?.isPinned) pinChat(id, ct);
    });
    exitSelectionMode();
  }, [getSelectedChats, pinChat, unpinChat, exitSelectionMode]);

  const onBulkToggleArchive = useCallback(() => {
    const chats = getSelectedChats();
    if (!chats.length) return;
    const allArchived = chats.every(c => c?.isArchived);
    chats.forEach(c => {
      const id = c?.chatId || c?._id;
      const ct = c?.chatType || 'private';
      if (allArchived) unarchiveChat(id, ct);
      else if (!c?.isArchived) archiveChat(id, ct);
    });
    exitSelectionMode();
  }, [getSelectedChats, archiveChat, unarchiveChat, exitSelectionMode]);

  const onBulkMute = useCallback(() => {
    const chats = getSelectedChats();
    if (!chats.length) return;
    const allMuted = chats.every(c => c?.isMuted);
    // Direct toggle — no duration picker. Mute uses "Always" (duration 0).
    chats.forEach(c => {
      const id = c?.chatId || c?._id;
      const ct = c?.chatType || 'private';
      if (allMuted) unmuteChat(id, ct);
      else if (!c?.isMuted) muteChat(id, 0, ct);
    });
    exitSelectionMode();
  }, [getSelectedChats, muteChat, unmuteChat, exitSelectionMode]);

  const onViewInfo = useCallback(() => {
    const chatId = selectedChatItem?.chatId || selectedChatItem?._id;
    if (!chatId) return;
    requestChatInfo(chatId);
    const isGroup = selectedChatItem?.chatType === 'group' || selectedChatItem?.isGroup;
    if (isGroup) {
      navigation.navigate('GroupInfo', {
        groupId: selectedChatItem?.groupId || selectedChatItem?.group?._id || chatId,
        item: selectedChatItem,
      });
    } else {
      navigation.navigate('UserB', { item: selectedChatItem });
    }
    closeActionMenu();
  }, [selectedChatItem, requestChatInfo, navigation, closeActionMenu]);

  // Step 31: "Lock chat" from the selection header (one chat selected).
  const onLockSelectedChat = useCallback(() => {
    const it = getSelectedChats()[0];
    const isGroup = it?.chatType === 'group' || it?.isGroup;
    const id = isGroup ? (it?.groupId || it?.group?._id || it?.chatId || it?._id) : (it?.chatId || it?._id);
    if (!id) return;
    const title = it?.chatName || it?.groupName || it?.group?.name
      || (it?.peerUser && (it.peerUser.hideContact && it.peerUser.userName ? `@${it.peerUser.userName}` : it.peerUser.fullName)) || '';
    exitSelectionMode();
    navigation.navigate('ChatLockSettings', { chatId: String(id), title, view: 'set' });
  }, [getSelectedChats, navigation, exitSelectionMode]);

  const onDeleteChat = useCallback(() => {
    setDeleteForEveryone(false);
    // Dismiss the sheet Modal(s) FIRST, then present the confirm Modal once the
    // dismissal has settled — a same-tick swap freezes all touches on iOS.
    setActionSheetVisible(false);
    setMuteSheetVisible(false);
    afterModalDismiss(() => setDeleteModalVisible(true));
  }, []);

  const closeDeleteModal = useCallback(() => {
    if (isDeletingChat) return;
    setDeleteModalVisible(false);
    setDeleteForEveryone(false);
  }, [isDeletingChat]);

  const onConfirmDeleteChat = useCallback(async () => {
    const chatId = normalizeChatStorageId(selectedChatItem?.chatId || selectedChatItem?._id);
    if (!chatId || isDeletingChat) return;
    setIsDeletingChat(true);
    try {
      const rawUser = await AsyncStorage.getItem('userInfo');
      const user = rawUser ? JSON.parse(rawUser) : null;
      const userId = normalizeChatStorageId(user?._id || user?.id);
      if (!userId) throw new Error('User id not available');
      const scope = deleteForEveryone ? 'everyone' : 'me';
      const endpoint = deleteForEveryone ? 'user/chat/clear/everyone' : 'user/chat/clear/me';
      const response = await apiCall('POST', endpoint, { chatId, userId });
      const hasFailure = response && (response.success === false || response.status === false || response.ok === false || response.error);
      if (hasFailure) throw new Error(response?.message || 'Delete API returned failure');
      const clearType = String(response?.clearType || response?.data?.clearType || '').toLowerCase();
      if (clearType) {
        const expectedClearType = deleteForEveryone ? 'everyone' : 'me';
        if (clearType !== expectedClearType) throw new Error(`Unexpected clearType: ${clearType}`);
      }
      await removeMessagesByChatId(chatId);
      applyChatClearedPreview(chatId, scope);
      // Delete all SQLite messages for this chat AND stamp chat_meta.cleared_at
      // so any post-delete message from the peer never resurfaces old history.
      try { await ChatDatabase.clearChat(chatId, Date.now()); } catch (e) { console.warn('clearChat failed', e); }
      // Remove the chat row from the list on the user's own side.
      try { await ChatDatabase.deleteChatRow(chatId); } catch (e) { console.warn('deleteChatRow failed', e); }
      clearChatDraft(chatId);
      // Wipe the in-memory ChatCache — without this, openChat() finds cached
      // messages via ChatCache.hasMessages() and re-shows the deleted history.
      try { ChatCache.clearMessages(chatId); } catch (e) {}
      try { ChatCache.removeChat(chatId); } catch (e) {}
      // Reset hydration attempts so a future incoming message from User B is
      // treated as a brand-new chat and re-triggers the identity refetch
      // (otherwise the row re-appears as a bare stub with no name / avatar).
      delete hydrationAttemptsRef.current[String(chatId)];
      removeChat?.(chatId);
      setDeleteModalVisible(false);
      setDeleteForEveryone(false);
      setSelectedChatItem(null);
    } catch (error) {
      console.error('Chat delete failed', error);
      // Close the confirm Modal before alerting — an Alert racing a visible/
      // dismissing Modal is another iOS touch-freeze path.
      setDeleteModalVisible(false);
      setDeleteForEveryone(false);
      afterModalDismiss(() =>
        Alert.alert('Delete Chat', 'Could not delete this chat right now. Please try again.')
      );
    } finally {
      setIsDeletingChat(false);
    }
  }, [selectedChatItem, isDeletingChat, deleteForEveryone, applyChatClearedPreview, removeChat]);

  const onConfirmBulkDelete = useCallback(async () => {
    if (isBulkDeleting) return;
    const normalizedIds = selectedChatIds
      .map((id) => normalizeChatStorageId(id))
      .filter(Boolean);
    if (normalizedIds.length === 0) {
      setBulkDeleteModalVisible(false);
      exitSelectionMode();
      return;
    }

    setIsBulkDeleting(true);
    // Dismiss the confirm Modal fully before presenting the progress Modal —
    // a same-tick swap wedges UIKit on iOS and freezes all touches.
    setBulkDeleteModalVisible(false);
    await waitModalDismiss();
    setBulkDeleteProgress({ visible: true, label: `Deleting ${normalizedIds.length} chat${normalizedIds.length === 1 ? '' : 's'}...` });

    let serverDeletedIds = [];
    let serverFailed = [];
    // Alerts are DEFERRED until the progress Modal has closed — alerting while
    // a Modal is visible/dismissing is the same iOS touch-freeze race.
    let pendingAlert = null;
    try {
      // 1. Server delete (Kafka publish happens server-side as part of this call).
      //    The response tells us EXACTLY which chats were deleted server-side.
      const response = await apiCall('POST', 'user/chat/delete/bulk', { chatIds: normalizedIds });
      const hasFailure = response && (response.success === false || response.status === false || response.ok === false || response.error);
      if (hasFailure) throw new Error(response?.message || 'Bulk delete failed');

      const data = response?.data || {};
      serverDeletedIds = Array.isArray(data.deletedChatIds) ? data.deletedChatIds.map(String) : normalizedIds.map(String);
      serverFailed = Array.isArray(data.failed) ? data.failed : [];

      // 2. Local cleanup — ONLY for chats the server actually deleted.
      //    Each step is sequential and per-chat errors are tracked so we can
      //    report them instead of silently dropping work.
      const clearedAt = Date.now();
      const localErrors = [];
      let processed = 0;
      for (const chatId of serverDeletedIds) {
        processed += 1;
        setBulkDeleteProgress({
          visible: true,
          label: `Cleaning up ${processed} of ${serverDeletedIds.length}...`
        });

        try {
          await removeMessagesByChatId(chatId);
        } catch (e) { localErrors.push({ chatId, step: 'asyncStorage', error: e?.message }); }

        try {
          applyChatClearedPreview(chatId, 'me');
        } catch (e) { localErrors.push({ chatId, step: 'previewReset', error: e?.message }); }

        // SQLite messages delete + tombstone — this is what guarantees that
        // re-deleting after a peer message works the same as the first delete.
        try {
          await ChatDatabase.clearChat(chatId, clearedAt);
        } catch (e) { localErrors.push({ chatId, step: 'sqliteClearChat', error: e?.message }); }

        try {
          await ChatDatabase.deleteChatRow(chatId);
        } catch (e) { localErrors.push({ chatId, step: 'sqliteDeleteRow', error: e?.message }); }
        clearChatDraft(chatId);

        // Wipe in-memory ChatCache so openChat() can't surface deleted messages
        // from the cache after the chat is re-created by a new peer message.
        try { ChatCache.clearMessages(chatId); } catch (e) { localErrors.push({ chatId, step: 'cacheClearMessages', error: e?.message }); }
        try { ChatCache.removeChat(chatId); } catch (e) { localErrors.push({ chatId, step: 'cacheRemoveChat', error: e?.message }); }

        try { delete hydrationAttemptsRef.current[String(chatId)]; } catch (e) {}
        try { removeChat?.(chatId); } catch (e) {}
      }

      if (localErrors.length > 0) {
        console.warn('[bulkDelete] partial local cleanup errors', localErrors);
      }

      exitSelectionMode();

      // 3. Surface partial server failures explicitly
      if (serverFailed.length > 0) {
        const failedNames = serverFailed.map((f) => f?.chatId).filter(Boolean).join(', ');
        pendingAlert = [
          'Some chats not deleted',
          `Deleted ${serverDeletedIds.length} chat(s). ${serverFailed.length} could not be deleted${failedNames ? ` (${failedNames})` : ''}. Please try again.`,
        ];
      }
    } catch (error) {
      console.error('Bulk chat delete failed', error);
      pendingAlert = ['Delete Chats', error?.message || 'Could not delete the selected chats. Please try again.'];
    } finally {
      setBulkDeleteProgress({ visible: false, label: '' });
      setIsBulkDeleting(false);
    }
    if (pendingAlert) {
      const [title, message] = pendingAlert;
      afterModalDismiss(() => Alert.alert(title, message));
    }
  }, [selectedChatIds, isBulkDeleting, applyChatClearedPreview, removeChat, exitSelectionMode]);

  useEffect(() => {
    if (Array.isArray(chatsData)) {
      // The REST chat list always reports `archived: false` for GROUP rows
      // (the socket chat:list carries the real per-user isArchived). Letting
      // it through un-archived every group on each launch, so drop the flag
      // from REST group rows; socket chat:list + archive events own it.
      hydrateChats(chatsData.map((c) => {
        if (!c || !(c.chatType === 'group' || c.isGroup)) return c;
        if (!('archived' in c) && !('isArchived' in c)) return c;
        const { archived, isArchived, ...rest } = c;
        return rest;
      }));
    }
  }, [chatsData, hydrateChats]);

  // Phase 10 Step 1 — chat:restored: re-read the REST list so the restored row
  // comes back with its name, picture and last message (the hydrate effect
  // above applies it, including the group archived-flag fix).
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(CHAT_RESTORED_EVENT, (evt) => {
      if (!evt?.reloadList) return;
      dispatch(chatListData(''));
    });
    return () => sub.remove();
  }, [dispatch]);

  // ─── ACTION SHEET OPTIONS ───

  const actionSheetOptions = useMemo(() => {
    if (!selectedChatItem) return [];
    const opts = [];

    if (selectedChatItem?.isArchived) {
      opts.push({
        icon: 'archive-arrow-up-outline',
        label: 'Unarchive Chat',
        iconColor: '#00B894',
        onPress: onToggleArchive,
      });
    }

    opts.push({
      icon: selectedChatItem?.isPinned ? 'pin-off-outline' : 'pin-outline',
      label: selectedChatItem?.isPinned ? 'Unpin Chat' : 'Pin Chat',
      iconColor: '#4D7CFE',
      onPress: onTogglePin,
    });

    opts.push({
      icon: selectedChatItem?.isMuted ? 'volume-high' : 'volume-off',
      label: selectedChatItem?.isMuted ? 'Unmute Chat' : 'Mute Chat',
      iconColor: '#F0A030',
      onPress: onPressMute,
    });

    if (!selectedChatItem?.isArchived) {
      opts.push({
        icon: 'archive-arrow-down-outline',
        label: 'Archive Chat',
        iconColor: '#556070',
        onPress: onToggleArchive,
      });
    }

    opts.push({
      icon: 'information-outline',
      label: 'View Chat Info',
      iconColor: '#0984E3',
      onPress: onViewInfo,
    });

    opts.push({
      icon: 'delete-outline',
      label: 'Delete Chat',
      iconColor: '#E06A6A',
      onPress: onDeleteChat,
      isDanger: true,
    });

    return opts;
  }, [selectedChatItem, onTogglePin, onPressMute, onToggleArchive, onViewInfo, onDeleteChat]);

  // ─── PREVIEW DATA ───

  const isPreviewGroup = Boolean(selectedChatItem?.chatType === 'group' || selectedChatItem?.isGroup);
  const isPreviewBroadcast = Boolean(selectedChatItem?.chatType === 'broadcast' || selectedChatItem?.isBroadcast);
  const previewName = isPreviewBroadcast
    ? (selectedChatItem?.chatName || 'Channel')
    : isPreviewGroup
      ? (selectedChatItem?.chatName || selectedChatItem?.group?.name || selectedChatItem?.groupName || 'Group')
      : chatRowLabel(selectedChatItem, myProfile);
  const previewImage = (isPreviewGroup || isPreviewBroadcast)
    ? (selectedChatItem?.chatAvatar || selectedChatItem?.group?.avatar || selectedChatItem?.groupAvatar)
    : selectedChatItem?.peerUser?.profileImage;
  // Same avatar identity as the row (ChatCard): colour keyed by the peer's user
  // id, letter of the saved name / @username, person icon for a bare number.
  const previewPeerId = selectedChatItem?.peerUser?._id || selectedChatItem?.peerUser?.userId || selectedChatItem?.peerUserId;
  const previewPhone = selectedChatItem?.mobileNumber
    || selectedChatItem?.peerUser?.mobileNumber
    || (selectedChatItem?.peerUser?.mobile?.number
      ? `${selectedChatItem.peerUser.mobile.code || ''}${selectedChatItem.peerUser.mobile.number}`
      : (typeof selectedChatItem?.peerUser?.mobile === 'string' ? selectedChatItem.peerUser.mobile : ''));
  const previewIsPeer = Boolean(selectedChatItem && !isPreviewGroup && !isPreviewBroadcast && !isSelfChat(selectedChatItem));
  // Letter from my saved name, else the peer's profile name (not the number /
  // @username label) — same as ChatCard.
  const previewInitialSource = previewIsPeer
    ? avatarNameSource({
        savedName: getSavedName({ userId: previewPeerId, phone: previewPhone }),
        profileName: getPeerProfileName(previewPeerId),
        displayName: previewName,
      })
    : previewName;
  const previewShowInitial = previewIsPeer && shouldShowAvatarInitial(previewInitialSource);
  const previewAvatarColor = (isPreviewGroup || isPreviewBroadcast)
    ? getAvatarColor(previewName)
    : previewShowInitial ? getAvatarColor(previewPeerId || previewName) : UNSAVED_AVATAR_BG;
  // WhatsApp's profile-popup action icons are a bright green (dark mode) /
  // teal-green (light mode) — distinct from the app's own brand teal.
  const previewActionGreen = isDarkMode ? theme.colors.themeColor : '#028578';

  // ─── RENDER ───

  const renderEmptyComponent = () => {
    // Message results (footer) carry the search when chips are on, or while
    // they load / have rows.
    if (msgFiltersOn) return null;
    if (isSearching) {
      // People to start a chat with ARE results — the section below carries
      // them, so an empty-state block on top of it would contradict itself.
      if (userSearchResults.length > 0 || directoryLoading) return null;
      if (messageSearch.loading || messageSearch.rows.length > 0) return null;
      return (
        <View style={styles.emptyWrap}>
          <View style={[styles.emptyIconCircle, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)' }]}>
            <Ionicons name="search-outline" size={36} color={theme.colors.placeHolderTextColor} />
          </View>
          <Text style={[styles.emptyTitle, { color: theme.colors.primaryTextColor }]}>
            No results found
          </Text>
          <Text style={[styles.emptySubtitle, { color: theme.colors.placeHolderTextColor }]}>
            No chats matching "{searchQuery}"
          </Text>
        </View>
      );
    }

    return (
      <View style={styles.emptyWrap}>
        <View style={[styles.emptyIconCircle, { backgroundColor: theme.colors.themeColor + '10' }]}>
          <Ionicons name="chatbubbles-outline" size={36} color={theme.colors.themeColor} />
        </View>
        <Text style={[styles.emptyTitle, { color: theme.colors.primaryTextColor }]}>
          No conversations yet
        </Text>
        <Text style={[styles.emptySubtitle, { color: theme.colors.placeHolderTextColor }]}>
          Start a new chat by tapping the button below
        </Text>
      </View>
    );
  };

  /**
   * The "…and here is who else you could message" tail of a search.
   *
   * A footer rather than more list items: the rows are few (capped and
   * debounced), and keeping them out of `data` leaves the chat list's own
   * keyExtractor, getItemLayout and selection logic untouched.
   */
  const renderSearchFooter = () => (
    <View>
      {msgFiltersOn ? null : renderUserSearchResults()}
      <GlobalMessageResults
        search={messageSearch}
        query={searchQuery}
        describe={describeMessageResult}
        onPick={openMessageResult}
        colors={theme.colors}
        accent={theme.colors.themeColor}
      />
    </View>
  );

  const renderUserSearchResults = () => {
    if (!isSearching) return null;
    if (userSearchResults.length === 0) {
      if (!directoryLoading) return null;
      return (
        <View style={styles.userSearchLoading}>
          <ActivityIndicator size="small" color={theme.colors.themeColor} />
        </View>
      );
    }

    return (
      <View style={styles.userSearchWrap}>
        <Text style={[styles.userSearchHeader, { color: theme.colors.placeHolderTextColor }]}>
          Not in your chats
        </Text>
        {userSearchResults.map((row) => (
          <UserSearchRow
            key={`usr_${row.id}`}
            name={row.name}
            subtitle={row.subtitle}
            avatarUri={row.avatarUri}
            isVerified={row.isVerified}
            busy={openingUserId === row.id}
            textColor={theme.colors.primaryTextColor}
            subTextColor={theme.colors.placeHolderTextColor}
            themeColor={theme.colors.themeColor}
            onPress={() => handleUserResultPress(row)}
          />
        ))}
        {directoryLoading ? (
          <View style={styles.userSearchLoading}>
            <ActivityIndicator size="small" color={theme.colors.themeColor} />
          </View>
        ) : null}
      </View>
    );
  };

  // WhatsApp-style "Locked chats" row at the very top. With a password saved
  // behind the fingerprint, the folder opens after "Unlock to continue".
  const lockedUnreadChats = realtimeLockedChatList.filter((c) => Number(c?.unreadCount || 0) > 0).length;
  const openLockedChats = useCallback(async () => {
    try {
      await loadChatVaultIndex();
      if (hasAnySavedChatPassword() && canUseChatLockBiometrics() && !isChatVaultOpen()) {
        const r = await openChatVault();
        if (r === 'cancelled') return;
      }
    } catch (_) { /* open without the fingerprint */ }
    navigation.navigate('LockedChats');
  }, [navigation]);

  const renderLockedRow = () => {
    if (!realtimeLockedChatList.length) return null;
    return (
      <TouchableOpacity
        onPress={openLockedChats}
        activeOpacity={0.6}
        style={styles.archiveRow}
        accessibilityRole="button"
        accessibilityLabel="Locked chats"
      >
        <View style={[styles.archiveIconWrap, { backgroundColor: theme.colors.themeColor + '12' }]}>
          <Ionicons name="lock-closed-outline" size={17} color={theme.colors.themeColor} />
        </View>
        <Text style={[styles.archiveLabel, { color: theme.colors.primaryTextColor }]}>
          Locked chats
        </Text>
        {lockedUnreadChats > 0 ? (
          <Text style={[styles.archiveCount, { color: theme.colors.themeColor }]}>
            {lockedUnreadChats}
          </Text>
        ) : null}
        <Ionicons name="chevron-forward" size={16} color={theme.colors.placeHolderTextColor} />
      </TouchableOpacity>
    );
  };

  const renderArchivedRow = () => {
    if (effectiveArchivedChatList.length === 0) return null;

    return (
      <TouchableOpacity
        onPress={() => navigation.navigate('ArchivedChats')}
        activeOpacity={0.6}
        style={styles.archiveRow}
      >
        <View style={[styles.archiveIconWrap, { backgroundColor: theme.colors.themeColor + '12' }]}>
          <MaterialCommunityIcons name="archive-outline" size={18} color={theme.colors.themeColor} />
        </View>
        <Text style={[styles.archiveLabel, { color: theme.colors.primaryTextColor }]}>
          Archived
        </Text>
        <Text style={[styles.archiveCount, { color: theme.colors.placeHolderTextColor }]}>
          {effectiveArchivedChatList.length}
        </Text>
        <Ionicons name="chevron-forward" size={16} color={theme.colors.placeHolderTextColor} />
      </TouchableOpacity>
    );
  };

  // Pinned (non-scrolling) section: ONLY the search bar.
  const pinnedSearchAndFilters = (
    <View style={[styles.pinnedHeaderWrap, { backgroundColor: theme.colors.background }]}>
      <AppSearchBar
        value={searchQuery}
        onChangeText={setSearchQuery}
        onClear={clearSearch}
        // Sticky: blur alone (date menu, chip tap, keyboard hide) must NOT
        // hide the chips, or the date menu would close itself. The mode ends
        // on Back, on clearing with no filters, or on dragging an idle list.
        onFocus={() => setSearchFocused(true)}
      />
      {(searchFocused || isSearching || msgFiltersOn) ? (
        <View style={styles.msgChipsWrap}>
          <SearchFilterChips
            type={msgType}
            dateFilter={msgDateFilter}
            onChangeType={setMsgType}
            onChangeDate={setMsgDateFilter}
          />
        </View>
      ) : null}
    </View>
  );

  // Filter pills + archived row scroll with the list.
  const listHeader = (
    <View style={styles.listHeaderWrap}>
      <View style={styles.filterRow}>
        {[
          { key: 'all', label: 'All' },
          { key: 'unread', label: 'Unread' },
          { key: 'chats', label: 'Chats' },
          { key: 'groups', label: 'Groups' },
        ].map((f) => {
          const isActive = activeFilter === f.key;
          return (
            <TouchableOpacity
              key={f.key}
              onPress={() => setActiveFilter(f.key)}
              activeOpacity={0.7}
              style={[
                styles.filterPill,
                isActive
                  ? { backgroundColor: isDarkMode ? theme.colors.themeColor + '33' : theme.colors.themeColor + '1F', borderColor: 'transparent' }
                  : { backgroundColor: 'transparent', borderColor: isDarkMode ? 'rgba(255,255,255,0.16)' : '#d1d7db' },
              ]}
            >
              <Text
                style={[
                  styles.filterPillText,
                  { color: isActive ? theme.colors.themeColor : theme.colors.iconColor },
                ]}
              >
                {f.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {renderLockedRow()}
      {renderArchivedRow()}
    </View>
  );

  return (
    <Animated.View style={[styles.container, { opacity: fadeAnim, backgroundColor: theme.colors.background }]}>

      {/* ─── SELECTION HEADER (multi-select mode) ─── */}
      {selectionMode ? (
        <View style={[styles.header, { backgroundColor: theme.colors.themeColor + '14' }]}>
          <View style={styles.headerLeft}>
            <TouchableOpacity
              onPress={exitSelectionMode}
              activeOpacity={0.6}
              style={[styles.headerBtn, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)' }]}
            >
              <Ionicons name="arrow-back" size={22} color={theme.colors.primaryTextColor} />
            </TouchableOpacity>
            <Text style={[styles.headerTitle, { color: theme.colors.primaryTextColor, fontSize: 18 }]}>
              {selectedChatIds.length}
            </Text>
          </View>
          {(() => {
            const sel = getSelectedChats();
            const allPinned = sel.length > 0 && sel.every(c => c?.isPinned);
            const allMuted = sel.length > 0 && sel.every(c => c?.isMuted);
            const allArchived = sel.length > 0 && sel.every(c => c?.isArchived);
            const btnBg = isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)';
            const iconColor = theme.colors.primaryTextColor;
            // Every selected chat is already armed → nothing left to add.
            const armedSet = new Set(armedChatIds.map(String));
            const allArmed = armedAll || (selectedChatIds.length > 0
              && selectedChatIds.every((id) => armedSet.has(String(id))));
            return (
              <View style={styles.headerRight}>
                {/* Add to deleted chats — only when a deleted-chats password exists */}
                {deletedPwdSet && (
                  <TouchableOpacity
                    onPress={onBulkAddToDeletedChats}
                    disabled={isArming || (allArmed && !armedAll)}
                    accessibilityRole="button"
                    accessibilityLabel="Add to deleted chats"
                    activeOpacity={0.6}
                    style={[styles.headerBtn, { backgroundColor: btnBg, opacity: (isArming || allArmed) ? 0.45 : 1 }]}
                  >
                    <MaterialCommunityIcons
                      name={allArmed ? 'delete-clock' : 'delete-clock-outline'}
                      size={20}
                      color={allArmed ? theme.colors.themeColor : iconColor}
                    />
                  </TouchableOpacity>
                )}
                {/* Lock chat (Step 31) — one chat at a time, like WhatsApp */}
                {selectedChatIds.length === 1 && (
                  <TouchableOpacity
                    onPress={onLockSelectedChat}
                    accessibilityRole="button"
                    accessibilityLabel="Lock chat"
                    activeOpacity={0.6}
                    style={[styles.headerBtn, { backgroundColor: btnBg }]}
                  >
                    <Ionicons name="lock-closed-outline" size={20} color={iconColor} />
                  </TouchableOpacity>
                )}
                {/* Pin */}
                <TouchableOpacity
                  onPress={onBulkTogglePin}
                  activeOpacity={0.6}
                  style={[styles.headerBtn, { backgroundColor: btnBg }]}
                >
                  <MaterialCommunityIcons name={allPinned ? 'pin-off-outline' : 'pin-outline'} size={20} color={iconColor} />
                </TouchableOpacity>
                {/* Mute */}
                <TouchableOpacity
                  onPress={onBulkMute}
                  activeOpacity={0.6}
                  style={[styles.headerBtn, { backgroundColor: btnBg }]}
                >
                  <Ionicons name={allMuted ? 'notifications-outline' : 'notifications-off-outline'} size={20} color={iconColor} />
                </TouchableOpacity>
                {/* Archive */}
                <TouchableOpacity
                  onPress={onBulkToggleArchive}
                  activeOpacity={0.6}
                  style={[styles.headerBtn, { backgroundColor: btnBg }]}
                >
                  <MaterialCommunityIcons name={allArchived ? 'archive-arrow-up-outline' : 'archive-arrow-down-outline'} size={20} color={iconColor} />
                </TouchableOpacity>
                {/* Delete */}
                <TouchableOpacity
                  onPress={() => {
                    if (selectedChatIds.length === 0) return;
                    setBulkDeleteModalVisible(true);
                  }}
                  activeOpacity={0.6}
                  style={[styles.headerBtn, { backgroundColor: '#E06A6A22' }]}
                >
                  <MaterialCommunityIcons name="delete-outline" size={20} color="#E06A6A" />
                </TouchableOpacity>
              </View>
            );
          })()}
        </View>
      ) : (
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          {/* Logo mark — replaced by the wordmark below (WhatsApp shows the
              app NAME here, not its icon). Kept for an easy switch back. */}
          {/* <View style={styles.headerLogoWrap}>
            <AppImage source={require('../../../assets/icon0.png')} resizeMethod='cover' style={styles.headerLogoImg} />
          </View> */}
          <Text
            style={[styles.headerBrand, { color: isDarkMode ? theme.colors.textWhite : theme.colors.themeColor }]}
            numberOfLines={1}
          >
            {String(APP_TAG_NAME || 'TalksTry')}
          </Text>
          {/* {Number(realtimeState?.totalUnread || 0) > 0 && (
            <View style={[styles.unreadBadge, { backgroundColor: theme.colors.themeColor }]}>
              <Text style={styles.unreadBadgeText}>
                {Number(realtimeState.totalUnread) > 99 ? '99+' : Number(realtimeState.totalUnread)}
              </Text>
            </View>
          )} */}
        </View>

        <View style={styles.headerRight}>
          {/* Contact QR — opens the two-tab QR screen (My code | Scan code), the
              same screen as the Settings profile-card QR button. */}
          <TouchableOpacity
            onPress={() => navigation.navigate('MyQR')}
            activeOpacity={0.6}
            hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
            style={styles.headerBtn}
          >
            <Ionicons name="qr-code-outline" size={22} color={theme.colors.iconColor} />
          </TouchableOpacity>
          {/* Custom overflow menu — a Modal dropdown, NOT react-native-paper's
              Menu, which got stuck on rapid taps and stopped opening. This
              anchor just measures + opens; the dropdown lives in a Modal below. */}
          <TouchableOpacity
            ref={menuBtnRef}
            onPress={openHeaderMenu}
            activeOpacity={0.6}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            style={styles.headerBtn}
          >
            <Ionicons name="ellipsis-vertical" size={22} color={theme.colors.iconColor} />
          </TouchableOpacity>
        </View>
      </View>
      )}

      {/* ─── PINNED: Search bar + filter pills (do NOT scroll with the list) ─── */}
      {pinnedSearchAndFilters}

      {/* ─── CHAT LIST ─── */}
      <View style={styles.listWrap}>
        {isLoading && effectiveChatList.length === 0 ? (
          <View style={styles.loadingWrap}>
            <ActivityIndicator size="large" color={theme.colors.themeColor} />
            <Text style={[styles.loadingText, { color: theme.colors.placeHolderTextColor }]}>
              Loading chats...
            </Text>
          </View>
        ) : (
          <FlatList
            data={displayedChats}
            keyExtractor={(item) => String(item?.chatId || item?._id)}
            renderItem={renderChatRow}
            showsVerticalScrollIndicator={false}
            extraData={statusByUserId}
            refreshing={refreshing}
            onRefresh={handleRefresh}
            ListHeaderComponent={listHeader}
            ListEmptyComponent={renderEmptyComponent}
            ListFooterComponent={renderSearchFooter}
            // Without this the first tap on a search result only dismisses the
            // keyboard, and the row looks unresponsive.
            keyboardShouldPersistTaps="handled"
            // Dragging the list with nothing typed and no filter set leaves
            // search mode (the chips row would otherwise stay up forever).
            onScrollBeginDrag={() => {
              if (searchFocusedRef.current && !searchQueryRef.current && !msgFiltersOnRef.current) {
                setSearchFocused(false);
                Keyboard.dismiss();
              }
            }}
            style={{ width: '100%' }}
            contentContainerStyle={styles.listContent}
            removeClippedSubviews={Platform.OS === 'android'}
            windowSize={7}
            initialNumToRender={10}
            maxToRenderPerBatch={8}
            updateCellsBatchingPeriod={50}
            getItemLayout={(_, index) => ({ length: 64, offset: 64 * index, index })}
          />
        )}
      </View>

      {/* ─── FAB ─── */}
      <TouchableOpacity
        onPress={openContacts}
        activeOpacity={0.85}
        style={[styles.fab, { backgroundColor: theme.colors.themeColor }]}
      >
        <Ionicons name="person-add" size={24} color="#fff" />
      </TouchableOpacity>

      {/* ─── HEADER OVERFLOW (3-dots) DROPDOWN ─── */}
      {/* Modal-based so it NEVER gets stuck the way react-native-paper's Menu
          did on rapid taps. Backdrop closes it; each item closes + navigates.
          Background follows the theme (cardBackground). */}
      {/* Header overflow menu — same card as the chat screen's 3-dot menu.
          It used to differ in every way that matters: no scrim (so it floated
          over a fully lit list with nothing to sit against), the pale
          cardBackground surface (a light slab now that the app's dark ground is
          true black), and hairline separators between every row, which made
          four navigation shortcuts read like a settings table. Both menus now
          share one look: dimmed backdrop, deep surface, icon disc + label rows,
          no dividers. */}
      <Modal animationType="fade" transparent visible={visible} onRequestClose={() => setVisible(false)} statusBarTranslucent>
        <TouchableOpacity
          activeOpacity={1}
          onPress={() => setVisible(false)}
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: isDarkMode ? 'rgba(0,0,0,0.42)' : 'rgba(0,0,0,0.18)' },
          ]}
        >
          <View
            style={[
              styles.headerMenuCard,
              {
                top: menuPos.top,
                right: menuPos.right,
                backgroundColor: theme.colors.menuSurface,
                borderColor: isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)',
              },
            ]}
          >
            {[
              { label: 'New group', icon: 'people-circle-outline', route: 'CreateGroup' },
              { label: 'Contact list', icon: 'people-outline', route: 'ContactsTab' },
              { label: 'Linked devices', icon: 'qr-code-outline', route: 'LinkDevice' },
              { label: 'Settings', icon: 'settings-outline', route: 'SettingsTab' },
            ].map((it) => (
              <TouchableOpacity
                key={it.route}
                activeOpacity={0.65}
                onPress={() => {
                  setVisible(false);
                  // "Contact list" asks for contacts permission first, same as the FAB.
                  if (it.route === 'ContactsTab') openContacts();
                  else navigation.navigate(it.route);
                }}
                style={styles.headerMenuItem}
              >
                <View style={[
                  styles.headerMenuIconDisc,
                  { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.06)' },
                ]}>
                  <Ionicons name={it.icon} size={17} color={isDarkMode ? '#FFFFFF' : '#0B141A'} />
                </View>
                <Text style={[styles.headerMenuLabel, { color: theme.colors.primaryTextColor }]}>{it.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      {/* ─── ACTION SHEET MODAL ─── */}
      <Modal animationType="none" transparent visible={actionSheetVisible} onRequestClose={closeActionMenu}>
        <View style={styles.sheetContainer}>
          <Animated.View style={[styles.sheetBg, { opacity: sheetBgAnim }]}>
            <TouchableOpacity activeOpacity={1} onPress={closeActionMenu} style={StyleSheet.absoluteFill} />
          </Animated.View>

          <Animated.View style={[styles.sheetCard, { backgroundColor: theme.colors.menuSurface, transform: [{ translateY: sheetSlideAnim }] }]}>
            <View style={styles.sheetHandle}>
              <View style={[styles.sheetHandleBar, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.12)' }]} />
            </View>

            {/* Selected chat info — works for both 1-on-1 and group chats */}
            {selectedChatItem && (
              <View style={styles.sheetUserRow}>
                {previewImage ? (
                  <AppImage source={{ uri: previewImage }} style={styles.sheetUserAvatar} />
                ) : (
                  <View style={[styles.sheetUserAvatar, { backgroundColor: previewAvatarColor }]}>
                    {isPreviewGroup ? (
                      <Ionicons name="people" size={20} color="#fff" />
                    ) : previewShowInitial ? (
                      <Text style={styles.sheetUserInitial}>
                        {getAvatarInitial(previewInitialSource)}
                      </Text>
                    ) : (
                      <Ionicons name="person" size={20} color="#fff" />
                    )}
                  </View>
                )}
                <Text style={[styles.sheetUserName, { color: theme.colors.primaryTextColor }]} numberOfLines={1}>
                  {previewName}
                </Text>
              </View>
            )}

            <View style={[styles.sheetDivider, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.06)' }]} />

            {actionSheetOptions.map((opt, i) => (
              <TouchableOpacity
                key={i}
                onPress={opt.onPress}
                activeOpacity={0.6}
                style={styles.sheetOption}
              >
                <View style={[styles.sheetOptionIcon, { backgroundColor: opt.iconColor + '12' }]}>
                  <MaterialCommunityIcons name={opt.icon} size={20} color={opt.iconColor} />
                </View>
                <Text style={[styles.sheetOptionLabel, { color: opt.isDanger ? '#E06A6A' : theme.colors.primaryTextColor }]}>
                  {opt.label}
                </Text>
              </TouchableOpacity>
            ))}
          </Animated.View>
        </View>
      </Modal>

      {/* ─── MUTE SHEET MODAL ─── */}
      <Modal animationType="fade" transparent visible={muteSheetVisible} onRequestClose={() => setMuteSheetVisible(false)}>
        <TouchableOpacity activeOpacity={1} onPress={() => setMuteSheetVisible(false)} style={styles.muteOverlay}>
          <TouchableOpacity activeOpacity={1} style={[styles.muteCard, { backgroundColor: theme.colors.menuSurface }]}>
            <View style={[styles.muteIconWrap, { backgroundColor: '#F0A03012' }]}>
              <Ionicons name="volume-mute" size={28} color="#F0A030" />
            </View>
            <Text style={[styles.muteTitle, { color: theme.colors.primaryTextColor }]}>
              Mute notifications
            </Text>
            <Text style={[styles.muteSubtitle, { color: theme.colors.placeHolderTextColor }]}>
              Choose how long to mute this chat
            </Text>

            <View style={styles.muteOptionsWrap}>
              {MUTE_OPTIONS.map((option) => (
                <TouchableOpacity
                  key={option.key}
                  onPress={() => onSelectMuteDuration(option.duration)}
                  activeOpacity={0.7}
                  style={[styles.muteOptionBtn, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.03)' }]}
                >
                  <MaterialCommunityIcons name={option.icon} size={18} color={theme.colors.themeColor} />
                  <Text style={[styles.muteOptionText, { color: theme.colors.primaryTextColor }]}>{option.label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <TouchableOpacity onPress={() => setMuteSheetVisible(false)} activeOpacity={0.6} style={styles.muteCancelBtn}>
              <Text style={[styles.muteCancelText, { color: theme.colors.placeHolderTextColor }]}>Cancel</Text>
            </TouchableOpacity>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {/* ─── DELETE MODAL ─── */}
      <Modal animationType="fade" transparent visible={deleteModalVisible} onRequestClose={closeDeleteModal}>
        <TouchableOpacity activeOpacity={1} onPress={closeDeleteModal} style={styles.deleteOverlay}>
          <TouchableOpacity activeOpacity={1} style={[styles.deleteCard, { backgroundColor: theme.colors.menuSurface }]}>
            <View style={styles.deleteIconWrap}>
              <MaterialCommunityIcons name="delete-alert-outline" size={30} color="#E06A6A" />
            </View>

            <Text style={[styles.deleteTitle, { color: theme.colors.primaryTextColor }]}>
              Delete Chat
            </Text>
            <Text style={[styles.deleteSubtitle, { color: theme.colors.placeHolderTextColor }]}>
              This will clear all messages in this chat on your device.
            </Text>

            <TouchableOpacity
              onPress={() => setDeleteForEveryone((prev) => !prev)}
              activeOpacity={0.7}
              style={styles.deleteCheckRow}
            >
              <MaterialCommunityIcons
                name={deleteForEveryone ? 'checkbox-marked' : 'checkbox-blank-outline'}
                size={22}
                color={deleteForEveryone ? theme.colors.themeColor : theme.colors.placeHolderTextColor}
              />
              <Text style={[styles.deleteCheckLabel, { color: theme.colors.primaryTextColor }]}>
                Delete for both users
              </Text>
            </TouchableOpacity>

            <View style={styles.deleteActions}>
              <TouchableOpacity
                onPress={closeDeleteModal}
                disabled={isDeletingChat}
                activeOpacity={0.7}
                style={[styles.deleteCancelBtn, { borderColor: isDarkMode ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }]}
              >
                <Text style={[styles.deleteCancelText, { color: theme.colors.primaryTextColor }]}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={onConfirmDeleteChat}
                disabled={isDeletingChat}
                activeOpacity={0.7}
                style={styles.deleteConfirmBtn}
              >
                {isDeletingChat ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={styles.deleteConfirmText}>Delete</Text>
                )}
              </TouchableOpacity>
            </View>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {/* ─── BLOCKING DELETE PROGRESS OVERLAY ─── */}
      <Modal
        animationType="fade"
        transparent
        visible={bulkDeleteProgress.visible}
        statusBarTranslucent
        onRequestClose={() => { /* swallow back-press during delete */ }}
      >
        <View style={styles.deleteProgressOverlay}>
          <View style={[styles.deleteProgressCard, { backgroundColor: theme.colors.menuSurface }]}>
            <ActivityIndicator size="large" color={theme.colors.themeColor} />
            <Text style={[styles.deleteProgressLabel, { color: theme.colors.primaryTextColor }]}>
              {bulkDeleteProgress.label || 'Deleting...'}
            </Text>
            <Text style={[styles.deleteProgressHint, { color: theme.colors.placeHolderTextColor }]}>
              Please wait — do not close the app
            </Text>
          </View>
        </View>
      </Modal>

      {/* ─── BULK DELETE MODAL ─── */}
      <Modal
        animationType="fade"
        transparent
        visible={bulkDeleteModalVisible}
        onRequestClose={() => { if (!isBulkDeleting) setBulkDeleteModalVisible(false); }}
      >
        <TouchableOpacity
          activeOpacity={1}
          onPress={() => { if (!isBulkDeleting) setBulkDeleteModalVisible(false); }}
          style={styles.deleteOverlay}
        >
          <TouchableOpacity activeOpacity={1} style={[styles.deleteCard, { backgroundColor: theme.colors.menuSurface }]}>
            <View style={styles.deleteIconWrap}>
              <MaterialCommunityIcons name="delete-alert-outline" size={30} color="#E06A6A" />
            </View>
            <Text style={[styles.deleteTitle, { color: theme.colors.primaryTextColor }]}>
              Delete {selectedChatIds.length} chat{selectedChatIds.length === 1 ? '' : 's'}?
            </Text>
            <Text style={[styles.deleteSubtitle, { color: theme.colors.placeHolderTextColor }]}>
              The selected chats will be removed from your device. Other participants will still see them.
            </Text>

            <View style={styles.deleteActions}>
              <TouchableOpacity
                onPress={() => setBulkDeleteModalVisible(false)}
                disabled={isBulkDeleting}
                activeOpacity={0.7}
                style={[styles.deleteCancelBtn, { borderColor: isDarkMode ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.1)' }]}
              >
                <Text style={[styles.deleteCancelText, { color: theme.colors.primaryTextColor }]}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={onConfirmBulkDelete}
                disabled={isBulkDeleting}
                activeOpacity={0.7}
                style={styles.deleteConfirmBtn}
              >
                {isBulkDeleting ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={styles.deleteConfirmText}>Delete</Text>
                )}
              </TouchableOpacity>
            </View>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {/* ─── PROFILE PREVIEW MODAL (shared WhatsApp popup) ─── */}
      <ProfilePreviewModal
        visible={profilePreviewVisible}
        onClose={closeProfilePreview}
        name={previewName}
        image={previewImage}
        avatarColor={previewAvatarColor}
        showInitial={previewShowInitial}
        initialName={previewIsPeer ? previewInitialSource : null}
        isGroup={isPreviewGroup || isPreviewBroadcast}
        isBroadcast={isPreviewBroadcast}
        isVerified={Boolean(selectedChatItem?.isVerified || selectedChatItem?.peerUser?.isVerified)}
        subtitle={isPreviewBroadcast ? 'Broadcast channel' : undefined}
        peerId={(isPreviewGroup || isPreviewBroadcast) ? null : (selectedChatItem?.peerUser?._id || selectedChatItem?.peerUserId || null)}
        onMessage={() => { if (selectedChatItem) openChat(selectedChatItem); closeProfilePreview(); }}
        onCall={isPreviewBroadcast ? undefined : () => startPreviewCall('audio')}
        onVideo={isPreviewBroadcast ? undefined : () => startPreviewCall('video')}
        onInfo={openPreviewInfo}
        onViewPhoto={previewImage ? () => {
          closeProfilePreview();
          setTimeout(() => setImageViewerVisible(true), 250);
        } : undefined}
      />

      {/* Full-screen Image Viewer with zoom */}
      <Modal
        visible={imageViewerVisible}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => { setImageViewerVisible(false); setSelectedChatItem(null); }}
      >
        <View style={styles.imageViewerContainer}>
          {/* Top bar with back button and name */}
          <View style={styles.imageViewerTopBar}>
            <TouchableOpacity
              onPress={() => { setImageViewerVisible(false); setSelectedChatItem(null); }}
              style={styles.imageViewerBackBtn}
              activeOpacity={0.7}
            >
              <Ionicons name="arrow-back" size={24} color="#fff" />
            </TouchableOpacity>
            <Text style={styles.imageViewerName} numberOfLines={1}>{previewName}</Text>
          </View>

          {previewImage ? (
            <GestureHandlerRootView style={{ flex: 1 }}>
              <ImageZoom
                uri={previewImage}
                minScale={1}
                maxScale={5}
                doubleTapScale={3}
                style={{ flex: 1 }}
                resizeMode="contain"
              />
            </GestureHandlerRootView>
          ) : (
            <View style={styles.imageViewerNoPhoto}>
              <View style={[styles.imageViewerFallbackCircle, { backgroundColor: previewAvatarColor }]}>
                {isPreviewGroup ? (
                  <Ionicons name="people" size={64} color="#fff" />
                ) : previewShowInitial ? (
                  <Text style={styles.imageViewerFallbackLetter}>
                    {getAvatarInitial(previewInitialSource)}
                  </Text>
                ) : (
                  <Ionicons name="person" size={64} color="#fff" />
                )}
              </View>
              <Text style={styles.imageViewerNoPhotoText}>{isPreviewGroup ? 'No group photo' : 'No profile photo'}</Text>
            </View>
          )}
        </View>
      </Modal>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },

  // ─── HEADER ───
  header: {
    flexDirection: 'row',
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 8,
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  headerWordmark: {
    fontSize: 25,
    fontFamily: 'Roboto-Bold',
    letterSpacing: -0.6,
  },
  headerTitle: {
    fontSize: 22,
    fontFamily: 'Roboto-Bold',
    letterSpacing: -0.4,
    textTransform: 'capitalize',
  },
  unreadBadge: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: 7,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadBadgeText: {
    fontSize: 11,
    fontFamily: 'Roboto-SemiBold',
    color: '#fff',
    letterSpacing: 0.2,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  headerBtn: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
  },
  menuContent: {
    borderRadius: 16,
    marginTop: 6,
    paddingVertical: 4,
    elevation: 8,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.16,
    shadowRadius: 14,
  },
  menuItemText: {
    fontFamily: 'Roboto-Medium',
    fontSize: 14,
  },
  // Custom header overflow dropdown (Modal-anchored under the 3-dots button).
  // Geometry mirrors chatMenuStyles.popoverCard on the chat screen.
  headerMenuCard: {
    position: 'absolute',
    minWidth: 196,
    maxWidth: 280,
    borderRadius: 18,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    elevation: 18,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.22,
    shadowRadius: 22,
  },
  headerMenuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 12,
    marginHorizontal: 6,
  },
  headerMenuIconDisc: {
    width: 32, height: 32, borderRadius: 11,
    alignItems: 'center', justifyContent: 'center',
  },
  headerMenuLabel: {
    fontFamily: 'Roboto-Medium',
    fontSize: 15,
    letterSpacing: 0.1,
    flexShrink: 1,
  },

  // ─── DELETE PROGRESS OVERLAY ───
  deleteProgressOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 40,
  },
  deleteProgressCard: {
    width: '100%',
    maxWidth: 320,
    borderRadius: 18,
    paddingVertical: 28,
    paddingHorizontal: 22,
    alignItems: 'center',
    gap: 14,
    elevation: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.2,
    shadowRadius: 16,
  },
  deleteProgressLabel: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 15,
    letterSpacing: 0.2,
    textAlign: 'center',
  },
  deleteProgressHint: {
    fontFamily: 'Roboto-Regular',
    fontSize: 12,
    letterSpacing: 0.2,
    textAlign: 'center',
  },

  // ─── SELECTION OVERLAY ───
  selectionCheckOverlay: {
    position: 'absolute',
    left: 50,
    top: 38,
  },
  selectionCheckCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: '#fff',
  },

  // ─── LIST ───
  listWrap: {
    flex: 1,
  },
  listHeaderWrap: {
    paddingHorizontal: 12,
    paddingTop: 4,
    paddingBottom: 4,
  },
  msgChipsWrap: {
    marginTop: 8,
    marginHorizontal: -12,
  },
  pinnedHeaderWrap: {
    paddingHorizontal: 12,
    paddingTop: 4,
    paddingBottom: 6,
  },
  listContent: {
    flexGrow: 1,
    paddingBottom: 100,
  },
  loadingWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingBottom: 80,
    gap: 14,
  },
  loadingText: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13,
    letterSpacing: 0.2,
  },

  // ─── SEARCH ───

  // ─── FILTER PILLS ───
  filterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingTop: 10,
    paddingBottom: 6,
  },
  filterPill: {
    paddingHorizontal: 15,
    paddingVertical: 7,
    borderRadius: 18,
    borderWidth: 1,
  },
  filterPillText: {
    fontSize: 13,
    fontFamily: 'Roboto-Medium',
    letterSpacing: 0.1,
  },

  // ─── SEARCH: PEOPLE WITHOUT A CHAT YET ───
  userSearchWrap: {
    paddingTop: 6,
    paddingBottom: 12,
  },
  userSearchHeader: {
    fontFamily: 'Roboto-Medium',
    fontSize: 12,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 6,
  },
  userSearchLoading: {
    paddingVertical: 14,
    alignItems: 'center',
  },

  // ─── ARCHIVE ROW ───
  archiveRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingVertical: 12,
    gap: 12,
    borderRadius: 14,
    marginTop: 8,
    marginBottom: 2,
  },
  archiveIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  archiveLabel: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 14,
    flex: 1,
  },
  archiveCount: {
    fontFamily: 'Roboto-Medium',
    fontSize: 12,
    marginRight: 4,
  },

  // ─── EMPTY STATE ───
  emptyWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 110,
    paddingHorizontal: 40,
  },
  emptyIconCircle: {
    width: 96,
    height: 96,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 20,
  },
  emptyTitle: {
    fontFamily: 'Roboto-Bold',
    fontSize: 18,
    marginBottom: 8,
    letterSpacing: -0.2,
  },
  emptySubtitle: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19,
  },

  // ─── FAB ───
  fab: {
    position: 'absolute',
    bottom: 24,
    right: 20,
    width: 60,
    height: 60,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.28,
    shadowRadius: 14,
  },

  // ─── ACTION SHEET ───
  sheetContainer: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetBg: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  sheetCard: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingHorizontal: 12,
    paddingBottom: 30,
  },
  sheetHandle: {
    alignItems: 'center',
    paddingTop: 10,
    paddingBottom: 6,
  },
  sheetHandleBar: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sheetUserRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 4,
    gap: 12,
  },
  sheetUserAvatar: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  sheetUserInitial: {
    color: '#fff',
    fontFamily: 'Roboto-SemiBold',
    fontSize: 16,
  },
  sheetUserName: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 16,
    flex: 1,
    textTransform: 'capitalize',
  },
  sheetDivider: {
    height: StyleSheet.hairlineWidth,
    marginBottom: 4,
  },
  sheetOption: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 11,
    gap: 14,
  },
  sheetOptionIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sheetOptionLabel: {
    fontFamily: 'Roboto-Medium',
    fontSize: 14.5,
    flex: 1,
  },

  // ─── MUTE MODAL ───
  muteOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.35)',
    justifyContent: 'center',
    paddingHorizontal: 30,
  },
  muteCard: {
    borderRadius: 20,
    paddingHorizontal: 20,
    paddingTop: 28,
    paddingBottom: 18,
    alignItems: 'center',
  },
  muteIconWrap: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  muteTitle: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 17,
    marginBottom: 4,
  },
  muteSubtitle: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13,
    marginBottom: 18,
  },
  muteOptionsWrap: {
    width: '100%',
    gap: 6,
    marginBottom: 8,
  },
  muteOptionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 13,
    paddingHorizontal: 12,
    borderRadius: 14,
    gap: 12,
  },
  muteOptionText: {
    fontFamily: 'Roboto-Medium',
    fontSize: 14,
  },
  muteCancelBtn: {
    paddingVertical: 10,
    marginTop: 4,
  },
  muteCancelText: {
    fontFamily: 'Roboto-Medium',
    fontSize: 14,
  },

  // ─── DELETE MODAL ───
  deleteOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.35)',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
  deleteCard: {
    borderRadius: 20,
    paddingHorizontal: 22,
    paddingTop: 28,
    paddingBottom: 20,
    alignItems: 'center',
  },
  deleteIconWrap: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#E06A6A10',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  deleteTitle: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 17,
    marginBottom: 6,
  },
  deleteSubtitle: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 19,
  },
  deleteCheckRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 16,
    gap: 8,
    alignSelf: 'flex-start',
  },
  deleteCheckLabel: {
    fontFamily: 'Roboto-Regular',
    fontSize: 13.5,
  },
  deleteActions: {
    flexDirection: 'row',
    marginTop: 22,
    gap: 10,
    width: '100%',
  },
  deleteCancelBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  deleteCancelText: {
    fontFamily: 'Roboto-Medium',
    fontSize: 14,
  },
  deleteConfirmBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    backgroundColor: '#E06A6A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteConfirmText: {
    color: '#fff',
    fontFamily: 'Roboto-SemiBold',
    fontSize: 14,
  },

  // ─── PROFILE PREVIEW MODAL ───
  profileBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  profileOverlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: 28,
  },
  // WhatsApp profile popup: name header → square photo → action row.
  // Width ≈ 70% of screen; the square photo drives the height, with a compact
  // ~56dp header above and ~56dp action bar below (matches WhatsApp's popup).
  profileCard: {
    width: SCREEN_WIDTH * 0.60,
    maxWidth: 270,
    borderRadius: 12,
    overflow: 'hidden',
    elevation: 24,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 14 },
    shadowOpacity: 0.45,
    shadowRadius: 24,
  },
  profileImageWrap: {
    width: '100%',
    aspectRatio: 1,
    position: 'relative',
  },
  // Faux gradient scrim — stacked black layers anchored to the top edge; the
  // overlap makes it darkest at the very top and fade to clear (~92px down).
  profileNameScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  profileScrimLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: 'rgba(0,0,0,0.16)',
  },
  profileNameOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    minHeight: 46,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingTop: 4,
  },
  profileNameText: {
    color: '#fff',
    fontFamily: 'Roboto-Medium',
    fontSize: 16,
    letterSpacing: 0.1,
    textShadowColor: 'rgba(0,0,0,0.75)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 6,
  },
  profileImageInner: { width: '100%', height: '100%' },
  profileFallback: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileFallbackText: {
    color: '#fff',
    fontFamily: 'Roboto-Bold',
    fontSize: 92,
    letterSpacing: -2,
  },
  profileActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    minHeight: 44,
    paddingHorizontal: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  profileActionBtn: {
    flex: 1,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },

  // ─── IMAGE VIEWER ───
  imageViewerContainer: {
    flex: 1,
    backgroundColor: '#000',
  },
  imageViewerTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: Platform.OS === 'ios' ? 54 : 38,
    paddingBottom: 12,
    paddingHorizontal: 12,
    backgroundColor: 'rgba(0,0,0,0.6)',
    zIndex: 10,
  },
  imageViewerBackBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageViewerName: {
    flex: 1,
    color: '#fff',
    fontSize: 18,
    fontFamily: 'Roboto-SemiBold',
    marginLeft: 8,
    textTransform: 'capitalize',
  },
  imageViewerNoPhoto: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageViewerFallbackCircle: {
    width: 140,
    height: 140,
    borderRadius: 70,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imageViewerFallbackLetter: {
    color: '#fff',
    fontSize: 64,
    fontFamily: 'Roboto-SemiBold',
    textTransform: 'uppercase',
  },
  imageViewerNoPhotoText: {
    color: 'rgba(255,255,255,0.6)',
    fontSize: 15,
    fontFamily: 'Roboto-Regular',
    marginTop: 20,
  },
  // Wordmark in place of the logo mark — same optical height as the old 38px
  // icon so the header does not jump.
  headerBrand: {
    fontSize: 23,
    fontFamily: 'Poppins-Bold',
    // Poppins sits optically lighter than Roboto at the same weight, so the
    // platform weight is pushed up too (iOS honours it on the Bold face).
    fontWeight: '700',
    letterSpacing: 0.2,
    includeFontPadding: false,
  },
  headerLogoWrap: {
    width: 38, height: 38, borderRadius: 12,
    overflow: 'hidden',
    alignItems: 'center', justifyContent: 'center',
  },
  headerLogoImg: { width: 38, height: 38 },
});