/**
 * Step 39 — "Save your location on calls?" (location consent handoff §1).
 *
 * Same text as the web (chat-website CallLocationConsent.jsx). Two buttons of
 * equal weight, nothing pre-ticked; back = no answer. The OS location prompt
 * comes only AFTER "Allow" (while-in-use). Shown once per launch while the
 * account's answer is `not_asked` (ChatList, takeCallLocationConsentPrompt), and from
 * Settings → Privacy when the switch is turned on (route param fromSettings).
 */
import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../contexts/ThemeContext';
import { saveCallLocationConsent } from '../utils/callLocationConsent';
import { ensurePermission, PERMISSION_IDS } from '../features/permissions/ensurePermission';

const POINTS = [
  { icon: 'time-outline', title: 'When', text: 'Only at the moment you make or answer a call, on any device where you use TalksTry. Never between calls.' },
  { icon: 'shield-checkmark-outline', title: 'Why', text: 'Safety: to look into fraud, threats and misuse of calls.' },
  { icon: 'people-outline', title: 'Who sees it', text: 'TalksTry administrators and, if an organisation manages your account, its administrators. The people you call never see it.' },
  { icon: 'settings-outline', title: null, text: 'You can change this at any time in Settings → Privacy. Saved locations stay with the call record until it is deleted or your account is.' },
];

export default function CallLocationConsent({ navigation }) {
  const { theme, isDarkMode } = useTheme();
  const insets = useSafeAreaInsets();
  const [busy, setBusy] = useState(null); // 'allow' | 'decline'

  const answer = useCallback(async (granted) => {
    if (busy) return;
    setBusy(granted ? 'allow' : 'decline');
    const r = await saveCallLocationConsent(granted);
    if (!r.ok) {
      setBusy(null);
      if (r.conflict) {
        Alert.alert('Please review again', 'This notice was updated. Read it again and choose.');
      } else {
        Alert.alert(r.offline ? 'You are offline' : 'Could not save', r.offline
          ? 'Connect to the internet and try again.' : 'Please try again.');
      }
      return;
    }
    if (granted) {
      // Only now the OS prompt (while-in-use). A "no" there is fine: calls work
      // the same, just without a location.
      await ensurePermission(PERMISSION_IDS.LOCATION, {
        purpose: 'Allow location access so TalksTry can save where you are when you make or answer a call.',
      }).catch(() => false);
    }
    setBusy(null);
    navigation.goBack();
  }, [busy, navigation]);

  const bg = theme.colors.background;
  const primaryText = theme.colors.primaryTextColor;
  const subText = theme.colors.secondaryTextColor;
  const accent = theme.colors.themeColor;
  const cardBg = isDarkMode ? 'rgba(255,255,255,0.05)' : 'rgba(15,30,50,0.04)';

  return (
    <View style={[styles.root, { backgroundColor: bg, paddingTop: insets.top + 8, paddingBottom: Math.max(insets.bottom, 14) }]}>
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={[styles.badge, { backgroundColor: cardBg }]}>
          <Ionicons name="location-outline" size={34} color={accent} />
        </View>
        <Text style={[styles.title, { color: primaryText }]} accessibilityRole="header">Save your location on calls?</Text>
        <Text style={[styles.lead, { color: subText }]}>
          If you allow it, TalksTry stores where you are when you use calls. Calls work the same either way.
        </Text>
        <View style={[styles.card, { backgroundColor: cardBg }]}>
          {POINTS.map((p) => (
            <View key={p.icon} style={styles.point}>
              <Ionicons name={p.icon} size={20} color={accent} style={styles.pointIcon} />
              <Text style={[styles.pointText, { color: primaryText }]}>
                {p.title ? <Text style={styles.pointTitle}>{`${p.title}: `}</Text> : null}
                {p.text}
              </Text>
            </View>
          ))}
        </View>
      </ScrollView>
      <View style={styles.buttons}>
        <TouchableOpacity
          onPress={() => answer(false)}
          disabled={Boolean(busy)}
          activeOpacity={0.7}
          style={[styles.btn, { borderColor: accent }]}
          accessibilityRole="button"
          accessibilityLabel="Not now"
        >
          {busy === 'decline' ? <ActivityIndicator color={accent} /> : <Text style={[styles.btnText, { color: accent }]}>Not now</Text>}
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => answer(true)}
          disabled={Boolean(busy)}
          activeOpacity={0.7}
          style={[styles.btn, { borderColor: accent }]}
          accessibilityRole="button"
          accessibilityLabel="Allow"
        >
          {busy === 'allow' ? <ActivityIndicator color={accent} /> : <Text style={[styles.btnText, { color: accent }]}>Allow</Text>}
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 20 },
  scroll: { paddingTop: 24, paddingBottom: 16 },
  badge: { width: 68, height: 68, borderRadius: 34, alignItems: 'center', justifyContent: 'center', alignSelf: 'center', marginBottom: 18 },
  title: { fontFamily: 'Roboto-Bold', fontSize: 23, textAlign: 'center', letterSpacing: -0.2 },
  lead: { fontFamily: 'Roboto-Regular', fontSize: 15, lineHeight: 21, textAlign: 'center', marginTop: 10 },
  card: { borderRadius: 14, padding: 14, marginTop: 22, gap: 14 },
  point: { flexDirection: 'row', alignItems: 'flex-start' },
  pointIcon: { marginRight: 12, marginTop: 1 },
  pointText: { flex: 1, fontFamily: 'Roboto-Regular', fontSize: 14.5, lineHeight: 20 },
  pointTitle: { fontFamily: 'Roboto-Medium' },
  buttons: { flexDirection: 'row', gap: 12, paddingTop: 10 },
  // Equal weight on purpose (handoff §1): same size, same outline style.
  btn: { flex: 1, height: 48, borderRadius: 24, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  btnText: { fontFamily: 'Roboto-Medium', fontSize: 16 },
});
