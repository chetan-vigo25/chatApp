/**
 * Step 32 — create an account with a username + password (no mobile number,
 * no OTP, no profile form, no contact-sync screen). APP_HANDOFF_2026-12-23 §2.
 *
 *   form → POST user/auth/signup → session saved exactly like the username
 *   login (LoginEmail.completeLogin) → recovery code shown ONCE → ChatList.
 *
 * The recovery code lives only in this screen's state: never logged, never put
 * in AsyncStorage (it is stripped from the userInfo the session stores), and
 * it cannot be fetched again — the screen says so and can't be left by Back.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, BackHandler, KeyboardAvoidingView, Platform, ScrollView,
  StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { APP_TAG_NAME } from '@env';
import { useTheme } from '../contexts/ThemeContext';
import RecoveryCodeCard from '../components/RecoveryCodeCard';
import { useDeviceInfo } from '../contexts/DeviceInfoContext';
import { usernameAvailableService, signupService } from '../Redux/Services/Auth/Auth.Services';
import { initSocket, emitLogoutCurrentDevice } from '../Redux/Services/Socket/socket';
import { performSessionReset, saveAuthSession, extractLoginSession } from '../services/sessionManager';
import {
  normalizeUsername, usernameError, signupPasswordError, signupErrorText, USERNAME_MAX,
} from '../utils/usernameRules';

const CHECK_DEBOUNCE_MS = 400; // server limit: 60 checks / minute / network
const PASSWORD_INPUT_MAX_CHARS = 80; // above 72 bytes so "too long" can show
const NAME_MAX = 50;
const APP_NAME = String(APP_TAG_NAME || 'TalksTry');

export default function SignupUsername({ navigation }) {
  const { theme, isDarkMode } = useTheme();
  const deviceInfo = useDeviceInfo();

  const [step, setStep] = useState('form'); // 'form' | 'code'
  const [username, setUsername] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [pwTouched, setPwTouched] = useState(false);
  const [confirmTouched, setConfirmTouched] = useState(false);
  // { state: 'idle'|'checking'|'available'|'taken'|'invalid'|'error', code? }
  const [check, setCheck] = useState({ state: 'idle' });
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [fcmToken, setFcmToken] = useState(null);

  // Recovery-code step (memory only).
  const [recoveryCode, setRecoveryCode] = useState(null);
  const [savedTick, setSavedTick] = useState(false);
  const [createdName, setCreatedName] = useState('');
  const userIdRef = useRef(null);
  const leavingRef = useRef(false);
  const seqRef = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => { AsyncStorage.getItem('fcmToken').then(setFcmToken).catch(() => {}); }, []);

  const uname = normalizeUsername(username);
  const localUserErr = uname ? usernameError(uname) : null;

  // Availability: local rules first (instant), then the server, debounced.
  useEffect(() => {
    const seq = ++seqRef.current;
    if (!uname) { setCheck({ state: 'idle' }); return undefined; }
    if (localUserErr) { setCheck({ state: 'invalid', code: localUserErr }); return undefined; }
    setCheck({ state: 'checking' });
    const t = setTimeout(async () => {
      try {
        const r = await usernameAvailableService(uname);
        if (!mounted.current || seq !== seqRef.current) return;
        if (r.available) setCheck({ state: 'available' });
        else {
          const code = r.code && r.code !== 'USERNAME_TAKEN' && /^USERNAME_/.test(r.code) ? r.code : 'USERNAME_TAKEN';
          setCheck({ state: code === 'USERNAME_TAKEN' ? 'taken' : 'invalid', code });
        }
      } catch (e) {
        if (!mounted.current || seq !== seqRef.current) return;
        // Rate limit / network: don't block — the signup call decides.
        setCheck({ state: 'error', code: e?.errorCode === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'NETWORK', retryAfterSeconds: e?.retryAfterSeconds });
      }
    }, CHECK_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [uname, localUserErr]);

  const pwErr = signupPasswordError(password, uname);
  const confirmErr = !pwErr && confirm.length > 0 && confirm !== password ? 'PASSWORD_MISMATCH' : null;
  const showPwErr = password.length > 0 && pwErr && (pwTouched || pwErr === 'PASSWORD_TOO_LONG' || pwErr === 'PASSWORD_IS_USERNAME');
  const showConfirmErr = confirmErr && (confirmTouched || confirm.length >= password.length);
  const userOk = uname && !localUserErr && check.state !== 'taken' && check.state !== 'invalid';
  const canSubmit = Boolean(userOk && !pwErr && confirm === password && !busy);

  const buildDevicePayload = () => ({
    deviceName: deviceInfo?.brand || 'Unknown',
    deviceType: deviceInfo?.deviceType || 'mobile',
    os: deviceInfo?.osName || Platform.OS,
    appVersion: deviceInfo?.appVersion || '1.0.0',
    fcmToken: fcmToken || '',
    location: {}, // no location without consent
  });

  const submit = useCallback(async () => {
    if (!canSubmit) return;
    setBusy(true);
    setSubmitError(null);
    let res;
    try {
      res = await signupService({
        userName: uname, password, fullName: fullName.trim() || undefined, device: buildDevicePayload(),
      });
    } catch (e) {
      if (!mounted.current) return;
      setBusy(false);
      const code = e?.errorCode || (e?.network ? 'NETWORK' : null);
      if (code === 'USERNAME_TAKEN') setCheck({ state: 'taken', code });
      else if (code && /^USERNAME_/.test(code)) setCheck({ state: 'invalid', code });
      else setSubmitError({ code, retryAfterSeconds: e?.retryAfterSeconds });
      return;
    }
    try {
      const data = res?.data && typeof res.data === 'object' ? res.data : {};
      // The code must never reach AsyncStorage with the stored userInfo.
      const { recoveryCode: code, ...userInfo } = data;
      const userId = userInfo._id || userInfo.id || null;
      userIdRef.current = userId ? String(userId) : null;
      // Same tail as the username login (LoginEmail.completeLogin).
      try { await emitLogoutCurrentDevice(); } catch (_) { /* not signed in */ }
      await performSessionReset({
        reason: 'user_switch_login', resetNavigation: false, clearAllStorage: true, nextUserId: userId,
      });
      const session = extractLoginSession(res);
      await saveAuthSession({
        userInfo,
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        deviceId: session.deviceId,
        loginMethod: 'username',
      });
      if (deviceInfo) initSocket(deviceInfo, navigation);
      if (!mounted.current) return;
      setCreatedName(userInfo.userName || uname);
      setPassword(''); setConfirm('');
      setRecoveryCode(code ? String(code) : null);
      setStep('code');
      setBusy(false);
    } catch (_) {
      if (!mounted.current) return;
      setBusy(false);
      setSubmitError({ code: null });
    }
  }, [canSubmit, uname, password, fullName, deviceInfo, fcmToken, navigation]); // eslint-disable-line react-hooks/exhaustive-deps

  const finish = useCallback(async () => {
    if (recoveryCode && !savedTick) return;
    leavingRef.current = true;
    // A brand-new account has nothing to restore: skip SyncScreen now and on
    // the next launch (Splash routes there until this flag is set).
    try {
      const ChatDatabase = require('../services/ChatDatabase').default;
      if (userIdRef.current && ChatDatabase?.setSyncMeta) {
        await ChatDatabase.setSyncMeta('INITIAL_SYNC_COMPLETE', userIdRef.current);
      }
    } catch (_) { /* SyncScreen just runs once */ }
    setRecoveryCode(null);
    navigation.reset({ index: 0, routes: [{ name: 'ChatList' }] });
  }, [recoveryCode, savedTick, navigation]);

  // The code can't be shown again: Back / swipe can't leave the code step.
  useEffect(() => {
    if (step !== 'code') return undefined;
    try { navigation.setOptions({ gestureEnabled: false }); } catch (_) { /* */ }
    const hw = BackHandler.addEventListener('hardwareBackPress', () => true);
    const unsub = navigation.addListener('beforeRemove', (e) => {
      if (!leavingRef.current) e.preventDefault();
    });
    return () => { hw.remove(); unsub(); };
  }, [step, navigation]);

  // ── palette (LoginEmail's WhatsApp look) ────────────────────────────────
  const accent = isDarkMode ? theme.colors.themeColor : '#028578';
  const errorColor = '#E5484D';
  const okColor = '#1DA851';
  const bg = isDarkMode ? '#000000' : '#FFFFFF';
  const primaryText = isDarkMode ? '#E9EDEF' : '#111B21';
  const secondaryText = isDarkMode ? theme.colors.secondaryTextColor : '#54656F';
  const placeholderText = isDarkMode ? '#5E7280' : '#A6B0BD';
  const underlineIdle = isDarkMode ? '#2A3942' : '#D1D7DB';
  const disabledBtn = isDarkMode ? '#1F2C33' : '#D8DEE2';
  const disabledTxt = isDarkMode ? '#54656F' : '#9AA6AE';
  const codeBg = isDarkMode ? '#111B21' : '#F0F2F5';

  if (step === 'code') {
    return (
      <View style={[styles.root, { backgroundColor: bg }]}>
        <View style={styles.topBar}>
          <Text style={[styles.topTitle, { color: accent }]} numberOfLines={1}>Recovery code</Text>
        </View>
        <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
          <View style={[styles.codeIcon, { backgroundColor: accent + '18' }]}>
            <Ionicons name="key-outline" size={30} color={accent} />
          </View>
          <Text style={[styles.heading, { color: primaryText }]}>Save your recovery code</Text>
          <Text style={[styles.blurb, { color: secondaryText }]}>
            {`Your account @${createdName} has no phone number. If you forget your password, this code is the only way back in. `}
            <Text style={{ fontFamily: 'Roboto-Medium', color: primaryText }}>It won't be shown again.</Text>
          </Text>
          {recoveryCode ? (
            <RecoveryCodeCard code={recoveryCode} userName={createdName} appName={APP_NAME}
              saved={savedTick} onToggleSaved={() => setSavedTick((v) => !v)}
              colors={{ accent, primaryText, secondaryText, codeBg }} />
          ) : (
            <Text style={[styles.blurb, { color: errorColor }]}>
              The server didn't send a recovery code. You can make one later in Settings.
            </Text>
          )}
        </ScrollView>
        <View style={styles.bottomArea}>
          <TouchableOpacity onPress={finish} disabled={Boolean(recoveryCode) && !savedTick} activeOpacity={0.85}
            accessibilityRole="button" accessibilityLabel="Continue"
            style={[styles.cta, { backgroundColor: (!recoveryCode || savedTick) ? accent : disabledBtn }]}>
            <Text style={[styles.ctaText, { color: (!recoveryCode || savedTick) ? '#FFFFFF' : disabledTxt }]}>CONTINUE</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  // ── form ──────────────────────────────────────────────────────────────────
  let userHint = null;
  let userHintColor = secondaryText;
  if (check.state === 'checking') userHint = 'Checking…';
  else if (check.state === 'available') { userHint = `@${uname} is available`; userHintColor = okColor; }
  else if (check.state === 'taken' || check.state === 'invalid') { userHint = signupErrorText(check.code); userHintColor = errorColor; }
  else if (check.state === 'error' && check.code === 'RATE_LIMITED') { userHint = signupErrorText('RATE_LIMITED', check); }
  else if (!uname) userHint = 'Letters a-z, numbers, _ and . · 3 to 30 characters';
  const userUnderline = userHintColor === errorColor ? errorColor : (check.state === 'available' ? okColor : underlineIdle);

  return (
    <View style={[styles.root, { backgroundColor: bg }]}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => navigation?.goBack?.()} hitSlop={12} activeOpacity={0.6}
          accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={24} color={secondaryText} />
        </TouchableOpacity>
        <Text style={[styles.topTitle, { color: accent }]} numberOfLines={1}>Create account</Text>
      </View>

      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Text style={[styles.heading, { color: primaryText }]}>Create your {APP_NAME} account</Text>
          <Text style={[styles.blurb, { color: secondaryText }]}>
            No phone number needed. Pick a username people can find you by, and a password.
          </Text>

          <Text style={[styles.label, { color: secondaryText }]}>USERNAME</Text>
          <View style={[styles.inputRow, { borderBottomColor: userUnderline }]}>
            <Text style={[styles.at, { color: placeholderText }]}>@</Text>
            <TextInput keyboardAppearance={isDarkMode ? 'dark' : 'light'}
              style={[styles.input, { color: primaryText }]}
              placeholder="username"
              placeholderTextColor={placeholderText}
              value={username}
              onChangeText={(v) => { setUsername(v.replace(/\s/g, '')); setSubmitError(null); }}
              autoCapitalize="none" autoCorrect={false} autoComplete="username-new" textContentType="username"
              maxLength={USERNAME_MAX + 2} returnKeyType="next" accessibilityLabel="Username"
            />
            {check.state === 'checking' ? <ActivityIndicator size="small" color={accent} /> : null}
            {check.state === 'available' ? <Ionicons name="checkmark-circle" size={20} color={okColor} /> : null}
            {(check.state === 'taken' || check.state === 'invalid') ? <Ionicons name="close-circle" size={20} color={errorColor} /> : null}
          </View>
          {userHint ? (
            <Text style={[styles.hint, { color: userHintColor }]} accessibilityLiveRegion="polite"
              accessibilityLabel="Username status">{userHint}</Text>
          ) : null}

          <Text style={[styles.label, { color: secondaryText, marginTop: 22 }]}>YOUR NAME (OPTIONAL)</Text>
          <View style={[styles.inputRow, { borderBottomColor: underlineIdle }]}>
            <Ionicons name="person-outline" size={20} color={placeholderText} style={styles.inputIcon} />
            <TextInput keyboardAppearance={isDarkMode ? 'dark' : 'light'}
              style={[styles.input, { color: primaryText }]}
              placeholder="Shown to people you chat with"
              placeholderTextColor={placeholderText}
              value={fullName} onChangeText={setFullName} maxLength={NAME_MAX}
              autoCapitalize="words" returnKeyType="next" accessibilityLabel="Your name"
            />
          </View>

          <Text style={[styles.label, { color: secondaryText, marginTop: 22 }]}>PASSWORD</Text>
          <View style={[styles.inputRow, { borderBottomColor: showPwErr ? errorColor : underlineIdle }]}>
            <Ionicons name="lock-closed-outline" size={20} color={showPwErr ? errorColor : placeholderText} style={styles.inputIcon} />
            <TextInput keyboardAppearance={isDarkMode ? 'dark' : 'light'}
              style={[styles.input, { color: primaryText }]}
              placeholder="At least 8 characters"
              placeholderTextColor={placeholderText}
              value={password} onChangeText={(v) => { setPassword(v); setSubmitError(null); }}
              onBlur={() => setPwTouched(true)}
              secureTextEntry={!showPassword} maxLength={PASSWORD_INPUT_MAX_CHARS}
              autoCapitalize="none" autoCorrect={false} autoComplete="password-new" textContentType="newPassword"
              returnKeyType="next" accessibilityLabel="Password"
            />
            <TouchableOpacity onPress={() => setShowPassword((p) => !p)} hitSlop={10} style={styles.eyeBtn}
              accessibilityRole="button" accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}>
              <Ionicons name={showPassword ? 'eye-off-outline' : 'eye-outline'} size={22} color={placeholderText} />
            </TouchableOpacity>
          </View>
          {showPwErr ? <Text style={[styles.hint, { color: errorColor }]}>{signupErrorText(pwErr)}</Text> : null}

          <Text style={[styles.label, { color: secondaryText, marginTop: 22 }]}>CONFIRM PASSWORD</Text>
          <View style={[styles.inputRow, { borderBottomColor: showConfirmErr ? errorColor : underlineIdle }]}>
            <Ionicons name="lock-closed-outline" size={20} color={showConfirmErr ? errorColor : placeholderText} style={styles.inputIcon} />
            <TextInput keyboardAppearance={isDarkMode ? 'dark' : 'light'}
              style={[styles.input, { color: primaryText }]}
              placeholder="Type it again"
              placeholderTextColor={placeholderText}
              value={confirm} onChangeText={setConfirm} onBlur={() => setConfirmTouched(true)}
              secureTextEntry={!showPassword} maxLength={PASSWORD_INPUT_MAX_CHARS}
              autoCapitalize="none" autoCorrect={false} textContentType="newPassword"
              returnKeyType="done" onSubmitEditing={submit} accessibilityLabel="Confirm password"
            />
          </View>
          {showConfirmErr ? <Text style={[styles.hint, { color: errorColor }]}>{signupErrorText('PASSWORD_MISMATCH')}</Text> : null}

          {submitError ? (
            <Text style={[styles.hint, styles.submitError, { color: errorColor }]} accessibilityLiveRegion="polite"
              accessibilityLabel="Signup error">
              {signupErrorText(submitError.code, submitError)}
            </Text>
          ) : null}
        </ScrollView>

        <View style={styles.bottomArea}>
          <TouchableOpacity onPress={submit} disabled={!canSubmit} activeOpacity={0.85}
            accessibilityRole="button" accessibilityLabel="Create account"
            style={[styles.cta, { backgroundColor: canSubmit ? accent : disabledBtn }]}>
            {busy ? <ActivityIndicator size="small" color="#fff" />
              : <Text style={[styles.ctaText, { color: canSubmit ? '#FFFFFF' : disabledTxt }]}>CREATE ACCOUNT</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => navigation.navigate('LoginEmail')} activeOpacity={0.7} style={styles.backLink}
            accessibilityRole="button" accessibilityLabel="Sign in instead">
            <Text style={[styles.altBtnText, { color: secondaryText }]}>
              Already have an account? <Text style={{ color: theme.colors.themeColor }}>Sign in</Text>
            </Text>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  topBar: { height: 56, paddingHorizontal: 16, flexDirection: 'row', alignItems: 'center' },
  topTitle: { fontFamily: 'Roboto-Medium', fontSize: 19, letterSpacing: 0.15, marginLeft: 20, flex: 1 },
  scroll: { paddingHorizontal: 28, paddingTop: 12, paddingBottom: 24 },
  heading: { fontFamily: 'Roboto-Medium', fontSize: 22, marginBottom: 10 },
  blurb: { fontFamily: 'Roboto-Regular', fontSize: 14.5, lineHeight: 21, marginBottom: 26 },
  label: { fontFamily: 'Roboto-Medium', fontSize: 12, letterSpacing: 0.8, marginBottom: 6 },
  inputRow: { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 2, paddingBottom: 4 },
  inputIcon: { marginRight: 10 },
  at: { fontFamily: 'Roboto-Medium', fontSize: 17, marginRight: 4 },
  input: { flex: 1, fontFamily: 'Roboto-Regular', fontSize: 17, paddingVertical: Platform.OS === 'ios' ? 10 : 6 },
  eyeBtn: { paddingLeft: 8 },
  hint: { fontFamily: 'Roboto-Regular', fontSize: 13, marginTop: 6 },
  submitError: { marginTop: 18 },
  bottomArea: { paddingHorizontal: 28, paddingBottom: 18, paddingTop: 8 },
  cta: { height: 50, borderRadius: 25, alignItems: 'center', justifyContent: 'center' },
  ctaText: { fontFamily: 'Roboto-Medium', fontSize: 15, letterSpacing: 1 },
  backLink: { alignItems: 'center', paddingVertical: 14 },
  altBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderWidth: 1.5, borderRadius: 25, height: 46, gap: 8 },
  altBtnText: { fontFamily: 'Roboto-Medium', fontSize: 14.5 },
  codeIcon: { width: 64, height: 64, borderRadius: 32, alignItems: 'center', justifyContent: 'center', marginBottom: 18 },
});
