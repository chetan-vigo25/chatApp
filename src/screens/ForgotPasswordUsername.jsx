/**
 * Step 34 — "Forgot password?" on the username sign-in (APP_HANDOFF_2026-12-23 §2.7).
 *
 *   choose ─┬─ code:  username + recovery code + new password → POST user/auth/recover
 *           │         → the NEXT recovery code, shown once (the used one is dead)
 *           │         → sign in (username prefilled)
 *           └─ email: email → forgot-password {identifier} → 6-digit code
 *                     → verify-reset-otp → reset token → new password
 *                     → reset-password → sign in
 *
 * Codes, passwords and the reset token live only in this screen's state:
 * never logged, never stored.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, BackHandler, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text,
  TextInput, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { APP_TAG_NAME } from '@env';
import { useTheme } from '../contexts/ThemeContext';
import RecoveryCodeCard from '../components/RecoveryCodeCard';
import {
  recoverWithCodeService, forgotPasswordService, verifyResetOtpService, resetPasswordService, pickResetToken,
} from '../Redux/Services/Auth/Auth.Services';
import {
  normalizeUsername, signupPasswordError, normalizeRecoveryCode, looksLikeRecoveryCode, normalizeEmail,
  isEmailLike, recoveryErrorText, OTP_LENGTH, USERNAME_MAX,
} from '../utils/usernameRules';

const APP_NAME = String(APP_TAG_NAME || 'TalksTry');
const PASSWORD_INPUT_MAX_CHARS = 80;
const RESEND_SECONDS = 60;

const errOf = (e, fallback) => ({
  code: e?.errorCode || (e?.network ? 'NETWORK' : null),
  retryAfterSeconds: e?.retryAfterSeconds,
  fallback,
});

export default function ForgotPasswordUsername({ navigation, route }) {
  const { theme, isDarkMode } = useTheme();
  // 'choose' | 'code' | 'newcode' | 'email' | 'otp' | 'reset' | 'done'
  const [view, setView] = useState('choose');
  const [username, setUsername] = useState(String(route?.params?.username || ''));
  const [recoveryCode, setRecoveryCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [pwTouched, setPwTouched] = useState(false);
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [resetToken, setResetToken] = useState(null);
  const [nextCode, setNextCode] = useState(null);
  const [savedTick, setSavedTick] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [cooldown, setCooldown] = useState(0);
  const leavingRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    if (cooldown <= 0) return undefined;
    const t = setTimeout(() => setCooldown((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(t);
  }, [cooldown]);

  const uname = normalizeUsername(username);
  const mail = normalizeEmail(email);
  const pwErr = signupPasswordError(password, view === 'code' ? uname : null);
  const confirmMismatch = !pwErr && confirm.length > 0 && confirm !== password;
  const showPwErr = password.length > 0 && pwErr && (pwTouched || pwErr === 'PASSWORD_TOO_LONG' || pwErr === 'PASSWORD_IS_USERNAME');
  const passwordReady = !pwErr && confirm === password;

  const go = useCallback((v) => { setError(null); setView(v); }, []);

  const toSignIn = useCallback((name) => {
    leavingRef.current = true;
    setNextCode(null); setPassword(''); setConfirm(''); setResetToken(null); setOtp(''); setRecoveryCode('');
    // Back to the sign-in this flow came from (prefilled); popTo replaces this screen if it isn't there.
    navigation.popTo('LoginEmail', name ? { username: name } : {}, { merge: true });
  }, [navigation]);

  // Back inside the flow steps back a view; the one-time code view can't be left by Back.
  const back = useCallback(() => {
    if (busy) return true;
    switch (view) {
      case 'code': case 'email': go('choose'); return true;
      case 'otp': go('email'); setOtp(''); return true;
      case 'reset': go('otp'); return true;
      case 'newcode': return true;
      case 'done': toSignIn(null); return true;
      default: return false;
    }
  }, [view, busy, go, toSignIn]);

  useEffect(() => {
    const hw = BackHandler.addEventListener('hardwareBackPress', back);
    const unsub = navigation.addListener('beforeRemove', (e) => {
      if (leavingRef.current || view === 'choose') return;
      // Only a Back (button / swipe) steps inside the flow; a reset or replace
      // (logout, a push opening a chat) must always go through.
      const t = e?.data?.action?.type;
      if (t !== 'GO_BACK' && t !== 'POP' && t !== 'POP_TO_TOP') return;
      e.preventDefault();
      back();
    });
    try { navigation.setOptions({ gestureEnabled: view === 'choose' }); } catch (_) { /* */ }
    return () => { hw.remove(); unsub(); };
  }, [back, view, navigation]);

  // ── recovery code ──────────────────────────────────────────────────────────
  const canRecover = Boolean(uname && looksLikeRecoveryCode(recoveryCode) && passwordReady && !busy);
  const submitRecover = useCallback(async () => {
    if (!canRecover) return;
    setBusy(true); setError(null);
    try {
      const data = await recoverWithCodeService({
        userName: uname, recoveryCode: normalizeRecoveryCode(recoveryCode), newPassword: password,
      });
      if (!mounted.current) return;
      setPassword(''); setConfirm(''); setRecoveryCode('');
      setNextCode(data?.recoveryCode ? String(data.recoveryCode) : null);
      setSavedTick(false);
      setBusy(false);
      setView('newcode');
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, "Couldn't reset the password. Try again."));
    }
  }, [canRecover, uname, recoveryCode, password]);

  // ── email ──────────────────────────────────────────────────────────────────
  const sendEmailCode = useCallback(async (isResend) => {
    if (busy || !isEmailLike(mail) || (isResend && cooldown > 0)) return;
    setBusy(true); setError(null);
    try {
      await forgotPasswordService({ identifier: mail });
      if (!mounted.current) return;
      setBusy(false);
      setCooldown(RESEND_SECONDS);
      if (!isResend) { setOtp(''); setView('otp'); }
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, "Couldn't send the code. Try again."));
    }
  }, [busy, mail, cooldown]);

  const verifyOtp = useCallback(async () => {
    if (busy || otp.length !== OTP_LENGTH) return;
    setBusy(true); setError(null);
    try {
      const data = await verifyResetOtpService({ identifier: mail, otp });
      if (!mounted.current) return;
      const token = pickResetToken(data);
      setBusy(false);
      if (!token) { setError({ code: null, fallback: "Couldn't verify the code. Try again." }); return; }
      setResetToken(token);
      setPassword(''); setConfirm(''); setPwTouched(false);
      setView('reset');
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, 'That code is not correct or has expired.'));
    }
  }, [busy, otp, mail]);

  const canReset = Boolean(resetToken && passwordReady && !busy);
  const submitReset = useCallback(async () => {
    if (!canReset) return;
    setBusy(true); setError(null);
    try {
      await resetPasswordService({ identifier: mail, resetToken, newPassword: password });
      if (!mounted.current) return;
      setPassword(''); setConfirm(''); setResetToken(null); setOtp('');
      setBusy(false);
      setView('done');
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      setError(errOf(e, "Couldn't change the password. Start again."));
    }
  }, [canReset, mail, resetToken, password]);

  // ── palette (LoginEmail's look) ─────────────────────────────────────────────
  const accent = isDarkMode ? theme.colors.themeColor : '#028578';
  const errorColor = '#E5484D';
  const bg = isDarkMode ? '#000000' : '#FFFFFF';
  const primaryText = isDarkMode ? '#E9EDEF' : '#111B21';
  const secondaryText = isDarkMode ? theme.colors.secondaryTextColor : '#54656F';
  const placeholderText = isDarkMode ? '#5E7280' : '#A6B0BD';
  const underlineIdle = isDarkMode ? '#2A3942' : '#D1D7DB';
  const disabledBtn = isDarkMode ? '#1F2C33' : '#D8DEE2';
  const disabledTxt = isDarkMode ? '#54656F' : '#9AA6AE';
  const codeBg = isDarkMode ? '#111B21' : '#F0F2F5';
  const cardBg = isDarkMode ? '#111B21' : '#F7F8FA';

  const field = (props) => (
    <TextInput keyboardAppearance={isDarkMode ? 'dark' : 'light'} placeholderTextColor={placeholderText}
      autoCapitalize="none" autoCorrect={false} style={[styles.input, { color: primaryText }]} {...props} />
  );

  const passwordFields = (onDone) => (
    <>
      <Text style={[styles.label, { color: secondaryText, marginTop: 22 }]}>NEW PASSWORD</Text>
      <View style={[styles.inputRow, { borderBottomColor: showPwErr ? errorColor : underlineIdle }]}>
        <Ionicons name="lock-closed-outline" size={20} color={showPwErr ? errorColor : placeholderText} style={styles.inputIcon} />
        {field({
          placeholder: 'At least 8 characters', value: password,
          onChangeText: (v) => { setPassword(v); setError(null); }, onBlur: () => setPwTouched(true),
          secureTextEntry: !showPassword, maxLength: PASSWORD_INPUT_MAX_CHARS,
          autoComplete: 'password-new', textContentType: 'newPassword', accessibilityLabel: 'New password',
        })}
        <TouchableOpacity onPress={() => setShowPassword((p) => !p)} hitSlop={10} style={styles.eyeBtn}
          accessibilityRole="button" accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}>
          <Ionicons name={showPassword ? 'eye-off-outline' : 'eye-outline'} size={22} color={placeholderText} />
        </TouchableOpacity>
      </View>
      {showPwErr ? <Text style={[styles.hint, { color: errorColor }]}>{recoveryErrorText(pwErr)}</Text> : null}
      <Text style={[styles.label, { color: secondaryText, marginTop: 22 }]}>CONFIRM NEW PASSWORD</Text>
      <View style={[styles.inputRow, { borderBottomColor: confirmMismatch ? errorColor : underlineIdle }]}>
        <Ionicons name="lock-closed-outline" size={20} color={confirmMismatch ? errorColor : placeholderText} style={styles.inputIcon} />
        {field({
          placeholder: 'Type it again', value: confirm, onChangeText: setConfirm,
          secureTextEntry: !showPassword, maxLength: PASSWORD_INPUT_MAX_CHARS, textContentType: 'newPassword',
          returnKeyType: 'done', onSubmitEditing: onDone, accessibilityLabel: 'Confirm new password',
        })}
      </View>
      {confirmMismatch && confirm.length >= password.length
        ? <Text style={[styles.hint, { color: errorColor }]}>{recoveryErrorText('PASSWORD_MISMATCH')}</Text> : null}
    </>
  );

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

  const titles = {
    choose: 'Forgot password', code: 'Recovery code', newcode: 'New recovery code', email: 'Recovery email',
    otp: 'Enter code', reset: 'New password', done: 'Password changed',
  };

  let body = null;
  let bottom = null;

  if (view === 'choose') {
    const option = (icon, title, sub, onPress, a11y) => (
      <TouchableOpacity onPress={onPress} activeOpacity={0.8} accessibilityRole="button" accessibilityLabel={a11y}
        style={[styles.option, { backgroundColor: cardBg }]}>
        <View style={[styles.optionIcon, { backgroundColor: accent + '18' }]}>
          <Ionicons name={icon} size={22} color={accent} />
        </View>
        <View style={styles.flex}>
          <Text style={[styles.optionTitle, { color: primaryText }]}>{title}</Text>
          <Text style={[styles.optionSub, { color: secondaryText }]}>{sub}</Text>
        </View>
        <Ionicons name="chevron-forward" size={20} color={secondaryText} />
      </TouchableOpacity>
    );
    body = (
      <>
        <Text style={[styles.heading, { color: primaryText }]}>Get back into your account</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>Choose how you want to set a new password.</Text>
        {option('key-outline', 'Use your recovery code', 'The code you saved when you created the account',
          () => go('code'), 'Use recovery code')}
        {option('mail-outline', 'Use your recovery email', 'Only if you added and verified an email in Settings',
          () => go('email'), 'Use recovery email')}
      </>
    );
  } else if (view === 'code') {
    body = (
      <>
        <Text style={[styles.heading, { color: primaryText }]}>Reset with your recovery code</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>
          After this you get a new recovery code. The one you use now stops working, and every device is signed out.
        </Text>
        <Text style={[styles.label, { color: secondaryText }]}>USERNAME</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          <Text style={[styles.at, { color: placeholderText }]}>@</Text>
          {field({
            placeholder: 'username', value: username, onChangeText: (v) => { setUsername(v.replace(/\s/g, '')); setError(null); },
            maxLength: USERNAME_MAX + 2, autoComplete: 'username', textContentType: 'username', accessibilityLabel: 'Username',
          })}
        </View>
        <Text style={[styles.label, { color: secondaryText, marginTop: 22 }]}>RECOVERY CODE</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          <Ionicons name="key-outline" size={20} color={placeholderText} style={styles.inputIcon} />
          {field({
            placeholder: 'xxxx-xxxx-xxxx-xxxx', value: recoveryCode,
            onChangeText: (v) => { setRecoveryCode(v); setError(null); }, maxLength: 40,
            autoComplete: 'off', importantForAutofill: 'no', accessibilityLabel: 'Recovery code input',
          })}
        </View>
        {passwordFields(submitRecover)}
        {errorLine}
      </>
    );
    bottom = cta('RESET PASSWORD', submitRecover, canRecover, 'Reset password');
  } else if (view === 'newcode') {
    body = (
      <>
        <View style={[styles.bigIcon, { backgroundColor: accent + '18' }]}>
          <Ionicons name="key-outline" size={30} color={accent} />
        </View>
        <Text style={[styles.heading, { color: primaryText }]}>Password changed. Save your new code</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>
          {'The recovery code you just used no longer works. This new code is now the way back in. '}
          <Text style={{ fontFamily: 'Roboto-Medium', color: primaryText }}>It won't be shown again.</Text>
        </Text>
        {nextCode ? (
          <RecoveryCodeCard code={nextCode} userName={uname} appName={APP_NAME} saved={savedTick}
            onToggleSaved={() => setSavedTick((v) => !v)} colors={{ accent, primaryText, secondaryText, codeBg }} />
        ) : (
          <Text style={[styles.blurb, { color: errorColor }]}>
            The server didn't send a new code. Sign in and make one in Settings › Privacy & account › Account recovery.
          </Text>
        )}
      </>
    );
    bottom = cta('CONTINUE TO SIGN IN', () => toSignIn(uname), !nextCode || savedTick, 'Continue to sign in');
  } else if (view === 'email') {
    body = (
      <>
        <Text style={[styles.heading, { color: primaryText }]}>Reset with your recovery email</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>
          {"We'll email a 6-digit code if this address is the verified recovery email of an account."}
        </Text>
        <Text style={[styles.label, { color: secondaryText }]}>EMAIL</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          <Ionicons name="mail-outline" size={20} color={placeholderText} style={styles.inputIcon} />
          {field({
            placeholder: 'you@example.com', value: email, onChangeText: (v) => { setEmail(v); setError(null); },
            keyboardType: 'email-address', autoComplete: 'email', textContentType: 'emailAddress', maxLength: 254,
            returnKeyType: 'send', onSubmitEditing: () => sendEmailCode(false), accessibilityLabel: 'Email',
          })}
        </View>
        {errorLine}
      </>
    );
    bottom = cta('SEND CODE', () => sendEmailCode(false), isEmailLike(mail) && !busy, 'Send code');
  } else if (view === 'otp') {
    body = (
      <>
        <Text style={[styles.heading, { color: primaryText }]}>Check your email</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>
          {`If ${mail} is a recovery email, a 6-digit code is on its way. It can take a minute; check spam too.`}
        </Text>
        <Text style={[styles.label, { color: secondaryText }]}>CODE</Text>
        <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
          {field({
            placeholder: '6-digit code', value: otp,
            onChangeText: (v) => { setOtp(v.replace(/\D/g, '').slice(0, OTP_LENGTH)); setError(null); },
            keyboardType: 'number-pad', maxLength: OTP_LENGTH, autoComplete: 'one-time-code', textContentType: 'oneTimeCode',
            returnKeyType: 'done', onSubmitEditing: verifyOtp, accessibilityLabel: 'Email code',
            style: [styles.input, styles.otpInput, { color: primaryText }],
          })}
        </View>
        {errorLine}
        <TouchableOpacity onPress={() => sendEmailCode(true)} disabled={cooldown > 0 || busy} activeOpacity={0.7}
          style={styles.linkBtn} accessibilityRole="button" accessibilityLabel="Resend code">
          <Text style={[styles.linkText, { color: cooldown > 0 ? disabledTxt : theme.colors.themeColor }]}>
            {cooldown > 0 ? `Resend code in ${cooldown}s` : 'Resend code'}
          </Text>
        </TouchableOpacity>
      </>
    );
    bottom = cta('VERIFY', verifyOtp, otp.length === OTP_LENGTH && !busy, 'Verify code');
  } else if (view === 'reset') {
    body = (
      <>
        <Text style={[styles.heading, { color: primaryText }]}>Set a new password</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>Every device signed in to this account will be signed out.</Text>
        {passwordFields(submitReset)}
        {errorLine}
      </>
    );
    bottom = cta('CHANGE PASSWORD', submitReset, canReset, 'Change password');
  } else if (view === 'done') {
    body = (
      <>
        <View style={[styles.bigIcon, { backgroundColor: accent + '18' }]}>
          <Ionicons name="checkmark-circle-outline" size={32} color={accent} />
        </View>
        <Text style={[styles.heading, { color: primaryText }]}>Your password was changed</Text>
        <Text style={[styles.blurb, { color: secondaryText }]}>Sign in with your username and the new password.</Text>
      </>
    );
    bottom = cta('SIGN IN', () => toSignIn(null), true, 'Sign in');
  }

  return (
    <View style={[styles.root, { backgroundColor: bg }]}>
      <View style={styles.topBar}>
        {view !== 'newcode' ? (
          <TouchableOpacity onPress={() => { if (!back()) navigation.goBack(); }} hitSlop={12} activeOpacity={0.6}
            accessibilityRole="button" accessibilityLabel="Back">
            <Ionicons name="arrow-back" size={24} color={secondaryText} />
          </TouchableOpacity>
        ) : null}
        <Text style={[styles.topTitle, { color: accent }, view === 'newcode' && styles.topTitleNoBack]} numberOfLines={1}>
          {titles[view]}
        </Text>
      </View>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          {body}
        </ScrollView>
        {bottom ? <View style={styles.bottomArea}>{bottom}</View> : null}
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  topBar: { height: 56, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center' },
  topTitle: { fontFamily: 'Roboto-Medium', fontSize: 19, letterSpacing: 0.15, marginLeft: 20, flex: 1 },
  topTitleNoBack: { marginLeft: 0 },
  scroll: { paddingHorizontal: 28, paddingTop: 12, paddingBottom: 24 },
  heading: { fontFamily: 'Roboto-Medium', fontSize: 22, marginBottom: 10 },
  blurb: { fontFamily: 'Roboto-Regular', fontSize: 14.5, lineHeight: 21, marginBottom: 26 },
  label: { fontFamily: 'Roboto-Medium', fontSize: 12, letterSpacing: 0.8, marginBottom: 6 },
  inputRow: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 2, paddingBottom: 4 },
  inputIcon: { marginRight: 10 },
  at: { fontFamily: 'Roboto-Medium', fontSize: 17, marginRight: 4 },
  input: { flex: 1, fontFamily: 'Roboto-Regular', fontSize: 17, paddingVertical: Platform.OS === 'ios' ? 10 : 6 },
  otpInput: { fontSize: 22, letterSpacing: 6 },
  eyeBtn: { paddingLeft: 8 },
  hint: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 6 },
  submitError: { marginTop: 18 },
  bottomArea: { paddingHorizontal: 28, paddingBottom: 18, paddingTop: 8 },
  cta: { height: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontFamily: 'Roboto-Medium', fontSize: 15, letterSpacing: 1 },
  option: { flexDirection: 'row', alignItems: 'center', borderRadius: 14, padding: 16, marginBottom: 14, gap: 14 },
  optionIcon: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  optionTitle: { fontFamily: 'Roboto-Medium', fontSize: 16 },
  optionSub: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 3, lineHeight: 18 },
  bigIcon: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center', marginBottom: 18 },
  linkBtn: { paddingVertical: 16 },
  linkText: { fontFamily: 'Roboto-Medium', fontSize: 14.5 },
});
