// "Chat lock" row on contact / group info (Step 31): opens ChatLockSettings.
import React, { memo } from 'react';
import { Pressable, View, Text, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

function ChatLockRow({ locked, onPress, accent, primaryText, subText, divider }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Chat lock"
      style={[styles.row, divider ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: divider } : null]}
    >
      <View style={[styles.icon, { backgroundColor: accent + '18' }]}>
        <Ionicons name={locked ? 'lock-closed-outline' : 'lock-open-outline'} size={19} color={accent} />
      </View>
      <View style={styles.body}>
        <Text style={[styles.label, { color: primaryText }]}>Chat lock</Text>
        <Text style={[styles.sub, { color: subText }]}>
          {locked ? 'On · hidden in Locked chats' : 'Off'}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={16} color={subText} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  icon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1 },
  label: { fontFamily: 'Roboto-Medium', fontSize: 15 },
  sub: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 1 },
});

export default memo(ChatLockRow);
