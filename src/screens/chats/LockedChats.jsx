/**
 * "Locked chats" folder (Step 30) — reached from the row at the top of the
 * chat list, like WhatsApp. Opened with the fingerprint, rows show their
 * normal preview; opened without it, a row is the name + "Locked chat" only.
 * Every chat still goes through ChatLockGate (password, or silently with a
 * password saved behind the fingerprint).
 */
import React, { useCallback, useEffect, useSyncExternalStore } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../contexts/ThemeContext';
import { useRealtimeChatLists } from '../../contexts/RealtimeChatContext';
import ChatCard from '../../components/ChatCard';
import { ChatListTick } from '../../components/MessageTicks';
import { isChatVaultOpen, subscribeChatVault } from '../../services/chatLockVault';

let vaultVersion = 0;
const subscribeVault = (cb) => subscribeChatVault(() => { vaultVersion += 1; cb(); });
const getVaultVersion = () => vaultVersion;

const getPreviewText = (text, maxLength = 20) => {
  if (!text) return '';
  return text.length <= maxLength ? text : `${text.substring(0, maxLength)}... `;
};
const getLastMessageText = (item) => item?.lastMessageDisplay?.fullText || item?.lastMessageDisplay?.text || 'No messages yet';
const getRelativeTime = (value) => {
  const ts = value ? new Date(value).getTime() : 0;
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (ts >= todayStart) {
    const h = d.getHours();
    return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
  }
  if (ts >= todayStart - 86400000) return 'Yesterday';
  if (ts >= todayStart - 6 * 86400000) return d.toLocaleDateString(undefined, { weekday: 'long' });
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getFullYear()).slice(-2)}`;
};

export default function LockedChats({ navigation }) {
  const { theme, isDarkMode } = useTheme();
  const { lockedChatList = [] } = useRealtimeChatLists();
  useSyncExternalStore(subscribeVault, getVaultVersion, getVaultVersion);
  const showPreview = isChatVaultOpen();

  // Nothing locked any more (removed here or on another device): leave.
  const emptyRef = React.useRef(false);
  emptyRef.current = !lockedChatList.length;
  useEffect(() => {
    if (!lockedChatList.length && navigation.isFocused() && navigation.canGoBack()) navigation.goBack();
  }, [lockedChatList.length, navigation]);
  // …or when coming back to it empty (lock removed from inside a chat).
  useEffect(() => navigation.addListener('focus', () => {
    if (emptyRef.current && navigation.canGoBack()) navigation.goBack();
  }), [navigation]);

  const renderMessageStatus = useCallback((item) => {
    const status = String(item?.lastMessageStatus || item?.lastMessage?.status || item?.status || '').toLowerCase();
    return status ? <ChatListTick status={status} theme={theme} /> : null;
  }, [theme]);

  const c = theme.colors;
  return (
    <View style={[styles.root, { backgroundColor: c.background }]}>
      <View style={styles.header}>
        <Pressable onPress={() => navigation.goBack()} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back" style={styles.backBtn}>
          <Ionicons name="arrow-back" size={22} color={c.primaryTextColor} />
        </Pressable>
        <Text style={[styles.title, { color: c.primaryTextColor }]}>Locked chats</Text>
      </View>

      <FlatList
        data={lockedChatList}
        keyExtractor={(item) => String(item?.chatId || item?._id)}
        renderItem={({ item }) => (
          <ChatCard
            item={item}
            theme={theme}
            lockedPreview={!showPreview}
            onPress={() => navigation.navigate('ChatScreen', { item })}
            onLongPress={() => {}}
            onAvatarPress={() => navigation.navigate('ChatScreen', { item })}
            getPreviewText={getPreviewText}
            getRelativeTime={getRelativeTime}
            getLastMessageText={getLastMessageText}
            renderMessageStatus={renderMessageStatus}
          />
        )}
        ItemSeparatorComponent={() => (
          <View style={styles.sepWrap}>
            <View style={[styles.sep, { backgroundColor: isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)' }]} />
          </View>
        )}
        ListFooterComponent={(
          <View style={styles.footer}>
            <Ionicons name="lock-closed" size={14} color={c.placeHolderTextColor} />
            <Text style={[styles.footerText, { color: c.placeHolderTextColor }]}>
              Locked chats are hidden from your chat list. Their notifications show no name or message.
            </Text>
          </View>
        )}
        contentContainerStyle={styles.listContent}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', height: 56, paddingHorizontal: 8 },
  backBtn: { padding: 8 },
  title: { fontSize: 20, fontWeight: '600', marginLeft: 8 },
  sepWrap: { marginLeft: 82, marginRight: 16 },
  sep: { height: StyleSheet.hairlineWidth },
  footer: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 24, paddingTop: 20 },
  footerText: { flex: 1, fontSize: 13, marginLeft: 8, lineHeight: 18 },
  listContent: { paddingBottom: 30 },
});
