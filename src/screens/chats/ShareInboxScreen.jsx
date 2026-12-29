import React, { useMemo, useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  FlatList,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
  TextInput,
  BackHandler,
  Platform,
  ToastAndroid,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSelector } from 'react-redux';

import { useTheme } from '../../contexts/ThemeContext';
import { useRealtimeChatLists } from '../../contexts/RealtimeChatContext';
import { businessPeerIdSet, isBusinessRow } from '../../utils/businessChat';
import { resolveDisplayName as resolveCanonicalName } from '../../services/contactNameStore';
import { sendMessageCopies, targetFromChat, readCurrentUser } from '../../services/messageCopies';
import {
  invalidateShareInboxBasics,
  loadShareInboxBasics,
  peekShareInboxBasics,
} from '../../share/shareInboxPrefetch';
// 1-1 avatar = same rule as the chat list: photo, else the first letter of the
// peer's OWN profile name (not my saved name, their @username or a "+").
import PersonAvatar from '../../components/GroupSenderAvatar';
import AppImage from '../../components/AppImage';
import { isChatLocked } from '../../services/chatLockStore';

const STATUS_KEY = '__my_status__';
// Longest the picker holds its list waiting for the "Frequently contacted"
// query. Past this it lays out without that section and ignores a late answer —
// a late section would push the whole list down under the user's finger.
const BASICS_MAX_WAIT_MS = 1500;

const AVATAR_COLORS = ['#6C5CE7', '#00B894', '#E17055', '#0984E3', '#E84393', '#00CEC9', '#FDCB6E', '#D63031'];
const avatarColor = (name = '') => {
  let h = 0;
  for (let i = 0; i < name.length; i += 1) h = name.charCodeAt(i) + ((h << 5) - h);
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
};

const showToast = (msg) => {
  if (Platform.OS === 'android') ToastAndroid.show(msg, ToastAndroid.SHORT);
  else Alert.alert('', msg);
};

// Group photo; a dead url falls back to the people glyph instead of a blank circle.
function GroupAvatar({ uri, name }) {
  const [failed, setFailed] = useState(false);
  if (uri && !failed) {
    return <AppImage source={{ uri }} style={styles.avatar} onError={() => setFailed(true)} />;
  }
  return (
    <View style={[styles.avatar, styles.avatarFallback, { backgroundColor: avatarColor(name) }]}>
      <Ionicons name="people" size={22} color="#fff" />
    </View>
  );
}

// An id may arrive as a raw string or as a populated object — flatten both.
const flatId = (v) => {
  if (v == null) return null;
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (typeof v === 'object') {
    const c = v._id?.$oid || v._id || v.id || v.userId || v.$oid;
    return c == null ? null : String(c);
  }
  return null;
};

/**
 * EVERY id that could identify this conversation, most-canonical first.
 * The Redux REST doc keeps the chat document `_id`, the realtime store keys the
 * same conversation on `chatId` — matching on ANY shared id keeps one row per
 * conversation whichever field a source filled in.
 */
const candidateIds = (c) => {
  if (!c) return [];
  const out = [];
  const push = (v) => { const s = flatId(v); if (s && !out.includes(s)) out.push(s); };
  if (c.chatType === 'group' || c.isGroup) {
    push(c.groupId); push(c.group?._id); push(c.chatId); push(c._id);
  } else {
    push(c.peerUser?._id); push(c.peerUser?.userId); push(c.peerUser?.id);
    push(c.peerUserId); push(c.participantId); push(c.chatId); push(c._id);
  }
  return out;
};

const isGroupChat = (c) => c?.chatType === 'group' || !!c?.isGroup;
const peerIdOf = (c) => flatId(c?.peerUser?._id) || flatId(c?.peerUser?.userId) || flatId(c?.peerUserId);

// Same display rule as every other surface (contact privacy included): my
// saved name → the peer's number → their own account name.
const privateChatLabel = (chat) => resolveCanonicalName({
  userId: peerIdOf(chat),
  phone: chat?.mobileNumber
    || chat?.peerUser?.mobileNumber
    || (chat?.peerUser?.mobile?.number
      ? `${chat.peerUser.mobile.code || ''}${chat.peerUser.mobile.number}`
      : null),
  pushName: chat?.peerUser?.fullName || chat?.chatName,
  username: chat?.peerUser?.userName || chat?.userName || null,
  hideContact: Boolean(chat?.peerUser?.hideContact ?? chat?.hideContact),
  fallback: 'Unknown',
});

const getName = (c) => (isGroupChat(c)
  ? (c.chatName || c.group?.name || c.groupName || 'Group')
  : privateChatLabel(c));
const getAvatar = (c) => (isGroupChat(c)
  ? (c.chatAvatar || c.group?.avatar || c.groupAvatar)
  : (c?.peerUser?.profileImage || c?.chatAvatar));

// Status accepts photos and videos only.
const isStatusMedia = (item) => item?.type === 'image' || item?.type === 'video';

/**
 * ShareInboxScreen — WhatsApp's "Send to…" picker, shown when content is shared
 * INTO the app from the OS share sheet. Several chats (and My status) can be
 * ticked at once.
 *
 *  • Files, one chat  → open that chat; ChatScreen sends through the normal
 *    upload pipeline (`pendingShare`).
 *  • Files, N chats   → the first chat uploads ONCE (same pipeline, progress
 *    bubble); the rest get the SAME uploaded file when that upload finishes
 *    (`pendingShare.fanout` → services/shareFanout).
 *  • Text, one chat   → open that chat with the text in the composer.
 *  • Text, N chats    → sent to every chat directly.
 *  • My status        → the status preview (caption / audience / send).
 *
 * Route param: { share: { files: [{ file, type }], text } }  (from ShareIntentGate)
 */
export default function ShareInboxScreen({ navigation, route }) {
  const { theme } = useTheme();
  const colors = theme.colors;
  const share = route?.params?.share || { files: [], text: undefined };
  const files = Array.isArray(share.files) ? share.files : [];

  const { chatList: realtimeChatList } = useRealtimeChatLists();
  const { chatsData = [] } = useSelector((state) => state.chat || {});
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState([]); // keys, in tap order
  // Usually prefetched by ShareIntentGate while its cover was up, so the first
  // render already has both and the sections never shift.
  const [basics] = useState(peekShareInboxBasics);
  const [me, setMe] = useState(() => basics?.me || { id: '', name: '' });
  const [frequentIds, setFrequentIds] = useState(() => basics?.frequentIds || []);
  const [listReady, setListReady] = useState(Boolean(basics));
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);

  // Status only for a share made purely of photos/videos.
  const canShareToStatus = files.length > 0 && files.every(isStatusMedia);

  useEffect(() => {
    if (basics) return undefined;
    let alive = true;
    let gaveUp = false;
    const cap = setTimeout(() => {
      if (!alive) return;
      gaveUp = true;
      setListReady(true);
    }, BASICS_MAX_WAIT_MS);
    loadShareInboxBasics().then((res) => {
      if (!alive) return;
      clearTimeout(cap);
      setMe(res.me);
      // Too late to add a section without moving rows the user may be aiming at.
      if (!gaveUp) setFrequentIds(res.frequentIds);
      setListReady(true);
    });
    return () => { alive = false; clearTimeout(cap); };
  }, [basics]);

  // Merge both in-memory sources (a share must never wait on the network);
  // realtime wins. One row per conversation (see candidateIds).
  const allChats = useMemo(() => {
    const slotOf = new Map();
    const bySlot = new Map();
    const add = (c) => {
      // Locked chats (Step 30) are never share targets.
      if (!c || c.isLocked === true || isChatLocked(c.chatId || c._id)) return;
      const ids = candidateIds(c);
      if (!ids.length) return;
      const known = ids.find((id) => slotOf.has(id));
      const slot = known ? slotOf.get(known) : ids[0];
      ids.forEach((id) => slotOf.set(id, slot));
      bySlot.set(slot, c);
    };
    for (const c of Array.isArray(chatsData) ? chatsData : []) add(c);
    for (const c of Array.isArray(realtimeChatList) ? realtimeChatList : []) add(c);
    return [...bySlot.entries()].map(([key, chat]) => ({ key, chat }));
  }, [chatsData, realtimeChatList]);

  // Business senders are read-only — nothing can be shared into them.
  const businessPeers = useMemo(
    () => businessPeerIdSet(realtimeChatList, chatsData),
    [realtimeChatList, chatsData],
  );

  const rows = useMemo(() => allChats
    .filter(({ chat }) => chat && !chat.isArchived && !chat.archived && !isBusinessRow(chat, businessPeers))
    .map(({ key, chat }) => {
      const isSelf = !isGroupChat(chat) && me.id && peerIdOf(chat) === me.id;
      const name = getName(chat);
      const target = targetFromChat(chat, me.id);
      return {
        key,
        chat,
        name: isSelf ? `${name} (You)` : name,
        sub: isGroupChat(chat) ? 'Group' : (isSelf ? 'Message yourself' : ''),
        threadId: target?.chatId || null,
        at: chat.lastMessageAt ? new Date(chat.lastMessageAt).getTime() : 0,
      };
    })
    .filter((r) => r.name)
    .sort((a, b) => b.at - a.at), [allChats, businessPeers, me.id]);

  const rowByKey = useMemo(() => new Map(rows.map((r) => [r.key, r])), [rows]);

  // List with WhatsApp's sections; a search shows one flat filtered list.
  const listData = useMemo(() => {
    if (!listReady) return [];
    const q = query.trim().toLowerCase();
    if (q) {
      const hits = rows.filter((r) => r.name.toLowerCase().includes(q));
      const out = [];
      if (canShareToStatus && 'my status'.includes(q)) out.push({ kind: 'status', key: STATUS_KEY });
      return out.concat(hits.map((r) => ({ kind: 'chat', ...r })));
    }
    const out = [];
    if (canShareToStatus) out.push({ kind: 'status', key: STATUS_KEY });
    const byThread = new Map(rows.filter((r) => r.threadId).map((r) => [r.threadId, r]));
    const frequent = frequentIds.map((id) => byThread.get(id)).filter(Boolean);
    const frequentKeys = new Set(frequent.map((r) => r.key));
    if (frequent.length) {
      out.push({ kind: 'header', key: 'h_frequent', title: 'Frequently contacted' });
      frequent.forEach((r) => out.push({ kind: 'chat', ...r }));
    }
    const recent = rows.filter((r) => !frequentKeys.has(r.key));
    if (recent.length) {
      out.push({ kind: 'header', key: 'h_recent', title: 'Recent chats' });
      recent.forEach((r) => out.push({ kind: 'chat', ...r }));
    }
    return out;
  }, [rows, frequentIds, query, canShareToStatus, listReady]);

  const toggle = useCallback((key) => {
    setSelected((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  }, []);

  const closeSearch = useCallback(() => {
    setSearching(false);
    setQuery('');
  }, []);

  // Hardware back closes the search first, like WhatsApp.
  useEffect(() => {
    if (!searching) return undefined;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { closeSearch(); return true; });
    return () => sub.remove();
  }, [searching, closeSearch]);

  const statusParams = useCallback(() => {
    const items = files.filter(isStatusMedia).map((f) => ({
      uri: f.file?.uri,
      type: f.type,
      width: f.file?.width,
      height: f.file?.height,
      duration: null,
      fileSize: f.file?.size || null,
      mimeType: f.file?.type || (f.type === 'video' ? 'video/mp4' : 'image/jpeg'),
    })).filter((i) => i.uri);
    return {
      items,
      statusType: items[0]?.type || 'image',
      caption: '',
      filtersApplied: [],
      visibility: 'contacts',
    };
  }, [files]);

  const onSend = useCallback(async () => {
    if (sendingRef.current || !selected.length) return;
    sendingRef.current = true;
    setSending(true);
    invalidateShareInboxBasics(); // this send changes the frequent ranking
    try {
      const user = me.id ? me : await readCurrentUser();
      const toStatus = selected.includes(STATUS_KEY);
      const chosen = selected
        .filter((k) => k !== STATUS_KEY)
        .map((k) => rowByKey.get(k)?.chat)
        .filter(Boolean);

      if (!files.length) {
        // Text / link share.
        if (!share.text || !chosen.length) return;
        if (chosen.length === 1) {
          // One chat: open it with the text in the composer (add a note first).
          navigation.replace('ChatScreen', { item: chosen[0], pendingShare: share });
          return;
        }
        const targets = chosen.map((c) => targetFromChat(c, user.id)).filter(Boolean);
        const { sentCount } = await sendMessageCopies({
          targets, messages: [{ type: 'text', text: share.text }], forwarded: false, user,
        });
        if (sentCount) showToast(`Sent to ${targets.length} chats`);
        navigation.popToTop();
        return;
      }

      if (chosen.length) {
        // The first chat runs the real upload (progress bubble, retry); the
        // others get the same uploaded file when it finishes.
        const [first, ...rest] = chosen;
        const fanout = rest.map((c) => targetFromChat(c, user.id)).filter(Boolean);
        console.log('[share] send', { selected: selected.length, first: targetFromChat(first, user.id)?.chatId, fanout: fanout.map((t) => t.chatId) });
        navigation.replace('ChatScreen', {
          item: first,
          pendingShare: { ...share, fanout },
        });
        if (fanout.length) showToast(`Sending to ${chosen.length} chats`);
        if (toStatus) navigation.navigate('StatusPreview', statusParams());
        return;
      }
      if (toStatus) navigation.replace('StatusPreview', statusParams());
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [selected, me, rowByKey, files.length, share, navigation, statusParams]);

  const selectedNames = useMemo(() => selected
    .map((k) => (k === STATUS_KEY ? 'My status' : rowByKey.get(k)?.name))
    .filter(Boolean)
    .join(', '), [selected, rowByKey]);

  const radio = (on) => (
    <View style={[
      styles.radio,
      on
        ? { backgroundColor: colors.themeColor, borderColor: colors.themeColor }
        : { borderColor: colors.placeHolderTextColor },
    ]}
    >
      {on ? <Ionicons name="checkmark" size={16} color="#fff" /> : null}
    </View>
  );

  const renderItem = ({ item }) => {
    if (item.kind === 'header') {
      return (
        <Text style={[styles.section, { color: colors.placeHolderTextColor }]}>{item.title}</Text>
      );
    }
    if (item.kind === 'status') {
      return (
        <TouchableOpacity activeOpacity={0.7} style={styles.row} onPress={() => toggle(STATUS_KEY)}>
          <View style={[styles.avatar, styles.avatarFallback, { backgroundColor: colors.themeColor }]}>
            <Ionicons name="aperture-outline" size={26} color="#fff" />
          </View>
          <View style={styles.rowText}>
            <Text style={[styles.name, { color: colors.primaryTextColor }]} numberOfLines={1}>My status</Text>
            <Text style={[styles.sub, { color: colors.placeHolderTextColor }]} numberOfLines={1}>My contacts</Text>
          </View>
          {radio(selected.includes(STATUS_KEY))}
        </TouchableOpacity>
      );
    }
    const avatar = getAvatar(item.chat);
    return (
      <TouchableOpacity activeOpacity={0.7} style={styles.row} onPress={() => toggle(item.key)}>
        {isGroupChat(item.chat) ? (
          <GroupAvatar key={avatar || 'none'} uri={avatar} name={item.name} />
        ) : (
          <PersonAvatar
            userId={peerIdOf(item.chat)}
            uri={avatar || null}
            label={item.name === 'Unknown' ? null : item.name}
            size={48}
            style={styles.personAvatar}
          />
        )}
        <View style={styles.rowText}>
          <Text style={[styles.name, { color: colors.primaryTextColor }]} numberOfLines={1}>{item.name}</Text>
          {item.sub ? (
            <Text style={[styles.sub, { color: colors.placeHolderTextColor }]} numberOfLines={1}>{item.sub}</Text>
          ) : null}
        </View>
        {radio(selected.includes(item.key))}
      </TouchableOpacity>
    );
  };

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { borderBottomColor: colors.borderColor }]}>
        <TouchableOpacity
          onPress={searching ? closeSearch : () => navigation.goBack()}
          style={styles.headerBtn}
          hitSlop={8}
        >
          <Ionicons name="arrow-back" size={24} color={colors.primaryTextColor} />
        </TouchableOpacity>
        {searching ? (
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search…"
            placeholderTextColor={colors.placeHolderTextColor}
            style={[styles.searchInput, { color: colors.primaryTextColor }]}
            autoFocus
            returnKeyType="search"
          />
        ) : (
          <>
            <Text style={[styles.headerTitle, { color: colors.primaryTextColor }]}>Send to…</Text>
            <TouchableOpacity onPress={() => setSearching(true)} style={styles.headerBtn} hitSlop={8}>
              <Ionicons name="search" size={22} color={colors.primaryTextColor} />
            </TouchableOpacity>
          </>
        )}
      </View>

      <FlatList
        data={listData}
        keyExtractor={(item) => item.key}
        renderItem={renderItem}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={selected.length ? styles.listWithBar : null}
        initialNumToRender={20}
        ListEmptyComponent={(
          <Text style={[styles.empty, { color: colors.placeHolderTextColor }]}>
            {query ? 'No chats found' : 'No chats to share with'}
          </Text>
        )}
      />

      {selected.length > 0 && (
        <View style={[styles.bar, { backgroundColor: colors.surface, borderTopColor: colors.borderColor }]}>
          <Text style={[styles.barText, { color: colors.primaryTextColor }]} numberOfLines={1}>
            {selectedNames}
          </Text>
          <TouchableOpacity
            onPress={onSend}
            disabled={sending}
            activeOpacity={0.8}
            style={[styles.fab, { backgroundColor: colors.themeColor }]}
          >
            <Ionicons name="send" size={22} color="#fff" />
          </TouchableOpacity>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row', alignItems: 'center', minHeight: 60,
    paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerBtn: { padding: 10 },
  headerTitle: { flex: 1, fontSize: 21, fontWeight: '500', marginLeft: 8 },
  searchInput: { flex: 1, fontSize: 18, marginLeft: 8, paddingVertical: 8 },
  section: { fontSize: 14, fontWeight: '600', paddingHorizontal: 18, paddingTop: 18, paddingBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10 },
  avatar: { width: 48, height: 48, borderRadius: 24, marginRight: 16 },
  personAvatar: { marginRight: 16 },
  avatarFallback: { alignItems: 'center', justifyContent: 'center' },
  rowText: { flex: 1, marginRight: 12 },
  name: { fontSize: 16.5, fontWeight: '500' },
  sub: { fontSize: 14, marginTop: 2 },
  radio: {
    width: 24, height: 24, borderRadius: 12, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  },
  listWithBar: { paddingBottom: 96 },
  empty: { textAlign: 'center', marginTop: 40, fontSize: 14 },
  bar: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    flexDirection: 'row', alignItems: 'center',
    paddingLeft: 18, paddingRight: 12, paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  barText: { flex: 1, fontSize: 15, marginRight: 12 },
  fab: {
    width: 54, height: 54, borderRadius: 27,
    alignItems: 'center', justifyContent: 'center',
    elevation: 4, shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.25, shadowRadius: 4,
  },
});
