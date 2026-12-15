/**
 * shareIntentInbox — holds an incoming OS share OUTSIDE React.
 *
 * THE BUG (A063, 2026-12-15 16:48 / 16:49): share into TalksTry while its process
 * is alive but its activity is gone (left with BACK) → the app opened on the chat
 * list and the share was simply lost. The log showed why:
 *
 *   Running "main" rootTag 21        ← a NEW React root for the new activity
 *   useShareIntent[active] refresh   ← the OLD root's provider, still mounted
 *   useShareIntent[onChange] {…}     ← the share lands in the OLD provider…
 *   useShareIntent[mount]            ← …then the NEW root's provider mounts
 *   useShareIntent[refresh] null     ← native side already handed it out → nothing
 *
 * expo-share-intent keeps the share in React state of whichever provider happened
 * to be subscribed when the native event fired. When that provider belongs to a
 * root that is being torn down, the share dies with it and ShareIntentGate in the
 * new root never sees it.
 *
 * The fix: one module-level native listener (the JS runtime outlives React
 * roots) that parks the share here until a mounted ShareIntentGate claims it.
 * Native-wise nothing changes: the library still drives getShareIntent() on
 * mount / foreground / iOS url; we only stop the result from depending on which
 * React tree received it.
 */
import { Platform } from 'react-native';
import { ShareIntentModule, parseShareIntent, getShareExtensionKey } from 'expo-share-intent';

const G = globalThis;
// One store per JS runtime — survives Fast Refresh re-evaluating this module, so
// a dev reload never registers a second native listener (double shares).
const store = G.__talkstryShareInbox || (G.__talkstryShareInbox = {
  pending: null, // { id, intent }
  seq: 0,
  subs: new Set(),
  listener: null,
});

const hasValue = (s) =>
  !!(s && (s.text || s.webUrl || (Array.isArray(s.files) && s.files.length)));

const notify = () => {
  store.subs.forEach((fn) => {
    try { fn(); } catch (_) { /* a broken subscriber must not starve the rest */ }
  });
};

const onNativeChange = (event) => {
  let parsed = null;
  try {
    parsed = parseShareIntent(event?.value, {});
  } catch (_) {
    parsed = null;
  }
  if (!hasValue(parsed)) return;
  store.seq += 1;
  store.pending = { id: store.seq, intent: parsed };
  notify();
};

/** Install the native listener once per JS runtime. Safe to call repeatedly. */
export function installShareIntentInbox() {
  if (store.listener) return;
  if (!ShareIntentModule || typeof ShareIntentModule.addListener !== 'function') return;
  try {
    store.listener = ShareIntentModule.addListener('onChange', onNativeChange);
  } catch (_) {
    store.listener = null;
  }
}

/**
 * Ask the native side for a share it is still holding (Android: the launch
 * intent stored by the activity listener). Harmless when nothing is waiting —
 * the native side emits nothing, so a consumed share can't replay.
 */
export function pullPendingShare() {
  if (Platform.OS !== 'android') return;
  try { ShareIntentModule?.getShareIntent?.(''); } catch (_) { /* module missing */ }
}

/** The share waiting to be handled, or null. */
export function peekShare() {
  return store.pending;
}

/**
 * Claim the share with this id. Returns its intent, or null when another gate
 * (e.g. the other root during a root swap) already took it or a newer share
 * replaced it. Call this only when about to navigate, so a gate that unmounts
 * while waiting leaves the share for the next one.
 */
export function claimShare(id) {
  const p = store.pending;
  if (!p || p.id !== id) return null;
  store.pending = null;
  try {
    ShareIntentModule?.clearShareIntent?.(getShareExtensionKey({}));
  } catch (_) { /* nothing to clear */ }
  notify();
  return p.intent;
}

/** Drop a share that can never be handled (no usable content / timed out). */
export function discardShare(id) {
  if (store.pending && store.pending.id === id) {
    store.pending = null;
    notify();
  }
}

export function subscribeShare(fn) {
  store.subs.add(fn);
  return () => { store.subs.delete(fn); };
}

// Install at import time: App.js imports the gate before the first render, so
// the listener exists before any provider can trigger a native read.
installShareIntentInbox();
