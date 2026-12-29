// Step 27: "Media, links and docs" row on contact info (UserB) and group info:
// the total from the server's counts and the newest files. Tapping opens the
// gallery. A received file not on this phone is shown blurred — nothing is
// downloaded because the row is visible.
import React, { memo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AppImage from './AppImage';
import useChatGallery from '../hooks/useChatGallery';
import useGalleryDownloads from '../hooks/useGalleryDownloads';
import { totalCount } from '../utils/mediaGallery';

const PREVIEW = 6;

function MediaLinksDocsRow({ chatId, myUserId, onPress, colors, accent, cardStyle, enabled = true }) {
  const g = useChatGallery({ chatId, tab: 'media', myUserId, limit: PREVIEW, enabled: enabled && Boolean(chatId) });
  const recent = g.items.slice(0, PREVIEW);
  const dl = useGalleryDownloads(recent);
  if (!chatId || !enabled) return null;
  const total = totalCount(g.counts);
  return (
    <View style={cardStyle}>
      <TouchableOpacity
        onPress={onPress}
        activeOpacity={0.6}
        accessibilityRole="button"
        accessibilityLabel="Media, links and docs"
        style={styles.head}
      >
        <View style={[styles.icon, { backgroundColor: accent + '18' }]}>
          <Ionicons name="images-outline" size={19} color={accent} />
        </View>
        <Text style={[styles.title, { color: colors.primaryTextColor }]}>Media, links and docs</Text>
        {total != null ? <Text style={[styles.count, { color: colors.placeHolderTextColor }]}>{total}</Text> : null}
        <Ionicons name="chevron-forward" size={16} color={colors.placeHolderTextColor} />
      </TouchableOpacity>
      {recent.length ? (
        <TouchableOpacity onPress={onPress} activeOpacity={0.8} style={styles.thumbs} accessibilityLabel="Open media gallery">
          {recent.map((it) => {
            const local = dl.isLocal(it);
            const locked = !it.isMine && !local;
            const uri = local && it.kind === 'image' ? dl.localPathOf(it) : it.thumbUrl;
            return (
              <View key={it.key} style={styles.thumb}>
                {uri ? (
                  <AppImage
                    source={{ uri }}
                    cacheKey={local ? undefined : (it.mediaId ? `gal:${it.mediaId}:t` : undefined)}
                    style={StyleSheet.absoluteFill}
                    contentFit="cover"
                    blurRadius={locked ? 12 : 0}
                  />
                ) : null}
                {it.kind === 'video' ? (
                  <View style={styles.videoMark}><Ionicons name="videocam" size={11} color="#fff" /></View>
                ) : null}
              </View>
            );
          })}
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  icon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, fontFamily: 'Roboto-Medium', fontSize: 15 },
  count: { fontFamily: 'Roboto-Regular', fontSize: 14 },
  thumbs: { flexDirection: 'row', gap: 6, paddingHorizontal: 14, paddingBottom: 12 },
  thumb: { flex: 1, aspectRatio: 1, maxWidth: 72, borderRadius: 8, overflow: 'hidden', backgroundColor: '#8696A0' },
  videoMark: { position: 'absolute', left: 3, bottom: 3, backgroundColor: 'rgba(0,0,0,0.45)', borderRadius: 6, padding: 2 },
});

export default memo(MediaLinksDocsRow);
