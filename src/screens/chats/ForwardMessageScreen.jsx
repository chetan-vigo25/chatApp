import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  StyleSheet,
  Platform,
  ToastAndroid,
  Alert,
  Animated,
  Keyboard,
} from 'react-native';
import { useTheme } from '../../contexts/ThemeContext';
import { useSelector } from 'react-redux';
import { Ionicons, FontAwesome6 } from '@expo/vector-icons';
import { getSocket, isSocketConnected } from '../../Redux/Services/Socket/socket';
import { setForwardTimestamp } from '../../utils/forwardState';
import { useRealtimeChatLists } from '../../contexts/RealtimeChatContext';
import { businessPeerIdSet, isBusinessRow } from '../../utils/businessChat';
import { sendMessageCopies, targetFromChat, readCurrentUser } from '../../services/messageCopies';
import { resolveDisplayName as resolveCanonicalName } from '../../services/contactNameStore';
import AppSearchBar from '../../components/AppSearchBar';
// 1-1 avatar = same rule as the chat list: photo, else the first letter of the
// peer's OWN profile name (never their @username or a "+" from the number).
import PersonAvatar from '../../components/GroupSenderAvatar';
import AppImage from '../../components/AppImage';
import { isChatLocked } from '../../services/chatLockStore';

// Same display rule as every other surface: my saved name → the peer's number
// → their own account name only when no number is known.
const privateChatLabel = (chat) => resolveCanonicalName({
  userId: chat?.peerUser?._id || chat?.peerUser?.userId || chat?.peerUserId,
  phone: chat?.mobileNumber
    || chat?.peerUser?.mobileNumber
    || (chat?.peerUser?.mobile?.number
      ? `${chat.peerUser.mobile.code || ''}${chat.peerUser.mobile.number}`
      : null),
  pushName: chat?.peerUser?.fullName || chat?.chatName,
  // Contact privacy — the forward picker is a full list of peers, so a hidden
  // number showing here would defeat the toggle everywhere else.
  username: chat?.peerUser?.userName || chat?.userName || null,
  hideContact: Boolean(chat?.peerUser?.hideContact ?? chat?.hideContact),
  fallback: 'Unknown',
});

// Mongo ids arrive as strings, `{ _id }` refs or `{ $oid }` — flatten them so
// two spellings of the same id never read as two different chats.
const normalizeId = (value) => {
  if (!value) return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  const candidate = value?._id || value?.id || value?.userId || value?.$oid;
  return candidate ? String(candidate) : null;
};

// Identity of the CONVERSATION, not of the row that carries it.
// Redux (REST docs), the realtime store and the SQLite hydrate each key a chat
// differently (`_id` / `chatId` / an aliased peer row), so deduping on those
// fields let the same person or group show up twice in this picker. A group is
// its groupId, a 1-1 chat is its peer — that is stable across all three
// sources; only a row with neither falls back to its own id.
const chatIdentityKey = (chat) => {
  if (!chat) return null;
  const isGroup = chat.chatType === 'group' || chat.isGroup;
  if (isGroup) {
    const gid = normalizeId(chat.groupId || chat.group?._id || chat.group);
    if (gid) return `g_${gid}`;
  } else {
    const pid = normalizeId(
      chat.peerUser?._id || chat.peerUser?.userId || chat.peerUser?.id
      || chat.peerUserId || chat.participantId
      || chat.otherUser?._id || chat.otherUser?.userId
    );
    if (pid) return `p_${pid}`;
  }
  const cid = normalizeId(chat._id || chat.chatId);
  return cid ? `c_${cid}` : null;
};

// Later source wins, but only where it actually has a value — a realtime row
// with a not-yet-hydrated name/avatar must not blank out what REST already had.
const mergeChatRows = (base, next) => {
  if (!base) return next;
  if (!next) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = v;
  }
  const basePeer = base.peerUser || base.otherUser || null;
  const nextPeer = next.peerUser || next.otherUser || null;
  if (basePeer || nextPeer) {
    const peer = { ...(basePeer || {}) };
    for (const [k, v] of Object.entries(nextPeer || {})) {
      if (v === undefined || v === null || v === '') continue;
      peer[k] = v;
    }
    out.peerUser = peer;
  }
  return out;
};

const AVATAR_COLORS = [
  '#6C5CE7', '#00B894', '#E17055', '#0984E3',
  '#E84393', '#00CEC9', '#FDCB6E', '#D63031',
];

const getAvatarColor = (name) => {
  if (!name) return AVATAR_COLORS[0];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
};

// Group photo with a fallback to the people glyph when the url is dead — a
// failed load used to leave a blank coloured circle.
function GroupAvatar({ uri, bg }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [uri]);
  return (
    <View style={[styles.avatarWrap, { backgroundColor: bg }]}>
      {uri && !failed ? (
        <AppImage source={{ uri }} style={styles.avatarImage} resizeMode="cover" onError={() => setFailed(true)} />
      ) : (
        <Ionicons name="people" size={20} color="#fff" />
      )}
    </View>
  );
}

const showToast = (msg) => {
  if (Platform.OS === 'android') ToastAndroid.show(msg, ToastAndroid.SHORT);
  else Alert.alert('', msg);
};

export default function ForwardMessageScreen({ navigation, route }) {
  const { messageIds = [], messages = [] } = route.params || {};
  const { theme, isDarkMode } = useTheme();
  const { chatsData = [] } = useSelector(state => state.chat || {});
  const { chatList: realtimeChatList } = useRealtimeChatLists();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedReceivers, setSelectedReceivers] = useState([]);
  const [isSending, setIsSending] = useState(false);
  const fadeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(fadeAnim, { toValue: 1, duration: 200, useNativeDriver: true }).start();
  }, []);

  // Merge both sources — RealtimeChatContext (SQLite + socket) is primary, Redux is fallback
  const allChats = useMemo(() => {
    const realtimeList = Array.isArray(realtimeChatList) ? realtimeChatList : [];
    const reduxList = Array.isArray(chatsData) ? chatsData : [];

    // Deduplicate on the conversation's identity (peer / group), not on the
    // row's id field — the two sources spell that id differently, so keying on
    // it rendered every chat twice. Realtime is applied last so it wins.
    const chatMap = new Map();
    const put = (chat) => {
      // Locked chats (Step 30) are never forward targets.
      if (!chat || chat.isLocked === true || isChatLocked(chat.chatId || chat._id)) return;
      const key = chatIdentityKey(chat);
      if (!key) return;
      chatMap.set(key, mergeChatRows(chatMap.get(key), chat));
    };
    for (const chat of reduxList) put(chat);
    for (const chat of realtimeList) put(chat);
    return [...chatMap.values()];
  }, [realtimeChatList, chatsData]);

  // Business senders are read-only — nothing can be sent into them.
  const businessPeers = useMemo(
    () => businessPeerIdSet(realtimeChatList, chatsData),
    [realtimeChatList, chatsData],
  );

  // Build list of chats to forward to — includes both groups AND private chats
  const chatList = useMemo(() => {
    return allChats
      .filter(chat => {
        if (!chat) return false;
        // Skip archived chats
        if (chat.isArchived || chat.archived) return false;
        if (isBusinessRow(chat, businessPeers)) return false;
        const isGroup = chat.chatType === 'group' || chat.isGroup;
        const name = isGroup
          ? (chat.chatName || chat.group?.name || chat.groupName || '')
          : privateChatLabel(chat);
        if (!name) return false;
        if (searchQuery) return name.toLowerCase().includes(searchQuery.toLowerCase());
        return true;
      })
      .sort((a, b) => {
        const timeA = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : (a.timestamp ? new Date(a.timestamp).getTime() : 0);
        const timeB = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : (b.timestamp ? new Date(b.timestamp).getTime() : 0);
        return timeB - timeA;
      });
  }, [allChats, searchQuery, businessPeers]);

  const toggleReceiver = useCallback((chatId) => {
    setSelectedReceivers(prev =>
      prev.includes(chatId) ? prev.filter(id => id !== chatId) : [...prev, chatId]
    );
  }, []);

  const getChatId = (chat) => chat?._id || chat?.chatId || chat?.peerUser?._id;
  const getChatName = (chat) => {
    if (chat?.chatType === 'group' || chat?.isGroup) return chat.chatName || chat.group?.name || chat.groupName || 'Group';
    return privateChatLabel(chat);
  };
  const getChatAvatar = (chat) => {
    if (chat?.chatType === 'group' || chat?.isGroup) return chat.chatAvatar || chat.group?.avatar || chat.groupAvatar;
    // chatAvatar fallback: chat-list rows carry the peer's image as chatAvatar
    // even when the local peerUser object wasn't hydrated with one.
    return chat?.peerUser?.profileImage || chat?.chatAvatar;
  };

  // ─── FORWARD HANDLER ───
  // Sends forwarded messages as NEW messages via message:send (guaranteed to work)
  // with isForwarded: true + forwardedFrom metadata
  const handleForward = useCallback(async () => {
    if (selectedReceivers.length === 0) return showToast('Select at least one chat');
    if (messages.length === 0) return showToast('No messages to forward');

    setIsSending(true);
    Keyboard.dismiss();

    try {
      const socket = getSocket();
      if (!socket || !isSocketConnected()) {
        showToast('Not connected');
        setIsSending(false);
        return;
      }

      const user = await readCurrentUser();
      const currentUserId = user.id;

      // Mark forward timestamp
      setForwardTimestamp();

      // One shared path for Forward and multi-chat Share (services/messageCopies):
      // optimistic rows + durable outbox + ordered emits, media by server ref.
      const targets = selectedReceivers
        .map((chatId) => targetFromChat(allChats.find((c) => getChatId(c) === chatId), currentUserId))
        .filter(Boolean);
      const { sentCount, unforwardableCount } = await sendMessageCopies({
        targets, messages, forwarded: true, user,
      });

      if (unforwardableCount > 0) {
        showToast(unforwardableCount === 1
          ? "This media isn't uploaded yet and can't be forwarded"
          : `${unforwardableCount} media items aren't uploaded yet and can't be forwarded`);
      }
      if (sentCount === 0) return;

      const chatCount = selectedReceivers.length;

      // ─── WHATSAPP BEHAVIOR ───
      if (chatCount === 1) {
        const targetChatId = selectedReceivers[0];
        const targetChat = allChats.find(c => getChatId(c) === targetChatId);

        if (targetChat) {
          const isGroup = targetChat?.chatType === 'group' || targetChat?.isGroup;
          // The REST chat list carries `peerUserId` and no `peerUser` object, so
          // reading only `peerUser._id` minted `u_<me>_unknown` — a thread id
          // that matches nothing. Take the peer id from either shape, and fall
          // back to the row's own chatId rather than inventing one.
          const peerId = targetChat?.peerUser?._id || targetChat?.peerUserId || null;
          const navChatId = isGroup
            ? (targetChat.groupId || targetChat.group?._id || targetChat._id || targetChat.chatId)
            : (peerId
              ? `u_${[String(currentUserId), String(peerId)].sort().join('_')}`
              : (targetChat.chatId || targetChat._id || null));

          navigation.replace('ChatScreen', {
            item: targetChat,
            chatId: navChatId,
            user: targetChat.peerUser || null,
            hasExistingChat: true,
            openedFromForward: true,
          });
        } else {
          navigation.goBack();
        }
      } else {
        navigation.popToTop();
      }
    } catch (err) {
      console.error('[Forward] error:', err);
      showToast(err?.message || 'Failed to forward');
    } finally {
      setIsSending(false);
    }
  }, [selectedReceivers, messages, allChats, navigation]);

  // ─── RENDER ───
  const renderChatItem = useCallback(({ item }) => {
    const chatId = getChatId(item);
    const name = getChatName(item);
    const avatar = getChatAvatar(item);
    const isSelected = selectedReceivers.includes(chatId);
    const isGroup = item?.chatType === 'group' || item?.isGroup;
    const peerId = item?.peerUser?._id || item?.peerUser?.userId || item?.peerUserId || null;

    return (
      <TouchableOpacity
        onPress={() => toggleReceiver(chatId)}
        activeOpacity={0.6}
        style={[styles.chatRow, { backgroundColor: theme.colors.background }]}
      >
        {isGroup ? (
          <GroupAvatar uri={avatar} bg={getAvatarColor(name)} />
        ) : (
          // "Unknown" is a placeholder label, not a name — no letter from it.
          <PersonAvatar userId={peerId} uri={avatar || null} label={name === 'Unknown' ? null : name} size={48} />
        )}

        <View style={styles.chatInfo}>
          <Text style={[styles.chatName, { color: theme.colors.primaryTextColor }]} numberOfLines={1}>
            {name}
          </Text>
          {isGroup && (
            <Text style={[styles.chatSub, { color: theme.colors.placeHolderTextColor }]}>Group</Text>
          )}
        </View>

        <View style={[
          styles.checkbox,
          isSelected
            ? { backgroundColor: theme.colors.themeColor, borderColor: theme.colors.themeColor }
            : { borderColor: theme.colors.placeHolderTextColor }
        ]}>
          {isSelected && <Ionicons name="checkmark" size={16} color="#fff" />}
        </View>
      </TouchableOpacity>
    );
  }, [selectedReceivers, theme, toggleReceiver]);

  const keyExtractor = useCallback((item) => getChatId(item) || String(Math.random()), []);

  // Selected chips at top
  const selectedChats = useMemo(() => {
    return selectedReceivers.map(id => {
      const chat = allChats.find(c => getChatId(c) === id);
      return chat ? { id, name: getChatName(chat), avatar: getChatAvatar(chat) } : null;
    }).filter(Boolean);
  }, [selectedReceivers, allChats]);

  return (
    <Animated.View style={[styles.container, { backgroundColor: theme.colors.background, opacity: fadeAnim }]}>
      {/* Header */}
      <View style={[styles.header, { backgroundColor: theme.colors.background }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backBtn}>
          <FontAwesome6 name="arrow-left" size={20} color={theme.colors.primaryTextColor} />
        </TouchableOpacity>
        <View style={styles.headerInfo}>
          <Text style={[styles.headerTitle, { color: theme.colors.primaryTextColor }]}>Forward to...</Text>
          <Text style={[styles.headerSub, { color: theme.colors.placeHolderTextColor }]}>
            {selectedReceivers.length > 0
              ? `${selectedReceivers.length} selected`
              : `${messageIds.length} message${messageIds.length > 1 ? 's' : ''}`}
          </Text>
        </View>
      </View>

      {/* Search */}
      <AppSearchBar
        value={searchQuery}
        onChangeText={setSearchQuery}
        placeholder="Search chats..."
        returnKeyType="search"
        style={styles.searchWrap}
      />

      {/* Selected chips */}
      {selectedChats.length > 0 && (
        <View style={styles.chipsWrap}>
          {selectedChats.map(chat => (
            <TouchableOpacity
              key={chat.id}
              onPress={() => toggleReceiver(chat.id)}
              style={[styles.chip, { backgroundColor: theme.colors.themeColor + '18' }]}
            >
              <Text style={[styles.chipText, { color: theme.colors.themeColor }]} numberOfLines={1}>
                {chat.name}
              </Text>
              <Ionicons name="close" size={14} color={theme.colors.themeColor} />
            </TouchableOpacity>
          ))}
        </View>
      )}

      {/* Chat list */}
      <FlatList
        data={chatList}
        renderItem={renderChatItem}
        keyExtractor={keyExtractor}
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={20}
        maxToRenderPerBatch={15}
        windowSize={7}
        ListEmptyComponent={
          <View style={styles.emptyWrap}>
            <Text style={[styles.emptyText, { color: theme.colors.placeHolderTextColor }]}>
              {searchQuery ? 'No chats found' : 'No chats available'}
            </Text>
          </View>
        }
      />

      {/* Forward FAB */}
      {selectedReceivers.length > 0 && (
        <TouchableOpacity
          onPress={handleForward}
          disabled={isSending}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Send forward"
          style={[styles.fab, { backgroundColor: theme.colors.themeColor }]}
        >
          {isSending ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Ionicons name="send" size={22} color="#fff" />
          )}
        </TouchableOpacity>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 6, paddingVertical: 10, gap: 6,
  },
  backBtn: {
    width: 42, height: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 21,
  },
  headerInfo: { flex: 1 },
  headerTitle: { fontFamily: 'Roboto-SemiBold', fontSize: 18 },
  headerSub: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: -2 },
  searchWrap: { marginHorizontal: 12, marginTop: 4, marginBottom: 8 },
  chipsWrap: {
    flexDirection: 'row', flexWrap: 'wrap',
    paddingHorizontal: 14, paddingBottom: 8, gap: 6,
  },
  chip: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 10, paddingVertical: 5,
    borderRadius: 16, gap: 4, maxWidth: 150,
  },
  chipText: { fontFamily: 'Roboto-Medium', fontSize: 12, flexShrink: 1 },
  listContent: { paddingBottom: 100 },
  chatRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 12, paddingVertical: 10, gap: 14,
  },
  avatarWrap: {
    width: 48, height: 48, borderRadius: 24,
    alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
  },
  avatarImage: { width: 48, height: 48, borderRadius: 24 },
  chatInfo: { flex: 1 },
  chatName: { fontFamily: 'Roboto-Medium', fontSize: 15, textTransform: 'capitalize' },
  chatSub: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 1 },
  checkbox: {
    width: 24, height: 24, borderRadius: 12, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  },
  emptyWrap: { alignItems: 'center', paddingTop: 60 },
  emptyText: { fontFamily: 'Roboto-Regular', fontSize: 14 },
  fab: {
    position: 'absolute', bottom: 24, right: 20,
    width: 56, height: 56, borderRadius: 28,
    alignItems: 'center', justifyContent: 'center',
    elevation: 6, shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.3, shadowRadius: 6,
  },
});