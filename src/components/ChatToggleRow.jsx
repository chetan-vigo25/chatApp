// One switch row of the chat settings on contact / group info (Step 28):
// Mute notifications, Pin chat, Archive chat.
import React, { memo } from 'react';
import { View, Text, Switch, StyleSheet } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

function ChatToggleRow({ icon, label, value, onChange, accent, primaryText, subText, isDarkMode, divider, disabled }) {
  return (
    <View style={[styles.row, divider ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: divider } : null]}>
      <View style={[styles.icon, { backgroundColor: accent + '18' }]}>
        <Ionicons name={icon} size={19} color={accent} />
      </View>
      <View style={styles.body}>
        <Text style={[styles.label, { color: primaryText }]}>{label}</Text>
        <Text style={[styles.sub, { color: subText }]}>{value ? 'On' : 'Off'}</Text>
      </View>
      <Switch
        value={Boolean(value)}
        onValueChange={onChange}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ false: isDarkMode ? '#3A4A54' : '#D1D7DB', true: accent + '99' }}
        thumbColor={value ? accent : (isDarkMode ? '#cfd6da' : '#ffffff')}
        ios_backgroundColor={isDarkMode ? '#3A4A54' : '#D1D7DB'}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 12 },
  icon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  body: { flex: 1 },
  label: { fontFamily: 'Roboto-Medium', fontSize: 15 },
  sub: { fontFamily: 'Roboto-Regular', fontSize: 12, marginTop: 1 },
});

export default memo(ChatToggleRow);
