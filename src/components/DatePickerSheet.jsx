// Month calendar bottom sheet — pure JS (no native date picker in this app).
// mode 'single': pick one day (Go to date). mode 'range': pick From then To
// (search date filter). Days after `maxDate` are disabled.
import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme, onColorFor } from '../contexts/ThemeContext';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEK = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

const dayKey = (d) => (d ? new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() : null);
const sod = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const fmt = (d) => (d ? `${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)} ${d.getFullYear()}` : '—');

// 6×7 grid of Date|null for the month containing `month`.
const monthGrid = (month) => {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < first.getDay(); i += 1) cells.push(null);
  for (let d = 1; d <= days; d += 1) cells.push(new Date(month.getFullYear(), month.getMonth(), d));
  while (cells.length % 7) cells.push(null);
  return cells;
};

export default function DatePickerSheet({
  visible, mode = 'single', title, initialDate, initialRange, maxDate, onCancel, onConfirm, confirmLabel,
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const c = theme.colors;
  const accent = c.themeColor;
  const onAccent = onColorFor ? onColorFor(accent) : '#fff';
  const max = useMemo(() => sod(maxDate ? new Date(maxDate) : new Date()), [maxDate, visible]);

  const [month, setMonth] = useState(() => sod(new Date()));
  const [single, setSingle] = useState(null);
  const [from, setFrom] = useState(null);
  const [to, setTo] = useState(null);

  useEffect(() => {
    if (!visible) return;
    if (mode === 'range') {
      const f = initialRange?.from ? sod(new Date(initialRange.from)) : null;
      const t = initialRange?.to ? sod(new Date(initialRange.to)) : null;
      setFrom(f); setTo(t);
      setMonth(new Date((t || f || max).getFullYear(), (t || f || max).getMonth(), 1));
    } else {
      const d = initialDate ? sod(new Date(initialDate)) : null;
      setSingle(d);
      setMonth(new Date((d || max).getFullYear(), (d || max).getMonth(), 1));
    }
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  const cells = useMemo(() => monthGrid(month), [month]);
  const canNext = new Date(month.getFullYear(), month.getMonth() + 1, 1) <= max;

  const pick = (d) => {
    if (!d || d > max) return;
    if (mode !== 'range') { setSingle(d); return; }
    // First tap (or after a full range) = From; second tap = To (swapped if earlier).
    if (!from || (from && to)) { setFrom(d); setTo(null); return; }
    if (d < from) { setTo(from); setFrom(d); } else setTo(d);
  };

  const fk = dayKey(from); const tk = dayKey(to); const sk = dayKey(single);
  const ready = mode === 'range' ? Boolean(from) : Boolean(single);

  const confirm = () => {
    if (!ready) return;
    if (mode === 'range') onConfirm?.({ from, to: to || from });
    else onConfirm?.(single);
  };

  return (
    <Modal visible={!!visible} transparent animationType="slide" onRequestClose={onCancel} statusBarTranslucent>
      <Pressable style={styles.scrim} onPress={onCancel} accessibilityLabel="Close date picker" />
      <View style={[styles.sheet, { backgroundColor: c.background, paddingBottom: 20 + (insets?.bottom || 0) }]}>
        <View style={[styles.grabber, { backgroundColor: c.placeHolderTextColor }]} />
        <Text style={[styles.title, { color: c.primaryTextColor }]}>{title || (mode === 'range' ? 'Choose dates' : 'Go to date')}</Text>

        {mode === 'range' ? (
          <View style={styles.rangeRow}>
            {[['From', from, !from || !!to], ['To', to, !!from && !to]].map(([label, val, active]) => (
              <View key={label} style={[styles.rangeBox, { borderColor: active ? accent : c.menuBackground, backgroundColor: c.menuBackground }]}>
                <Text style={[styles.rangeLabel, { color: c.placeHolderTextColor }]}>{label}</Text>
                <Text style={[styles.rangeValue, { color: c.primaryTextColor }]}>{fmt(val)}</Text>
              </View>
            ))}
          </View>
        ) : null}

        <View style={styles.monthRow}>
          <TouchableOpacity
            onPress={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
            style={styles.navBtn} accessibilityRole="button" accessibilityLabel="Previous month"
          >
            <Ionicons name="chevron-back" size={20} color={c.primaryTextColor} />
          </TouchableOpacity>
          <Text style={[styles.monthTitle, { color: c.primaryTextColor }]}>{MONTHS[month.getMonth()]} {month.getFullYear()}</Text>
          <TouchableOpacity
            onPress={() => canNext && setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
            style={[styles.navBtn, !canNext && styles.disabled]} disabled={!canNext}
            accessibilityRole="button" accessibilityLabel="Next month"
          >
            <Ionicons name="chevron-forward" size={20} color={c.primaryTextColor} />
          </TouchableOpacity>
        </View>

        <View style={styles.grid}>
          {WEEK.map((w, i) => (
            <Text key={`w${i}`} style={[styles.weekCell, { color: c.placeHolderTextColor }]}>{w}</Text>
          ))}
          {cells.map((d, i) => {
            if (!d) return <View key={`e${i}`} style={styles.cell} />;
            const k = dayKey(d);
            const future = d > max;
            const selected = mode === 'range' ? (k === fk || k === tk) : k === sk;
            const inRange = mode === 'range' && fk && tk && k > fk && k < tk;
            const isToday = k === dayKey(sod(new Date()));
            return (
              <TouchableOpacity
                key={k}
                style={styles.cell}
                onPress={() => pick(d)}
                disabled={future}
                accessibilityRole="button"
                accessibilityLabel={`${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`}
                accessibilityState={{ disabled: future, selected }}
              >
                <View style={[
                  styles.dayDot,
                  inRange && { backgroundColor: `${accent}33` },
                  selected && { backgroundColor: accent },
                  !selected && isToday && { borderWidth: 1, borderColor: accent },
                ]}>
                  <Text style={[
                    styles.dayText,
                    { color: selected ? onAccent : c.primaryTextColor },
                    future && styles.disabled,
                  ]}>
                    {d.getDate()}
                  </Text>
                </View>
              </TouchableOpacity>
            );
          })}
        </View>

        <View style={styles.actions}>
          <TouchableOpacity onPress={onCancel} style={styles.actionBtn} accessibilityRole="button" accessibilityLabel="Cancel">
            <Text style={[styles.actionText, { color: c.placeHolderTextColor }]}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={confirm} disabled={!ready}
            style={[styles.actionBtn, styles.primaryBtn, { backgroundColor: accent }, !ready && styles.disabled]}
            accessibilityRole="button" accessibilityLabel={confirmLabel || (mode === 'range' ? 'Apply' : 'Go')}
          >
            <Text style={[styles.actionText, { color: onAccent }]}>{confirmLabel || (mode === 'range' ? 'Apply' : 'Go')}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.4)' },
  sheet: { borderTopLeftRadius: 22, borderTopRightRadius: 22, paddingHorizontal: 18, paddingBottom: 28, paddingTop: 8 },
  grabber: { alignSelf: 'center', width: 38, height: 4, borderRadius: 2, opacity: 0.4, marginBottom: 10 },
  title: { fontSize: 17, fontFamily: 'Roboto-Medium', marginBottom: 12 },
  rangeRow: { flexDirection: 'row', gap: 10, marginBottom: 10 },
  rangeBox: { flex: 1, borderWidth: 1.5, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8 },
  rangeLabel: { fontSize: 11 },
  rangeValue: { fontSize: 15, fontFamily: 'Roboto-Medium', marginTop: 2 },
  monthRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 },
  monthTitle: { fontSize: 15, fontFamily: 'Roboto-Medium' },
  navBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  weekCell: { width: `${100 / 7}%`, textAlign: 'center', fontSize: 12, paddingVertical: 6 },
  cell: { width: `${100 / 7}%`, height: 44, alignItems: 'center', justifyContent: 'center' },
  dayDot: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  dayText: { fontSize: 15 },
  disabled: { opacity: 0.3 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 14 },
  actionBtn: { paddingHorizontal: 18, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  primaryBtn: { minWidth: 88 },
  actionText: { fontSize: 15, fontFamily: 'Roboto-Medium' },
});
