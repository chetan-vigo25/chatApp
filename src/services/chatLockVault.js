/**
 * Fingerprint / Face shortcut for chat lock (Step 30).
 *
 * The server keeps one password per chat. When the user opts in, the chat's
 * password is kept in the OS secure store behind biometric authentication
 * (expo-secure-store `requireAuthentication` — Android BiometricPrompt "Unlock
 * to continue", iOS Face ID / Touch ID). Never AsyncStorage, never logged.
 *
 * All saved passwords live in ONE vault entry per account, so a single
 * fingerprint opens the "Locked chats" folder and every saved chat in it. The
 * opened vault is held in memory only and dropped when the app goes to the
 * background (chatLockStore calls lockChatVault).
 *
 * kv keeps the list of chat ids that HAVE a saved password (no secrets), so
 * the UI knows whether to offer the fingerprint without prompting.
 */
import * as SecureStore from 'expo-secure-store';
import { kv } from './kvStorage';
import { getCurrentUserId, subscribeCurrentUser } from './currentUser';

const INDEX_KEY = 'chat_lock_vault_ids_v1';
const PROMPT = 'Unlock to continue';

const sid = (v) => (v == null ? '' : String(v).trim());
const vaultKey = () => {
  const uid = sid(getCurrentUserId()).replace(/[^A-Za-z0-9._-]/g, '');
  return uid ? `chatlock_vault_${uid}` : null;
};
const authOpts = () => ({ requireAuthentication: true, authenticationPrompt: PROMPT });

let index = null; // Set of chat ids with a saved password (null = not loaded)
let opened = null; // { chatId: password } while unlocked this session
const listeners = new Set();
const notify = () => listeners.forEach((cb) => { try { cb(); } catch (_) { /* */ } });

subscribeCurrentUser(() => { index = null; opened = null; notify(); });

const loadIndex = async () => {
  if (index) return index;
  try {
    const raw = await kv.getItem(INDEX_KEY);
    const ids = raw ? JSON.parse(raw) : [];
    index = new Set(Array.isArray(ids) ? ids.map(sid).filter(Boolean) : []);
  } catch (_) {
    index = new Set();
  }
  return index;
};
const saveIndex = async () => {
  try { await kv.setItem(INDEX_KEY, JSON.stringify([...(index || [])])); } catch (_) { /* */ }
  notify();
};

/** Device has biometrics enrolled and the secure store can use them. */
export const canUseChatLockBiometrics = () => {
  try { return Boolean(SecureStore.canUseBiometricAuthentication()); } catch (_) { return false; }
};

export const loadChatVaultIndex = () => loadIndex();
export const hasSavedChatPassword = (chatId) => Boolean(index && index.has(sid(chatId)));
/** False until the saved-id index was read this session (it is read async). */
export const isChatVaultIndexLoaded = () => index != null;
export const hasAnySavedChatPassword = () => Boolean(index && index.size > 0);
export const isChatVaultOpen = () => opened != null;
/** Password from the OPEN vault (null when closed or not saved). */
export const getOpenVaultPassword = (chatId) => (opened ? opened[sid(chatId)] || null : null);

const resetVault = async () => {
  const key = vaultKey();
  if (key) { try { await SecureStore.deleteItemAsync(key, authOpts()); } catch (_) { /* */ } }
  index = new Set();
  opened = null;
  await saveIndex();
};

/**
 * Ask for the fingerprint and open the vault. Resolves:
 *   'opened' | 'cancelled' | 'unavailable' | 'reset' (keys invalidated, e.g.
 *   a new fingerprint was enrolled — the saved passwords are gone).
 */
export const openChatVault = async () => {
  if (opened) return 'opened';
  const key = vaultKey();
  if (!key || !canUseChatLockBiometrics()) return 'unavailable';
  await loadIndex();
  if (!index.size) return 'unavailable';
  try {
    const raw = await SecureStore.getItemAsync(key, authOpts());
    if (raw == null) { await resetVault(); return 'reset'; }
    const map = JSON.parse(raw);
    opened = map && typeof map === 'object' ? map : {};
    notify();
    return 'opened';
  } catch (err) {
    const msg = String(err?.message || err || '').toLowerCase();
    // A cancelled prompt keeps everything; an invalidated key cannot be read
    // ever again, so start over.
    if (/invalidat|permanently|key ?store|decrypt|corrupt/.test(msg) && !/cancel/.test(msg)) {
      await resetVault();
      return 'reset';
    }
    return 'cancelled';
  }
};

/**
 * Save (or replace) a chat's password behind the fingerprint. May show the
 * biometric prompt (Android always; iOS when updating). Resolves true when
 * saved.
 */
export const saveChatPassword = async (chatId, password) => {
  const id = sid(chatId);
  const key = vaultKey();
  if (!id || !password || !key || !canUseChatLockBiometrics()) return false;
  await loadIndex();
  if (!opened && index.size) {
    const r = await openChatVault();
    if (r !== 'opened' && r !== 'reset') return false;
  }
  const next = { ...(opened || {}) };
  // Drop entries the index no longer lists (removed locks).
  Object.keys(next).forEach((k) => { if (!index.has(k)) delete next[k]; });
  next[id] = String(password);
  try {
    await SecureStore.setItemAsync(key, JSON.stringify(next), authOpts());
  } catch (_) {
    return false;
  }
  opened = next;
  index.add(id);
  await saveIndex();
  return true;
};

/** Forget a chat's saved password (lock removed, or the password changed). */
export const forgetChatPassword = async (chatId) => {
  const id = sid(chatId);
  await loadIndex();
  if (opened && opened[id]) { const n = { ...opened }; delete n[id]; opened = n; }
  if (index.delete(id)) await saveIndex();
  // The secret itself is pruned on the next save (writing needs a prompt).
};

/** Close the vault (app went to the background). */
export const lockChatVault = () => {
  if (opened) { opened = null; notify(); }
};

export const subscribeChatVault = (cb) => {
  if (typeof cb !== 'function') return () => {};
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export default {
  canUseChatLockBiometrics, loadChatVaultIndex, hasSavedChatPassword, hasAnySavedChatPassword,
  isChatVaultOpen, getOpenVaultPassword, openChatVault, saveChatPassword, forgetChatPassword,
  lockChatVault, subscribeChatVault,
};
