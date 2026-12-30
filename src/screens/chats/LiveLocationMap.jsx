/**
 * Step 38 — full-screen live map of one chat (APP_HANDOFF_2026-12-23 §6).
 *
 * Every live share in the chat (a group can have several people sharing) as a
 * letter marker on the vendored Leaflet map, plus the share that was tapped even
 * when it has ended. Rows below: name · "Live until hh:mm · Updated 2 min ago"
 * or "Live location ended". My own running share has "Stop".
 *
 * Data = SQLite location rows; moves/stops arrive as the app-wide
 * 'talkstry:location-patched' event (services/liveLocationShare), so the map
 * follows without fetching. Opening it runs the one-shot catch-up.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, DeviceEventEmitter, FlatList, Linking, Platform, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { WebView } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import moment from 'moment';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../contexts/ThemeContext';
import ChatDatabase from '../../services/ChatDatabase';
import { getPeerProfileName, ensurePeerProfileName } from '../../services/peerProfileNameStore';
import { avatarNameSource, shouldShowAvatarInitial, getAvatarInitial } from '../../utils/avatarIdentity';
import { buildLeafletMapHtml } from '../../components/location/leafletMapHtml';
import { readLocation, isLiveNow, updatedAgoText } from '../../utils/locationMessage';
import {
  LOCATION_PATCHED_EVENT, catchUpLiveLocations, stopLiveShare,
} from '../../services/liveLocationShare';

const idsOf = (r) => [r.id, r.serverMessageId, r.tempId, r.clientMessageId].filter(Boolean).map(String);

export default function LiveLocationMap({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  const insets = useSafeAreaInsets();
  const { chatId, focusIds = [], names = {}, currentUserId = null } = route?.params || {};

  const webRef = useRef(null);
  const mounted = useRef(true);
  const fittedRef = useRef(false);
  const [ready, setReady] = useState(false);
  const [rows, setRows] = useState([]);
  const [selected, setSelected] = useState(null); // entry key
  const [, setTick] = useState(0);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const html = useMemo(() => buildLeafletMapHtml({ dark: isDarkMode }), [isDarkMode]);
  const cmd = useCallback((m) => {
    webRef.current?.injectJavaScript(`window.__cmd && window.__cmd(${JSON.stringify(m)}); true;`);
  }, []);

  const load = useCallback(async () => {
    let list = [];
    try { list = await ChatDatabase.getLocationRows(chatId, 40); } catch (_) { list = []; }
    if (mounted.current) setRows(list);
  }, [chatId]);

  useEffect(() => { load(); catchUpLiveLocations(chatId).catch(() => {}); }, [chatId, load]);

  // Moves / stops: re-read (debounced) when a patch touches this chat.
  useEffect(() => {
    let t = null;
    const sub = DeviceEventEmitter.addListener(LOCATION_PATCHED_EVENT, (evt) => {
      const touches = (evt?.rows || []).some((r) => String(r.chatId) === String(chatId)) || !(evt?.rows || []).length;
      if (!touches) return;
      if (t) clearTimeout(t);
      t = setTimeout(load, 250);
    });
    return () => { sub.remove(); if (t) clearTimeout(t); };
  }, [chatId, load]);

  // Relative times / expiry: a render clock, nothing fetched.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    return () => clearInterval(iv);
  }, []);

  const focusSet = useMemo(() => new Set((focusIds || []).map(String)), [focusIds]);

  // One entry per sender: their newest running share; the tapped share always.
  const now = Date.now();
  const entries = useMemo(() => {
    const out = [];
    const bySender = new Set();
    rows.forEach((r) => {
      const info = readLocation(r);
      if (!info || info.kind !== 'live') return;
      const live = isLiveNow(info, now);
      const focused = idsOf(r).some((i) => focusSet.has(i));
      const sender = String(r.senderId || '');
      if (!focused && (!live || bySender.has(sender))) return;
      if (live) bySender.add(sender);
      const mine = Boolean(currentUserId) && sender === String(currentUserId);
      out.push({
        key: String(r.id), ids: idsOf(r), info, live, mine, focused,
        name: mine ? 'You' : (names[sender] || r.senderName || 'Member'),
        // Avatar letter: the person's OWN profile name first (peer-avatar rule);
        // a bare number gets no letter (person icon).
        letter: (() => {
          if (mine) return 'Y';
          const src = avatarNameSource({ profileName: getPeerProfileName(sender), displayName: names[sender] || r.senderName });
          return shouldShowAvatarInitial(src) ? getAvatarInitial(src) : null;
        })(),
        senderId: sender,
      });
    });
    out.sort((a, b) => (b.focused - a.focused) || (b.live - a.live) || (a.mine - b.mine));
    return out;
  }, [rows, focusSet, names, currentUserId, now]);

  // Profile names for the letters (fetched once per peer per session); the
  // 30 s clock redraws once they land.
  useEffect(() => {
    entries.forEach((e) => { if (!e.mine && e.senderId) ensurePeerProfileName(e.senderId); });
  }, [entries]);

  // Draw markers; fit once, the tapped share first.
  useEffect(() => {
    if (!ready) return;
    cmd({
      type: 'markers',
      list: entries.map((e) => ({ id: e.key, lat: e.info.lat, lng: e.info.lng, label: e.letter || '•', live: e.live, mine: e.mine })),
    });
    if (!fittedRef.current && entries.length) {
      fittedRef.current = true;
      const f = entries.find((e) => e.focused);
      if (f && entries.filter((e) => e.live).length <= 1) cmd({ type: 'view', lat: f.info.lat, lng: f.info.lng, zoom: 16, animate: false });
      else cmd({ type: 'fit', padding: 60 });
    }
  }, [ready, entries, cmd]);

  const onMessage = useCallback((e) => {
    let m = null;
    try { m = JSON.parse(e?.nativeEvent?.data || ''); } catch (_) { return; }
    if (m?.type === 'ready') setReady(true);
    else if (m?.type === 'marker' && m.id) setSelected(String(m.id));
  }, []);

  const focusEntry = useCallback((en) => {
    setSelected(en.key);
    cmd({ type: 'view', lat: en.info.lat, lng: en.info.lng, zoom: 17 });
  }, [cmd]);

  const target = entries.find((e) => e.key === selected) || entries.find((e) => e.focused) || entries[0] || null;

  const openExternal = useCallback(() => {
    if (!target) return;
    const { lat, lng } = target.info;
    const url = Platform.select({ ios: `maps:?q=${lat},${lng}`, android: `geo:${lat},${lng}?q=${lat},${lng}(Live location)` });
    Linking.openURL(url).catch(() => { Linking.openURL(`https://maps.google.com/?q=${lat},${lng}`).catch(() => {}); });
  }, [target]);

  const confirmStop = useCallback((en) => {
    Alert.alert('Stop sharing live location?', 'People in this chat will no longer see where you are.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Stop sharing', style: 'destructive', onPress: () => { stopLiveShare(en.ids).catch(() => {}); } },
    ]);
  }, []);

  const bg = theme.colors.background;
  const primaryText = theme.colors.primaryTextColor;
  const subText = theme.colors.secondaryTextColor;
  const accent = theme.colors.themeColor;
  const sep = isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(15,30,50,0.08)';

  const subOf = (en) => {
    const ago = updatedAgoText(en.info.lastUpdatedAt);
    if (en.live) return `Live until ${moment(en.info.liveUntil).format('hh:mm A')}${ago ? ` · ${ago}` : ''}`;
    return `Live location ended${ago ? ` · Last ${ago.charAt(0).toLowerCase()}${ago.slice(1)}` : ''}`;
  };

  return (
    <View style={[styles.root, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: sep }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={10} style={styles.headerBtn}
          accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={24} color={primaryText} />
        </TouchableOpacity>
        <Text style={[styles.title, { color: primaryText }]}>Live location</Text>
        <TouchableOpacity onPress={openExternal} disabled={!target} hitSlop={10} style={styles.headerBtn}
          accessibilityRole="button" accessibilityLabel="Open in Maps">
          <Ionicons name="open-outline" size={22} color={primaryText} />
        </TouchableOpacity>
      </View>

      <View style={styles.mapWrap}>
        <WebView
          ref={webRef}
          source={{ html, baseUrl: 'https://localhost/' }}
          originWhitelist={['*']}
          onMessage={onMessage}
          javaScriptEnabled
          domStorageEnabled={false}
          setSupportMultipleWindows={false}
          allowsLinkPreview={false}
          style={styles.map}
          accessibilityLabel="Live map"
        />
        <TouchableOpacity onPress={() => cmd({ type: 'fit', padding: 60 })} activeOpacity={0.8}
          style={[styles.fab, { backgroundColor: isDarkMode ? '#1F2C33' : '#FFFFFF' }]}
          accessibilityRole="button" accessibilityLabel="Show everyone">
          <Ionicons name="scan-outline" size={22} color={accent} />
        </TouchableOpacity>
      </View>

      <View style={[styles.sheet, { backgroundColor: bg, paddingBottom: Math.max(insets.bottom, 10) }]}>
        {!entries.length ? (
          <Text style={[styles.empty, { color: subText }]}>No live locations in this chat</Text>
        ) : null}
        <FlatList
          data={entries}
          keyExtractor={(en) => en.key}
          ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: sep }]} />}
          renderItem={({ item: en, index }) => (
            <TouchableOpacity onPress={() => focusEntry(en)} activeOpacity={0.7} style={styles.row}
              accessibilityRole="button" accessibilityLabel={`Live share ${index + 1}`}>
              <View style={[styles.avatar, { backgroundColor: en.live ? (en.mine ? '#1a73e8' : '#25D366') : '#8696A0' }]}>
                {en.letter
                  ? <Text style={styles.avatarText}>{en.letter}</Text>
                  : <Ionicons name="person" size={20} color="#fff" />}
              </View>
              <View style={styles.flex}>
                <Text style={[styles.rowTitle, { color: primaryText }]} numberOfLines={1}>{en.name}</Text>
                <Text style={[styles.rowSub, { color: subText }]} numberOfLines={1} accessibilityLabel="Live share status">{subOf(en)}</Text>
              </View>
              {en.mine && en.live ? (
                <TouchableOpacity onPress={() => confirmStop(en)} hitSlop={8} style={styles.stopBtn}
                  accessibilityRole="button" accessibilityLabel="Stop sharing">
                  <Text style={styles.stopText}>Stop</Text>
                </TouchableOpacity>
              ) : null}
            </TouchableOpacity>
          )}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  header: { height: 56, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  headerBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  title: { flex: 1, fontFamily: 'Roboto-Medium', fontSize: 19, marginLeft: 6 },
  mapWrap: { flex: 1, position: 'relative' },
  map: { flex: 1, backgroundColor: 'transparent' },
  fab: {
    position: 'absolute', right: 14, bottom: 14, width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center',
    elevation: 4, shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4, shadowOffset: { width: 0, height: 2 },
  },
  sheet: { maxHeight: '38%', paddingTop: 4 },
  empty: { fontFamily: 'Roboto-Regular', fontSize: 14, padding: 16 },
  sep: { height: StyleSheet.hairlineWidth, marginLeft: 68 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 11, gap: 14 },
  avatar: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: '#fff', fontFamily: 'Roboto-Medium', fontSize: 16 },
  rowTitle: { fontFamily: 'Roboto-Medium', fontSize: 16 },
  rowSub: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 2 },
  stopBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 14, borderWidth: 1, borderColor: '#E53935' },
  stopText: { color: '#E53935', fontFamily: 'Roboto-Medium', fontSize: 13 },
});
