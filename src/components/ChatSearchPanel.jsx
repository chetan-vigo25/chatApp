// In-chat search UI (Step 25):
//   <SearchFilterChips> — type chips + a Date chip under the search bar.
//   <SearchResultsList> — server results (sender, date, type icon, highlighted
//   snippet), "Show more results", empty / offline states.
// State lives in hooks/useChatSearch; ChatScreen does the jump.
import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator, FlatList, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import moment from 'moment';
import { useTheme, onColorFor } from '../contexts/ThemeContext';
import DatePickerSheet from './DatePickerSheet';
import {
  DATE_PRESETS, SEARCH_TYPES, dateFilterLabel, highlightParts, resolveDateFilter, snippetAroundMatch,
} from '../utils/chatSearch';

const KIND_ICON = {
  image: 'image-outline', video: 'videocam-outline', document: 'document-text-outline', link: 'link-outline',
  audio: 'musical-notes-outline', location: 'location-outline', contact: 'person-outline',
};

const Chip = ({ label, icon, active, onPress, colors, accent, onAccent, trailing, a11y }) => (
  <TouchableOpacity
    onPress={onPress}
    activeOpacity={0.7}
    style={[styles.chip, { backgroundColor: active ? accent : colors.menuBackground }]}
    accessibilityRole="button"
    accessibilityLabel={a11y || label}
    accessibilityState={{ selected: !!active }}
  >
    {icon ? <Ionicons name={icon} size={14} color={active ? onAccent : colors.primaryTextColor} style={styles.chipIcon} /> : null}
    <Text style={[styles.chipText, { color: active ? onAccent : colors.primaryTextColor }]} numberOfLines={1}>{label}</Text>
    {trailing ? <Ionicons name={trailing} size={14} color={active ? onAccent : colors.primaryTextColor} style={styles.chipTrail} /> : null}
  </TouchableOpacity>
);

export function SearchFilterChips({ type, dateFilter, onChangeType, onChangeDate }) {
  const { theme } = useTheme();
  const c = theme.colors;
  const accent = c.themeColor;
  const onAccent = onColorFor(accent);
  const [dateMenu, setDateMenu] = useState(false);
  const [rangeOpen, setRangeOpen] = useState(false);

  const openCustom = () => {
    setDateMenu(false);
    // Let the menu Modal finish closing first (iOS drops a Modal opened while
    // another is dismissing).
    setTimeout(() => setRangeOpen(true), Platform.OS === 'ios' ? 380 : 60);
  };
  const choosePreset = (key) => { setDateMenu(false); onChangeDate(key ? { preset: key } : null); };

  return (
    <View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow} keyboardShouldPersistTaps="handled">
        <Chip
          label={dateFilterLabel(dateFilter)}
          icon="calendar-outline"
          trailing={dateFilter ? 'close' : 'chevron-down'}
          active={!!dateFilter}
          onPress={() => (dateFilter ? onChangeDate(null) : setDateMenu(true))}
          a11y={dateFilter ? `Date filter ${dateFilterLabel(dateFilter)}, clear` : 'Date filter'}
          colors={c} accent={accent} onAccent={onAccent}
        />
        {SEARCH_TYPES.map((t) => (
          <Chip
            key={t.key}
            label={t.label}
            icon={t.icon}
            active={type === t.key}
            onPress={() => onChangeType(type === t.key ? null : t.key)}
            colors={c} accent={accent} onAccent={onAccent}
          />
        ))}
      </ScrollView>

      <Modal visible={dateMenu} transparent animationType="fade" onRequestClose={() => setDateMenu(false)} statusBarTranslucent>
        <Pressable style={styles.menuScrim} onPress={() => setDateMenu(false)}>
          <View style={[styles.menuCard, { backgroundColor: c.background }]}>
            <Text style={[styles.menuTitle, { color: c.placeHolderTextColor }]}>Messages from</Text>
            {DATE_PRESETS.map((p) => (
              <TouchableOpacity key={p.key} style={styles.menuRow} onPress={() => choosePreset(p.key)} accessibilityRole="button" accessibilityLabel={p.label}>
                <Text style={[styles.menuText, { color: c.primaryTextColor }]}>{p.label}</Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity style={styles.menuRow} onPress={openCustom} accessibilityRole="button" accessibilityLabel="Custom range">
              <Text style={[styles.menuText, { color: c.primaryTextColor }]}>Custom range…</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Modal>

      <DatePickerSheet
        visible={rangeOpen}
        mode="range"
        title="Messages between"
        initialRange={resolveDateFilter(dateFilter) || undefined}
        onCancel={() => setRangeOpen(false)}
        onConfirm={({ from, to }) => { setRangeOpen(false); onChangeDate({ from, to }); }}
      />
    </View>
  );
}

const dayLabel = (ms) => {
  const m = moment(ms);
  if (m.isSame(moment(), 'day')) return m.format('h:mm a');
  if (m.isSame(moment().subtract(1, 'day'), 'day')) return 'Yesterday';
  if (m.isSame(moment(), 'year')) return m.format('D MMM');
  return m.format('D MMM YYYY');
};

export function SearchResultsList({
  rows, query, loading, loadingMore, hasMore, offline, searched, onLoadMore, onPick, senderLabel, selectedId,
}) {
  const { theme } = useTheme();
  const c = theme.colors;
  const accent = c.themeColor;
  const q = String(query || '').trim();

  const header = useMemo(() => (offline ? (
    <View style={[styles.banner, { backgroundColor: c.menuBackground }]}>
      <Ionicons name="cloud-offline-outline" size={15} color={c.placeHolderTextColor} />
      <Text style={[styles.bannerText, { color: c.placeHolderTextColor }]}>Offline — searching messages on this phone only</Text>
    </View>
  ) : null), [offline, c]);

  if (loading && rows.length === 0) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={accent} />
      </View>
    );
  }
  if (searched && rows.length === 0) {
    return (
      <View style={styles.flex}>
        {header}
        <View style={styles.center}>
          <Ionicons name="search-outline" size={48} color={c.placeHolderTextColor} />
          <Text style={[styles.emptyText, { color: c.placeHolderTextColor }]}>No messages found</Text>
        </View>
      </View>
    );
  }

  const renderItem = ({ item }) => {
    const text = snippetAroundMatch(item.snippet, q);
    const parts = item.kind === 'text' || item.kind === 'link' || item.kind === 'document' ? highlightParts(text, q) : [{ text, match: false }];
    const icon = KIND_ICON[item.kind];
    return (
      <TouchableOpacity
        onPress={() => onPick(item)}
        activeOpacity={0.6}
        style={[styles.row, selectedId === item.id && { backgroundColor: c.menuBackground }]}
        accessibilityRole="button"
        accessibilityLabel={`Search result ${item.snippet}`}
      >
        <View style={styles.rowTop}>
          <Text style={[styles.sender, { color: item.isMine ? accent : c.primaryTextColor }]} numberOfLines={1}>
            {senderLabel(item)}
          </Text>
          <Text style={[styles.date, { color: c.placeHolderTextColor }]}>{dayLabel(item.createdAt)}</Text>
        </View>
        <View style={styles.rowBottom}>
          {icon ? <Ionicons name={icon} size={15} color={c.placeHolderTextColor} style={styles.kindIcon} /> : null}
          <Text style={[styles.snippet, { color: c.placeHolderTextColor }]} numberOfLines={2}>
            {parts.map((p, i) => (p.match
              ? <Text key={i} style={[styles.hit, { color: c.primaryTextColor }]}>{p.text}</Text>
              : p.text))}
          </Text>
        </View>
      </TouchableOpacity>
    );
  };

  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.id}
      renderItem={renderItem}
      ListHeaderComponent={header}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      showsVerticalScrollIndicator={false}
      ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: c.menuBackground }]} />}
      ListFooterComponent={hasMore ? (
        <TouchableOpacity onPress={onLoadMore} disabled={loadingMore} style={styles.more} accessibilityRole="button" accessibilityLabel="Show more results">
          {loadingMore ? <ActivityIndicator color={accent} /> : <Text style={[styles.moreText, { color: accent }]}>Show more results</Text>}
        </TouchableOpacity>
      ) : <View style={styles.footerPad} />}
    />
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  chipRow: { paddingHorizontal: 16, paddingBottom: 8, gap: 8 },
  chip: { flexDirection: 'row', alignItems: 'center', height: 32, borderRadius: 16, paddingHorizontal: 12 },
  chipIcon: { marginRight: 5 },
  chipTrail: { marginLeft: 4 },
  chipText: { fontSize: 13, fontFamily: 'Roboto-Medium' },
  menuScrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', justifyContent: 'center', paddingHorizontal: 40 },
  menuCard: { borderRadius: 16, paddingVertical: 8 },
  menuTitle: { fontSize: 12, paddingHorizontal: 18, paddingVertical: 8 },
  menuRow: { paddingHorizontal: 18, paddingVertical: 13 },
  menuText: { fontSize: 15 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, paddingBottom: 60 },
  emptyText: { fontSize: 15, marginTop: 12 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginTop: 8, marginBottom: 4, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  bannerText: { fontSize: 12, flex: 1 },
  row: { paddingHorizontal: 18, paddingVertical: 11 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sender: { fontSize: 14, fontFamily: 'Roboto-Medium', flex: 1, marginRight: 10 },
  date: { fontSize: 12 },
  rowBottom: { flexDirection: 'row', alignItems: 'flex-start', marginTop: 3 },
  kindIcon: { marginRight: 5, marginTop: 1 },
  snippet: { fontSize: 14, flex: 1, lineHeight: 19 },
  hit: { fontFamily: 'Roboto-SemiBold' },
  sep: { height: StyleSheet.hairlineWidth, marginLeft: 18 },
  more: { alignItems: 'center', justifyContent: 'center', height: 54 },
  moreText: { fontSize: 14, fontFamily: 'Roboto-Medium' },
  footerPad: { height: 24 },
});
