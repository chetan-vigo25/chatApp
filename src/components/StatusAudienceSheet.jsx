/**
 * StatusAudienceSheet — "Visible to" picker for posting / resharing a status
 * (Step 23). Same options and texts as the web app:
 *   My contacts · My contacts except… · Only share with… · Close friends ·
 *   Everyone I chat with   + an "Allow sharing" switch.
 *
 * One Modal with two pages (options → people picker) — never a Modal inside a
 * Modal. The people list is the existing registered-contacts store
 * (ContactDatabase), like the conference "Add people" sheet, plus the people
 * you have a 1:1 chat with — an install that never synced its phonebook (e.g.
 * contacts permission off) would otherwise show an empty picker.
 *
 * Props:
 *   visible, onClose
 *   audienceState   — from useStatusAudience()
 *   allowSharing, onAllowSharing
 *   title           — sheet title (default "Visible to")
 *   children        — optional block above the options (reshare caption)
 *   footer          — optional block at the bottom (reshare button + error)
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Modal, View, Text, TouchableOpacity, FlatList, StyleSheet, ScrollView,
  ActivityIndicator, Switch, Image, Keyboard, Dimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSelector } from 'react-redux';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../contexts/ThemeContext';
import { useAuth } from '../contexts/AuthContext';
import ContactDatabase from '../services/ContactDatabase';
import { hiddenHandleLabel } from '../services/contactNameStore';
import { toSecureMediaUri } from '../utils/mediaService';
import AppSearchBar from './AppSearchBar';
import { AUDIENCE_OPTIONS, audienceLabel } from '../utils/statusAudience';

const errText = (e, fallback) => {
  if (typeof e === 'string' && e) return e;
  return e?.response?.data?.message || e?.message || fallback;
};

function useKeyboardHeight() {
  const [kb, setKb] = useState(0);
  useEffect(() => {
    const SCREEN_H = Dimensions.get('screen').height;
    const show = Keyboard.addListener('keyboardDidShow', (e) => {
      const y = e?.endCoordinates?.screenY;
      setKb(Number.isFinite(y) ? Math.max(0, SCREEN_H - y) : (e?.endCoordinates?.height || 0));
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => setKb(0));
    return () => { show.remove(); hide.remove(); };
  }, []);
  return kb;
}

function Avatar({ uri, name, size = 40 }) {
  const [failed, setFailed] = useState(false);
  const letter = String(name || '?').replace(/^@/, '').trim().charAt(0).toUpperCase() || '?';
  if (uri && !failed) {
    return (
      <Image
        source={{ uri }}
        onError={() => setFailed(true)}
        style={[styles.avatar, { width: size, height: size, borderRadius: size / 2 }]}
      />
    );
  }
  return (
    <View style={[styles.avatar, styles.avatarLetter, { width: size, height: size, borderRadius: size / 2 }]}>
      {/^[0-9+]/.test(letter)
        ? <Ionicons name="person" size={size * 0.5} color="#fff" />
        : <Text style={styles.avatarLetterText}>{letter}</Text>}
    </View>
  );
}

function PeoplePicker({ option, initialIds, onSave, onBack, colors }) {
  const { user } = useAuth();
  const myId = user?._id ? String(user._id) : null;
  const chats = useSelector((st) => st.chat?.chatsData);
  const [contactRows, setContactRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(() => new Set((initialIds || []).map(String)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    ContactDatabase.loadRegisteredContacts()
      .catch(() => [])
      .then((list) => {
        if (!alive) return;
        const seen = new Set();
        const mapped = (list || [])
          .filter((r) => r && (r.user_id || r.userId))
          .map((r) => {
            const id = String(r.user_id || r.userId);
            const hidden = hiddenHandleLabel(id, r);
            const img = r.profile_image || r.profileImage || null;
            return {
              id,
              name: hidden || r.full_name || r.fullName || r.name || r.phone_number || 'Unknown',
              phone: hidden ? null : (r.phone_number || r.phoneNumber || null),
              avatar: img ? toSecureMediaUri(img) : null,
            };
          })
          .filter((r) => r.id !== myId && !seen.has(r.id) && seen.add(r.id))
          .sort((a, b) => a.name.localeCompare(b.name));
        setContactRows(mapped);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [myId]);

  // Registered contacts first, then 1:1 chat peers not already listed.
  const rows = useMemo(() => {
    const seen = new Set(contactRows.map((r) => r.id));
    const extra = [];
    (Array.isArray(chats) ? chats : []).forEach((c) => {
      if (!c || c.chatType === 'group' || c.isSelfChat || c.isBroadcast || c.isBusinessSender) return;
      const id = c.peerUserId ? String(c.peerUserId) : '';
      if (!id || id === myId || seen.has(id)) return;
      seen.add(id);
      const hidden = hiddenHandleLabel(id, c) || (c.hideContact && c.userName ? `@${c.userName}` : null);
      extra.push({
        id,
        name: hidden || c.chatName || c.mobileNumber || 'Unknown',
        phone: hidden ? null : (c.mobileNumber || null),
        avatar: c.chatAvatar ? toSecureMediaUri(c.chatAvatar) : null,
      });
    });
    extra.sort((a, b) => a.name.localeCompare(b.name));
    return [...contactRows, ...extra];
  }, [contactRows, chats, myId]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => r.name.toLowerCase().includes(q) || (r.phone || '').includes(q));
  }, [rows, query]);

  const toggle = useCallback((id) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const save = useCallback(async () => {
    setSaving(true);
    setError('');
    try {
      await onSave([...selected]);
    } catch (e) {
      setError(errText(e, "Couldn't save the list"));
    } finally {
      setSaving(false);
    }
  }, [onSave, selected]);

  return (
    <View style={styles.pickerWrap}>
      <View style={styles.pickerHead}>
        <TouchableOpacity onPress={onBack} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={22} color={colors.txt} />
        </TouchableOpacity>
        <View style={styles.pickerTitleWrap}>
          <Text style={[styles.title, styles.titleInline, { color: colors.txt }]} numberOfLines={1}>{option.pickTitle}</Text>
          <Text style={[styles.sub, { color: colors.sub }]}>{selected.size} selected</Text>
        </View>
      </View>
      <AppSearchBar
        style={styles.search}
        placeholder="Search contacts…"
        value={query}
        onChangeText={setQuery}
      />
      {loading || !filtered.length ? (
        <View style={styles.empty}>
          {loading ? <ActivityIndicator color={colors.brand} /> : (
            <Text style={[styles.sub, { color: colors.sub }]}>
              {query ? 'No contacts found' : 'No contacts on the app yet.'}
            </Text>
          )}
        </View>
      ) : (
        <FlatList
          data={filtered}
          keyExtractor={(r) => r.id}
          style={styles.list}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          renderItem={({ item }) => {
            const on = selected.has(item.id);
            return (
              <TouchableOpacity
                style={styles.personRow}
                onPress={() => toggle(item.id)}
                activeOpacity={0.7}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={item.name}
              >
                <Avatar uri={item.avatar} name={item.name} />
                <View style={styles.personText}>
                  <Text style={[styles.personName, { color: colors.txt }]} numberOfLines={1}>{item.name}</Text>
                  {item.phone ? <Text style={[styles.sub, { color: colors.sub }]} numberOfLines={1}>{item.phone}</Text> : null}
                </View>
                <View style={[styles.check, on ? { backgroundColor: colors.brand, borderColor: colors.brand } : { borderColor: colors.sub }]}>
                  {on ? <Ionicons name="checkmark" size={14} color="#fff" /> : null}
                </View>
              </TouchableOpacity>
            );
          }}
        />
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <TouchableOpacity
        style={[styles.primaryBtn, { backgroundColor: colors.brand, opacity: saving ? 0.6 : 1 }]}
        onPress={save}
        disabled={saving}
        accessibilityLabel="Done"
      >
        {saving ? <ActivityIndicator color="#fff" /> : <Text style={styles.primaryBtnText}>Done</Text>}
      </TouchableOpacity>
    </View>
  );
}

export default function StatusAudienceSheet({
  visible, onClose, audienceState, allowSharing, onAllowSharing,
  title = 'Visible to', children = null, footer = null,
}) {
  const { theme, isDarkMode } = useTheme();
  const insets = useSafeAreaInsets();
  const kb = useKeyboardHeight();
  const [picking, setPicking] = useState(null);
  const { audience, setVisibility, setPeople } = audienceState;

  useEffect(() => { if (!visible) setPicking(null); }, [visible]);

  const colors = {
    bg: isDarkMode ? '#111B21' : '#FFFFFF',
    txt: isDarkMode ? '#E9EDEF' : '#111B21',
    sub: isDarkMode ? '#8696A0' : '#667781',
    line: isDarkMode ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)',
    brand: theme.colors.themeColor,
  };

  const choose = (opt) => {
    if (opt.listKey) { setPicking(opt); return; }
    setVisibility(opt.id);
  };

  const countFor = (opt) => {
    if (!opt.listKey) return null;
    const n = audience[opt.listKey]?.length || 0;
    if (opt.id === 'closeFriends') return `${n} ${n === 1 ? 'person' : 'people'}`;
    return audience.visibility === opt.id && n ? `${n} ${n === 1 ? 'person' : 'people'}` : null;
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={picking ? () => setPicking(null) : onClose} statusBarTranslucent>
      <View style={styles.scrim}>
        <TouchableOpacity style={styles.scrimTap} activeOpacity={1} onPress={onClose} accessibilityLabel="Close" />
        <View style={[styles.sheet, { backgroundColor: colors.bg, paddingBottom: Math.max(insets.bottom, 12) + kb }]}>
          <View style={styles.grabber} />
          {picking ? (
            <PeoplePicker
              option={picking}
              initialIds={audience[picking.listKey]}
              colors={colors}
              onBack={() => setPicking(null)}
              onSave={async (ids) => { await setPeople(picking, ids); setPicking(null); }}
            />
          ) : (
            <ScrollView
              keyboardShouldPersistTaps="handled"
              bounces={false}
              showsVerticalScrollIndicator={false}
            >
              <Text style={[styles.title, { color: colors.txt }]}>{title}</Text>
              {typeof children === 'function' ? children(colors) : children}
              {children ? <Text style={[styles.sectionLabel, { color: colors.sub }]}>Visible to</Text> : null}
              {AUDIENCE_OPTIONS.map((opt) => {
                const on = audience.visibility === opt.id;
                const count = countFor(opt);
                return (
                  <TouchableOpacity
                    key={opt.id}
                    style={[styles.optRow, { borderBottomColor: colors.line }]}
                    onPress={() => choose(opt)}
                    activeOpacity={0.7}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={opt.label}
                  >
                    <Ionicons name={opt.icon} size={20} color={on ? colors.brand : colors.sub} />
                    <View style={styles.optText}>
                      <Text style={[styles.optLabel, { color: colors.txt }]}>{opt.label}</Text>
                      {count ? <Text style={[styles.sub, { color: colors.sub }]}>{count}</Text> : null}
                    </View>
                    {opt.listKey ? <Ionicons name="chevron-forward" size={16} color={colors.sub} style={styles.chev} /> : null}
                    <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={22} color={on ? colors.brand : colors.sub} />
                  </TouchableOpacity>
                );
              })}
              <View style={styles.shareRow}>
                <View style={styles.shareText}>
                  <Text style={[styles.optLabel, { color: colors.txt }]}>Allow sharing</Text>
                  <Text style={[styles.sub, { color: colors.sub }]}>People who can see this can reshare or forward it</Text>
                </View>
                <Switch
                  value={!!allowSharing}
                  onValueChange={onAllowSharing}
                  trackColor={{ true: colors.brand }}
                  accessibilityLabel="Allow sharing"
                />
              </View>
              {footer || (
                <TouchableOpacity style={[styles.primaryBtn, { backgroundColor: colors.brand }]} onPress={onClose} accessibilityLabel="Done">
                  <Text style={styles.primaryBtnText}>Done · {audienceLabel(audience)}</Text>
                </TouchableOpacity>
              )}
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}

export { errText as statusAudienceErrText };

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'flex-end' },
  scrimTap: { flex: 1 },
  sheet: {
    maxHeight: '86%', borderTopLeftRadius: 20, borderTopRightRadius: 20,
    paddingHorizontal: 16, paddingTop: 6,
  },
  grabber: {
    alignSelf: 'center', width: 40, height: 4.5, borderRadius: 3,
    backgroundColor: 'rgba(128,128,128,0.45)', marginTop: 6, marginBottom: 12,
  },
  title: { fontSize: 18, fontFamily: 'Roboto-SemiBold', marginBottom: 8 },
  titleInline: { marginBottom: 0 },
  sectionLabel: { fontSize: 12, marginTop: 12, marginBottom: 2 },
  sub: { fontSize: 12.5, marginTop: 1 },
  optRow: {
    flexDirection: 'row', alignItems: 'center', paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  optText: { flex: 1, marginLeft: 14 },
  optLabel: { fontSize: 15.5, fontFamily: 'Roboto-Regular' },
  chev: { marginRight: 8 },
  shareRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14 },
  shareText: { flex: 1, marginRight: 12 },
  primaryBtn: {
    marginTop: 10, marginBottom: 4, height: 48, borderRadius: 24,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16,
  },
  primaryBtnText: { color: '#fff', fontSize: 15, fontFamily: 'Roboto-SemiBold' },
  pickerWrap: { height: Dimensions.get('window').height * 0.7 },
  pickerHead: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  pickerTitleWrap: { flex: 1, marginLeft: 14 },
  search: { marginBottom: 6 },
  list: { flex: 1 },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  personRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 9 },
  personText: { flex: 1, marginLeft: 12 },
  personName: { fontSize: 15.5 },
  check: {
    width: 22, height: 22, borderRadius: 11, borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  },
  avatar: { backgroundColor: '#ccc' },
  avatarLetter: { backgroundColor: '#6b7280', alignItems: 'center', justifyContent: 'center' },
  avatarLetterText: { color: '#fff', fontSize: 15, fontFamily: 'Roboto-SemiBold' },
  error: { color: '#f15c6d', fontSize: 12.5, marginTop: 6 },
});
