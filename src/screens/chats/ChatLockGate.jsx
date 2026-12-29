/**
 * Step 29 — the ONE chat-lock check, registered as the `ChatScreen` route.
 *
 * Every way into a conversation (list, push, banner, contact, search, call log,
 * share, popTo …) lands on this route, so the check lives here and nowhere
 * else. While a locked chat is not opened, ChatScreen is NOT mounted: no thread
 * loads and no read receipt goes out (only useChatLogic, inside ChatScreen,
 * sends them).
 *
 * "Opened" is memory-only (services/chatLockStore): leaving the chat (this
 * route unmounts) or the app going to the background locks it again. If the
 * chat gets locked from another device while it is open, it is closed.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ActivityIndicator, Platform, Pressable, StatusBar, StyleSheet, Switch, Text, TextInput, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import ChatScreen from './ChatScreen';
import { useTheme } from '../../contexts/ThemeContext';
import { getCurrentUserId } from '../../services/currentUser';
import {
  isChatLocked, isChatLockKnown, isChatUnlocked, relockChat, subscribeChatLocks, verifyChatLock,
  markChatUnlocked, registerOpenChatGate,
} from '../../services/chatLockStore';
import {
  canUseChatLockBiometrics, loadChatVaultIndex, hasSavedChatPassword, isChatVaultOpen,
  getOpenVaultPassword, openChatVault, saveChatPassword, forgetChatPassword, isChatVaultIndexLoaded,
} from '../../services/chatLockVault';
import { chatLockCandidateIds, chatLockTitle, lockErrorText } from '../../utils/chatLockGate';

// Cold start with no cached list: wait this long for the server before
// deciding from the route's own row.
const UNKNOWN_WAIT_MS = 4000;
// Android BiometricPrompt is "fingerprint" to users; iPhones are mostly Face ID.
const BIO_NAME = Platform.OS === 'ios' ? 'Face ID' : 'fingerprint';

// An error to show when the prompt next mounts for a chat (set by the gate's
// background check of a fingerprint-saved password).
const pendingPromptError = new Map();

let storeVersion = 0;
const subscribe = (cb) => subscribeChatLocks(() => { storeVersion += 1; cb(); });
const getVersion = () => storeVersion;

function LockPrompt({ chatId, title, onBack, onForgot }) {
  const { theme, isDarkMode } = useTheme();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => {
    const code = pendingPromptError.get(chatId);
    pendingPromptError.delete(chatId);
    return code ? { errorCode: code } : null;
  });
  const [waitUntil, setWaitUntil] = useState(0);
  const [now, setNow] = useState(Date.now());
  const inputRef = useRef(null);
  // Fingerprint shortcut (Step 30): a saved password opens the chat after the
  // biometric prompt; otherwise offer to save one on the next good password.
  const bioAvailable = canUseChatLockBiometrics();
  const [saved, setSaved] = useState(hasSavedChatPassword(chatId));
  const [useBio, setUseBio] = useState(true);
  // Opening with the saved password (vault already open from the "Locked
  // chats" folder, or behind the biometric sheet): show a plain screen, not
  // the password form, until that attempt ends — the form used to flash for
  // the ~0.5 s the silent verify takes. Unknown index → assume it may.
  const [silent, setSilent] = useState(
    () => bioAvailable && (!isChatVaultIndexLoaded() || hasSavedChatPassword(chatId)),
  );
  const mountedRef = useRef(true);
  // Set again on (re)mount: Fast Refresh / StrictMode run the cleanup then the effect.
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const tryVault = useCallback(async ({ prompt }) => {
    const showForm = () => { if (mountedRef.current) setSilent(false); };
    if (prompt && !isChatVaultOpen()) {
      const r = await openChatVault();
      if (r !== 'opened') {
        if (r === 'reset' && mountedRef.current) setSaved(false);
        showForm();
        return;
      }
    }
    const pw = getOpenVaultPassword(chatId);
    if (!pw) { await forgetChatPassword(chatId); if (mountedRef.current) setSaved(false); showForm(); return; }
    if (mountedRef.current) { setBusy(true); setError(null); }
    const res = await verifyChatLock(chatId, pw);
    if (!mountedRef.current) return;
    setBusy(false);
    if (res.ok) return; // the gate swaps in the chat; keep the plain screen
    showForm();
    if (res.errorCode === 'WRONG_PASSWORD') {
      // Changed on another device: the saved copy is stale.
      await forgetChatPassword(chatId);
      setSaved(false);
      setError({ errorCode: 'PASSWORD_CHANGED' });
    } else {
      setError(res);
    }
  }, [chatId]);

  // On open: a vault already unlocked this session (the "Locked chats" folder)
  // opens the chat silently; otherwise ask for the fingerprint once.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await loadChatVaultIndex();
      if (cancelled) return;
      const has = hasSavedChatPassword(chatId);
      setSaved(has);
      if (has && bioAvailable) tryVault({ prompt: true });
      else setSilent(false);
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatId]);

  // A visible countdown while the server refuses tries (TOO_MANY_ATTEMPTS).
  useEffect(() => {
    if (!waitUntil) return undefined;
    const t = setInterval(() => {
      const n = Date.now();
      setNow(n);
      if (n >= waitUntil) { setWaitUntil(0); setError(null); clearInterval(t); }
    }, 1000);
    return () => clearInterval(t);
  }, [waitUntil]);

  const waitLeft = waitUntil ? Math.max(0, Math.ceil((waitUntil - now) / 1000)) : 0;
  const blocked = waitLeft > 0;

  const submit = useCallback(async () => {
    if (busy || blocked || !password) return;
    setBusy(true);
    setError(null);
    const res = await verifyChatLock(chatId, password, { open: false });
    if (res.ok) {
      // Save behind the fingerprint first (may show the biometric prompt),
      // then open — the store flips and the gate mounts the chat.
      if (useBio && bioAvailable && !saved) {
        try { await saveChatPassword(chatId, password); } catch (_) { /* opt-in only */ }
      }
      markChatUnlocked(chatId);
      return;
    }
    setBusy(false);
    setPassword('');
    if (res.errorCode === 'TOO_MANY_ATTEMPTS' && res.retryAfterSeconds) {
      setNow(Date.now());
      setWaitUntil(Date.now() + res.retryAfterSeconds * 1000);
    }
    setError(res);
    setTimeout(() => { try { inputRef.current?.focus(); } catch (_) { /* */ } }, 50);
  }, [busy, blocked, password, chatId, useBio, bioAvailable, saved]);

  const c = theme.colors;
  const errorText = blocked
    ? lockErrorText({ errorCode: 'TOO_MANY_ATTEMPTS', retryAfterSeconds: waitLeft })
    : (error ? lockErrorText(error) : null);

  if (silent) {
    return (
      <View style={[styles.root, { backgroundColor: c.background }]} accessibilityLabel="Opening locked chat">
        <StatusBar barStyle={isDarkMode ? 'light-content' : 'dark-content'} />
        {/* Back stays reachable if the network is slow. */}
        <View style={styles.header}>
          <Pressable onPress={onBack} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back" style={styles.backBtn}>
            <Ionicons name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'} size={24} color={c.primaryTextColor} />
          </Pressable>
        </View>
        <View style={[styles.root, styles.silent]}>
          <ActivityIndicator color={c.themeColor} />
        </View>
      </View>
    );
  }

  return (
    // RootNavigator's SafeAreaView already applies the insets.
    <View style={[styles.root, { backgroundColor: c.background }]}>
      <StatusBar barStyle={isDarkMode ? 'light-content' : 'dark-content'} />
      <View style={styles.header}>
        <Pressable onPress={onBack} hitSlop={12} accessibilityRole="button" accessibilityLabel="Back" style={styles.backBtn}>
          <Ionicons name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'} size={24} color={c.primaryTextColor} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: c.primaryTextColor }]} numberOfLines={1}>{title}</Text>
      </View>

      <View style={styles.body}>
        <View style={[styles.lockCircle, { backgroundColor: c.surface }]}>
          <Ionicons name="lock-closed" size={34} color={c.themeColor} />
        </View>
        <Text style={[styles.title, { color: c.primaryTextColor }]}>This chat is locked</Text>
        <Text style={[styles.sub, { color: c.secondaryTextColor }]}>Enter the chat password to open it.</Text>

        <View style={[styles.inputWrap, { borderColor: error ? c.danger : c.borderColor, backgroundColor: c.surface }]}>
          <TextInput
            ref={inputRef}
            value={password}
            onChangeText={setPassword}
            onSubmitEditing={submit}
            placeholder="Password"
            placeholderTextColor={c.placeHolderTextColor}
            secureTextEntry
            // With a saved fingerprint the biometric prompt comes up instead.
            autoFocus={!(saved && bioAvailable)}
            autoCapitalize="none"
            autoCorrect={false}
            textContentType="password"
            maxLength={64}
            editable={!blocked && !busy}
            returnKeyType="done"
            accessibilityLabel="Chat lock password"
            style={[styles.input, { color: c.primaryTextColor }]}
          />
        </View>

        {errorText ? (
          <Text style={[styles.error, { color: c.danger }]} accessibilityLiveRegion="polite">{errorText}</Text>
        ) : null}

        <Pressable
          onPress={submit}
          disabled={busy || blocked || !password}
          accessibilityRole="button"
          accessibilityLabel="Unlock chat"
          style={[
            styles.button,
            { backgroundColor: (busy || blocked || !password) ? c.disabledSurface : c.themeColor },
          ]}
        >
          {busy
            ? <ActivityIndicator color={c.onAccent} />
            : (
              <Text style={[styles.buttonText, { color: (blocked || !password) ? c.disabledText : c.onAccent }]}>
                Unlock
              </Text>
            )}
        </Pressable>

        {saved && bioAvailable ? (
          <Pressable
            onPress={() => tryVault({ prompt: true })}
            disabled={busy || blocked}
            accessibilityRole="button"
            accessibilityLabel={`Use ${BIO_NAME}`}
            style={styles.bioBtn}
          >
            <Ionicons name="finger-print" size={22} color={c.themeColor} />
            <Text style={[styles.bioText, { color: c.themeColor }]}>{`Use ${BIO_NAME}`}</Text>
          </Pressable>
        ) : null}

        <Pressable
          onPress={onForgot}
          accessibilityRole="button"
          accessibilityLabel="Forgot password?"
          hitSlop={8}
          style={styles.forgotBtn}
        >
          <Text style={[styles.forgotText, { color: c.themeColor }]}>Forgot password?</Text>
        </Pressable>

        {!saved && bioAvailable ? (
          <View style={styles.bioRow}>
            <Ionicons name="finger-print" size={20} color={c.iconColor} />
            <Text style={[styles.bioRowText, { color: c.primaryTextColor }]}>{`Unlock with ${BIO_NAME} next time`}</Text>
            <Switch
              value={useBio}
              onValueChange={setUseBio}
              accessibilityLabel={`Unlock with ${BIO_NAME} next time`}
              trackColor={{ true: c.themeColor }}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export default function ChatLockGate({ navigation, route }) {
  const { theme } = useTheme();
  useSyncExternalStore(subscribe, getVersion, getVersion);

  const params = route?.params || {};
  const ids = useMemo(
    () => chatLockCandidateIds(params, getCurrentUserId()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [params.chatId, params.item, params.user, params.groupId],
  );

  const known = isChatLockKnown();
  const [waitedOut, setWaitedOut] = useState(known);
  useEffect(() => {
    if (known || waitedOut) return undefined;
    const t = setTimeout(() => setWaitedOut(true), UNKNOWN_WAIT_MS);
    return () => clearTimeout(t);
  }, [known, waitedOut]);

  const lockedId = ids.find((id) => isChatLocked(id))
    || (!known && params.item?.isLocked === true ? ids[0] : null)
    || null;
  // Instant open, like WhatsApp: the "Locked chats" folder was opened with the
  // fingerprint this session (the vault is open) and holds this chat's
  // password → show the chat now and check the password with the server in
  // the background (the folder already shows these chats' previews). A
  // stale password (changed on another device) closes it again below.
  const vaultPw = lockedId && !isChatUnlocked(lockedId) && canUseChatLockBiometrics() && isChatVaultOpen()
    ? getOpenVaultPassword(lockedId) : null;
  const open = !lockedId || isChatUnlocked(lockedId) || Boolean(vaultPw);
  useEffect(() => {
    if (!vaultPw || !lockedId) return;
    const id = lockedId;
    markChatUnlocked(id); // same "opened" state as a typed password
    verifyChatLock(id, vaultPw, { open: false }).then(async (res) => {
      // Offline / server trouble: keep it open (the fingerprint already passed).
      if (res.ok || res.errorCode !== 'WRONG_PASSWORD') return;
      await forgetChatPassword(id);
      pendingPromptError.set(id, 'PASSWORD_CHANGED');
      relockChat(id);
    }).catch(() => {});
  }, [vaultPw, lockedId]);

  // Leaving the chat locks it again.
  const idsRef = useRef(ids);
  idsRef.current = ids;
  useEffect(() => () => { idsRef.current.forEach((id) => relockChat(id)); }, []);
  // Step 31: a lock set from this chat's info screen keeps it open meanwhile.
  useEffect(() => registerOpenChatGate(ids), [ids]);

  // Locked from another device while it was open (and not locked before) → close.
  const wasOpenUnlockedRef = useRef(false);
  useEffect(() => {
    if (!lockedId) { wasOpenUnlockedRef.current = true; return; }
    if (wasOpenUnlockedRef.current && !isChatUnlocked(lockedId)) {
      wasOpenUnlockedRef.current = false;
      // Only when this chat is on top: otherwise goBack would close another
      // screen; the prompt simply replaces the chat underneath.
      try { if (navigation.isFocused() && navigation.canGoBack()) navigation.goBack(); } catch (_) { /* */ }
    } else if (wasOpenUnlockedRef.current) {
      wasOpenUnlockedRef.current = false;
    }
  }, [lockedId, navigation]);

  const onBack = useCallback(() => {
    try {
      if (navigation.canGoBack()) navigation.goBack();
      else navigation.reset({ index: 0, routes: [{ name: 'ChatList' }] });
    } catch (_) { /* */ }
  }, [navigation]);

  if (!known && !waitedOut && !lockedId) {
    return <View style={[styles.root, { backgroundColor: theme.colors.background }]} />;
  }
  if (!open) {
    return (
      <LockPrompt
        key={lockedId}
        chatId={lockedId}
        title={chatLockTitle(params)}
        onBack={onBack}
        onForgot={() => navigation.navigate('ChatLockSettings', {
          chatId: lockedId, title: chatLockTitle(params), view: 'forgot',
        })}
      />
    );
  }
  return <ChatScreen navigation={navigation} route={route} />;
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  silent: { alignItems: 'center', justifyContent: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, height: 56 },
  backBtn: { padding: 8 },
  headerTitle: { flex: 1, fontSize: 18, fontWeight: '600', marginLeft: 8 },
  body: { flex: 1, alignItems: 'center', paddingHorizontal: 32, paddingTop: 48 },
  lockCircle: { width: 76, height: 76, borderRadius: 38, alignItems: 'center', justifyContent: 'center', marginBottom: 20 },
  title: { fontSize: 20, fontWeight: '600', marginBottom: 8 },
  sub: { fontSize: 14, textAlign: 'center', marginBottom: 24 },
  inputWrap: { alignSelf: 'stretch', borderWidth: 1, borderRadius: 12, paddingHorizontal: 14 },
  input: { height: 48, fontSize: 16 },
  error: { alignSelf: 'stretch', fontSize: 13, marginTop: 10 },
  button: { alignSelf: 'stretch', height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center', marginTop: 24 },
  buttonText: { fontSize: 16, fontWeight: '600' },
  bioBtn: { flexDirection: 'row', alignItems: 'center', marginTop: 20, padding: 8 },
  bioText: { fontSize: 15, fontWeight: '600', marginLeft: 8 },
  bioRow: { alignSelf: 'stretch', flexDirection: 'row', alignItems: 'center', marginTop: 20 },
  bioRowText: { flex: 1, fontSize: 14, marginLeft: 10 },
  forgotBtn: { marginTop: 16, padding: 6 },
  forgotText: { fontSize: 14, fontWeight: '600' },
});
