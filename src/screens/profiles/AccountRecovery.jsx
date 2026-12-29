/**
 * Step 34 — Settings › Privacy & account › Account recovery (APP_HANDOFF_2026-12-23 §2).
 *
 *   Recovery email:     email → recovery-email/send-code → 6-digit code → recovery-email/verify
 *   New recovery code:  account password → recovery-code → the new code, shown once
 *                       (the old code stops working)
 *
 * The profile's `email` + `isEmailVerified` say whether a recovery email is on
 * the account; after a verify the profile is refetched. Codes and passwords
 * live only in this screen's state: never logged, never stored.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, BackHandler, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput,
  TouchableOpacity, View,
} from 'react-native';
import { useDispatch, useSelector } from 'react-redux';
import { Ionicons, FontAwesome6 } from '@expo/vector-icons';
import { APP_TAG_NAME } from '@env';
import { useTheme } from '../../contexts/ThemeContext';
import RecoveryCodeCard from '../../components/RecoveryCodeCard';
import { profileDetail } from '../../Redux/Reducer/Profile/Profile.reducer';
import {
  sendRecoveryEmailCodeService, verifyRecoveryEmailService, newRecoveryCodeService,
} from '../../Redux/Services/Auth/Auth.Services';
import { normalizeEmail, isEmailLike, recoveryErrorText, OTP_LENGTH } from '../../utils/usernameRules';
import { markRecoveryEmailVerified } from '../../utils/recoveryEmailCard';

const APP_NAME = String(APP_TAG_NAME || 'TalksTry');
const RESEND_SECONDS = 60;
const PASSWORD_INPUT_MAX_CHARS = 80;

const errOf = (e, fallback) => ({
  code: e?.errorCode || (e?.network ? 'NETWORK' : null),
  retryAfterSeconds: e?.retryAfterSeconds,
  fallback,
});

export default function AccountRecovery({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  const dispatch = useDispatch();
  const profile = useSelector((state) => state.profile?.profileData);
  const userName = profile?.userName || '';
  const verifiedEmail = profile?.isEmailVerified && profile?.email ? String(profile.email) : null;

  // 'home' | 'email' | 'emailCode' | 'password' | 'code'
  const [view, setView] = useState(route?.params?.start === 'email' ? 'email' : 'home');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [newCode, setNewCode] = useState(null);
  const [savedTick, setSavedTick] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [cooldown, setCooldown] = useState(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const t = setTimeout(() => setCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const go = useCallback((v) => { setError(null); setView(v); }, []);
  const mail = normalizeEmail(email);

  // Back steps inside the screen; the one-time code view can only be left by Done.
  const back = useCallback(() => {
    if (busy) return true;
    if (view === 'code') return true;
    if (view === 'emailCode') { go('email'); setCode(''); return true; }
    if (view !== 'home') { go('home'); setPassword(''); return true; }
    return false;
  }, [view, busy, go]);

  useEffect(() => {
    const hw = BackHandler.addEventListener('hardwareBackPress', back);
    const unsub = navigation.addListener('beforeRemove', (e) => {
      if (view === 'home') return;
      // Only a Back (button / swipe) steps inside the flow; a reset or replace
      // (logout, a push opening a chat) must always go through.
      const t = e?.data?.action?.type;
      if (t !== 'GO_BACK' && t !== 'POP' && t !== 'POP_TO_TOP') return;
      e.preventDefault();
      back();
    });
    try { navigation.setOptions({ gestureEnabled: view === 'home' }); } catch (_) { /* */ }
    return () => { hw.remove(); unsub(); };
  }, [back, view, navigation]);

  const sendCode = useCallback(async (isResend) => {
    if (busy || !isEmailLike(mail) || (isResend && cooldown > 0)) return;
    setBusy(true); setError(null);
    try {
      await sendRecoveryEmailCodeService({ email: mail });
      if (!mounted.current) return;
      setBusy(false);
      setCooldown(RESEND_SECONDS);
      if (!isResend) { setCode(''); setView('emailCode'); }
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, "Couldn't send the code. Try again."));
    }
  }, [busy, mail, cooldown]);

  const verifyCode = useCallback(async () => {
    if (busy || code.length !== OTP_LENGTH) return;
    setBusy(true); setError(null);
    try {
      await verifyRecoveryEmailService({ email: mail, code });
      if (!mounted.current) return;
      markRecoveryEmailVerified();
      try { await dispatch(profileDetail()); } catch (_) { /* the row still says verified via notice */ }
      if (!mounted.current) return;
      setBusy(false);
      setCode('');
      setNotice(`${mail} is now your recovery email.`);
      setView('home');
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, "Couldn't verify the code. Try again."));
    }
  }, [busy, code, mail, dispatch]);

  const makeCode = useCallback(async () => {
    if (busy || !password) return;
    setBusy(true); setError(null);
    try {
      const data = await newRecoveryCodeService({ password });
      if (!mounted.current) return;
      setPassword('');
      setBusy(false);
      if (!data?.recoveryCode) { setError({ code: null, fallback: "The server didn't send a code. Try again." }); return; }
      setNewCode(String(data.recoveryCode));
      setSavedTick(false);
      setView('code');
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, "Couldn't make a new code. Try again."));
    }
  }, [busy, password]);

  const doneWithCode = useCallback(() => {
    if (!savedTick) return;
    setNewCode(null);
    setNotice('Your new recovery code is active. The old one no longer works.');
    setView('home');
  }, [savedTick]);

  // ── palette ────────────────────────────────────────────────────────────────
  const accent = theme.colors.themeColor;
  const primaryText = theme.colors.primaryTextColor;
  const subText = theme.colors.secondaryTextColor;
  const iconColor = theme.colors.iconColor;
  const pageBg = theme.colors.background;
  const errorColor = '#E5484D';
  const placeholderText = isDarkMode ? '#5E7280' : '#A6B0BD';
  const underlineIdle = isDarkMode ? '#2A3942' : '#D1D7DB';
  const disabledBtn = isDarkMode ? '#1F2C33' : '#D8DEE2';
  const disabledTxt = isDarkMode ? '#54656F' : '#9AA6AE';
  const codeBg = isDarkMode ? '#111B21' : '#F0F2F5';
  const sepClr = isDarkMode ? 'rgba(255,255,255,0.07)' : 'rgba(15,30,50,0.07)';

  const errorLine = error ? (
    <Text style={[styles.hint, styles.submitError, { color: errorColor }]} accessibilityLiveRegion="polite"
      accessibilityLabel="Recovery error">
      {recoveryErrorText(error.code, error)}
    </Text>
  ) : null;

  const cta = (label, onPress, enabled, a11y) => (
    <TouchableOpacity onPress={onPress} disabled={!enabled} activeOpacity={0.85}
      accessibilityRole="button" accessibilityLabel={a11y || label}
      style={[styles.cta, { backgroundColor: enabled ? accent : disabledBtn }]}>
      {busy ? <ActivityIndicator size="small" color="#fff" />
        : <Text style={[styles.ctaText, { color: enabled ? '#FFFFFF' : disabledTxt }]}>{label}</Text>}
    </TouchableOpacity>
  );

  const input = (props) => (
    <TextInput keyboardAppearance={isDarkMode ? 'dark' : 'light'} placeholderTextColor={placeholderText}
      autoCapitalize="none" autoCorrect={false} style={[styles.input, { color: primaryText }]} {...props} />
  );

  const row = (icon, label, subtitle, onPress, a11y, isLast) => (
    <View key={label}>
      <TouchableOpacity onPress={onPress} activeOpacity={0.6} style={styles.menuItem}
        accessibilityRole="button" accessibilityLabel={a11y || label}>
        <View style={styles.menuIconWrap}><Ionicons name={icon} size={23} color={iconColor} /></View>
        <View style={styles.menuTextWrap}>
          <Text style={[styles.menuLabel, { color: primaryText }]}>{label}</Text>
          {subtitle ? <Text numberOfLines={2} style={[styles.menuSubtitle, { color: subText }]}>{subtitle}</Text> : null}
        </View>
        <Ionicons name="chevron-forward" size={18} color={subText} />
      </TouchableOpacity>
      {!isLast ? <View style={[styles.separator, { backgroundColor: sepClr }]} /> : null}
    </View>
  );

  const titles = {
    home: 'Account recovery', email: 'Recovery email', emailCode: 'Enter code', password: 'New recovery code',
    code: 'New recovery code',
  };

  let body = null;
  let bottom = null;
  if (view === 'home') {
    body = (
      <>
        <Text style={[styles.blurb, { color: subText }]}>
          {userName
            ? `If you forget your password, use these to get back into @${userName}.`
            : 'If you forget your password, use these to get back into your account.'}
        </Text>
        {notice ? (
          <View style={[styles.notice, { backgroundColor: accent + '18' }]} accessibilityLiveRegion="polite">
            <Ionicons name="checkmark-circle" size={18} color={accent} />
            <Text style={[styles.noticeText, { color: primaryText }]} accessibilityLabel="Recovery notice">{notice}</Text>
          </View>
        ) : null}
        <View style={[styles.sectionCard, { backgroundColor: pageBg }]}>
          {row('mail-outline', 'Recovery email',
            verifiedEmail ? `${verifiedEmail} · verified` : 'Not added. Add one to reset your password by email',
            () => { setEmail(''); setNotice(null); go('email'); }, 'Recovery email')}
          {row('key-outline', 'New recovery code', 'Make a new code. The old one stops working',
            () => { setPassword(''); setNotice(null); go('password'); }, 'New recovery code', true)}
        </View>
      </>
    );
  } else if (view === 'email') {
    body = (
      <>
        <Text style={[styles.blurb, { color: subText }]}>
          {verifiedEmail
            ? `Your recovery email is ${verifiedEmail}. Enter a new address to replace it.`
            : "We'll email a 6-digit code to check the address."}
        </Text>
        <Text style={[styles.label, { color: subText }]}>EMAIL</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          <Ionicons name="mail-outline" size={20} color={placeholderText} style={styles.inputIcon} />
          {input({
            placeholder: 'you@example.com', value: email, onChangeText: (v) => { setEmail(v); setError(null); },
            keyboardType: 'email-address', autoComplete: 'email', textContentType: 'emailAddress', maxLength: 254,
            returnKeyType: 'send', onSubmitEditing: () => sendCode(false), accessibilityLabel: 'Email',
          })}
        </View>
        {errorLine}
      </>
    );
    bottom = cta('SEND CODE', () => sendCode(false), isEmailLike(mail) && !busy, 'Send code');
  } else if (view === 'emailCode') {
    body = (
      <>
        <Text style={[styles.blurb, { color: subText }]}>
          {`Enter the 6-digit code we emailed to ${mail}. It can take a minute; check spam too.`}
        </Text>
        <Text style={[styles.label, { color: subText }]}>CODE</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          {input({
            placeholder: '6-digit code', value: code,
            onChangeText: (v) => { setCode(v.replace(/\D/g, '').slice(0, OTP_LENGTH)); setError(null); },
            keyboardType: 'number-pad', maxLength: OTP_LENGTH, autoComplete: 'one-time-code', textContentType: 'oneTimeCode',
            returnKeyType: 'done', onSubmitEditing: verifyCode, accessibilityLabel: 'Email code',
            style: [styles.input, styles.otpInput, { color: primaryText }],
          })}
        </View>
        {errorLine}
        <TouchableOpacity onPress={() => sendCode(true)} disabled={cooldown > 0 || busy} activeOpacity={0.7}
          style={styles.linkBtn} accessibilityRole="button" accessibilityLabel="Resend code">
          <Text style={[styles.linkText, { color: cooldown > 0 ? disabledTxt : accent }]}>
            {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
          </Text>
        </TouchableOpacity>
      </>
    );
    bottom = cta('VERIFY', verifyCode, code.length === OTP_LENGTH && !busy, 'Verify code');
  } else if (view === 'password') {
    body = (
      <>
        <Text style={[styles.blurb, { color: subText }]}>
          Enter your account password. You'll get a new recovery code and the old one will stop working.
        </Text>
        <Text style={[styles.label, { color: subText }]}>PASSWORD</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          <Ionicons name="lock-closed-outline" size={20} color={placeholderText} style={styles.inputIcon} />
          {input({
            placeholder: 'Your password', value: password, onChangeText: (v) => { setPassword(v); setError(null); },
            secureTextEntry: !showPassword, maxLength: PASSWORD_INPUT_MAX_CHARS, autoComplete: 'password',
            textContentType: 'password', returnKeyType: 'done', onSubmitEditing: makeCode, accessibilityLabel: 'Password',
          })}
          <TouchableOpacity onPress={() => setShowPassword((p) => !p)} hitSlop={10} style={styles.eyeBtn}
            accessibilityRole="button" accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}>
            <Ionicons name={showPassword ? 'eye-off-outline' : 'eye-outline'} size={22} color={placeholderText} />
          </TouchableOpacity>
        </View>
        {errorLine}
      </>
    );
    bottom = cta('MAKE NEW CODE', makeCode, Boolean(password) && !busy, 'Make new code');
  } else if (view === 'code') {
    body = (
      <>
        <Text style={[styles.blurb, { color: subText }]}>
          {'Your old recovery code no longer works. Keep this one somewhere safe. '}
          <Text style={{ fontFamily: 'Roboto-Medium', color: primaryText }}>It won't be shown again.</Text>
        </Text>
        <RecoveryCodeCard code={newCode} userName={userName} appName={APP_NAME} saved={savedTick}
          onToggleSaved={() => setSavedTick((v) => !v)} colors={{ accent, primaryText, secondaryText: subText, codeBg }} />
      </>
    );
    bottom = cta('DONE', doneWithCode, savedTick, 'Done');
  }

  return (
    <View style={[styles.container, { backgroundColor: pageBg }]}>
      <View style={styles.header}>
        {view !== 'code' ? (
          <TouchableOpacity onPress={() => { if (!back()) navigation.goBack(); }} activeOpacity={0.6}
            style={styles.headerBackBtn} accessibilityRole="button" accessibilityLabel="Back">
            <FontAwesome6 name="arrow-left" size={19} color={primaryText} />
          </TouchableOpacity>
        ) : <View style={styles.headerSpacer} />}
        <Text style={[styles.headerTitle, { color: primaryText }]}>{titles[view]}</Text>
        <View style={styles.headerSpacer} />
      </View>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}>
          {body}
        </ScrollView>
        {bottom ? <View style={styles.bottomArea}>{bottom}</View> : null}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 6, paddingBottom: 8, gap: 6 },
  headerBackBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, fontFamily: 'Roboto-Bold', fontSize: 22, letterSpacing: -0.3 },
  headerSpacer: { width: 40 },
  scrollContent: { paddingHorizontal: 16, paddingBottom: 40, paddingTop: 8 },
  blurb: { fontFamily: 'Roboto-Regular', fontSize: 14.5, lineHeight: 21, marginBottom: 20 },
  notice: { flexDirection: 'row', alignItems: 'center', borderRadius: 12, padding: 12, gap: 10, marginBottom: 16 },
  noticeText: { flex: 1, fontFamily: 'Roboto-Regular', fontSize: 14, lineHeight: 19 },
  sectionCard: { borderRadius: 14, overflow: 'hidden' },
  menuItem: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 14, gap: 16, minHeight: 58 },
  menuIconWrap: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
  menuTextWrap: { flex: 1 },
  menuLabel: { fontFamily: 'Roboto-Regular', fontSize: 16, lineHeight: 21 },
  menuSubtitle: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 2, lineHeight: 17 },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: 56 },
  label: { fontFamily: 'Roboto-Medium', fontSize: 12, letterSpacing: 0.8, marginBottom: 6 },
  inputRow: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 2, paddingBottom: 4 },
  inputIcon: { marginRight: 10 },
  input: { flex: 1, fontFamily: 'Roboto-Regular', fontSize: 17, paddingVertical: Platform.OS === 'ios' ? 10 : 6 },
  otpInput: { fontSize: 22, letterSpacing: 6 },
  eyeBtn: { paddingLeft: 8 },
  hint: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 6 },
  submitError: { marginTop: 18 },
  linkBtn: { paddingVertical: 16 },
  linkText: { fontFamily: 'Roboto-Medium', fontSize: 14.5 },
  bottomArea: { paddingHorizontal: 16, paddingBottom: 18, paddingTop: 8 },
  cta: { height: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontFamily: 'Roboto-Medium', fontSize: 15, letterSpacing: 1 },
});
