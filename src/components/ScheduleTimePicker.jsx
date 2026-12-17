import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import {
  View, Text, TouchableOpacity, Modal, StyleSheet, ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// 12-hour format data
const HOURS_12 = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];

const pad = (n) => String(n).padStart(2, '0');

// The server refuses a past scheduleTime; keep a margin so the default is
// still in the future by the time the user taps Schedule.
const MIN_LEAD_MS = 60000;
// Fixed row geometry so the columns can scroll the selection into view.
const ITEM_H = 36;
const ITEM_STRIDE = ITEM_H + 2; // + marginVertical 1 top/bottom
const SCROLL_H = 150;
const offsetFor = (index) => Math.max(0, index * ITEM_STRIDE - (SCROLL_H - ITEM_STRIDE) / 2);
const DEFAULT_LEAD_MIN = 5;

// Default slot: now + DEFAULT_LEAD_MIN, rounded UP to the next 5-minute mark.
// Computed on every open — the picker stays mounted for the whole chat, so a
// mount-time default was stale (and usually already in the past).
const defaultSlot = () => {
  const d = new Date(Date.now() + DEFAULT_LEAD_MIN * 60000);
  const extra = (5 - (d.getMinutes() % 5)) % 5;
  d.setMinutes(d.getMinutes() + extra, 0, 0);
  const today = new Date();
  const dayIndex = Math.round(
    (new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000,
  );
  const h = d.getHours();
  return { day: Math.max(0, Math.min(6, dayIndex)), hour: h % 12 || 12, minute: d.getMinutes(), period: h >= 12 ? 'PM' : 'AM' };
};

export default function ScheduleTimePicker({ visible, onClose, onSchedule, theme }) {
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const [selectedDay, setSelectedDay] = useState(0);
  // Store in 12h format internally
  const [selectedHour, setSelectedHour] = useState(12);
  const [selectedMinute, setSelectedMinute] = useState(0);
  const [selectedPeriod, setSelectedPeriod] = useState('AM');
  // Edge-to-edge: the sheet draws under the Android navigation bar / iOS home
  // indicator, which hid the Cancel / Schedule buttons. Pad by the real inset.
  const insets = useSafeAreaInsets();
  const hourScrollRef = useRef(null);
  const minuteScrollRef = useRef(null);

  useEffect(() => {
    if (!visible) return undefined;
    const slot = defaultSlot();
    setOpenedAt(Date.now());
    setSelectedDay(slot.day);
    setSelectedHour(slot.hour);
    setSelectedMinute(slot.minute);
    setSelectedPeriod(slot.period);
    // The columns mount with the modal; scroll once they have laid out.
    const t = setTimeout(() => {
      hourScrollRef.current?.scrollTo({ y: offsetFor(HOURS_12.indexOf(slot.hour)), animated: false });
      minuteScrollRef.current?.scrollTo({ y: offsetFor(MINUTES.indexOf(slot.minute)), animated: false });
    }, 60);
    return () => clearTimeout(t);
  }, [visible]);

  const days = useMemo(() => {
    const result = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(openedAt);
      d.setDate(d.getDate() + i);
      result.push({
        index: i,
        label: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString('en', { weekday: 'short', month: 'short', day: 'numeric' }),
        date: d,
      });
    }
    return result;
  }, [openedAt]);

  // Convert 12h to 24h for scheduling
  const get24Hour = () => {
    let h24 = selectedHour;
    if (selectedPeriod === 'AM') {
      if (h24 === 12) h24 = 0;
    } else {
      if (h24 !== 12) h24 += 12;
    }
    return h24;
  };

  const isValidTime = useMemo(() => {
    const scheduled = new Date(days[selectedDay].date);
    const h24 = selectedPeriod === 'AM' ? (selectedHour === 12 ? 0 : selectedHour) : (selectedHour === 12 ? 12 : selectedHour + 12);
    scheduled.setHours(h24, selectedMinute, 0, 0);
    return scheduled.getTime() > Date.now() + MIN_LEAD_MS;
  }, [selectedDay, selectedHour, selectedMinute, selectedPeriod, days]);

  const handleConfirm = useCallback(() => {
    const scheduled = new Date(days[selectedDay].date);
    const h24 = get24Hour();
    scheduled.setHours(h24, selectedMinute, 0, 0);
    // Re-check at tap time: the picker may have sat open past the slot.
    if (scheduled.getTime() <= Date.now() + MIN_LEAD_MS) return;
    onSchedule(scheduled.toISOString());
    onClose();
  }, [selectedDay, selectedHour, selectedMinute, selectedPeriod, days, onSchedule, onClose]);

  if (!visible) return null;

  const bg = theme?.colors?.menuSurface || '#202323';
  const textColor = theme?.colors?.primaryTextColor || '#E9EDEF';
  const subColor = theme?.colors?.placeHolderTextColor || '#8696A0';
  const accent = theme?.colors?.themeColor || '#03b0a2';

  return (
    <Modal
      transparent
      visible={visible}
      animationType="fade"
      onRequestClose={onClose}
      statusBarTranslucent
      navigationBarTranslucent
    >
      <TouchableOpacity activeOpacity={1} onPress={onClose} style={styles.overlay}>
        <TouchableOpacity activeOpacity={1} style={[styles.container, { backgroundColor: bg, paddingBottom: Math.max(insets.bottom, 12) + 16 }]}>
          {/* Header */}
          <View style={styles.header}>
            <Ionicons name="time-outline" size={22} color={accent} />
            <Text style={[styles.title, { color: textColor }]}>Schedule Message</Text>
          </View>

          {/* Day selector */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.dayScroll}>
            {days.map((day) => (
              <TouchableOpacity
                key={day.index}
                onPress={() => setSelectedDay(day.index)}
                style={[
                  styles.dayChip,
                  selectedDay === day.index ? { backgroundColor: accent } : { backgroundColor: accent + '15' },
                ]}
              >
                <Text style={[
                  styles.dayText,
                  { color: selectedDay === day.index ? '#fff' : accent },
                ]}>{day.label}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>

          {/* Time picker — 12h format */}
          <View style={styles.timeRow}>
            {/* Hour (1-12) */}
            <View style={styles.timeCol}>
              <Text style={[styles.timeLabel, { color: subColor }]}>Hour</Text>
              <ScrollView ref={hourScrollRef} style={styles.timeScroll} showsVerticalScrollIndicator={false}>
                {HOURS_12.map((h) => (
                  <TouchableOpacity
                    key={h}
                    onPress={() => setSelectedHour(h)}
                    style={[styles.timeItem, selectedHour === h && { backgroundColor: accent + '20' }]}
                  >
                    <Text style={[
                      styles.timeItemText,
                      { color: selectedHour === h ? accent : textColor },
                      selectedHour === h && { fontFamily: 'Roboto-SemiBold' },
                    ]}>{h}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>

            <Text style={[styles.timeSeparator, { color: textColor }]}>:</Text>

            {/* Minute */}
            <View style={styles.timeCol}>
              <Text style={[styles.timeLabel, { color: subColor }]}>Min</Text>
              <ScrollView ref={minuteScrollRef} style={styles.timeScroll} showsVerticalScrollIndicator={false}>
                {MINUTES.map((m) => (
                  <TouchableOpacity
                    key={m}
                    onPress={() => setSelectedMinute(m)}
                    style={[styles.timeItem, selectedMinute === m && { backgroundColor: accent + '20' }]}
                  >
                    <Text style={[
                      styles.timeItemText,
                      { color: selectedMinute === m ? accent : textColor },
                      selectedMinute === m && { fontFamily: 'Roboto-SemiBold' },
                    ]}>{pad(m)}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>

            {/* AM/PM */}
            <View style={[styles.timeCol, { width: 60 }]}>
              <Text style={[styles.timeLabel, { color: subColor }]}>{' '}</Text>
              <View style={styles.periodWrap}>
                {['AM', 'PM'].map((p) => (
                  <TouchableOpacity
                    key={p}
                    onPress={() => setSelectedPeriod(p)}
                    style={[
                      styles.periodBtn,
                      selectedPeriod === p ? { backgroundColor: accent } : { backgroundColor: accent + '15' },
                    ]}
                  >
                    <Text style={[
                      styles.periodText,
                      { color: selectedPeriod === p ? '#fff' : accent },
                    ]}>{p}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          </View>

          {/* Preview */}
          <Text style={[styles.preview, { color: isValidTime ? subColor : '#E5484D' }]}>
            {days[selectedDay].label} at {selectedHour}:{pad(selectedMinute)} {selectedPeriod}
            {isValidTime ? '' : ' — pick a time in the future'}
          </Text>

          {/* Actions */}
          <View style={styles.actions}>
            <TouchableOpacity onPress={onClose} style={styles.cancelBtn}>
              <Text style={[styles.cancelText, { color: subColor }]}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleConfirm}
              disabled={!isValidTime}
              style={[styles.confirmBtn, { backgroundColor: isValidTime ? accent : accent + '40' }]}
            >
              <Ionicons name="time-outline" size={16} color="#fff" style={{ marginRight: 6 }} />
              <Text style={styles.confirmText}>Schedule</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </TouchableOpacity>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1, justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  container: {
    borderTopLeftRadius: 20, borderTopRightRadius: 20,
    paddingTop: 20, paddingBottom: 28,
    paddingHorizontal: 12,
  },
  header: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 16,
  },
  title: { fontFamily: 'Roboto-SemiBold', fontSize: 18 },
  dayScroll: { marginBottom: 16, flexGrow: 0 },
  dayChip: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, marginRight: 8,
  },
  dayText: { fontFamily: 'Roboto-Medium', fontSize: 13 },
  timeRow: {
    flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'center',
    marginBottom: 12,
  },
  timeCol: { alignItems: 'center', width: 70 },
  timeLabel: { fontFamily: 'Roboto-Medium', fontSize: 11, marginBottom: 6, textTransform: 'uppercase' },
  timeScroll: { height: SCROLL_H },
  timeItem: {
    height: ITEM_H, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 8, marginVertical: 1,
  },
  timeItemText: { fontFamily: 'Roboto-Regular', fontSize: 16, textAlign: 'center' },
  timeSeparator: { fontFamily: 'Roboto-SemiBold', fontSize: 24, marginHorizontal: 6, marginTop: 26 },
  periodWrap: { gap: 6, marginTop: 8 },
  periodBtn: {
    paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, alignItems: 'center',
  },
  periodText: { fontFamily: 'Roboto-SemiBold', fontSize: 14 },
  preview: { fontFamily: 'Roboto-Medium', fontSize: 13, textAlign: 'center', marginBottom: 16 },
  actions: {
    flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 12, marginTop: 4,
  },
  cancelBtn: { paddingVertical: 12, paddingHorizontal: 20 },
  cancelText: { fontFamily: 'Roboto-Medium', fontSize: 15 },
  confirmBtn: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, paddingHorizontal: 24, borderRadius: 24,
    elevation: 3,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.2, shadowRadius: 4,
  },
  confirmText: { fontFamily: 'Roboto-SemiBold', fontSize: 15, color: '#fff' },
});