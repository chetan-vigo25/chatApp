// Step 27: "Media, links and docs" of ONE chat (contact info / group info).
// Tabs Media / Docs / Links with the server's counts, grouped by month, next
// page on scroll. Every item: open, forward, "Show in chat".
//
// Route params: { chatId (server key: u_a_b for 1:1, the group id for a
// group), title, chatItem (the chat row, for "Show in chat"), initialTab }.
//
// A received file stays blurred with a download button until it is on this
// phone; opening the gallery never downloads anything (useGalleryDownloads).
import React, { memo, useCallback, useMemo, useRef, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, ActivityIndicator, Modal, Alert,
  Linking, Dimensions, Platform, StatusBar,
} from 'react-native';
import { FontAwesome6, Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../contexts/ThemeContext';
import AppImage from '../../components/AppImage';
import { Video, ResizeMode } from '../../components/ExpoAvVideoCompat';
import useChatGallery from '../../hooks/useChatGallery';
import useGalleryDownloads from '../../hooks/useGalleryDownloads';
import { getCurrentUserId } from '../../services/currentUser';
import { resolveDisplayName } from '../../services/contactNameStore';
import { openLocalDocument } from '../../utils/openLocalFile';
import { navigateToChat } from '../../utils/navigateToChat';
import {
  GALLERY_TABS, groupByMonth, toGridRows, formatBytes, formatDuration, fileExtension,
  linkHost, isOpenableLink,
} from '../../utils/mediaGallery';

const COLS = 3;
const GAP = 2;

const sid = (v) => {
  if (v == null || v === '') return '';
  if (typeof v === 'object') return String(v._id || v.id || v.userId || '');
  return String(v);
};

const shortDate = (ms) => {
  const d = new Date(Number(ms) || 0);
  if (!Number(ms)) return '';
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getFullYear()).slice(-2)}`;
};

const viewerDate = (ms) => {
  const d = new Date(Number(ms) || 0);
  if (!Number(ms)) return '';
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${shortDate(ms)} • ${h}:${m} ${ap}`;
};

// The original sender's name, like a group bubble: hidden contact → @handle.
const senderName = (item, fallback) => {
  if (item.isMine) return 'You';
  const s = item.message?.senderId;
  if (s && typeof s === 'object') {
    return resolveDisplayName({
      userId: sid(s),
      pushName: s.fullName || s.name || null,
      username: s.userName || s.username || null,
      hideContact: Boolean(s.hideContact),
      fallback: s.userName ? `@${s.userName}` : (fallback || 'Unknown'),
    });
  }
  return fallback || '';
};

// ── tiles / rows ─────────────────────────────────────────────────────────────

const MediaTile = memo(function MediaTile({ item, size, local, localPath, progress, onPress, onLongPress, accent }) {
  const locked = !item.isMine && !local;
  const uri = local && item.kind === 'image' ? localPath : item.thumbUrl;
  const running = progress != null;
  return (
    <TouchableOpacity
      activeOpacity={0.8}
      onPress={() => onPress(item)}
      onLongPress={() => onLongPress(item)}
      delayLongPress={300}
      accessibilityRole="button"
      accessibilityLabel={`${item.kind === 'video' ? 'Video' : 'Photo'} ${locked ? 'not downloaded' : ''}`.trim()}
      style={[styles.tile, { width: size, height: size }]}
    >
      {uri ? (
        <AppImage
          source={{ uri }}
          cacheKey={local ? undefined : (item.mediaId ? `gal:${item.mediaId}:t` : undefined)}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          blurRadius={locked ? 14 : 0}
          recyclingKey={item.key}
        />
      ) : (
        <View style={[StyleSheet.absoluteFill, styles.tileEmpty]}>
          <Ionicons name={item.kind === 'video' ? 'videocam' : 'image'} size={26} color="#fff" />
        </View>
      )}
      {item.kind === 'video' && !locked ? (
        <View style={styles.videoBadge}>
          <Ionicons name="videocam" size={12} color="#fff" />
          <Text style={styles.videoBadgeText}>{formatDuration(item.meta?.duration)}</Text>
        </View>
      ) : null}
      {locked ? (
        <View style={styles.lockOverlay}>
          {running ? (
            <View style={styles.dlCircle}>
              <ActivityIndicator size="small" color="#fff" />
              {progress > 0 ? <Text style={styles.dlPct}>{Math.round(progress * 100)}%</Text> : null}
            </View>
          ) : (
            <View style={styles.dlCircle}>
              <Ionicons name="arrow-down" size={18} color="#fff" />
              <Text style={styles.dlSize}>{formatBytes(item.meta?.fileSize)}</Text>
            </View>
          )}
        </View>
      ) : null}
      {item.inAlbum ? <View style={[styles.albumDot, { backgroundColor: accent }]} /> : null}
    </TouchableOpacity>
  );
});

const DocRow = memo(function DocRow({ item, local, progress, onPress, onLongPress, colors, accent, divider }) {
  const name = item.meta?.fileName || 'Document';
  const ext = fileExtension(name, item.meta?.mimeType);
  const running = progress != null;
  const needsDownload = !local;
  return (
    <TouchableOpacity
      activeOpacity={0.6}
      onPress={() => onPress(item)}
      onLongPress={() => onLongPress(item)}
      delayLongPress={300}
      accessibilityRole="button"
      accessibilityLabel={`Document ${name}`}
      style={[styles.docRow, divider]}
    >
      <View style={[styles.docIcon, { backgroundColor: accent + '18' }]}>
        <Ionicons name="document-text" size={22} color={accent} />
        <Text style={[styles.docExt, { color: accent }]} numberOfLines={1}>{ext}</Text>
      </View>
      <View style={styles.flex}>
        <Text style={[styles.docName, { color: colors.primaryTextColor }]} numberOfLines={2}>{name}</Text>
        <Text style={[styles.docMeta, { color: colors.placeHolderTextColor }]} numberOfLines={1}>
          {[formatBytes(item.meta?.fileSize), ext, shortDate(item.createdAt)].filter(Boolean).join(' · ')}
        </Text>
      </View>
      {running ? (
        <ActivityIndicator size="small" color={accent} />
      ) : needsDownload ? (
        <Ionicons name="arrow-down-circle-outline" size={26} color={colors.placeHolderTextColor} />
      ) : null}
    </TouchableOpacity>
  );
});

const LinkRow = memo(function LinkRow({ item, onPress, onLongPress, colors, accent, divider }) {
  const host = linkHost(item.url);
  const rest = item.text.replace(item.url, '').trim();
  return (
    <TouchableOpacity
      activeOpacity={0.6}
      onPress={() => onPress(item)}
      onLongPress={() => onLongPress(item)}
      delayLongPress={300}
      accessibilityRole="button"
      accessibilityLabel={`Link ${host}`}
      style={[styles.docRow, divider]}
    >
      <View style={[styles.docIcon, { backgroundColor: accent + '18' }]}>
        <Ionicons name="link" size={22} color={accent} />
      </View>
      <View style={styles.flex}>
        <Text style={[styles.docName, { color: colors.primaryTextColor }]} numberOfLines={1}>{host || item.url}</Text>
        <Text style={[styles.linkUrl, { color: accent }]} numberOfLines={2}>{item.url}</Text>
        {rest ? <Text style={[styles.docMeta, { color: colors.placeHolderTextColor }]} numberOfLines={2}>{rest}</Text> : null}
        <Text style={[styles.docMeta, { color: colors.placeHolderTextColor }]}>{shortDate(item.createdAt)}</Text>
      </View>
    </TouchableOpacity>
  );
});

// ── viewer ───────────────────────────────────────────────────────────────────

function GalleryViewer({ items, index, onClose, onIndex, sourceOf, titleOf, onForward, onShowInChat }) {
  const { width, height } = Dimensions.get('window');
  const listRef = useRef(null);
  const [cur, setCur] = useState(index);
  const item = items[cur] || items[0];
  const onMomentumEnd = (e) => {
    const i = Math.round(e.nativeEvent.contentOffset.x / width);
    if (i !== cur) { setCur(i); onIndex?.(i); }
  };
  if (!item) return null;
  return (
    <View style={styles.viewer}>
      <FlatList
        ref={listRef}
        data={items}
        horizontal
        pagingEnabled
        initialScrollIndex={index}
        getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
        keyExtractor={(x) => x.key}
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onMomentumEnd}
        windowSize={3}
        initialNumToRender={1}
        renderItem={({ item: it, index: i }) => {
          const src = sourceOf(it);
          return (
            <View style={{ width, height, justifyContent: 'center' }}>
              {it.kind === 'video' && i === cur && src ? (
                <Video
                  source={{ uri: src }}
                  style={{ width, height: height * 0.8 }}
                  resizeMode={ResizeMode.CONTAIN}
                  useNativeControls
                  shouldPlay
                />
              ) : src || it.thumbUrl ? (
                <AppImage
                  source={{ uri: it.kind === 'video' ? (it.thumbUrl || src) : src }}
                  cacheKey={/^https?:/i.test(String(src || '')) && it.mediaId ? `gal:${it.mediaId}:f` : undefined}
                  style={{ width, height: height * 0.8 }}
                  contentFit="contain"
                />
              ) : null}
            </View>
          );
        }}
      />
      <View style={styles.viewerTop}>
        <TouchableOpacity onPress={onClose} style={styles.viewerBtn} accessibilityLabel="Close viewer">
          <Ionicons name="arrow-back" size={24} color="#fff" />
        </TouchableOpacity>
        <View style={styles.flex}>
          <Text style={styles.viewerTitle} numberOfLines={1}>{titleOf(item)}</Text>
          <Text style={styles.viewerSub} numberOfLines={1}>{viewerDate(item.createdAt)}</Text>
        </View>
        <TouchableOpacity onPress={() => onShowInChat(item)} style={styles.viewerBtn} accessibilityLabel="Show in chat">
          <Ionicons name="chatbox-ellipses-outline" size={22} color="#fff" />
        </TouchableOpacity>
        <TouchableOpacity onPress={() => onForward(item)} style={styles.viewerBtn} accessibilityLabel="Forward">
          <Ionicons name="arrow-redo-outline" size={23} color="#fff" />
        </TouchableOpacity>
      </View>
    </View>
  );
}

// ── screen ───────────────────────────────────────────────────────────────────

export default function ChatMediaGallery({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  const colors = theme.colors;
  const accent = colors.themeColor;
  const { chatId, title = '', chatItem = null, initialTab = 'media' } = route.params || {};
  const myUserId = getCurrentUserId();
  const isGroup = Boolean(chatId && !String(chatId).startsWith('u_'));
  const [tab, setTab] = useState(GALLERY_TABS.some((t) => t.key === initialTab) ? initialTab : 'media');
  const gallery = useChatGallery({ chatId, tab, myUserId });
  const downloads = useGalleryDownloads(gallery.items);
  const [viewer, setViewer] = useState(null); // { items, index }

  const { width } = Dimensions.get('window');
  const tileSize = Math.floor((width - GAP * (COLS - 1)) / COLS);
  const borderClr = isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(15,30,50,0.08)';
  const divider = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: borderClr };

  const rows = useMemo(
    () => toGridRows(groupByMonth(gallery.items), tab === 'media' ? COLS : 1),
    [gallery.items, tab],
  );

  // Counts survive a tab switch (the hook resets per tab; keep the last known).
  const countsRef = useRef(null);
  if (gallery.counts) countsRef.current = gallery.counts;
  const counts = countsRef.current;
  const countFor = (key) => {
    if (!counts) return null;
    if (key === 'media') return counts.media;
    if (key === 'docs') return counts.docs;
    return counts.links;
  };

  const titleOf = useCallback((item) => senderName(item, isGroup ? '' : title), [isGroup, title]);

  const sourceOf = useCallback((item) => {
    const local = downloads.localPathOf(item);
    if (local) return local;
    return item.isMine ? item.url : null;
  }, [downloads]);

  const showInChat = useCallback((item) => {
    setViewer(null);
    const params = {
      focusMessageId: item.messageId,
      ...(item.seq ? { focusSeq: item.seq } : {}),
    };
    const key = String(chatId);
    const item0 = chatItem || (isGroup
      ? { chatId: key, _id: key, groupId: key, chatType: 'group', isGroup: true }
      : { chatId: key, _id: key, chatType: 'private' });
    // Back to the open chat when it is under us in the stack, else open it.
    navigateToChat(navigation, { chatKeys: [key, sid(chatItem?.chatId), sid(chatItem?._id)], item: item0, params });
  }, [navigation, chatId, chatItem, isGroup]);

  const forward = useCallback((item) => {
    setViewer(null);
    const m = item.message || {};
    const original = sid(m.forwardedFrom) || sid(m.senderId) || null;
    let msg;
    if (item.kind === 'link') {
      msg = { id: item.messageId, serverMessageId: item.messageId, type: 'text', text: item.text, senderId: original };
    } else {
      msg = {
        id: item.messageId,
        serverMessageId: item.messageId,
        type: item.kind === 'document' ? 'file' : item.kind,
        // An album file goes alone, without the album's caption.
        text: item.inAlbum ? '' : item.text,
        mediaId: item.mediaId,
        mediaUrl: item.url || '',
        mediaThumbnailUrl: item.thumbUrl || '',
        mediaMeta: item.meta || {},
        senderId: original,
      };
    }
    navigation.navigate('ForwardMessage', { messageIds: [item.messageId], messages: [msg] });
  }, [navigation]);

  const openMenu = useCallback((item) => {
    const buttons = [
      { text: 'Forward', onPress: () => forward(item) },
      { text: 'Show in chat', onPress: () => showInChat(item) },
      { text: 'Cancel', style: 'cancel' },
    ];
    Alert.alert(item.kind === 'link' ? linkHost(item.url) : (item.meta?.fileName || 'Media'), undefined, buttons, { cancelable: true });
  }, [forward, showInChat]);

  const openMedia = useCallback(async (item) => {
    if (!item.isMine && !downloads.isLocal(item)) {
      if (downloads.progress[item.mediaId] != null) return; // already running
      downloads.download(item);
      return;
    }
    // Pager over the files that can be shown now (own or on the phone).
    const openable = gallery.items.filter((x) => (x.kind === 'image' || x.kind === 'video')
      && (x.isMine ? (downloads.isLocal(x) || x.url) : downloads.isLocal(x)));
    const index = Math.max(0, openable.findIndex((x) => x.key === item.key));
    if (!openable.length) return;
    setViewer({ items: openable, index });
  }, [downloads, gallery.items]);

  const openDoc = useCallback(async (item) => {
    const path = downloads.localPathOf(item);
    if (!path) {
      // Download only (like the chat): it opens on the next tap.
      if (downloads.progress[item.mediaId] == null) downloads.download(item);
      return;
    }
    openLocalDocument(path, { mimeType: item.meta?.mimeType, fileName: item.meta?.fileName });
  }, [downloads]);

  const openLink = useCallback((item) => {
    if (!isOpenableLink(item.url)) return;
    Linking.openURL(item.url).catch(() => {});
  }, []);

  const renderRow = useCallback(({ item: row }) => {
    if (row.type === 'header') {
      return <Text style={[styles.monthHeader, { color: colors.placeHolderTextColor }]}>{row.label}</Text>;
    }
    if (tab === 'media') {
      return (
        <View style={styles.gridRow}>
          {row.items.map((it) => (
            <MediaTile
              key={it.key}
              item={it}
              size={tileSize}
              local={downloads.isLocal(it)}
              localPath={downloads.localPathOf(it)}
              progress={downloads.progress[it.mediaId]}
              onPress={openMedia}
              onLongPress={openMenu}
              accent={accent}
            />
          ))}
        </View>
      );
    }
    const it = row.items[0];
    if (tab === 'docs') {
      return (
        <DocRow
          item={it}
          local={downloads.isLocal(it)}
          progress={downloads.progress[it.mediaId]}
          onPress={openDoc}
          onLongPress={openMenu}
          colors={colors}
          accent={accent}
          divider={divider}
        />
      );
    }
    return <LinkRow item={it} onPress={openLink} onLongPress={openMenu} colors={colors} accent={accent} divider={divider} />;
  }, [tab, tileSize, downloads, openMedia, openMenu, openDoc, openLink, colors, accent, divider]);

  const emptyText = tab === 'media' ? 'No media' : tab === 'docs' ? 'No documents' : 'No links';

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          activeOpacity={0.6}
          style={[styles.headerBackBtn, { backgroundColor: colors.background }]}
          accessibilityLabel="Back"
        >
          <FontAwesome6 name="arrow-left" size={18} color={colors.primaryTextColor} />
        </TouchableOpacity>
        <View style={styles.flex}>
          <Text style={[styles.headerTitle, { color: colors.primaryTextColor }]} numberOfLines={1}>
            {title || 'Media, links and docs'}
          </Text>
        </View>
      </View>

      <View style={[styles.tabs, { borderBottomColor: borderClr }]}>
        {GALLERY_TABS.map((t) => {
          const on = t.key === tab;
          const n = countFor(t.key);
          return (
            <TouchableOpacity
              key={t.key}
              onPress={() => setTab(t.key)}
              activeOpacity={0.7}
              accessibilityRole="tab"
              accessibilityState={{ selected: on }}
              accessibilityLabel={`${t.label} tab`}
              style={[styles.tab, on && { borderBottomColor: accent }]}
            >
              <Text style={[styles.tabText, { color: on ? accent : colors.placeHolderTextColor }]}>
                {n != null ? `${t.label} ${n}` : t.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {gallery.loading && !gallery.items.length ? (
        <View style={styles.center}><ActivityIndicator color={accent} /></View>
      ) : gallery.failed && !gallery.items.length ? (
        <TouchableOpacity style={styles.center} onPress={() => gallery.reload()} accessibilityRole="button" accessibilityLabel="Retry">
          <Ionicons name="cloud-offline-outline" size={34} color={colors.placeHolderTextColor} />
          <Text style={[styles.emptyText, { color: colors.placeHolderTextColor }]}>Couldn&apos;t load. Tap to try again.</Text>
        </TouchableOpacity>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(r) => r.key}
          renderItem={renderRow}
          onEndReached={gallery.loadMore}
          onEndReachedThreshold={0.6}
          extraData={downloads}
          contentContainerStyle={rows.length ? styles.listContent : styles.listEmpty}
          ListEmptyComponent={gallery.loaded ? (
            <View style={styles.center}>
              <Ionicons name={tab === 'media' ? 'images-outline' : tab === 'docs' ? 'document-outline' : 'link-outline'} size={36} color={colors.placeHolderTextColor} />
              <Text style={[styles.emptyText, { color: colors.placeHolderTextColor }]}>{emptyText}</Text>
            </View>
          ) : null}
          ListFooterComponent={gallery.loadingMore ? <ActivityIndicator style={styles.footer} color={accent} /> : null}
        />
      )}

      <Modal visible={Boolean(viewer)} transparent animationType="fade" onRequestClose={() => setViewer(null)} statusBarTranslucent>
        {viewer ? (
          <GalleryViewer
            items={viewer.items}
            index={viewer.index}
            onClose={() => setViewer(null)}
            sourceOf={sourceOf}
            titleOf={titleOf}
            onForward={forward}
            onShowInChat={showInChat}
          />
        ) : null}
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  flex: { flex: 1, minWidth: 0 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, gap: 12 },
  headerBackBtn: { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontFamily: 'Roboto-Bold', fontSize: 20, letterSpacing: -0.3 },
  tabs: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 12, borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabText: { fontFamily: 'Roboto-SemiBold', fontSize: 14 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: 60, gap: 10 },
  emptyText: { fontFamily: 'Roboto-Regular', fontSize: 14 },
  listContent: { paddingBottom: 40 },
  listEmpty: { flexGrow: 1 },
  footer: { marginVertical: 16 },
  monthHeader: { fontFamily: 'Roboto-SemiBold', fontSize: 13, paddingHorizontal: 14, paddingTop: 14, paddingBottom: 8 },
  gridRow: { flexDirection: 'row', gap: GAP, marginBottom: GAP },
  tile: { overflow: 'hidden', backgroundColor: '#8696A0' },
  tileEmpty: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#8696A0' },
  videoBadge: {
    position: 'absolute', left: 4, bottom: 4, flexDirection: 'row', alignItems: 'center', gap: 3,
    backgroundColor: 'rgba(0,0,0,0.45)', borderRadius: 8, paddingHorizontal: 5, paddingVertical: 2,
  },
  videoBadgeText: { color: '#fff', fontSize: 11, fontFamily: 'Roboto-Medium' },
  lockOverlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  dlCircle: {
    minWidth: 56, paddingHorizontal: 8, paddingVertical: 6, borderRadius: 22, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  dlSize: { color: '#fff', fontSize: 10, fontFamily: 'Roboto-Medium', marginTop: 1 },
  dlPct: { color: '#fff', fontSize: 10, fontFamily: 'Roboto-Medium', marginTop: 2 },
  albumDot: { position: 'absolute', right: 5, top: 5, width: 7, height: 7, borderRadius: 4 },
  docRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  docIcon: { width: 46, height: 46, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  docExt: { fontSize: 8, fontFamily: 'Roboto-Bold', marginTop: -2 },
  docName: { fontFamily: 'Roboto-Medium', fontSize: 15 },
  docMeta: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 2 },
  linkUrl: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 2 },
  viewer: { flex: 1, backgroundColor: '#000' },
  viewerTop: {
    position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center',
    paddingTop: Platform.OS === 'ios' ? 54 : (StatusBar.currentHeight || 24) + 10,
    paddingHorizontal: 8, paddingBottom: 10, backgroundColor: 'rgba(0,0,0,0.5)', gap: 4,
  },
  viewerBtn: { padding: 8 },
  viewerTitle: { color: '#fff', fontSize: 15, fontFamily: 'Roboto-SemiBold' },
  viewerSub: { color: 'rgba(255,255,255,0.7)', fontSize: 11, fontFamily: 'Roboto-Regular' },
});
