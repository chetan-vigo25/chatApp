import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import { ShareIntentModule } from 'expo-share-intent';
import * as Linking from 'expo-linking';

import { navigationRef } from '../Redux/Services/navigationService';
import { useTheme } from '../contexts/ThemeContext';
import { getStoredSession } from '../services/sessionManager';
import { normalizeShare } from './ShareManager';
import { loadShareInboxBasics } from './shareInboxPrefetch';
import {
  claimShare,
  discardShare,
  installShareIntentInbox,
  peekShare,
  pullPendingShare,
  subscribeShare,
} from './shareIntentInbox';

/**
 * ShareIntentGate — routes an incoming OS share into the app.
 *
 *   OS share sheet → (this) → auth check → ShareInbox (chat picker)
 *                              → ChatScreen → existing sendMedia pipeline
 *
 * Mounted once, inside NavigationContainer (so navigationRef is ready). Renders
 * nothing. It only fires when the app is opened FROM a share; normal launches are
 * untouched.
 *
 * Auth-gated: an unauthenticated user is sent to onboarding and the share is
 * dropped (a logged-out user has no chat to send to). Uses the same
 * getStoredSession() check Splash uses, so behaviour matches the rest of the app.
 */
// Screens that are still mid-boot: each one ENDS by calling navigation.reset(),
// which replaces the entire stack. Navigating to ShareInbox while one of these
// is on top means the reset wipes it — the picker appears for a frame and then
// drops the user on the chat list.
const BOOTING_ROUTES = new Set(['Splash', 'Permissions', 'SyncScreen']);

// Long enough to cover a cold start that walks Splash → Permissions → SyncScreen
// (the permission intro waits on the user), short enough that a share can't hang
// a timer forever. Dropping the share after this beats replaying a stale one.
const WAIT_INTERVAL_MS = 150;
const WAIT_TICKS = 400; // 60s

// How long the cover may wait for a share the native side promised
// (hasShareIntent) but never delivered — never leave the app blanked.
const COVER_MAX_WAIT_MS = 2500;
const COVER_HARD_MAX_MS = 8000;

const nativeHasPendingShare = () => {
  if (Platform.OS !== 'android') return false;
  try { return Boolean(ShareIntentModule?.hasShareIntent?.('')); } catch { return false; }
};

const currentRouteName = () => {
  try { return navigationRef.isReady() ? navigationRef.getCurrentRoute()?.name : null; } catch { return null; }
};

const isBootingRoute = () => {
  try {
    return BOOTING_ROUTES.has(navigationRef.getCurrentRoute()?.name);
  } catch {
    return true; // unreadable state → treat as still booting, never navigate blind
  }
};

export default function ShareIntentGate() {
  // The share comes from the module-level inbox, NOT from expo-share-intent's
  // React context: a share that lands while React swaps roots (new activity,
  // process alive) used to be delivered to the dying root's provider and lost.
  // See shareIntentInbox.js. The library's ShareIntentProvider stays mounted in
  // App.js only to drive the native reads (mount / foreground / iOS url).
  const pending = useSyncExternalStore(subscribeShare, peekShare, peekShare);
  const pendingId = pending ? pending.id : 0;
  const { theme } = useTheme();

  // COVER: while a share is on its way to ShareInbox, hide the chat list that
  // the app paints first. Without it the user saw the chat list for a moment
  // and then the picker pushed over it. Armed from the very first render when
  // native says a share is waiting (before the JS event even arrives), or as
  // soon as one lands in the inbox; dropped once ShareInbox is on screen, the
  // share is dropped, or a promised share never shows up. Never drawn over the
  // boot screens (Splash / Permissions / Sync) — those must stay usable.
  const [coverArmed, setCoverArmed] = useState(nativeHasPendingShare);
  const [routeName, setRouteName] = useState(currentRouteName);
  useEffect(() => {
    const update = () => setRouteName(currentRouteName());
    update();
    const unsub = navigationRef.addListener?.('state', update);
    return () => { if (typeof unsub === 'function') unsub(); };
  }, []);
  useEffect(() => {
    if (!pendingId) return;
    setCoverArmed(true);
    // Warm the picker's data while the cover is up, so ShareInbox lays out its
    // sections once instead of jumping when "Frequently contacted" arrives.
    loadShareInboxBasics();
  }, [pendingId]);
  useEffect(() => {
    if (routeName === 'ShareInbox') setCoverArmed(false);
  }, [routeName]);
  useEffect(() => {
    if (!coverArmed || pendingId) return undefined;
    // Armed by the native hint but nothing in the inbox yet: give it a moment.
    const t = setTimeout(() => { if (!peekShare()) setCoverArmed(false); }, COVER_MAX_WAIT_MS);
    return () => clearTimeout(t);
  }, [coverArmed, pendingId]);
  useEffect(() => {
    if (!coverArmed) return undefined;
    // Hard ceiling: whatever goes wrong, never leave the app blanked.
    const t = setTimeout(() => setCoverArmed(false), COVER_HARD_MAX_MS);
    return () => clearTimeout(t);
  }, [coverArmed]);
  const showCover = coverArmed && routeName !== 'ShareInbox' && !BOOTING_ROUTES.has(routeName || 'Splash');

  // Android: on mount (a brand-new root) and on every foreground, ask native for
  // a share it may still be holding. Covers the case where the library's own
  // read fired in the old root before this gate existed.
  useEffect(() => {
    installShareIntentInbox();
    if (Platform.OS !== 'android') return undefined;
    pullPendingShare();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') pullPendingShare();
    });
    return () => sub?.remove?.();
  }, []);

  // iOS ONLY — re-arm the native read on EVERY share.
  //
  // The share extension always opens the same url: `talkstry://dataUrl=talkstryShareKey#media`.
  // The key is a constant, so the string never differs between shares. Meanwhile
  // expo-share-intent only reads the App Group when expo-linking's
  // `useLinkingURL()` STATE changes — and React bails out of a setState with an
  // identical string, so that effect never re-ran. The first share of a session
  // worked (null → url) and every later one was dropped on the floor: the share
  // extension flashed open, wrote the file, opened the url, and the app ignored
  // it. (Verified on device: the native url event fires every time; the library
  // logs nothing, and a manual getShareIntent() immediately produced the share
  // that had been sitting unread in the App Group.)
  //
  // A share that arrives from ANOTHER app still recovered, because launching us
  // is a background→active transition and the library re-reads on that. Sharing
  // our own QR into TalksTry does not: the extension is presented inside our own
  // window, we never leave the foreground, and the url event is the only signal
  // there is. So read the App Group from that event ourselves. Android is
  // untouched — it re-reads the intent on its own.
  useEffect(() => {
    if (Platform.OS !== 'ios') return undefined;
    const pull = (url) => {
      // Only the share-extension handoff url; a normal deep link has no payload.
      if (!url || !url.includes('://dataUrl=')) return;
      console.log('[SHARE] ios re-read app group', { url });
      // Harmless when nothing is waiting: the native side answers "empty" and
      // emits no event, so this can't replay a share we already consumed.
      try { ShareIntentModule?.getShareIntent(url); } catch (_) {}
    };
    const urlSub = Linking.addEventListener('url', (event) => pull(event?.url));
    // Coming back from the share sheet is the other moment content can be
    // waiting — the extension writes the App Group BEFORE it opens the url, and
    // a url that never changed can't wake the library by itself.
    const appSub = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      try { pull(Linking.getLinkingURL?.()); } catch (_) {}
    });
    return () => { urlSub?.remove?.(); appSub?.remove?.(); };
  }, []);

  const handlingRef = useRef(false);
  const unmountedRef = useRef(false);
  // Re-runs the handler for a share that arrived while another was in flight.
  const [kick, setKick] = useState(0);

  // Cancel in-flight work on UNMOUNT ONLY — never on a re-render.
  useEffect(() => () => { unmountedRef.current = true; }, []);

  useEffect(() => {
    if (!pendingId || handlingRef.current) return;
    const entry = peekShare();
    if (!entry || entry.id !== pendingId) return;
    handlingRef.current = true;

    (async () => {
      try {
        const shareIntent = entry.intent;
        const payload = normalizeShare(shareIntent);

        console.log('[SHARE] intent received', {
          platform: Platform.OS,
          id: entry.id,
          files: payload.files.length,
          text: payload.text ? `${payload.text.slice(0, 40)}…` : undefined,
          firstUri: payload.files[0]?.file?.uri,
          firstName: payload.files[0]?.file?.name,
          firstType: payload.files[0]?.type,
          rawFileCount: Array.isArray(shareIntent?.files) ? shareIntent.files.length : 0,
        });

        // Nothing usable came through — clear and bail.
        if (!payload.files.length && !payload.text) {
          console.warn('[SHARE] dropped: no usable files or text', shareIntent);
          discardShare(entry.id);
          if (!unmountedRef.current) setCoverArmed(false);
          return;
        }

        // Wait until navigation is ready AND the boot chain has settled.
        //
        // navigationRef.isReady() alone is not enough: it flips true the moment
        // the container mounts, while Splash is still resolving auth. Every
        // startup screen finishes with navigation.reset() — Splash, PermissionsGate,
        // SyncScreen — which REPLACES the whole stack. Pushing ShareInbox before
        // that lands made the picker flash on screen and vanish into the chat list
        // a moment later.
        //
        // Warm shares (app already open on a normal screen) settle on the first
        // check, so this costs nothing there.
        let waited = 0;
        for (let i = 0; i < WAIT_TICKS; i += 1) {
          if (navigationRef.isReady() && !isBootingRoute()) break;
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, WAIT_INTERVAL_MS));
          waited += WAIT_INTERVAL_MS;
          // Unmounted mid-wait (root swap): leave the share in the inbox for the
          // gate of the new root.
          if (unmountedRef.current) return;
        }
        if (unmountedRef.current) return;
        if (!navigationRef.isReady() || isBootingRoute()) {
          console.warn('[SHARE] dropped: navigation never settled', {
            waitedMs: waited,
            ready: navigationRef.isReady(),
            route: navigationRef.isReady() ? navigationRef.getCurrentRoute()?.name : null,
          });
          discardShare(entry.id);
          if (!unmountedRef.current) setCoverArmed(false);
          return;
        }
        console.log('[SHARE] navigation settled', {
          waitedMs: waited,
          route: navigationRef.getCurrentRoute()?.name,
        });

        const session = await getStoredSession();
        const authed = !!(session?.userInfo && session?.accessToken);
        if (unmountedRef.current) return;

        // Claim only now, right before acting: if another gate (the other root)
        // already took it, or a newer share replaced it, do nothing.
        if (!claimShare(entry.id)) return;

        if (!authed) {
          setCoverArmed(false);
          console.warn('[SHARE] dropped: not authenticated → UserAgree');
          navigationRef.navigate('UserAgree');
          return;
        }

        console.log('[SHARE] → ShareInbox', { files: payload.files.length });
        navigationRef.navigate('ShareInbox', { share: payload });
      } finally {
        handlingRef.current = false;
        // A newer share may have arrived while this one was in flight; the
        // effect below re-runs on its id, but it was blocked by handlingRef.
        // Nudge subscribers so it gets picked up.
        const next = peekShare();
        if (!unmountedRef.current && next && next.id !== entry.id) {
          setTimeout(() => { if (!unmountedRef.current) setKick((k) => k + 1); }, 0);
        }
      }
    })();
  }, [pendingId, kick]);

  if (!showCover) return null;
  return (
    <View
      pointerEvents="auto"
      style={[styles.cover, { backgroundColor: theme?.colors?.background || '#FFFFFF' }]}
    />
  );
}

const styles = StyleSheet.create({
  cover: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 1000,
    elevation: 1000,
  },
});
