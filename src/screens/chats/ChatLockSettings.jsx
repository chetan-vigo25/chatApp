/**
 * Step 31 — "Chat lock" for one chat: lock it, or (when locked) change the
 * password, turn the fingerprint shortcut on/off, remove the lock, or reset a
 * forgotten password with an SMS code (or the account password, when the
 * server offers it).
 *
 * Reached from contact / group info ("Chat lock" row), the chat-list long-press
 * menu ("Lock chat", view: 'set') and the lock prompt ("Forgot password?",
 * view: 'forgot'). Route params: { chatId, title?, view? }.
 *
 * Passwords live only in this screen's state while typed: never logged, never
 * stored except behind the fingerprint (services/chatLockVault, SecureStore).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, BackHandler, Platform, Pressable, ScrollView, StatusBar, StyleSheet, Switch, Text,
  TextInput, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../contexts/ThemeContext';
import useChatLockState from '../../hooks/useChatLockState';
import {
  lockChat, changeChatLockPassword, removeChatLock, sendChatLockOtp, resetChatLock, verifyChatLock,
  getChatLockRecovery, refreshChatLocks, CHAT_LOCK_MAX,
} from '../../services/chatLockStore';
import {
  canUseChatLockBiometrics, loadChatVaultIndex, hasSavedChatPassword, saveChatPassword, forgetChatPassword,
  subscribeChatVault,
} from '../../services/chatLockVault';
import { lockErrorText, newLockPasswordError, otpDestinationText } from '../../utils/chatLockGate';

const BIO_NAME = Platform.OS === 'ios' ? 'Face ID' : 'fingerprint';
const RESEND_AFTER_S = 30;

// Server lockout (TOO_MANY_ATTEMPTS): a visible countdown, inputs disabled.
function useWait() {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!until) return undefined;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= until) { setUntil(0); clearInterval(t); }
    }, 1000);
    return () => clearInterval(t);
  }, [until]);
  const left = until ? Math.max(0, Math.ceil((until - now) / 1000)) : 0;
  const start = useCallback((secs) => {
    if (!secs) return;
    setNow(Date.now());
    setUntil(Date.now() + secs * 1000);
  }, []);
  return [left, start];
}

function Field({ c, label, value, onChange, secure = true, numeric = false, autoFocus, editable, onSubmit, error }) {
  return (
    <View style={[styles.inputWrap, { borderColor: error ? c.danger : c.borderColor, backgroundColor: c.surface }]}>
      <TextInput
        value={value}
        onChangeText={onChange}
        placeholder={label}
        placeholderTextColor={c.placeHolderTextColor}
        secureTextEntry={secure}
        keyboardType={numeric ? 'number-pad' : 'default'}
        autoFocus={autoFocus}
        autoCapitalize="none"
        autoCorrect={false}
        textContentType={numeric ? 'oneTimeCode' : 'password'}
        maxLength={numeric ? 8 : CHAT_LOCK_MAX}
        editable={editable}
        onSubmitEditing={onSubmit}
        returnKeyType="done"
        accessibilityLabel={label}
        style={[styles.input, { color: c.primaryTextColor }]}
      />
    </View>
  );
}

function PrimaryButton({ c, label, onPress, disabled, busy, danger }) {
  const off = disabled || busy;
  return (
    <Pressable
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[styles.button, { backgroundColor: off ? c.disabledSurface : (danger ? c.danger : c.themeColor) }]}
    >
      {busy
        ? <ActivityIndicator color={c.onAccent} />
        : <Text style={[styles.buttonText, { color: off ? c.disabledText : c.onAccent }]}>{label}</Text>}
    </Pressable>
  );
}

function MenuRow({ c, icon, label, sub, onPress, danger, right, divider }) {
  return (
    <Pressable
      onPress={onPress}
      disabled={!onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={[styles.menuRow, divider ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.borderColor } : null]}
    >
      <Ionicons name={icon} size={21} color={danger ? c.danger : c.themeColor} />
      <View style={styles.menuBody}>
        <Text style={[styles.menuLabel, { color: danger ? c.danger : c.primaryTextColor }]}>{label}</Text>
        {sub ? <Text style={[styles.menuSub, { color: c.secondaryTextColor }]}>{sub}</Text> : null}
      </View>
      {right || (onPress ? <Ionicons name="chevron-forward" size={16} color={c.placeHolderTextColor} /> : null)}
    </Pressable>
  );
}

export default function ChatLockSettings({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  const c = theme.colors;
  const params = route?.params || {};
  const chatId = params.chatId ? String(params.chatId) : '';
  const title = params.title || '';
  const { locked } = useChatLockState(chatId);
  const entryView = (params.view === 'set' && locked) ? 'home' : (params.view || (locked ? 'home' : 'set'));
  const [view, setView] = useState(entryView);

  // Form state (cleared on every view change).
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [pw3, setPw3] = useState('');
  const [otp, setOtp] = useState('');
  const [useBio, setUseBio] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [otpSentAt, setOtpSentAt] = useState(0);
  const [otpTo, setOtpTo] = useState(null);
  const [forgotMode, setForgotMode] = useState('otp'); // 'otp' | 'account'
  const [, setTick] = useState(0);
  const [waitLeft, startWait] = useWait();
  const blocked = waitLeft > 0;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const bioAvailable = canUseChatLockBiometrics();
  const [saved, setSaved] = useState(hasSavedChatPassword(chatId));
  useEffect(() => {
    loadChatVaultIndex().then(() => { if (mounted.current) setSaved(hasSavedChatPassword(chatId)); });
    return subscribeChatVault(() => { if (mounted.current) setSaved(hasSavedChatPassword(chatId)); });
  }, [chatId]);
  useEffect(() => { refreshChatLocks(); }, []);
  const recovery = getChatLockRecovery();

  const go = useCallback((next) => {
    setPw(''); setPw2(''); setPw3(''); setOtp(''); setError(null); setNotice(null); setBusy(false);
    setView(next);
  }, []);

  const close = useCallback(() => {
    try { if (navigation.canGoBack()) navigation.goBack(); } catch (_) { /* */ }
  }, [navigation]);

  // Back from a sub-view returns to the menu (unless we entered on it).
  const back = useCallback(() => {
    if (view !== entryView && view !== 'home' && locked) { go('home'); return true; }
    close();
    return true;
  }, [view, entryView, locked, go, close]);
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', back);
    return () => sub.remove();
  }, [back]);

  // The lock changed under us (another device, or our own action).
  useEffect(() => {
    if (!locked && view !== 'set' && !busy) {
      // Removed elsewhere while on a locked-only view: offer to lock again.
      if (view === 'forgot' || view === 'home' || view === 'change' || view === 'remove' || view === 'bio') go('set');
    }
  }, [locked]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resend timer for the SMS code (UI only; nothing is polled).
  const resendLeft = otpSentAt ? Math.max(0, RESEND_AFTER_S - Math.floor((Date.now() - otpSentAt) / 1000)) : 0;
  useEffect(() => {
    if (!otpSentAt || resendLeft <= 0) return undefined;
    const t = setTimeout(() => setTick((n) => n + 1), 1000);
    return () => clearTimeout(t);
  });

  const fail = useCallback((res, action) => {
    if (!mounted.current) return;
    setBusy(false);
    if (res?.errorCode === 'TOO_MANY_ATTEMPTS') startWait(res.retryAfterSeconds || 300);
    setError({ ...res, action });
  }, [startWait]);

  // ── actions ──────────────────────────────────────────────────────────────
  const doLock = useCallback(async () => {
    const bad = newLockPasswordError(pw, pw2);
    if (bad) { setError({ errorCode: bad }); return; }
    setBusy(true); setError(null);
    const res = await lockChat(chatId, pw);
    if (!res.ok) {
      fail(res.errorCode === 'INVALID_PASSWORD' ? { errorCode: 'PASSWORD_LENGTH' } : res, 'lock the chat');
      return;
    }
    if (useBio && bioAvailable) {
      await saveChatPassword(chatId, pw).catch(() => false); // opt-in only; the lock is set either way
    }
    if (mounted.current) { setBusy(false); close(); }
  }, [pw, pw2, chatId, useBio, bioAvailable, fail, close]);

  const doChange = useCallback(async () => {
    if (!pw) { setError({ errorCode: 'INVALID_PASSWORD' }); return; }
    const bad = newLockPasswordError(pw2, pw3, pw);
    if (bad) { setError({ errorCode: bad }); return; }
    setBusy(true); setError(null);
    const res = await changeChatLockPassword(chatId, pw, pw2);
    if (!res.ok) { fail(res, 'change the password'); return; }
    if (hasSavedChatPassword(chatId)) {
      // The fingerprint copy must follow; if it can't (prompt cancelled), drop
      // it rather than keep the old password behind the fingerprint.
      const ok = await saveChatPassword(chatId, pw2).catch(() => false);
      if (!ok) await forgetChatPassword(chatId);
    }
    if (!mounted.current) return;
    go('home');
    setNotice('Password changed.');
  }, [pw, pw2, pw3, chatId, fail, go]);

  const doRemove = useCallback(async () => {
    if (!pw) { setError({ errorCode: 'INVALID_PASSWORD' }); return; }
    setBusy(true); setError(null);
    const res = await removeChatLock(chatId, pw);
    if (!res.ok) { fail(res, 'remove the lock'); return; }
    if (mounted.current) { setBusy(false); close(); }
  }, [pw, chatId, fail, close]);

  const doBioOn = useCallback(async () => {
    if (!pw) { setError({ errorCode: 'INVALID_PASSWORD' }); return; }
    setBusy(true); setError(null);
    const res = await verifyChatLock(chatId, pw, { open: false });
    if (!res.ok) { fail(res, 'check the password'); return; }
    const ok = await saveChatPassword(chatId, pw).catch(() => false);
    if (!ok) { fail({}, `turn on ${BIO_NAME} unlock`); return; }
    if (!mounted.current) return;
    go('home');
    setNotice(`${BIO_NAME === 'fingerprint' ? 'Fingerprint' : BIO_NAME} unlock is on.`);
  }, [pw, chatId, fail, go]);

  const doBioOff = useCallback(async () => {
    await forgetChatPassword(chatId);
    if (mounted.current) setNotice(`${BIO_NAME === 'fingerprint' ? 'Fingerprint' : BIO_NAME} unlock is off.`);
  }, [chatId]);

  const doSendOtp = useCallback(async () => {
    setBusy(true); setError(null); setNotice(null);
    const res = await sendChatLockOtp(chatId);
    if (!res.ok) { fail(res, 'send the code'); return; }
    if (!mounted.current) return;
    setBusy(false);
    setOtpSentAt(Date.now());
    setOtpTo(res.otpTo || null);
    setOtp('');
    setNotice(res.otpTo ? `Code sent to ${res.otpTo}.` : 'Code sent.');
  }, [chatId, fail]);

  const doReset = useCallback(async () => {
    const viaAccount = forgotMode === 'account';
    if (viaAccount ? !pw : !otp.trim()) {
      setError({ errorCode: viaAccount ? 'INVALID_PASSWORD' : 'OTP_REQUIRED' });
      return;
    }
    setBusy(true); setError(null);
    const res = await resetChatLock(chatId, viaAccount ? { accountPassword: pw } : { otp: otp.trim() });
    if (!res.ok) { fail(res, 'reset the lock'); return; }
    if (mounted.current) { setBusy(false); close(); }
  }, [forgotMode, pw, otp, chatId, fail, close]);

  // ── rendering ────────────────────────────────────────────────────────────
  const errText = blocked
    ? lockErrorText({ errorCode: 'TOO_MANY_ATTEMPTS', retryAfterSeconds: waitLeft })
    : (error ? lockErrorText(error) : null);
  const errEl = errText ? (
    <Text style={[styles.error, { color: c.danger }]} accessibilityLiveRegion="polite">{errText}</Text>
  ) : null;
  const noticeEl = notice && !errText ? (
    <Text style={[styles.notice, { color: c.themeColor }]} accessibilityLiveRegion="polite">{notice}</Text>
  ) : null;
  const can = !busy && !blocked;

  const headerTitle = {
    set: 'Lock chat',
    home: 'Chat lock',
    change: 'Change password',
    remove: 'Remove lock',
    bio: `Unlock with ${BIO_NAME}`,
    forgot: 'Forgot password',
  }[view] || 'Chat lock';

  let body = null;
  if (view === 'set') {
    body = (
      <>
        <Intro c={c} icon="lock-closed" title={title ? `Lock "${title}"` : 'Lock this chat'}
          text="Locked chats move to “Locked chats” at the top of your chat list. Their name, messages and media are hidden, and their notifications say only “New message”." />
        <Field c={c} label="New password" value={pw} onChange={setPw} autoFocus editable={can} />
        <Field c={c} label="Confirm password" value={pw2} onChange={setPw2} editable={can} onSubmit={doLock} />
        <Text style={[styles.hint, { color: c.secondaryTextColor }]}>4 to 64 characters. You'll need it on every device.</Text>
        {bioAvailable ? (
          <View style={styles.bioRow}>
            <Ionicons name="finger-print" size={20} color={c.iconColor} />
            <Text style={[styles.bioRowText, { color: c.primaryTextColor }]}>{`Unlock with ${BIO_NAME}`}</Text>
            <Switch value={useBio} onValueChange={setUseBio} accessibilityLabel={`Unlock with ${BIO_NAME}`}
              trackColor={{ true: c.themeColor }} />
          </View>
        ) : null}
        {errEl}
        <PrimaryButton c={c} label="Lock chat" onPress={doLock} disabled={!can || !pw || !pw2} busy={busy} />
      </>
    );
  } else if (view === 'home') {
    body = (
      <>
        <Intro c={c} icon="lock-closed" title="This chat is locked"
          text="It's hidden in “Locked chats” and asks for its password every time it's opened." />
        {noticeEl}
        <View style={[styles.card, { backgroundColor: c.surface }]}>
          <MenuRow c={c} icon="key-outline" label="Change password" onPress={() => go('change')} />
          {bioAvailable ? (
            <MenuRow c={c} icon="finger-print" label={`Unlock with ${BIO_NAME}`} sub={saved ? 'On' : 'Off'} divider
              right={(
                <Switch value={saved} accessibilityLabel={`Unlock with ${BIO_NAME}`} trackColor={{ true: c.themeColor }}
                  onValueChange={(v) => (v ? go('bio') : doBioOff())} />
              )} />
          ) : null}
          <MenuRow c={c} icon="help-circle-outline" label="Forgot password?" onPress={() => go('forgot')} divider />
          <MenuRow c={c} icon="lock-open-outline" label="Remove lock" onPress={() => go('remove')} danger divider />
        </View>
      </>
    );
  } else if (view === 'change') {
    body = (
      <>
        <Field c={c} label="Current password" value={pw} onChange={setPw} autoFocus editable={can} />
        <Field c={c} label="New password" value={pw2} onChange={setPw2} editable={can} />
        <Field c={c} label="Confirm new password" value={pw3} onChange={setPw3} editable={can} onSubmit={doChange} />
        <Text style={[styles.hint, { color: c.secondaryTextColor }]}>4 to 64 characters.</Text>
        {errEl}
        <PrimaryButton c={c} label="Change password" onPress={doChange} disabled={!can || !pw || !pw2 || !pw3} busy={busy} />
      </>
    );
  } else if (view === 'remove') {
    body = (
      <>
        <Intro c={c} icon="lock-open-outline" title="Remove the lock?"
          text="The chat goes back to your chat list and its notifications show the name and message again." />
        <Field c={c} label="Current password" value={pw} onChange={setPw} autoFocus editable={can} onSubmit={doRemove} />
        {errEl}
        <PrimaryButton c={c} label="Remove lock" onPress={doRemove} disabled={!can || !pw} busy={busy} danger />
      </>
    );
  } else if (view === 'bio') {
    body = (
      <>
        <Intro c={c} icon="finger-print" title={`Unlock with ${BIO_NAME}`}
          text={`Enter the chat password once. After that, ${BIO_NAME} opens this chat.`} />
        <Field c={c} label="Current password" value={pw} onChange={setPw} autoFocus editable={can} onSubmit={doBioOn} />
        {errEl}
        <PrimaryButton c={c} label="Turn on" onPress={doBioOn} disabled={!can || !pw} busy={busy} />
      </>
    );
  } else if (view === 'forgot') {
    const otpOk = recovery ? recovery.otp !== false : true;
    const accOk = recovery?.accountPassword === true;
    const mode = forgotMode === 'account' && accOk ? 'account' : (otpOk ? 'otp' : (accOk ? 'account' : 'otp'));
    body = (
      <>
        <Intro c={c} icon="help-circle-outline" title="Reset the chat lock"
          text="This removes the lock. Your messages stay. You can lock the chat again with a new password." />
        {accOk && otpOk ? (
          <View style={styles.segment}>
            {[['otp', 'SMS code'], ['account', 'Account password']].map(([k, l]) => (
              <Pressable key={k} onPress={() => { setForgotMode(k); setError(null); setPw(''); setOtp(''); }}
                accessibilityRole="button" accessibilityLabel={l}
                style={[styles.segBtn, { borderColor: c.themeColor, backgroundColor: mode === k ? c.themeColor : 'transparent' }]}>
                <Text style={[styles.segText, { color: mode === k ? c.onAccent : c.themeColor }]}>{l}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {mode === 'otp' ? (
          <>
            <Text style={[styles.hint, { color: c.secondaryTextColor }]}>
              {otpDestinationText(otpTo || recovery?.otpTo)}
            </Text>
            {otpSentAt ? (
              <Field c={c} label="Code from SMS" value={otp} onChange={(t) => setOtp(t.replace(/\D/g, ''))}
                secure={false} numeric autoFocus editable={can} onSubmit={doReset} />
            ) : null}
            {noticeEl}
            {errEl}
            {otpSentAt ? (
              <>
                <PrimaryButton c={c} label="Reset lock" onPress={doReset} disabled={!can || !otp} busy={busy} />
                <Pressable onPress={doSendOtp} disabled={!can || resendLeft > 0} accessibilityRole="button"
                  accessibilityLabel="Resend code" style={styles.linkBtn}>
                  <Text style={[styles.linkText, { color: (can && resendLeft <= 0) ? c.themeColor : c.disabledText }]}>
                    {resendLeft > 0 ? `Resend code in ${resendLeft}s` : 'Resend code'}
                  </Text>
                </Pressable>
              </>
            ) : (
              <PrimaryButton c={c} label="Send code" onPress={doSendOtp} disabled={!can} busy={busy} />
            )}
          </>
        ) : (
          <>
            <Field c={c} label="Account password" value={pw} onChange={setPw} autoFocus editable={can} onSubmit={doReset} />
            {errEl}
            <PrimaryButton c={c} label="Reset lock" onPress={doReset} disabled={!can || !pw} busy={busy} />
          </>
        )}
      </>
    );
  }

  return (
    // RootNavigator's SafeAreaView already applies the insets.
    <View style={[styles.root, { backgroundColor: c.background }]}>
      <StatusBar barStyle={isDarkMode ? 'light-content' : 'dark-content'} />
      <View style={styles.header}>
        <Pressable onPress={back} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back" style={styles.backBtn}>
          <Ionicons name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'} size={24} color={c.primaryTextColor} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: c.primaryTextColor }]} numberOfLines={1}>{headerTitle}</Text>
      </View>
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        {body}
      </ScrollView>
    </View>
  );
}

function Intro({ c, icon, title, text }) {
  return (
    <View style={styles.intro}>
      <View style={[styles.lockCircle, { backgroundColor: c.surface }]}>
        <Ionicons name={icon} size={30} color={c.themeColor} />
      </View>
      <Text style={[styles.title, { color: c.primaryTextColor }]}>{title}</Text>
      <Text style={[styles.sub, { color: c.secondaryTextColor }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, height: 56 },
  backBtn: { padding: 8 },
  headerTitle: { flex: 1, fontSize: 18, fontWeight: '600', marginLeft: 8 },
  body: { paddingHorizontal: 24, paddingTop: 16, paddingBottom: 40 },
  intro: { alignItems: 'center', marginBottom: 20 },
  lockCircle: { width: 68, height: 68, borderRadius: 34, alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  title: { fontSize: 19, fontWeight: '600', marginBottom: 6, textAlign: 'center' },
  sub: { fontSize: 14, textAlign: 'center', lineHeight: 20 },
  inputWrap: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, marginTop: 12 },
  input: { height: 48, fontSize: 16 },
  hint: { fontSize: 13, marginTop: 10 },
  error: { fontSize: 13, marginTop: 12 },
  notice: { fontSize: 14, marginBottom: 12, textAlign: 'center' },
  button: { height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginTop: 24 },
  buttonText: { fontSize: 16, fontWeight: '600' },
  bioRow: { flexDirection: 'row', alignItems: 'center', marginTop: 18 },
  bioRowText: { flex: 1, fontSize: 14, marginLeft: 10 },
  card: { borderRadius: 14, overflow: 'hidden' },
  menuRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 14 },
  menuBody: { flex: 1, marginLeft: 14 },
  menuLabel: { fontSize: 15, fontWeight: '500' },
  menuSub: { fontSize: 12, marginTop: 2 },
  segment: { flexDirection: 'row', gap: 10, marginBottom: 6 },
  segBtn: { flex: 1, borderWidth: 1, borderRadius: 18, paddingVertical: 8, alignItems: 'center' },
  segText: { fontSize: 14, fontWeight: '600' },
  linkBtn: { alignSelf: 'center', marginTop: 16, padding: 6 },
  linkText: { fontSize: 14, fontWeight: '600' },
});
