// Settings → Storage and data (Step 18, 2026-12-28).
// Media auto-download per network: Photos / Videos / Audio / Documents on or
// off, plus the largest file each network may fetch by itself. Everything is
// off by default. Saved on this device only (services/autoDownloadSettings).
import React, { useEffect, useState, useCallback } from 'react';
import {
  View,
  ScrollView,
  TouchableOpacity,
  StyleSheet,
  Switch,
  Text,
} from 'react-native';
import { FontAwesome6, Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../contexts/ThemeContext';
import {
  getAutoDownloadSettings,
  setAutoDownloadSetting,
  setAutoDownloadMaxMB,
  subscribeAutoDownloadSettings,
  AUTO_DOWNLOAD_MAX_MB_CHOICES,
} from '../../services/autoDownloadSettings';

const TYPE_ROWS = [
  { key: 'image', label: 'Photos', icon: 'image-outline' },
  { key: 'video', label: 'Videos', icon: 'videocam-outline' },
  { key: 'audio', label: 'Audio', icon: 'musical-notes-outline' },
  { key: 'document', label: 'Documents', icon: 'document-text-outline' },
];

const NETWORKS = [
  { key: 'wifi', title: 'WHEN CONNECTED ON WI-FI', icon: 'wifi' },
  { key: 'cellular', title: 'WHEN USING MOBILE DATA', icon: 'cellular' },
];

export default function StorageDataSettings({ navigation }) {
  const { theme, isDarkMode } = useTheme();
  const [settings, setSettings] = useState(null);

  useEffect(() => {
    let alive = true;
    getAutoDownloadSettings().then((s) => { if (alive) setSettings(s); }).catch(() => {});
    const off = subscribeAutoDownloadSettings((s) => { if (alive) setSettings(s); });
    return () => { alive = false; off(); };
  }, []);

  const toggleType = useCallback((network, type, value) => {
    setSettings((prev) => (prev ? { ...prev, [network]: { ...prev[network], [type]: value } } : prev));
    setAutoDownloadSetting(network, type, value).catch(() => {});
  }, []);

  const pickMax = useCallback((network, mb) => {
    setSettings((prev) => (prev ? { ...prev, [network]: { ...prev[network], maxMB: mb } } : prev));
    setAutoDownloadMaxMB(network, mb).catch(() => {});
  }, []);

  const themeColor = theme.colors.themeColor;
  const primaryText = theme.colors.primaryTextColor;
  const subText = theme.colors.placeHolderTextColor;
  const pageBg = theme.colors.background;
  const cardBg = theme.colors.background;
  const borderClr = isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(15,30,50,0.06)';
  const cardShadow = { shadowColor: isDarkMode ? 'transparent' : '#0B141A' };

  const summary = (net) => {
    const on = TYPE_ROWS.filter((r) => settings?.[net]?.[r.key]).map((r) => r.label);
    return on.length ? on.join(', ') : 'No media';
  };

  const renderNetwork = (net) => {
    const rules = settings?.[net.key];
    return (
      <View key={net.key} style={styles.section}>
        <Text style={[styles.sectionTitle, { color: subText }]}>{net.title}</Text>
        <View style={[styles.sectionCard, { backgroundColor: cardBg }, cardShadow]}>
          {TYPE_ROWS.map((row) => (
            <View
              key={row.key}
              style={[styles.row, { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: borderClr }]}
            >
              <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '1A' }]}>
                <Ionicons name={row.icon} size={20} color={themeColor} />
              </View>
              <View style={styles.rowTextWrap}>
                <Text style={[styles.rowLabel, styles.flex, { color: primaryText }]}>{row.label}</Text>
                <Switch
                  value={Boolean(rules?.[row.key])}
                  disabled={!rules}
                  onValueChange={(v) => toggleType(net.key, row.key, v)}
                  trackColor={{ false: borderClr, true: themeColor + '88' }}
                  thumbColor={rules?.[row.key] ? themeColor : '#f4f4f4'}
                  accessibilityLabel={`${row.label} ${net.key === 'wifi' ? 'on Wi-Fi' : 'on mobile data'}`}
                />
              </View>
            </View>
          ))}
          <View style={styles.maxWrap}>
            <Text style={[styles.rowLabel, { color: primaryText }]}>Largest file</Text>
            <Text style={[styles.rowSub, { color: subText }]}>
              Bigger files keep the download button
            </Text>
            <View style={styles.chips}>
              {AUTO_DOWNLOAD_MAX_MB_CHOICES.map((mb) => {
                const selected = rules?.maxMB === mb;
                return (
                  <TouchableOpacity
                    key={mb}
                    activeOpacity={0.7}
                    disabled={!rules}
                    onPress={() => pickMax(net.key, mb)}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={[
                      styles.chip,
                      { borderColor: selected ? themeColor : borderClr },
                      selected && { backgroundColor: themeColor + '1A' },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: selected ? themeColor : primaryText }]}>
                      {`${mb} MB`}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        </View>
        <Text style={[styles.sectionHint, { color: subText }]}>{`Downloads by itself: ${summary(net.key)}`}</Text>
      </View>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: pageBg }]}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          activeOpacity={0.6}
          style={[styles.headerBackBtn, { backgroundColor: cardBg }]}
          accessibilityLabel="Back"
        >
          <FontAwesome6 name="arrow-left" size={18} color={primaryText} />
        </TouchableOpacity>
        <View style={styles.flex}>
          <Text style={[styles.headerTitle, { color: primaryText }]}>Storage and data</Text>
          <Text style={[styles.headerSubtitle, { color: subText }]}>Media auto-download</Text>
        </View>
      </View>
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollContent}>
        {NETWORKS.map(renderNetwork)}
        <Text style={[styles.footerHint, { color: subText }]}>
          Media that is not allowed here keeps its download button. View once
          media never downloads by itself. A phone hotspot counts as mobile data.
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 12,
    gap: 12,
  },
  headerBackBtn: {
    width: 40, height: 40, borderRadius: 12,
    alignItems: 'center', justifyContent: 'center',
  },
  headerTitle: { fontFamily: 'Roboto-Bold', fontSize: 22, letterSpacing: -0.3 },
  headerSubtitle: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 1 },
  scrollContent: { paddingHorizontal: 12, paddingBottom: 40 },
  section: { marginBottom: 18 },
  sectionTitle: {
    fontFamily: 'Roboto-SemiBold',
    fontSize: 11,
    letterSpacing: 1.2,
    marginBottom: 10,
    marginLeft: 8,
  },
  sectionHint: {
    fontFamily: 'Roboto-Regular',
    fontSize: 12,
    marginTop: 8,
    marginLeft: 8,
  },
  sectionCard: {
    borderRadius: 18,
    overflow: 'hidden',
    shadowOpacity: 0.04,
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 10,
    elevation: 2,
  },
  row: { flexDirection: 'row', alignItems: 'center', paddingLeft: 14, gap: 14 },
  rowIconWrap: {
    width: 42, height: 42, borderRadius: 14,
    alignItems: 'center', justifyContent: 'center',
  },
  rowTextWrap: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingRight: 12,
    gap: 10,
  },
  rowLabel: { fontFamily: 'Roboto-SemiBold', fontSize: 15, lineHeight: 20 },
  rowSub: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 2 },
  maxWrap: { paddingHorizontal: 14, paddingVertical: 14 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  chip: {
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  chipText: { fontFamily: 'Roboto-SemiBold', fontSize: 13 },
  footerHint: {
    fontFamily: 'Roboto-Regular',
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 17,
    paddingHorizontal: 24,
    marginTop: 6,
  },
});
