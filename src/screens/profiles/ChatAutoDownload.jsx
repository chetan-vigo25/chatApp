// Contact info / Group info → Media auto-download (Step 20, 2026-12-28).
// This chat's own rule: Same as Settings / On for this chat / Off for this
// chat. "On" picks its own media types and networks; the size limit from
// Settings → Storage and data still applies. Saved on this phone, per account
// (services/chatAutoDownloadRules).
import React, { useCallback, useEffect, useState } from 'react';
import { View, ScrollView, TouchableOpacity, StyleSheet, Switch, Text } from 'react-native';
import { FontAwesome6, Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../contexts/ThemeContext';
import {
  getChatAutoDownloadRule,
  setChatAutoDownloadRule,
  subscribeChatAutoDownloadRules,
  DEFAULT_ON_RULE,
} from '../../services/chatAutoDownloadRules';

const MODES = [
  { key: 'default', label: 'Same as Settings', sub: 'Follow Settings → Storage and data' },
  { key: 'on', label: 'On for this chat', sub: 'Choose what downloads by itself here' },
  { key: 'off', label: 'Off for this chat', sub: 'Nothing downloads by itself here' },
];

const TYPE_ROWS = [
  { key: 'image', label: 'Photos', icon: 'image-outline' },
  { key: 'video', label: 'Videos', icon: 'videocam-outline' },
  { key: 'audio', label: 'Audio', icon: 'musical-notes-outline' },
  { key: 'document', label: 'Documents', icon: 'document-text-outline' },
];

const NETWORK_CHOICES = [
  { key: 'wifi', label: 'Wi-Fi only' },
  { key: 'all', label: 'Wi-Fi and mobile data' },
];

export default function ChatAutoDownload({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  const chatId = route?.params?.chatId ? String(route.params.chatId) : '';
  const title = route?.params?.title || '';
  const [rule, setRule] = useState(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!chatId) return undefined;
    let alive = true;
    const refresh = () => getChatAutoDownloadRule(chatId)
      .then((r) => { if (alive) { setRule(r); setLoaded(true); } })
      .catch(() => { if (alive) setLoaded(true); });
    refresh();
    const off = subscribeChatAutoDownloadRules((id) => { if (String(id) === chatId) refresh(); });
    return () => { alive = false; off(); };
  }, [chatId]);

  const save = useCallback((next) => {
    setRule(next);
    setChatAutoDownloadRule(chatId, next).catch(() => {});
  }, [chatId]);

  const mode = rule?.mode || 'default';
  const pickMode = (key) => {
    if (key === mode) return;
    if (key === 'default') save(null);
    else if (key === 'off') save({ mode: 'off' });
    else save({ ...DEFAULT_ON_RULE, types: { ...DEFAULT_ON_RULE.types } });
  };
  const toggleType = (type, value) => {
    if (mode !== 'on') return;
    save({ ...rule, types: { ...rule.types, [type]: value } });
  };
  const pickNetworks = (networks) => {
    if (mode !== 'on') return;
    save({ ...rule, networks });
  };

  const themeColor = theme.colors.themeColor;
  const primaryText = theme.colors.primaryTextColor;
  const subText = theme.colors.placeHolderTextColor;
  const pageBg = theme.colors.background;
  const borderClr = isDarkMode ? 'rgba(255,255,255,0.06)' : 'rgba(15,30,50,0.06)';
  const cardShadow = { shadowColor: isDarkMode ? 'transparent' : '#0B141A' };
  const divider = { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: borderClr };

  return (
    <View style={[styles.container, { backgroundColor: pageBg }]}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          activeOpacity={0.6}
          style={[styles.headerBackBtn, { backgroundColor: pageBg }]}
          accessibilityLabel="Back"
        >
          <FontAwesome6 name="arrow-left" size={18} color={primaryText} />
        </TouchableOpacity>
        <View style={styles.flex}>
          <Text style={[styles.headerTitle, { color: primaryText }]}>Media auto-download</Text>
          {title ? (
            <Text style={[styles.headerSubtitle, { color: subText }]} numberOfLines={1}>{title}</Text>
          ) : null}
        </View>
      </View>
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollContent}>
        <View style={styles.section}>
          <View style={[styles.sectionCard, { backgroundColor: pageBg }, cardShadow]}>
            {MODES.map((m, i) => {
              const selected = loaded && mode === m.key;
              return (
                <TouchableOpacity
                  key={m.key}
                  activeOpacity={0.6}
                  disabled={!loaded}
                  onPress={() => pickMode(m.key)}
                  accessibilityRole="radio"
                  accessibilityLabel={m.label}
                  accessibilityState={{ selected, checked: selected }}
                  style={[styles.optionRow, i < MODES.length - 1 && divider]}
                >
                  <Ionicons
                    name={selected ? 'radio-button-on' : 'radio-button-off'}
                    size={22}
                    color={selected ? themeColor : subText}
                  />
                  <View style={styles.flex}>
                    <Text style={[styles.rowLabel, { color: primaryText }]}>{m.label}</Text>
                    <Text style={[styles.rowSub, { color: subText }]}>{m.sub}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        {mode === 'on' ? (
          <>
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: subText }]}>DOWNLOAD BY ITSELF</Text>
              <View style={[styles.sectionCard, { backgroundColor: pageBg }, cardShadow]}>
                {TYPE_ROWS.map((row, i) => (
                  <View key={row.key} style={[styles.row, i < TYPE_ROWS.length - 1 && divider]}>
                    <View style={[styles.rowIconWrap, { backgroundColor: themeColor + '1A' }]}>
                      <Ionicons name={row.icon} size={20} color={themeColor} />
                    </View>
                    <Text style={[styles.rowLabel, styles.flex, { color: primaryText }]}>{row.label}</Text>
                    <Switch
                      value={Boolean(rule?.types?.[row.key])}
                      onValueChange={(v) => toggleType(row.key, v)}
                      trackColor={{ false: borderClr, true: themeColor + '88' }}
                      thumbColor={rule?.types?.[row.key] ? themeColor : '#f4f4f4'}
                      accessibilityLabel={`${row.label} in this chat`}
                    />
                  </View>
                ))}
              </View>
            </View>
            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: subText }]}>NETWORK</Text>
              <View style={[styles.sectionCard, { backgroundColor: pageBg }, cardShadow]}>
                {NETWORK_CHOICES.map((n, i) => {
                  const selected = rule?.networks === n.key;
                  return (
                    <TouchableOpacity
                      key={n.key}
                      activeOpacity={0.6}
                      onPress={() => pickNetworks(n.key)}
                      accessibilityRole="radio"
                      accessibilityLabel={n.label}
                      accessibilityState={{ selected, checked: selected }}
                      style={[styles.optionRow, i < NETWORK_CHOICES.length - 1 && divider]}
                    >
                      <Ionicons
                        name={selected ? 'radio-button-on' : 'radio-button-off'}
                        size={22}
                        color={selected ? themeColor : subText}
                      />
                      <Text style={[styles.rowLabel, styles.flex, { color: primaryText }]}>{n.label}</Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          </>
        ) : null}

        <Text style={[styles.footerHint, { color: subText }]}>
          The largest file size from Settings → Storage and data still applies.
          View once media never downloads by itself.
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
  sectionCard: {
    borderRadius: 18,
    overflow: 'hidden',
    shadowOpacity: 0.04,
    shadowOffset: { width: 0, height: 4 },
    shadowRadius: 10,
    elevation: 2,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 14,
    gap: 14,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 14,
  },
  rowIconWrap: {
    width: 42, height: 42, borderRadius: 14,
    alignItems: 'center', justifyContent: 'center',
  },
  rowLabel: { fontFamily: 'Roboto-SemiBold', fontSize: 15, lineHeight: 20 },
  rowSub: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 2 },
  footerHint: {
    fontFamily: 'Roboto-Regular',
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 17,
    paddingHorizontal: 24,
    marginTop: 6,
  },
});
