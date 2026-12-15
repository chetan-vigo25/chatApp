import React, { useState, useEffect } from 'react';
import { StatusBar } from 'expo-status-bar';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaView, SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import RootNavigator from './src/navigations/RootNavigator';
import { useFonts } from 'expo-font';
import { ThemeProvider, useTheme } from './src/contexts/ThemeContext';
import { ContactProvider } from './src/contexts/ContactContext';
import { DeviceInfoProvider } from './src/contexts/DeviceInfoContext';
import { NetworkProvider, useNetwork } from './src/contexts/NetworkContext';
import { DeviceLocationProvider } from './src/contexts/DeviceLoc';
import { ImageProvider } from './src/contexts/ImageProvider';
import { AuthProvider } from './src/contexts/AuthContext';
import { PresenceProvider } from './src/presence/store/PresenceContext';
import { RealtimeChatProvider } from './src/contexts/RealtimeChatContext';
import AppContent from './src/screens/AppContent';
import {  getFCMToken, initializeNotifications, setupNotificationCategory, setupCallNotificationCategory, ensureFcmTokenOnForeground } from './src/firebase/fcmService';
import { registerNotifeeForeground, ensureCallChannel } from './src/firebase/callNotifee';
import { setPushToken } from './src/Redux/Services/Socket/socket';
import { runFreshInstallSweep } from './src/utils/freshInstallSweep';
import { runMigrationSweep } from './src/services/kvStorage';
import 'react-native-get-random-values';
import NoInternet from './src/screens/NoInternet';
import { CallProvider } from './src/calls/CallProvider';
import CallContentInset from './src/calls/components/CallContentInset';
import AppLockGate from './src/components/AppLockGate';
import { ShareIntentProvider } from 'expo-share-intent';
// Must load before ShareIntentProvider's first native read: parks shares outside
// React so a root swap can't lose them (src/share/shareIntentInbox.js).
import './src/share/shareIntentInbox';
import { LanguageProvider } from './src/components/Translate';
 
import 'react-native-gesture-handler';
 
export default function App() {
 
    useEffect(() => {
      let cleanup;
      let notifeeCleanup;
      const setup = async () => {
        try {
          // First thing on boot: if this is a fresh (re)install, purge iOS
          // keychain leftovers from the previous install (uninstall wipes
          // SQLite/AsyncStorage but NOT the keychain).
          await runFreshInstallSweep();
          // One-time AsyncStorage→MMKV copy of the moved keys. Not awaited: reads are
          // read-through, so nothing depends on it finishing.
          runMigrationSweep().catch(() => {});
 
          // Setup iOS notification categories (reply buttons etc.)
          await setupNotificationCategory();
          // Register the incoming-call category (Accept / Decline) up front so the
          // buttons appear on the FIRST call push too — on iOS the OS needs the
          // category registered before the notification arrives (Android presents
          // it locally so this is just a safe, idempotent pre-warm there).
          await setupCallNotificationCategory();
 
          // Get and store FCM token
          const token = await getFCMToken();
          if (token) {
            await AsyncStorage.setItem('fcmToken', token);
            if (__DEV__) console.log('FCM token stored …' + String(token).slice(-6));
            // Register the CURRENT token with the backend session on every boot.
            // A rebuild/reinstall (or any FCM rotation) changes the token, but the
            // backend otherwise only learns it at login — so it keeps pushing to a
            // dead token and call/message pushes report `sent: 0` while the device
            // is backgrounded/locked. setPushToken stores it + (re)registers over
            // the socket (idempotent; fires on connect if not yet connected).
            setPushToken(token);
          } else {
            // No token yet — the most common cause on a cold start is that the
            // permission prompt was DEFERRED because the Activity wasn't attached
            // when this boot effect ran (AppState !== 'active'), so the OS dialog
            // never showed. Watch for the app becoming foregrounded and re-drive
            // getFCMToken() then — that's when the prompt can legally appear and
            // the token can be fetched. Self-removes once a token is obtained.
            ensureFcmTokenOnForeground();
          }
 
          // Setup foreground listeners (background handler is in index.js)
          cleanup = initializeNotifications();
 
          // Full-screen incoming-call notifications (Android): pre-create the ring
          // channel and listen for Accept/Decline taps while the app is open. The
          // cold-start launch action is replayed by CallProvider (once its call
          // listeners + auth are ready), not here — doing it here races auth
          // restore and the Accept-from-notification action gets lost.
          await ensureCallChannel();
          notifeeCleanup = registerNotifeeForeground();
        } catch (error) {
          console.error('FCM setup error:', error);
        }
      };
      setup();
      return () => {
        if (cleanup) cleanup();
        if (notifeeCleanup) notifeeCleanup();
      };
    }, []);
 
  // options.debug: dev-only tracing of the library's own share pipeline
  // (useShareIntent[refresh] / [onChange] / [parsed]). Android drops a share
  // silently when the activity isn't task root — the native side re-launches
  // itself and returns WITHOUT notifying JS — and these logs are the only way to
  // see which stage swallowed it.
  return (
    <ShareIntentProvider options={{ debug: __DEV__ }}>
     <SafeAreaProvider>
     <KeyboardProvider statusBarTranslucent navigationBarTranslucent>
       <ThemeProvider>
        {/* Selected app language + the on-disk translation cache. Sits high so
            every screen using the translated <Text> re-renders the moment the
            user picks a different language — no app restart needed. */}
        <LanguageProvider>
         <NetworkProvider>
           <DeviceInfoProvider>
            <AuthProvider>
              <ContactProvider>
               <ImageProvider>
                <DeviceLocationProvider>
                 <PresenceProvider>
                  <RealtimeChatProvider>
                    <CallProvider>
                      <CallContentInset>
                        <AppContent />
                        <AppLockGate />
                      </CallContentInset>
                    </CallProvider>
                  </RealtimeChatProvider>
                 </PresenceProvider>
                </DeviceLocationProvider>
               </ImageProvider>
              </ContactProvider>
            </AuthProvider>
           </DeviceInfoProvider>
         </NetworkProvider>
        </LanguageProvider>
       </ThemeProvider>
     </KeyboardProvider>
     </SafeAreaProvider>
    </ShareIntentProvider>
  );
}