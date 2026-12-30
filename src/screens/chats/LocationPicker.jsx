/**
 * Step 36 — "Send location" screen (APP_HANDOFF_2026-12-23 §6, app work 1-2).
 *
 *   map (Leaflet + OSM in a WebView, centre pin)  ·  🔍 place search (Nominatim, on Enter only)
 *   ─ Send your current location   → kind 'current'
 *   ─ Send this location / place    → kind 'place' (name + address)
 *
 * Opened by ChatScreen with a requestId; the pick goes back through
 * utils/locationPickBridge and ChatScreen sends it with sendLocationMessage.
 *   ─ Share live location           → kind 'live' (15 min / 1 h / 8 h, Step 37)
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, FlatList, Keyboard, Platform, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { WebView } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import * as Location from 'expo-location';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../contexts/ThemeContext';
import { ensurePermission, PERMISSION_IDS } from '../../features/permissions/ensurePermission';
import { buildLeafletMapHtml } from '../../components/location/leafletMapHtml';
import { searchPlaces } from '../../services/placeSearch';
import { emitLocationPicked } from '../../utils/locationPickBridge';

const GEOCODE_DELAY_MS = 1000;
const LIVE_OPTIONS = [
  { sec: 900, label: '15 minutes' },
  { sec: 3600, label: '1 hour' },
  { sec: 28800, label: '8 hours' },
];
const FIX_TIMEOUT_MS = 20000;

const joinAddress = (g) => {
  if (!g) return '';
  const parts = [g.name, g.street, g.district || g.subregion, g.city, g.region, g.country];
  const out = [];
  parts.forEach((p) => { const s = String(p || '').trim(); if (s && !out.includes(s)) out.push(s); });
  return out.join(', ');
};

const reverseGeocode = async (lat, lng) => {
  try {
    const res = await Location.reverseGeocodeAsync({ latitude: lat, longitude: lng });
    return joinAddress(res && res[0]);
  } catch (_) {
    return '';
  }
};

export default function LocationPicker({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  const insets = useSafeAreaInsets();
  const requestId = route?.params?.requestId || null;

  const webRef = useRef(null);
  const mounted = useRef(true);
  const sentRef = useRef(false);
  const geoSeq = useRef(0);
  const centerRef = useRef(null);

  const [ready, setReady] = useState(false);
  const [perm, setPerm] = useState('checking'); // checking | granted | denied
  const [me, setMe] = useState(null); // { lat, lng, accuracy, address }
  const [fixing, setFixing] = useState(false);
  const [center, setCenter] = useState(null); // { lat, lng }
  const [centerAddress, setCenterAddress] = useState('');
  const [geocoding, setGeocoding] = useState(false);
  const [place, setPlace] = useState(null); // a chosen search result { name, address, lat, lng }
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState(null); // null = no search yet
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [liveOpen, setLiveOpen] = useState(false);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const html = useMemo(() => buildLeafletMapHtml({ dark: isDarkMode }), [isDarkMode]);

  const cmd = useCallback((m) => {
    webRef.current?.injectJavaScript(`window.__cmd && window.__cmd(${JSON.stringify(m)}); true;`);
  }, []);

  // ── current position ─────────────────────────────────────────────────────
  const locate = useCallback(async ({ recenter = true } = {}) => {
    const ok = await ensurePermission(PERMISSION_IDS.LOCATION, {
      purpose: 'Allow location access to share where you are in this chat.',
    });
    if (!mounted.current) return;
    setPerm(ok ? 'granted' : 'denied');
    if (!ok) return;
    setFixing(true);
    let pos = null;
    try {
      pos = await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High, mayShowUserSettingsDialog: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), FIX_TIMEOUT_MS)),
      ]);
    } catch (_) {
      try { pos = await Location.getLastKnownPositionAsync({ maxAge: 5 * 60 * 1000 }); } catch (__) { pos = null; }
    }
    if (!mounted.current) return;
    setFixing(false);
    const lat = Number(pos?.coords?.latitude); const lng = Number(pos?.coords?.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const accuracy = Number(pos?.coords?.accuracy);
    const next = { lat, lng, accuracy: Number.isFinite(accuracy) ? accuracy : null, address: '' };
    setMe(next);
    cmd({ type: 'me', lat, lng, accuracy: next.accuracy });
    if (recenter) { setPlace(null); cmd({ type: 'view', lat, lng, zoom: 17 }); }
    const address = await reverseGeocode(lat, lng);
    if (mounted.current && address) setMe((m) => (m && m.lat === lat && m.lng === lng ? { ...m, address } : m));
  }, [cmd]);

  useEffect(() => { if (ready) locate(); }, [ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── map events ───────────────────────────────────────────────────────────
  const onMessage = useCallback((e) => {
    let m = null;
    try { m = JSON.parse(e?.nativeEvent?.data || ''); } catch (_) { return; }
    if (!m) return;
    if (m.type === 'ready') { setReady(true); return; }
    if (m.type === 'movestart' && m.byUser) { setPlace(null); return; }
    if (m.type === 'moveend') {
      const c = { lat: Number(m.lat), lng: Number(m.lng) };
      centerRef.current = c;
      setCenter(c);
      if (m.byUser) setPlace(null);
    }
  }, []);

  // Address of the pin: the phone's own geocoder, 1 s after the map stops.
  useEffect(() => {
    if (!center) return undefined;
    const seq = ++geoSeq.current;
    setGeocoding(true);
    const t = setTimeout(async () => {
      const a = await reverseGeocode(center.lat, center.lng);
      if (!mounted.current || seq !== geoSeq.current) return;
      setCenterAddress(a);
      setGeocoding(false);
    }, GEOCODE_DELAY_MS);
    return () => clearTimeout(t);
  }, [center]);

  // ── search ───────────────────────────────────────────────────────────────
  const runSearch = useCallback(async () => {
    const q = query.trim();
    if (q.length < 2 || searching) return;
    Keyboard.dismiss();
    setSearching(true); setSearchError(null);
    try {
      const near = centerRef.current || (me ? { lat: me.lat, lng: me.lng } : null);
      const list = await searchPlaces(q, { near });
      if (!mounted.current) return;
      setResults(list);
    } catch (err) {
      if (!mounted.current || err?.code === 'ABORTED') return;
      setResults([]);
      setSearchError(err?.code === 'NETWORK' ? "Couldn't search. Check your connection." : "Couldn't search right now. Try again.");
    } finally {
      if (mounted.current) setSearching(false);
    }
  }, [query, searching, me]);

  const choose = useCallback((r) => {
    setPlace(r);
    setResults(null);
    setSearchOpen(false);
    cmd({ type: 'view', lat: r.lat, lng: r.lng, zoom: 17 });
  }, [cmd]);

  // ── send ─────────────────────────────────────────────────────────────────
  const finish = useCallback((pick) => {
    if (sentRef.current || !requestId) return;
    sentRef.current = true;
    emitLocationPicked({ requestId, ...pick });
    navigation.goBack();
  }, [navigation, requestId]);

  const sendCurrent = useCallback(() => {
    if (!me) return;
    finish({ kind: 'current', latitude: me.lat, longitude: me.lng, address: me.address || '', accuracy: me.accuracy });
  }, [me, finish]);

  // Live always starts from the phone's own fix, never the pin.
  const sendLive = useCallback((durationSec) => {
    if (!me) return;
    finish({ kind: 'live', latitude: me.lat, longitude: me.lng, durationSec });
  }, [me, finish]);

  const sendSelected = useCallback(() => {
    if (place) {
      finish({ kind: 'place', latitude: place.lat, longitude: place.lng, name: place.name, address: place.address });
      return;
    }
    const c = centerRef.current;
    if (!c) return;
    const parts = (centerAddress || '').split(', ');
    finish({
      kind: 'place',
      latitude: c.lat,
      longitude: c.lng,
      name: centerAddress ? parts[0] : '',
      address: centerAddress ? parts.slice(1).join(', ') : '',
    });
  }, [place, centerAddress, finish]);

  // ── palette ──────────────────────────────────────────────────────────────
  const accent = theme.colors.themeColor;
  const bg = theme.colors.background;
  const primaryText = theme.colors.primaryTextColor;
  const subText = theme.colors.secondaryTextColor;
  const sep = isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(15,30,50,0.08)';
  const fabBg = isDarkMode ? '#1F2C33' : '#FFFFFF';

  const accuracyText = me?.accuracy ? `Accurate to ${Math.max(1, Math.round(me.accuracy))} m` : null;
  let currentSub;
  if (perm === 'denied') currentSub = 'Location access is off · tap to allow';
  else if (me) currentSub = accuracyText || 'Your location';
  else if (fixing || perm === 'checking') currentSub = 'Finding your location…';
  else currentSub = "Couldn't find your location · tap to try again";

  const selectedTitle = place ? place.name : 'Send this location';
  let selectedSub;
  if (place) selectedSub = place.address || `${place.lat.toFixed(5)}, ${place.lng.toFixed(5)}`;
  else if (!center) selectedSub = 'Move the map to pick a place';
  else if (geocoding) selectedSub = 'Finding address…';
  else selectedSub = centerAddress || `${center.lat.toFixed(5)}, ${center.lng.toFixed(5)}`;

  return (
    <View style={[styles.root, { backgroundColor: bg }]}>
      {/* Header */}
      <View style={[styles.header, { borderBottomColor: sep }]}>
        <TouchableOpacity onPress={() => (searchOpen ? (setSearchOpen(false), setResults(null)) : navigation.goBack())}
          hitSlop={10} style={styles.headerBtn} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={24} color={primaryText} />
        </TouchableOpacity>
        {searchOpen ? (
          <TextInput
            autoFocus
            value={query}
            onChangeText={(v) => { setQuery(v); setSearchError(null); }}
            onSubmitEditing={runSearch}
            returnKeyType="search"
            placeholder="Search a place"
            placeholderTextColor={subText}
            keyboardAppearance={isDarkMode ? 'dark' : 'light'}
            style={[styles.searchInput, { color: primaryText }]}
            accessibilityLabel="Search query"
            autoCorrect={false}
          />
        ) : (
          <Text style={[styles.title, { color: primaryText }]}>Send location</Text>
        )}
        {/* Place search hidden for now — results were not reliable. The search
            state/overlay code below stays; restore this button to bring it back.
        <TouchableOpacity onPress={() => (searchOpen ? runSearch() : setSearchOpen(true))} hitSlop={10}
          style={styles.headerBtn} accessibilityRole="button" accessibilityLabel={searchOpen ? 'Run search' : 'Search places'}>
          {searching ? <ActivityIndicator size="small" color={accent} /> : <Ionicons name="search" size={22} color={primaryText} />}
        </TouchableOpacity>
        */}
        <View style={styles.headerBtn} />
      </View>

      {/* Map + centre pin */}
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
          accessibilityLabel="Map"
        />
        <View pointerEvents="none" style={styles.pinWrap}>
          <Ionicons name="location-sharp" size={40} color="#E53935" style={styles.pin} />
        </View>
        {!ready ? (
          <View pointerEvents="none" style={[styles.mapLoading, { backgroundColor: bg }]}>
            <ActivityIndicator color={accent} />
          </View>
        ) : null}
        <TouchableOpacity onPress={() => locate({ recenter: true })} activeOpacity={0.8}
          style={[styles.fab, { backgroundColor: fabBg }]} accessibilityRole="button" accessibilityLabel="My location">
          {fixing ? <ActivityIndicator size="small" color={accent} /> : <Ionicons name="locate" size={22} color={accent} />}
        </TouchableOpacity>

        {/* Search results over the map */}
        {searchOpen && (results || searchError) ? (
          <View style={[styles.results, { backgroundColor: bg }]}>
            {searchError ? <Text style={[styles.empty, { color: subText }]}>{searchError}</Text> : null}
            {!searchError && results && results.length === 0
              ? <Text style={[styles.empty, { color: subText }]}>No places found</Text> : null}
            <FlatList
              data={results || []}
              keyExtractor={(r) => r.id}
              keyboardShouldPersistTaps="handled"
              ItemSeparatorComponent={() => <View style={[styles.sep, { backgroundColor: sep }]} />}
              renderItem={({ item, index }) => (
                <TouchableOpacity onPress={() => choose(item)} style={styles.resultRow}
                  accessibilityRole="button" accessibilityLabel={`Place result ${index + 1}`}>
                  <Ionicons name="location-outline" size={20} color={subText} style={styles.resultIcon} />
                  <View style={styles.flex}>
                    <Text style={[styles.resultName, { color: primaryText }]} numberOfLines={1}>{item.name}</Text>
                    {item.address ? <Text style={[styles.resultAddr, { color: subText }]} numberOfLines={2}>{item.address}</Text> : null}
                  </View>
                </TouchableOpacity>
              )}
            />
            <Text style={[styles.credit, { color: subText }]}>Search by OpenStreetMap Nominatim</Text>
          </View>
        ) : null}
      </View>

      {/* Actions */}
      <View style={[styles.sheet, { backgroundColor: bg, paddingBottom: Math.max(insets.bottom, 10) }]}>
        <TouchableOpacity
          onPress={perm === 'denied' || (!me && !fixing) ? () => locate({ recenter: true }) : sendCurrent}
          disabled={fixing && !me}
          activeOpacity={0.7}
          style={styles.row}
          accessibilityRole="button"
          accessibilityLabel="Send current location"
        >
          <View style={[styles.rowIcon, { backgroundColor: accent }]}>
            <Ionicons name="locate" size={20} color="#fff" />
          </View>
          <View style={styles.flex}>
            <Text style={[styles.rowTitle, { color: primaryText }]}>Send your current location</Text>
            <Text style={[styles.rowSub, { color: subText }]} numberOfLines={1} accessibilityLabel="Current location status">{currentSub}</Text>
          </View>
        </TouchableOpacity>
        <View style={[styles.sep, { backgroundColor: sep, marginLeft: 68 }]} />
        <TouchableOpacity
          onPress={perm === 'denied' || (!me && !fixing) ? () => locate({ recenter: true }) : () => setLiveOpen((v) => !v)}
          disabled={fixing && !me}
          activeOpacity={0.7}
          style={styles.row}
          accessibilityRole="button"
          accessibilityLabel="Share live location"
          accessibilityState={{ expanded: liveOpen }}
        >
          <View style={[styles.rowIcon, { backgroundColor: '#25D366' }]}>
            <Ionicons name="navigate" size={19} color="#fff" />
          </View>
          <View style={styles.flex}>
            <Text style={[styles.rowTitle, { color: primaryText }]}>Share live location</Text>
            <Text style={[styles.rowSub, { color: subText }]} numberOfLines={2}>
              {liveOpen ? 'Keeps sharing while TalksTry is in the background' : 'Updates as you move'}
            </Text>
          </View>
          <Ionicons name={liveOpen ? 'chevron-up' : 'chevron-down'} size={18} color={subText} />
        </TouchableOpacity>
        {liveOpen && me ? (
          <View style={styles.liveChoices}>
            {LIVE_OPTIONS.map((o) => (
              <TouchableOpacity key={o.sec} onPress={() => sendLive(o.sec)} activeOpacity={0.7}
                style={[styles.liveChip, { borderColor: accent }]}
                accessibilityRole="button" accessibilityLabel={`Share live for ${o.label}`}>
                <Text style={[styles.liveChipText, { color: accent }]}>{o.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        ) : null}
        <View style={[styles.sep, { backgroundColor: sep, marginLeft: 68 }]} />
        <TouchableOpacity onPress={sendSelected} disabled={!place && !center} activeOpacity={0.7} style={styles.row}
          accessibilityRole="button" accessibilityLabel="Send selected location">
          <View style={[styles.rowIcon, { backgroundColor: '#E53935' }]}>
            <Ionicons name="location-sharp" size={20} color="#fff" />
          </View>
          <View style={styles.flex}>
            <Text style={[styles.rowTitle, { color: primaryText }]} numberOfLines={1} accessibilityLabel="Selected location title">{selectedTitle}</Text>
            <Text style={[styles.rowSub, { color: subText }]} numberOfLines={2} accessibilityLabel="Selected location address">{selectedSub}</Text>
          </View>
        </TouchableOpacity>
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
  searchInput: { flex: 1, fontFamily: 'Roboto-Regular', fontSize: 17, paddingVertical: Platform.OS === 'ios' ? 8 : 4, marginLeft: 6 },
  mapWrap: { flex: 1, position: 'relative' },
  map: { flex: 1, backgroundColor: 'transparent' },
  pinWrap: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  // The glyph's tip sits ~10 dp above its box bottom: this puts the tip on the map centre.
  pin: { marginBottom: 20 },
  mapLoading: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  fab: {
    position: 'absolute', right: 14, bottom: 14, width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center',
    elevation: 4, shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4, shadowOffset: { width: 0, height: 2 },
  },
  results: { position: 'absolute', left: 0, right: 0, top: 0, maxHeight: '75%', paddingBottom: 6 },
  resultRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12 },
  resultIcon: { marginRight: 14 },
  resultName: { fontFamily: 'Roboto-Medium', fontSize: 15.5 },
  resultAddr: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 2, lineHeight: 17 },
  empty: { fontFamily: 'Roboto-Regular', fontSize: 14, padding: 16 },
  credit: { fontFamily: 'Roboto-Regular', fontSize: 10.5, textAlign: 'right', paddingHorizontal: 12, paddingTop: 4 },
  sep: { height: StyleSheet.hairlineWidth },
  sheet: { paddingTop: 4 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 14 },
  rowIcon: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  rowTitle: { fontFamily: 'Roboto-Medium', fontSize: 16 },
  rowSub: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 2 },
  liveChoices: { flexDirection: 'row', gap: 8, paddingLeft: 68, paddingRight: 16, paddingBottom: 12 },
  liveChip: { flex: 1, borderWidth: 1, borderRadius: 18, paddingVertical: 8, alignItems: 'center' },
  liveChipText: { fontFamily: 'Roboto-Medium', fontSize: 13.5 },
});
