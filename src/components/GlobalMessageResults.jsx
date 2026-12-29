// Chat-list search: the "Messages" section (Step 26). Rows from
// hooks/useGlobalMessageSearch; `describe(row)` (from the chat list) gives the
// chat title / avatar / sender prefix so they match the chat rows exactly.
// Rendered inside the chat list's footer (few rows, paged) — not virtualized.
import React, { memo, useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import moment from 'moment';
import AppImage from './AppImage';
import { highlightParts, snippetAroundMatch } from '../utils/chatSearch';

const KIND_ICON = {
  image: 'image-outline', video: 'videocam-outline', document: 'document-text-outline', link: 'link-outline',
  audio: 'musical-notes-outline', location: 'location-outline', contact: 'person-outline',
};

const dayLabel = (ms) => {
  const m = moment(ms);
  if (m.isSame(moment(), 'day')) return m.format('h:mm a');
  if (m.isSame(moment().subtract(1, 'day'), 'day')) return 'Yesterday';
  if (m.isSame(moment(), 'year')) return m.format('D MMM');
  return m.format('D/M/YY');
};

const Avatar = memo(function Avatar({ uri, letter, color, isGroup, personIcon }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [uri]);
  if (uri && !failed) {
    return <AppImage source={{ uri }} style={styles.avatar} resizeMode="cover" onError={() => setFailed(true)} />;
  }
  return (
    <View style={[styles.avatar, styles.avatarFallback, { backgroundColor: color || '#9aa5ad' }]}>
      {isGroup ? <Ionicons name="people" size={20} color="#fff" />
        : personIcon || !letter ? <Ionicons name="person" size={20} color="#fff" />
          : <Text style={styles.avatarLetter}>{letter}</Text>}
    </View>
  );
});

function GlobalMessageResults({
  search, query, describe, onPick, colors, accent, busyId, showHeader = true,
}) {
  const q = String(query || '').trim();
  if (!search?.active) return null;

  const header = showHeader ? (
    <Text style={[styles.header, { color: colors.placeHolderTextColor }]}>Messages</Text>
  ) : null;
  const offline = search.offline ? (
    <View style={[styles.banner, { backgroundColor: colors.menuBackground }]}>
      <Ionicons name="cloud-offline-outline" size={15} color={colors.placeHolderTextColor} />
      <Text style={[styles.bannerText, { color: colors.placeHolderTextColor }]}>Offline — searching messages on this phone only</Text>
    </View>
  ) : null;

  if (search.loading && search.rows.length === 0) {
    return (
      <View>
        {header}
        <Text style={[styles.state, { color: colors.placeHolderTextColor }]}>Searching messages…</Text>
      </View>
    );
  }
  if (search.searched && search.rows.length === 0) {
    return (
      <View>
        {header}
        {offline}
        <Text style={[styles.state, { color: colors.placeHolderTextColor }]}>No messages found</Text>
      </View>
    );
  }

  return (
    <View style={styles.wrap}>
      {header}
      {offline}
      {search.rows.map((row) => {
        const d = describe(row) || {};
        const text = snippetAroundMatch(row.snippet, q, 80);
        const parts = (row.kind === 'text' || row.kind === 'link' || row.kind === 'document')
          ? highlightParts(text, q) : [{ text, match: false }];
        const icon = KIND_ICON[row.kind];
        return (
          <TouchableOpacity
            key={row.id}
            onPress={() => onPick(row)}
            disabled={busyId === row.id}
            activeOpacity={0.6}
            style={styles.row}
            accessibilityRole="button"
            accessibilityLabel={`Message result in ${d.title || 'chat'}: ${row.snippet}`}
          >
            <Avatar uri={d.avatarUri} letter={d.letter} color={d.color} isGroup={row.isGroup} personIcon={d.personIcon} />
            <View style={styles.body}>
              <View style={styles.top}>
                <Text style={[styles.title, { color: colors.primaryTextColor }]} numberOfLines={1}>{d.title || 'Chat'}</Text>
                {busyId === row.id
                  ? <ActivityIndicator size="small" color={accent} />
                  : <Text style={[styles.date, { color: colors.placeHolderTextColor }]}>{d.time || dayLabel(row.createdAt)}</Text>}
              </View>
              <View style={styles.bottom}>
                {icon ? <Ionicons name={icon} size={15} color={colors.placeHolderTextColor} style={styles.kind} /> : null}
                <Text style={[styles.snippet, { color: colors.placeHolderTextColor }]} numberOfLines={2}>
                  {d.prefix ? <Text style={styles.prefix}>{`${d.prefix}: `}</Text> : null}
                  {parts.map((p, i) => (p.match
                    ? <Text key={i} style={[styles.hit, { color: accent }]}>{p.text}</Text>
                    : p.text))}
                </Text>
              </View>
            </View>
          </TouchableOpacity>
        );
      })}
      {search.hasMore ? (
        <TouchableOpacity
          onPress={search.loadMore}
          disabled={search.loadingMore}
          style={styles.more}
          accessibilityRole="button"
          accessibilityLabel="Show more message results"
        >
          {search.loadingMore
            ? <ActivityIndicator color={accent} />
            : <Text style={[styles.moreText, { color: accent }]}>Show more results</Text>}
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export default memo(GlobalMessageResults);

const styles = StyleSheet.create({
  wrap: { paddingBottom: 8 },
  header: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 4, fontSize: 13, fontFamily: 'Roboto-Medium' },
  state: { textAlign: 'center', fontSize: 14, paddingVertical: 22 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginVertical: 6, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  bannerText: { fontSize: 12, flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 9 },
  avatar: { width: 46, height: 46, borderRadius: 23 },
  avatarFallback: { alignItems: 'center', justifyContent: 'center' },
  avatarLetter: { color: '#fff', fontSize: 18, fontFamily: 'Roboto-Medium' },
  body: { flex: 1, marginLeft: 12 },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  title: { flex: 1, fontSize: 15.5, fontFamily: 'Roboto-Medium', marginRight: 8 },
  date: { fontSize: 12 },
  bottom: { flexDirection: 'row', alignItems: 'flex-start', marginTop: 2 },
  kind: { marginRight: 4, marginTop: 1 },
  snippet: { flex: 1, fontSize: 14, lineHeight: 19 },
  prefix: { fontFamily: 'Roboto-Medium' },
  hit: { fontFamily: 'Roboto-SemiBold' },
  more: { height: 52, alignItems: 'center', justifyContent: 'center' },
  moreText: { fontSize: 14, fontFamily: 'Roboto-Medium' },
});
