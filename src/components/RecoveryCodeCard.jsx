/**
 * Step 34 — the one place a recovery code is shown (signup, recovery with a
 * code, "New recovery code" in Settings). Copy, Share and the
 * "I have saved it" tick; the parent owns the code (memory only — never
 * logged, never stored) and decides what Continue does.
 */
import React, { useCallback, useState } from 'react';
import { Platform, Pressable, Share, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';

export default function RecoveryCodeCard({
  code, userName, appName = 'TalksTry', saved, onToggleSaved, colors,
}) {
  const [copied, setCopied] = useState(false);
  const { accent, primaryText, secondaryText, codeBg } = colors;

  const copy = useCallback(async () => {
    if (!code) return;
    try { await Clipboard.setStringAsync(code); setCopied(true); } catch (_) { /* */ }
  }, [code]);

  const share = useCallback(async () => {
    if (!code) return;
    try {
      await Share.share({ message: `${appName} recovery code${userName ? ` for @${userName}` : ''}: ${code}` });
    } catch (_) { /* cancelled */ }
  }, [code, userName, appName]);

  return (
    <View>
      <View style={[styles.codeBox, { backgroundColor: codeBg }]}>
        <Text selectable style={[styles.codeText, { color: primaryText }]} accessibilityLabel="Recovery code">
          {code}
        </Text>
      </View>
      <View style={styles.codeActions}>
        <TouchableOpacity onPress={copy} activeOpacity={0.75} accessibilityRole="button" accessibilityLabel="Copy code"
          style={[styles.btn, { borderColor: accent }]}>
          <Ionicons name={copied ? 'checkmark' : 'copy-outline'} size={18} color={accent} />
          <Text style={[styles.btnText, { color: accent }]}>{copied ? 'Copied' : 'Copy'}</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={share} activeOpacity={0.75} accessibilityRole="button" accessibilityLabel="Share code"
          style={[styles.btn, { borderColor: accent }]}>
          <Ionicons name="share-outline" size={18} color={accent} />
          <Text style={[styles.btnText, { color: accent }]}>Share</Text>
        </TouchableOpacity>
      </View>
      <Pressable onPress={onToggleSaved} accessibilityRole="checkbox"
        accessibilityState={{ checked: Boolean(saved) }} accessibilityLabel="I have saved my recovery code"
        style={styles.tickRow}>
        <Ionicons name={saved ? 'checkbox' : 'square-outline'} size={22} color={saved ? accent : secondaryText} />
        <Text style={[styles.tickText, { color: primaryText }]}>I have saved my recovery code</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  codeBox: { borderRadius: 14, paddingVertical: 22, paddingHorizontal: 16, alignItems: 'center' },
  codeText: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 22, letterSpacing: 2, textAlign: 'center' },
  codeActions: { flexDirection: 'row', gap: 12, marginTop: 16 },
  btn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderWidth: 1.5, borderRadius: 25, height: 46, gap: 8 },
  btnText: { fontFamily: 'Roboto-Medium', fontSize: 14.5 },
  tickRow: { flexDirection: 'row', alignItems: 'center', marginTop: 24, paddingVertical: 6 },
  tickText: { fontFamily: 'Roboto-Regular', fontSize: 15, marginLeft: 10, flex: 1 },
});
