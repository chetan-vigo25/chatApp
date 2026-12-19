import { io } from 'socket.io-client';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { SOCKET_URL } from '@env';
import { Alert, AppState, Platform } from 'react-native';
import { performSessionReset, saveAuthSession } from '../../../services/sessionManager';
import secureTokenStore from '../../../services/secureTokenStore';
import { resetToLogin, resetToAccountStatus } from '../navigationService';
import ChatDatabase from '../../../services/ChatDatabase';
import { connectSocketSafely } from './socketConnectGuard';

// Presence heartbeat: while the app is foregrounded we refresh the server's
// liveness key on this cadence. Stopped on background/disconnect so a suspended
// app stops being counted as live (the server's conn-key TTL then expires).
// Short (~4s) so presence is snappy — a force-killed app lapses offline within
// ~9-12s (server conn TTL + sweeper). MUST stay <= server PRESENCE_CONN_TTL_SECONDS.
const PRESENCE_HEARTBEAT_MS = 4000;
let presenceHeartbeatTimer = null;

// Half-open ("zombie") connection watchdog.
//
// socket.connected can stay TRUE on a link that carries nothing — seen on
// device after the network dropped and came back on a different AP, with the
// transport stuck on long-polling: the app looked online, but no message, no
// receipt and no heartbeat response ever arrived again, and only an app restart
// fixed it. engine.io's own ping timeout did NOT catch it.
//
// The server answers every heartbeat with `presence:heartbeat:response`, so
// while the app is foregrounded SOMETHING must arrive at least every few
// seconds. If nothing has, the link is dead — drop it and reconnect.
const DEAD_LINK_MS = 20000;
let lastInboundAt = Date.now();
const noteInboundTraffic = () => { lastInboundAt = Date.now(); };

const startPresenceHeartbeat = () => {
  if (presenceHeartbeatTimer) return;
  // Fresh window: the heartbeat stops in background, so the last inbound packet
  // can be minutes old on foreground without the link being dead.
  lastInboundAt = Date.now();
  const tick = () => {
    if (!socket || !socket.connected) return;
    if (Date.now() - lastInboundAt > DEAD_LINK_MS) {
      console.warn('💀 socket looks connected but nothing inbound — forcing reconnect');
      lastInboundAt = Date.now(); // don't retrigger while the reconnect runs
      try { socket.disconnect(); } catch (_) { /* */ }
      try { connectSocketSafely(socket); } catch (_) { /* */ }
      return;
    }
    socket.emit('presence:heartbeat');
  };
  tick();
  presenceHeartbeatTimer = setInterval(tick, PRESENCE_HEARTBEAT_MS);
};

const stopPresenceHeartbeat = () => {
  if (presenceHeartbeatTimer) {
    clearInterval(presenceHeartbeatTimer);
    presenceHeartbeatTimer = null;
  }
};

// Mirror inbound presence into SQLite so the UI can cold-render last-known state.
const persistPresenceEvent = (raw) => {
  try {
    const data = raw?.data || raw || {};
    const userId = data.userId || data?.presence?.userId;
    if (!userId) return;
    const presence = data.presence || data;
    ChatDatabase.upsertPresenceCache(String(userId), {
      status: presence.status,
      lastSeen: presence.lastSeen,
    });
  } catch {
    // best-effort cache write
  }
};

// ACCESS_TOKEN / REFRESH_TOKEN_* are handled by `secureTokenStore` (Keychain /
// AndroidKeyStore) — they are named here only for reference. DEVICE_ID and
// SESSION_ID are plain identifiers and remain in AsyncStorage.
const STORAGE_KEYS = {
  ACCESS_TOKEN: 'accessToken',
  REFRESH_TOKEN_HASH: 'refreshTokenHash',
  REFRESH_TOKEN_LEGACY: 'refreshToken',
  DEVICE_ID: 'deviceId',
  SESSION_ID: 'sessionId',
};

const TOKEN_ERROR_REGEX = /(token expired|invalid token|jwt expired|authentication failed|unauthorized|not authorized|invalid credentials)/i;
const REAUTH_TIMEOUT_MS = 15000;
const REAUTH_CONNECT_TIMEOUT_MS = 8000;
const REAUTH_MAX_ATTEMPTS = 3;
const REAUTH_RETRY_BASE_DELAY_MS = 800;

let socket = null;
let sessionId = '';
let deviceId = '';
let accessTokenCache = '';
let appState = AppState.currentState;
let socketListenersBound = false;
let reauthPromise = null;
let isReauthenticating = false;
let currentNavigation = null;
let currentDeviceInfo = null;
// Device push (FCM/APNs) token. Registered with the backend session via
// `notification:device:register` so the server can target this device with push
// notifications (new messages AND incoming-call wake pushes). Without this the
// session has no token and `sendPushToUser` reaches 0 devices.
let pushToken = '';
// iOS PushKit (VoIP) token — used to wake a terminated/locked app for incoming
// calls and report them to CallKit. Separate from the APNs/FCM `pushToken` used
// for message/data notifications.
let voipToken = '';
// APNs environment this build's VoIP token belongs to ('development' |
// 'production'), derived from the embedded provisioning profile (see
// src/utils/voipEnv.js). null = could not be derived reliably -> field omitted.
let voipEnv = null;

const socketStateSubscribers = new Set();
const pendingEmitQueue = [];
const MAX_PENDING_EMIT = 200;
// True only between the server's `authenticated` success for THIS connection
// and the next disconnect. The server binds socket.userId ASYNCHRONOUSLY after
// our `authenticate` emit (JWT + Redis + Mongo), so anything emitted in that
// window is rejected with NOT_AUTHENTICATED and silently lost — including
// `notification:device:register`, which is how the backend learns this
// device's FCM token. A dropped registration = no push for this device until
// the next reconnect. All app-level emits must wait for this flag.
let isSocketAuthenticated = false;
// Compat valve: if a server never sends `authenticated` (older backend), the
// queue must not stay blocked forever — flush anyway after this delay.
const AUTH_FLUSH_FALLBACK_MS = 8000;
let authFlushFallbackTimer = null;
const clearAuthFlushFallback = () => {
  if (authFlushFallbackTimer) {
    clearTimeout(authFlushFallbackTimer);
    authFlushFallbackTimer = null;
  }
};

const socketState = {
  status: 'idle',
  connected: false,
  reconnectAttempts: 0,
  lastConnectedAt: null,
  lastDisconnectedAt: null,
  lastError: null,
};

const notifySocketStateSubscribers = () => {
  const snapshot = { ...socketState };
  socketStateSubscribers.forEach((callback) => {
    try {
      callback(snapshot);
    } catch (error) {
      console.warn('socket state subscriber callback error', error);
    }
  });
};

const updateSocketState = (partial = {}) => {
  Object.assign(socketState, partial);
  notifySocketStateSubscribers();
};

const getDeviceInfoPayload = (deviceData) => ({
  platform: deviceData?.osName || 'unknown',
  version: deviceData?.appVersion || '1.0.0',
  model: deviceData?.brand || 'unknown',
});

const flushPendingEmitQueue = () => {
  if (!socket || !socket.connected || !isSocketAuthenticated || reauthPromise || pendingEmitQueue.length === 0) return;

  while (pendingEmitQueue.length > 0) {
    const queued = pendingEmitQueue.shift();
    if (!queued?.event) continue;
    socket.emit(queued.event, queued.payload, queued.ack);
  }
};

const AUTH_TOKEN_ERROR_CODES = new Set(['AUTH_TOKEN_EXPIRED', 'AUTH_TOKEN_INVALID']);

const isTokenErrorPayload = (payload = {}) => {
  const message = String(payload?.message || payload?.error || payload?.reason || '');
  // The backend now tags auth failures with an explicit code (and `expired`),
  // which is more reliable than message-sniffing. Honour both.
  const code = String(payload?.code || payload?.data?.code || '');
  if (AUTH_TOKEN_ERROR_CODES.has(code)) return true;
  if (payload?.expired === true || payload?.data?.expired === true) return true;
  if (payload?.data?.valid === false) return true;
  return TOKEN_ERROR_REGEX.test(message);
};

const isAuthConnectError = (error) => {
  // socket.io attaches the server middleware's rejection payload to `error.data`
  // (that's how `next(new Error(...))` with extra fields arrives). Check it with
  // the same rules as an in-band auth failure so an expired-token handshake is
  // still recognised even when `message` is a generic label.
  if (error?.data && isTokenErrorPayload(error.data)) return true;
  const message = String(error?.message || error?.description || error || '');
  return TOKEN_ERROR_REGEX.test(message);
};

const isTemporaryReauthError = (error) => {
  const message = String(error?.message || error || '').toLowerCase();
  return (
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('network') ||
    message.includes('connect') ||
    message.includes('disconnected') ||
    message.includes('transport') ||
    message.includes('temporary')
  );
};

const createAuthRejectedError = (message = 'Reauthentication rejected by server') => {
  const error = new Error(message);
  error.code = 'REAUTH_REJECTED';
  error.isAuthRejected = true;
  return error;
};

const getAuthStorage = async () => {
  try {
    // Tokens come from the encrypted store; deviceId/sessionId are plain
    // identifiers and stay in AsyncStorage.
    const [tokens, values] = await Promise.all([
      secureTokenStore.getTokens(),
      AsyncStorage.multiGet([STORAGE_KEYS.DEVICE_ID, STORAGE_KEYS.SESSION_ID]),
    ]);

    const map = Object.fromEntries(values);
    return {
      accessToken: tokens.accessToken || null,
      refreshTokenHash: tokens.refreshTokenHash || null,
      deviceId: map[STORAGE_KEYS.DEVICE_ID] || null,
      sessionId: map[STORAGE_KEYS.SESSION_ID] || null,
    };
  } catch (error) {
    console.error('❌ Error reading auth storage:', error);
    return { accessToken: null, refreshTokenHash: null, deviceId: null, sessionId: null };
  }
};

const persistAuthStorage = async ({ accessToken, refreshTokenHash, deviceId, sessionId }) => {
  const writes = [];

  if (accessToken || refreshTokenHash || deviceId) {
    await saveAuthSession({
      accessToken,
      refreshToken: refreshTokenHash,
      deviceId,
    });
  }

  // The refresh token is NOT written here any more: saveAuthSession above
  // already persists it under both names through the encrypted store, and
  // re-writing it via AsyncStorage.multiSet would put a plaintext copy back on
  // disk — the exact thing this migration removes.

  if (sessionId) {
    writes.push([STORAGE_KEYS.SESSION_ID, String(sessionId)]);
  }

  if (writes.length > 0) {
    await AsyncStorage.multiSet(writes);
  }

  console.log('🗄️ token storage update', {
    hasAccessToken: !!accessToken,
    hasRefreshTokenHash: !!refreshTokenHash,
    hasDeviceId: !!deviceId,
    hasSessionId: !!sessionId,
  });
};

const safeDisconnectSocket = () => {
  if (!socket) return;
  socket.removeAllListeners();
  socket.disconnect();
  socket = null;
  socketListenersBound = false;
};

const handleLogout = async (navigation = currentNavigation, alertMessage = null) => {
  try {
    console.warn('🚪 Logging out due to authentication/session failure');
    safeDisconnectSocket();
    updateSocketState({
      status: 'logged_out',
      connected: false,
      lastDisconnectedAt: Date.now(),
    });

    sessionId = '';
    deviceId = '';
    accessTokenCache = '';
    pendingEmitQueue.length = 0;

    // Teardown is best-effort — it must NEVER block the redirect to Login.
    try {
      await performSessionReset({
        reason: 'socket_logout',
        resetNavigation: false,
        clearAllStorage: true,
      });
    } catch (e) {
      console.error('❌ session reset failed during logout (continuing):', e?.message);
    }
  } catch (error) {
    console.error('❌ Error during logout:', error);
  } finally {
    // ALWAYS redirect via the ROOT navigation container ref (retries until
    // ready). The passed `navigation` prop can be stale/null or scoped to a
    // nested navigator, which is why a forced logout sometimes failed to leave
    // the current screen.
    resetToLogin();

    // Surface why the user was logged out (e.g. admin deactivated the account).
    if (alertMessage) {
      Alert.alert('Logged out', alertMessage);
    }
  }
};

// Register this device's push token on the active backend session so the server
// can push to it. Safe to call repeatedly (idempotent upsert server-side).
const emitDeviceRegister = () => {
  // Send as soon as we have EITHER a regular push token or a VoIP token — the
  // VoIP token is what powers incoming-call CallKit pushes and must reach the
  // backend even if the standard APNs/FCM token hasn't arrived yet.
  // Auth-gated: a pre-auth register is rejected server-side (NOT_AUTHENTICATED)
  // and silently lost — the session then has NO fcmToken and gets NO pushes.
  // The `authenticated` handler re-runs emitDeviceEvents(), so a skip here is
  // always retried once auth lands.
  if (!socket || !socket.connected || !isSocketAuthenticated || !deviceId || (!pushToken && !voipToken)) {
    // Dev visibility: a silent skip here means the backend never learns this
    // device's push/VoIP token → killed-app calls can NEVER ring. Log why.
    if (__DEV__) {
      console.log('📲 device register SKIPPED', {
        socketConnected: !!(socket && socket.connected),
        socketAuthenticated: isSocketAuthenticated,
        hasDeviceId: !!deviceId,
        hasPushToken: !!pushToken,
        hasVoipToken: !!voipToken,
      });
    }
    return;
  }
  if (__DEV__) {
    console.log('📲 → notification:device:register', {
      hasPushToken: !!pushToken,
      hasVoipToken: !!voipToken,
      voipTokenLen: voipToken ? voipToken.length : 0,
    });
  }
  socket.emit('notification:device:register', {
    deviceId,
    ...(pushToken ? { pushToken } : {}),
    pushProvider: Platform.OS === 'ios' ? 'apns' : 'fcm',
    // iOS-only PushKit token for incoming-call VoIP pushes (CallKit). Omitted on
    // Android, where call pushes ride the existing FCM data-message path.
    ...(voipToken ? { voipToken } : {}),
    // Additive (P-C-11): lets the backend pick the right APNs host first time.
    // An older backend ignores the unknown field.
    ...(voipToken && voipEnv ? { voipEnv } : {}),
    deviceInfo: getDeviceInfoPayload(currentDeviceInfo),
  }, (response) => {
    if (response) {
      console.log('📲 notification:device:register response', {
        status: response?.status,
        message: response?.message,
      });
    }
  });
};

const emitDeviceEvents = () => {
  if (!socket || !socket.connected) return;
  socket.emit('device:sessions', {}, (response) => {
    if (response) {
      console.log('📱 device:sessions response', {
        status: response?.status,
        message: response?.message,
      });
    }
  });
  // Push token registration rides along with the device events on (re)connect.
  emitDeviceRegister();
};

// Called by the app once it has acquired an FCM/APNs token (and on refresh).
// Stores it and immediately (re)registers if the socket is already connected.
export const setPushToken = (token) => {
  const next = token ? String(token) : '';
  if (next === pushToken) return;
  pushToken = next;
  emitDeviceRegister();
};

// Register the iOS PushKit (VoIP) token. Re-registers the device so the backend
// can target incoming-call VoIP pushes at this device. Safe to call repeatedly.
export const setVoipToken = (token) => {
  const next = token ? String(token) : '';
  if (next === voipToken) return;
  voipToken = next;
  if (__DEV__) console.log('📞 VoIP (PushKit) token received', { len: next.length });
  emitDeviceRegister();
};

// P-C-11: remember which APNs environment the VoIP token belongs to. Re-registers
// only when a VoIP token is already known (the env then rides along with it).
export const setVoipEnv = (env) => {
  const next = env === 'development' || env === 'production' ? env : null;
  if (next === voipEnv) return;
  voipEnv = next;
  if (voipToken) emitDeviceRegister();
};

// P-C-18: PushKit invalidated the VoIP token (AppDelegate left a note). Stop
// re-sending the dead token on every reconnect; the replacement arrives through
// setVoipToken when PushKit issues it. Memory only - nothing is emitted.
export const clearVoipToken = () => {
  voipToken = '';
};

const reconnectSocketWithFreshToken = async ({ accessToken, deviceId }) => {
  if (!socket) return;

  socket.auth = {
    ...(socket.auth || {}),
    token: accessToken,
    deviceId,
    deviceInfo: getDeviceInfoPayload(currentDeviceInfo),
  };

  updateSocketState({ status: 'reconnecting_after_refresh', connected: false });
  console.log('🔁 socket reconnect triggered', {
    hasAccessToken: !!accessToken,
    hasDeviceId: !!deviceId,
  });

  await new Promise((resolve) => {
    let settled = false;

    const finalize = () => {
      if (settled) return;
      settled = true;
      socket.off('connect', onConnect);
      socket.off('connect_error', onError);
      resolve();
    };

    const onConnect = () => {
      console.log('✅ socket reconnect after refresh success');
      socket.emit('user:sync');
      finalize();
    };

    const onError = (error) => {
      // Transient network failure — log-level so LogBox stays quiet; we retry.
      console.log('🔁 socket reconnect after refresh failed (will retry):', error?.message || error);
      finalize();
    };

    socket.once('connect', onConnect);
    socket.once('connect_error', onError);

    if (socket.connected) {
      socket.disconnect();
    }

    // A CONNECT already in flight carries the OLD token: restart it once
    // instead of stacking a second CONNECT (server force-closes on that).
    connectSocketSafely(socket, { restartIfConnecting: true });
    setTimeout(finalize, 10000);
  });
};

const completeReauthentication = async (response) => {
  if (!response?.status) {
    throw new Error(response?.message || 'Reauthentication failed');
  }

  const nextAccessToken = response?.data?.accessToken;
  const nextRefreshTokenHash = response?.data?.refreshTokenHash;
  const nextSessionId = response?.data?.sessionId || sessionId;
  const nextDeviceId = response?.data?.deviceId || deviceId;

  if (!nextAccessToken || !nextRefreshTokenHash || !nextDeviceId) {
    throw new Error('Reauthentication response missing required auth fields');
  }

  sessionId = String(nextSessionId || '');
  deviceId = String(nextDeviceId || '');
  accessTokenCache = String(nextAccessToken);

  await persistAuthStorage({
    accessToken: nextAccessToken,
    refreshTokenHash: nextRefreshTokenHash,
    deviceId: nextDeviceId,
    sessionId: nextSessionId,
  });

  console.log('✅ reauthenticated success', {
    userId: response?.data?.userId,
    sessionId,
    deviceId,
  });

  await reconnectSocketWithFreshToken({
    accessToken: nextAccessToken,
    deviceId: nextDeviceId,
  });
};

const requestSocketReauthentication = async (reason = 'unknown', navigation = currentNavigation) => {
  if (reauthPromise) {
    console.log('⏳ reauthentication already in progress, waiting for active request');
    return reauthPromise;
  }

  isReauthenticating = true;
  reauthPromise = (async () => {
    updateSocketState({ status: 'reauthenticating', connected: !!socket?.connected });

    const auth = await getAuthStorage();
    if (!auth?.refreshTokenHash || !auth?.deviceId) {
      // Do NOT log out here — storage can be transiently unreadable and the
      // existing access token may still be valid. Treat as a temporary failure
      // so we retry later instead of wiping a live session.
      console.warn('⚠️ Missing refreshTokenHash/deviceId for socket reauth (will retry, no logout)');
      throw new Error('reauthentication temporary failure: missing refresh credentials');
    }

    const reauthPayload = {
      refreshTokenHash: String(auth.refreshTokenHash),
      deviceId: String(auth.deviceId),
    };

    const socketRef = socket;
    if (!socketRef) {
      // Transient: socket not built yet. Retry later, never log out.
      throw new Error('reauthentication temporary failure: socket not initialized');
    }

    let lastError = null;

    for (let attempt = 1; attempt <= REAUTH_MAX_ATTEMPTS; attempt += 1) {
      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          let timeoutHandle = null;
          let connectTimeoutHandle = null;

          const cleanup = () => {
            if (timeoutHandle) {
              clearTimeout(timeoutHandle);
              timeoutHandle = null;
            }
            if (connectTimeoutHandle) {
              clearTimeout(connectTimeoutHandle);
              connectTimeoutHandle = null;
            }
            socketRef.off('reauthenticated', onReauthenticated);
            socketRef.off('reauthentication_failed', onReauthFailed);
            socketRef.off('connect', onConnect);
            socketRef.off('connect_error', onConnectError);
          };

          const finalize = (error = null) => {
            if (settled) return;
            settled = true;
            cleanup();
            if (error) reject(error);
            else resolve();
          };

          const onReauthenticated = (response) => {
            console.log('📥 reauthenticated response received', {
              status: response?.status,
              message: response?.message,
              attempt,
            });

            if (response?.status !== true) {
              // Treat as a temporary/retryable failure — never a logout. The
              // in-loop retry runs, and if exhausted the session is preserved.
              finalize(new Error(`reauthentication temporary failure: ${response?.message || 'reauth rejected'}`));
              return;
            }

            completeReauthentication(response)
              .then(() => finalize())
              .catch((err) => finalize(err));
          };

          // The server replies to a REJECTED reauth with a dedicated
          // `reauthentication_failed` event (not on `reauthenticated`).
          // POLICY: a reauth failure must NEVER log the user out on its own. A
          // logged-in session stays logged in until the user explicitly logs out
          // (or the server sends an explicit terminal event — force_logout /
          // device:terminated / logout / account deleted-or-blocked). So we treat
          // EVERY reauth failure as a temporary/retryable condition: the loop
          // retries, and if it exhausts, the session is preserved and the next
          // connect / foreground / token-failure event tries again.
          const onReauthFailed = (response) => {
            const data = response?.data || {};
            const code = String(data.code || '');
            const serverMessage = data.message || response?.message || 'Reauthentication temporarily failed';
            console.warn('📥 reauthentication_failed received (will retry, no logout)', { code, attempt });
            finalize(new Error(`reauthentication temporary failure: ${serverMessage}`));
          };

          const onConnectError = (error) => {
            // Only an AUTH-shaped handshake rejection means anything here. A
            // plain transport failure ("websocket error", "xhr poll error",
            // "timeout") is a radio blip that socket.io is already retrying
            // underneath us — aborting the attempt on it burned all three
            // retries in a few seconds and produced the endless
            // "socket reauthentication attempt failed" loop against a token
            // that was perfectly valid (REST kept working throughout). Let the
            // connect-phase timeout be the only thing that gives up.
            if (!isAuthConnectError(error)) {
              console.log('⏳ reauth: ignoring transient connect_error (socket.io still retrying):', error?.message || error);
              return;
            }
            finalize(new Error(error?.message || 'Socket connect_error during reauthentication'));
          };

          const emitReauth = () => {
            console.log('📤 reauthenticate request sent', {
              reason,
              attempt,
              deviceId: reauthPayload.deviceId,
              hasRefreshTokenHash: !!reauthPayload.refreshTokenHash,
            });
            socketRef.emit('reauthenticate', reauthPayload);
          };

          const onConnect = () => {
            if (connectTimeoutHandle) {
              clearTimeout(connectTimeoutHandle);
              connectTimeoutHandle = null;
            }
            emitReauth();
          };

          // Use .once() to avoid listener leaks across retry attempts.
          socketRef.once('reauthenticated', onReauthenticated);
          socketRef.once('reauthentication_failed', onReauthFailed);
          // .on (not .once): onConnectError ignores transient errors, so it has
          // to survive them. cleanup() removes it with .off on every exit path.
          socketRef.on('connect_error', onConnectError);

          timeoutHandle = setTimeout(() => {
            console.log('⏱️ reauthentication timeout occurred (will retry)', {
              timeoutMs: REAUTH_TIMEOUT_MS,
              attempt,
              socketConnected: socketRef.connected,
            });
            finalize(new Error('reauthentication timeout'));
          }, REAUTH_TIMEOUT_MS);

          if (socketRef.connected) {
            emitReauth();
            return;
          }

          // Separate timeout for the connection phase
          connectTimeoutHandle = setTimeout(() => {
            console.log('⏱️ reauthentication connect timeout (will retry)', {
              timeoutMs: REAUTH_CONNECT_TIMEOUT_MS,
              attempt,
            });
            finalize(new Error('reauthentication timeout'));
          }, REAUTH_CONNECT_TIMEOUT_MS);

          socketRef.once('connect', onConnect);
          // In flight already → its 'connect' fires onConnect; never a 2nd CONNECT.
          connectSocketSafely(socketRef);
        });

        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        const maybeTemporary = isTemporaryReauthError(error);
        const canRetry = maybeTemporary && attempt < REAUTH_MAX_ATTEMPTS;

        console.warn('⚠️ socket reauthentication attempt failed', {
          reason,
          attempt,
          canRetry,
          message: error?.message || String(error),
        });

        if (!canRetry) {
          throw error;
        }

        const retryDelay = REAUTH_RETRY_BASE_DELAY_MS * attempt;
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
      }
    }

    if (lastError) {
      throw lastError;
    }

    updateSocketState({
      status: socket?.connected ? 'connected' : 'disconnected',
      connected: !!socket?.connected,
      lastError: null,
    });
    // A successful reauthenticate re-bound this socket's session server-side —
    // it counts as authenticated even though no 'authenticated' event fires.
    isSocketAuthenticated = !!socket?.connected;
    // Re-register the device's push/VoIP token on the re-bound session (a
    // pre-reauth register would have been dropped NOT_AUTHENTICATED).
    if (isSocketAuthenticated) emitDeviceEvents();
    flushPendingEmitQueue();
  })()
    .catch(async (error) => {
      // POLICY: a reauth failure NEVER logs the user out. Whatever went wrong
      // (rejected token, timeout, network, missing creds) is treated as a
      // recoverable/temporary state — the session is preserved locally and the
      // next connect / foreground / token-failure event retries reauth. Only an
      // explicit terminal server event (force_logout / device:terminated /
      // logout / account deleted-or-blocked) or the user's own logout button
      // ends the session. Log-level keeps LogBox from flagging a routine miss.
      console.log('❌ socket reauthentication failed (kept logged in, will retry):', error?.message || error);

      updateSocketState({
        status: 'reauth_temporary_failure',
        connected: !!socket?.connected,
        lastError: error?.message || 'reauth_temporary_failure',
      });

      throw error;
    })
    .finally(() => {
      reauthPromise = null;
      isReauthenticating = false;
    });

  return reauthPromise;
};

const attachCoreSocketListeners = (navigation) => {
  if (!socket || socketListenersBound) return;
  socketListenersBound = true;

  // Any inbound packet counts as proof the link is alive (see DEAD_LINK_MS).
  try { socket.onAny(noteInboundTraffic); } catch (_) { /* */ }

  socket.on('connect', async () => {
    console.log('✅ socket connected', { socketId: socket?.id });
    isSocketAuthenticated = false;
    noteInboundTraffic();
    updateSocketState({
      status: 'connected',
      connected: true,
      reconnectAttempts: 0,
      lastConnectedAt: Date.now(),
      lastError: null,
    });

    // Read the token fresh from storage: the HTTP layer's silent refresh writes
    // it through secureTokenStore, so the module-level accessTokenCache here can
    // be stale — handshaking with it costs a guaranteed failed auth + reauth
    // round-trip. (The read itself is cheap: secureTokenStore serves it from
    // memory once warm, so this is not a Keychain hit per reconnect.)
    let authToken = accessTokenCache;
    try {
      const stored = await getAuthStorage();
      if (stored?.accessToken) {
        authToken = stored.accessToken;
        accessTokenCache = stored.accessToken;
      }
    } catch { /* fall back to cache */ }
    socket.emit('authenticate', {
      token: authToken,
      deviceId,
      deviceInfo: getDeviceInfoPayload(currentDeviceInfo),
    });

    if (authToken) {
      socket.emit('token:validate', { token: authToken });
    }

    // Everything else (device/push-token registration, queued emits, presence
    // announce + heartbeat) waits for the server's `authenticated` success —
    // the server binds socket.userId asynchronously, and anything sent before
    // that is rejected NOT_AUTHENTICATED and lost (a lost device register =
    // this device never receives push notifications until the next reconnect).
    clearAuthFlushFallback();
    authFlushFallbackTimer = setTimeout(() => {
      authFlushFallbackTimer = null;
      if (socket && socket.connected && !isSocketAuthenticated && !reauthPromise) {
        // Server never confirmed auth (older backend?) — unblock the queue so
        // outgoing messages aren't stuck forever. flushPendingEmitQueue still
        // refuses to run mid-reauth.
        isSocketAuthenticated = true;
        emitDeviceEvents();
        flushPendingEmitQueue();
        if (AppState.currentState === 'active') {
          socket.emit('presence:active');
          startPresenceHeartbeat();
        }
      }
    }, AUTH_FLUSH_FALLBACK_MS);
  });

  socket.on('disconnect', (reason) => {
    console.log('🔌 socket disconnected', { reason });
    isSocketAuthenticated = false;
    clearAuthFlushFallback();
    stopPresenceHeartbeat();
    updateSocketState({
      status: 'disconnected',
      connected: false,
      lastDisconnectedAt: Date.now(),
    });

    if (reason === 'io server disconnect') {
      requestSocketReauthentication('server_disconnect', navigation).catch(() => {});
    } else if (reason !== 'io client disconnect') {
      scheduleInCallReconnect(reason);
    }
  });

  // Persist presence broadcasts to SQLite for instant cold-render.
  socket.on('presence:update', persistPresenceEvent);
  socket.on('presence:subscribed:update', persistPresenceEvent);
  socket.on('presence:bulk', (raw) => {
    const entries = raw?.data?.entries || raw?.entries || [];
    entries.forEach((e) => persistPresenceEvent({ data: e }));
  });

  socket.on('connect_error', (error) => {
    // Routine: fires whenever the network drops or the OS suspends the socket
    // (screen off, Wi-Fi/data toggle). Logged at log-level — NOT console.error —
    // so React Native's LogBox doesn't surface a red "websocket error" overlay
    // for an expected, self-healing event. The reconnect logic recovers silently.
    // engine.io buries the ACTUAL cause (ECONNREFUSED, timeout, TLS mismatch,
    // an HTTP status from a proxy) in `description`/`context` and only surfaces
    // the useless label "websocket error" as `message` — log all of it, or a
    // real server-side failure is indistinguishable from a radio blip.
    console.log('🔌 socket connect_error (will retry):', {
      message: error?.message || String(error),
      type: error?.type,
      description: error?.description?.message || error?.description,
      statusCode: error?.context?.status ?? error?.description?.status,
      transport: socket?.io?.engine?.transport?.name,
      url: SOCKET_URL,
    });
    updateSocketState({
      status: 'connect_error',
      connected: false,
      lastError: error?.message || 'connect_error',
    });

    // Handshake refused because the account is gone (deleted while this app
    // was closed/offline) — no reauth can fix that; tear down once.
    const acctCode = error?.data?.code || error?.data?.errorCode || error?.data?.data?.code;
    if (acctCode === 'ACCOUNT_DELETED' || acctCode === 'ACCOUNT_NOT_FOUND') {
      handleAccountDeletedSignal(error?.data?.message || null);
      return;
    }

    if (isAuthConnectError(error)) {
      requestSocketReauthentication('connect_error_auth', navigation).catch(() => {});
    }
  });

  socket.on('reconnect_attempt', (attemptNumber) => {
    // Refresh the handshake auth token before each reconnect. socket.io reuses the
    // token set at init for auto-reconnects, so after a long background (common on
    // iOS, which suspends sockets aggressively) the old token may have expired and
    // the handshake would fail — delaying or dropping incoming-call delivery. Using
    // the freshest cached access token keeps the reconnect handshake valid.
    if (socket && accessTokenCache) {
      socket.auth = { ...(socket.auth || {}), token: accessTokenCache };
    }
    // Also refresh the cache from storage (fire-and-forget) so a token the HTTP
    // layer rotated out-of-band reaches the next handshake attempt.
    getAuthStorage().then((stored) => {
      if (stored?.accessToken && socket) {
        accessTokenCache = stored.accessToken;
        socket.auth = { ...(socket.auth || {}), token: stored.accessToken };
      }
    }).catch(() => {});
    updateSocketState({ status: 'reconnecting', connected: false, reconnectAttempts: attemptNumber || 0 });
  });

  socket.on('reconnect', (attemptNumber) => {
    updateSocketState({
      status: 'connected',
      connected: true,
      reconnectAttempts: attemptNumber || 0,
      lastConnectedAt: Date.now(),
      lastError: null,
    });
    // No flush here — 'connect' fires alongside 'reconnect' and the queue is
    // flushed once the server confirms `authenticated` for the new connection.
  });

  socket.on('reconnect_failed', () => {
    updateSocketState({ status: 'reconnect_failed', connected: false });
  });

  socket.on('authenticated', (response) => {
    if (response?.status === true) {
      // The server has bound socket.userId — app-level emits are now safe.
      isSocketAuthenticated = true;
      // A fresh, authenticated session: an account-deletion teardown window
      // from an earlier account can never swallow a genuine later logout.
      accountTeardownUntil = 0;
      clearAuthFlushFallback();
      sessionId = String(response?.data?.sessionId || sessionId || '');
      if (sessionId) {
        AsyncStorage.setItem(STORAGE_KEYS.SESSION_ID, sessionId).catch(() => {});
      }
      // Sync admin-block state on EVERY connect so the composer locks even when
      // the user was blocked while offline and just relaunched (the live
      // user:blocked event only fires while connected). Silent — no Alert here;
      // applyBlockState handles the interactive block/unblock transitions.
      try {
        const isBlocked = !!response?.data?.isBlocked;
        const mod = require('../../Store');
        const store = mod.store || mod.default || mod;
        const pr = require('../../Reducer/Profile/Profile.reducer');
        const setBlocked = pr.setBlocked || (pr.actions && pr.actions.setBlocked);
        if (store?.dispatch && setBlocked) store.dispatch(setBlocked(isBlocked));
      } catch (e) {}
      // Post-auth work, previously fired on 'connect' where the server's async
      // session-bind raced it (NOT_AUTHENTICATED drops): register this device's
      // push token, flush emits queued while offline/authenticating, and
      // announce foreground presence.
      emitDeviceEvents();
      flushPendingEmitQueue();
      if (AppState.currentState === 'active') {
        socket.emit('presence:active');
        startPresenceHeartbeat();
      }
      return;
    }

    if (isTokenErrorPayload(response)) {
      requestSocketReauthentication('authenticated_failed_token', navigation).catch(() => {});
    }
  });

  socket.on('token:validation:result', (response) => {
    // The result can come back as a failure envelope (status:false) OR as a
    // success envelope carrying { valid:false, expired } — treat both as a
    // signal to silently refresh rather than waiting for a hard disconnect.
    const invalid = response?.status === false || response?.data?.valid === false;
    if (invalid && isTokenErrorPayload(response)) {
      requestSocketReauthentication('token_validation_result', navigation).catch(() => {});
    }
  });

  const tokenFailureEvents = [
    'token:invalid',
    'token:expired',
    'auth:token:invalid',
    'auth:token:expired',
  ];

  tokenFailureEvents.forEach((eventName) => {
    socket.on(eventName, () => {
      requestSocketReauthentication(eventName, navigation).catch(() => {});
    });
  });

  socket.on('reauthenticated', async (response) => {
    if (isReauthenticating) {
      return;
    }

    if (response?.status === true) {
      console.log('ℹ️ unsolicited reauthenticated response received');
      return;
    }

    if (response?.status === false) {
      // Do NOT log out on a stray/unsolicited reauth-failure frame — attempt a
      // fresh reauth instead. A live session must never be ended by anything
      // other than the user's own logout or an explicit terminal event.
      console.log('❌ unsolicited reauthenticated failure — retrying reauth (no logout)', { message: response?.message });
      requestSocketReauthentication('unsolicited_reauth_failure', navigation).catch(() => {});
    }
  });

  socket.on('device:terminated', (response) => {
    if (isAccountTeardownActive()) return; // trailing frame of an account deletion
    if (response?.status === true || response?.message) {
      handleLogout(navigation);
    }
  });

  socket.on('logout', (payload) => {
    if (isAccountTeardownActive()) return; // trailing frame of an account deletion
    handleLogout(
      navigation,
      payload?.message || 'Your account has been temporarily logged out by the admin.',
    );
  });

  // Single-device login: this device's session was hard-deleted because the same
  // account just logged in on another device. The server kicks our socket with
  // `force_logout` — wipe the local session and return to the login screen
  // immediately (don't wait for the next REST 401).
  socket.on('force_logout', (payload) => {
    if (isAccountTeardownActive()) return; // trailing frame of an account deletion
    handleLogout(
      navigation,
      payload?.message || 'You have been logged out because your account was used on another device.',
    );
  });

  // SM2 — typed account-state denial on the 'error' channel (server emits this
  // then disconnects when a blocked/inactive/deleted account tries to use or
  // (re)open a socket). Route to the AccountStatus screen + wipe. Other 'error'
  // payloads (category !== 'account') are left to the existing token/connect
  // handlers, so this is purely additive.
  socket.on('error', (payload) => {
    const info = payload?.data || payload || {};
    const state = ACCOUNT_STATE_BY_CODE[info.code];
    if (state === 'deleted') {
      handleAccountDeletedSignal(info.message);
    } else if ((info.category === 'account' || state) && !isAccountTeardownActive()) {
      handleAccountStateError(state || 'blocked', info.message).catch(() => {});
    }

    // Send-failure correlation: the server now echoes clientMessageId/tempId
    // on send errors. Flip the optimistic row to 'failed' (retry affordance)
    // instead of leaving it on the clock icon forever — but only for
    // NON-retryable failures on send events; transient ones stay with the
    // durable outbox's backoff cycle.
    const failedClientId = info.clientMessageId || info.tempId;
    const failedEvent = payload?.event || info.event || '';
    const SEND_EVENTS = ['message:send', 'message:reply', 'message:quote', 'group:message:send'];
    if (failedClientId && SEND_EVENTS.includes(failedEvent)) {
      // The typed reason was being dropped on the floor: the row flipped to
      // 'failed' and the code/message/field-errors that say WHY never reached
      // a log. Warn before acting on it.
      console.warn('[socket:error:send]', failedEvent, {
        clientMessageId: failedClientId,
        code: info.code || null,
        message: info.message || null,
        errors: info.errors || info.details || null,
        retryable: info.retryable,
      });
    }
    if (failedClientId && SEND_EVENTS.includes(failedEvent) && info.retryable !== true) {
      try {
        const ChatDatabase = require('../../../services/ChatDatabase').default
          || require('../../../services/ChatDatabase');
        ChatDatabase.updateMessageStatus(failedClientId, 'failed').catch(() => {});
        ChatDatabase.outboxRemove(failedClientId, { acked: false }).catch(() => {});
      } catch (e) {}
      try {
        const { DeviceEventEmitter } = require('react-native');
        DeviceEventEmitter.emit('chat:send:failed', {
          clientMessageId: failedClientId,
          code: info.code || null,
          message: info.message || null,
          chatId: info.chatId || null,
        });
        // Nudge any open thread to re-read from SQLite so the bubble updates.
        if (info.chatId) DeviceEventEmitter.emit('chat:thread:update', { chatId: info.chatId });
      } catch (e) {}
    }
  });

  // Admin blocked/unblocked this account. A blocked user is NOT logged out —
  // the session stays alive and they can still browse and receive, but the
  // server rejects any send (1:1 / group message / status). We flip the Redux
  // flag so the composer locks, and inform the user.
  const applyBlockState = (blocked, payload) => {
    try {
      const mod = require('../../Store');
      const store = mod.store || mod.default || mod;
      const pr = require('../../Reducer/Profile/Profile.reducer');
      const setBlocked = pr.setBlocked || (pr.actions && pr.actions.setBlocked);
      if (store?.dispatch && setBlocked) store.dispatch(setBlocked(blocked));
    } catch (e) {}
    try {
      const { Alert } = require('react-native');
      Alert.alert(
        blocked ? 'Account blocked' : 'Account unblocked',
        payload?.message ||
          (blocked
            ? 'An admin has blocked your account. You can view your chats but cannot send messages.'
            : 'Your account has been unblocked. You can send messages again.'),
      );
    } catch (e) {}
  };

  socket.on('user:blocked', (payload) => applyBlockState(true, payload));
  socket.on('user:unblocked', (payload) => applyBlockState(false, payload));

  // User-to-user (contact) block realtime sync. Distinct from the admin
  // account-block above: these keep the `block` slice in step across this
  // user's devices and reflect when someone blocks/unblocks THIS user.
  const dispatchBlock = (actionName, payload) => {
    try {
      const mod = require('../../Store');
      const store = mod.store || mod.default || mod;
      const br = require('../../Reducer/Block/Block.reducer');
      const action = br[actionName];
      if (store?.dispatch && action) store.dispatch(action(payload));
    } catch (e) {}
  };

  // My device blocked someone → sync to my other devices.
  socket.on('contact:blocked', (payload) => dispatchBlock('contactBlocked', { userId: String(payload?.userId || '') }));
  socket.on('contact:unblocked', (payload) => dispatchBlock('contactUnblocked', { userId: String(payload?.userId || '') }));
  // Someone blocked / unblocked ME → disable my composer toward them.
  socket.on('block:status:changed', (payload) =>
    dispatchBlock('blockedByChanged', { byUserId: String(payload?.byUserId || ''), blocked: !!payload?.blocked }),
  );

  // INITIAL block-list load for this session. Without it `block.blockedIds` is empty
  // on a cold start, so a blocked 1-1 chat wrongly shows the composer (instead of
  // "You blocked this contact") AND the outgoing-call block guard (getBlockRelation)
  // never fires — both read this list. Hydrate from the on-device SQLite cache for
  // INSTANT correct state, then refresh from the server. Mirrors the Blocked
  // Contacts screen's load; runs once per socket setup (i.e. per login/app start).
  (async () => {
    try {
      const mod = require('../../Store');
      const store = mod.store || mod.default || mod;
      if (!store?.dispatch) return;
      const br = require('../../Reducer/Block/Block.reducer');
      let ChatDB = null;
      try { const cm = require('../../../services/ChatDatabase'); ChatDB = cm.default || cm; } catch (e) {}
      try {
        const cached = ChatDB ? await ChatDB.loadBlockedContacts() : null;
        if (cached && cached.length) store.dispatch(br.hydrateBlocked(cached));
      } catch (e) {}
      const res = await store.dispatch(br.fetchBlockedContacts({ search: '', page: 1, limit: 100 }));
      if (br.fetchBlockedContacts.fulfilled.match(res) && ChatDB) {
        try { await ChatDB.saveBlockedContacts(res.payload?.items || []); } catch (e) {}
      }
    } catch (e) { /* best-effort — never block socket setup */ }
  })();

  // Account-deletion lifecycle. When the server tears the account down it
  // force-logs-out every device — wipe local state and return to auth so the
  // app behaves like a fresh install (the regular 'logout' handler covers the
  // base case; these add a clearer, deletion-specific message).
  // The server emits, in order: account:delete:requested →
  // account:pending:deletion → account:logout:all:devices {reason:'account_deleted'}
  // (+ trailing logout / force_logout / session:terminated / device:terminated),
  // and account:permanently:deleted when the 30-day window purges the account.
  // Every deletion signal funnels into handleAccountDeletedSignal, which runs
  // the teardown ONCE and routes to the AccountStatus screen.
  const deletionMessage = (payload) => payload?.message || payload?.data?.message || null;
  socket.on('account:delete:requested', (payload) => handleAccountDeletedSignal(deletionMessage(payload)));
  socket.on('account:pending:deletion', (payload) => handleAccountDeletedSignal(deletionMessage(payload)));
  socket.on('account:permanently:deleted', (payload) => handleAccountDeletedSignal(deletionMessage(payload)));
  socket.on('account:logout:all:devices', (payload) => {
    const reason = payload?.reason || payload?.data?.reason;
    if (reason === 'account_deleted') {
      handleAccountDeletedSignal(deletionMessage(payload));
      return;
    }
    if (isAccountTeardownActive()) return;
    handleLogout(navigation, deletionMessage(payload) || 'You have been logged out from all devices.');
  });
};

// Map the backend's typed account-state error codes (SM2) to the AccountStatus
// screen `state` param. These are NOT recoverable by a token refresh — the
// account itself is blocked/inactive/deleted — so we wipe the local session and
// route to the dedicated explainer screen instead of looping on reauth.
// Admin BLOCK is intentionally absent — a blocked user is NOT logged out (they
// stay logged in with a locked composer; see applyBlockState). Only deactivate
// and delete route to the account-state screen + wipe.
const ACCOUNT_STATE_BY_CODE = {
  ACCOUNT_INACTIVE: 'inactive',
  ACCOUNT_DELETED: 'deleted',
  ACCOUNT_NOT_FOUND: 'deleted',
};

// ── Account-deletion teardown guard ─────────────────────────────────────────
// One deletion produces several signals at once — 3–4 socket frames plus any
// REST calls in flight answering ACCOUNT_DELETED. Without a guard the user saw
// the "Logged out" alert and the auth screen up to three times.
//  - accountStateHandling: handleAccountStateError runs once; re-entries no-op.
//  - accountTeardownUntil: a window (armed when handling starts and again when
//    it ends) in which trailing logout/force_logout/device:terminated frames and
//    403s are ignored. Cleared on the next successful socket 'authenticated'.
//  - selfDeleteInProgress: the Delete Account screen owns its own wipe,
//    navigation and alert — server deletion signals stand down meanwhile.
const ACCOUNT_TEARDOWN_WINDOW_MS = 10000;
let accountStateHandling = false;
let accountTeardownUntil = 0;
let selfDeleteInProgress = false;

const armAccountTeardownGuard = () => {
  accountTeardownUntil = Date.now() + ACCOUNT_TEARDOWN_WINDOW_MS;
};

const isAccountTeardownActive = () =>
  selfDeleteInProgress || accountStateHandling || Date.now() < accountTeardownUntil;

/**
 * Called by the Delete Account screen around its own deletion: `true` before
 * the API call, `false` in finally. `armGuard` (after a successful delete)
 * keeps swallowing the server's trailing deletion frames for the window.
 */
export const setSelfDeleteInProgress = (on, { armGuard = false } = {}) => {
  selfDeleteInProgress = !!on;
  if (!on && armGuard) armAccountTeardownGuard();
};

/**
 * The account was deleted (here or elsewhere: web page, admin panel, another
 * device). Idempotent: safe to call from every socket frame and REST response.
 */
export const handleAccountDeletedSignal = (message = null) => {
  if (isAccountTeardownActive()) return;
  handleAccountStateError('deleted', message).catch(() => {});
};

const handleAccountStateError = async (state, message) => {
  if (accountStateHandling) return;
  accountStateHandling = true;
  armAccountTeardownGuard();
  try {
    safeDisconnectSocket();
    updateSocketState({ status: 'logged_out', connected: false, lastDisconnectedAt: Date.now() });
    sessionId = '';
    deviceId = '';
    accessTokenCache = '';
    pendingEmitQueue.length = 0;
    try {
      await performSessionReset({ reason: `account_${state}`, resetNavigation: false, clearAllStorage: true });
    } catch (e) {
      console.error('❌ session reset failed during account-state handling (continuing):', e?.message);
    }
  } finally {
    resetToAccountStatus(state, message || null);
    armAccountTeardownGuard();
    accountStateHandling = false;
  }
};

export const getSocketStateSnapshot = () => ({ ...socketState });

export const subscribeSocketState = (callback) => {
  if (typeof callback !== 'function') return () => {};
  socketStateSubscribers.add(callback);
  callback({ ...socketState });
  return () => socketStateSubscribers.delete(callback);
};

export const emitSocketEvent = (event, payload = {}, ack = undefined, { queueIfOffline = true, priority = false, dedupeKey = null } = {}) => {
  // Emits are held until the server has confirmed `authenticated` for this
  // connection — a pre-auth emit is rejected NOT_AUTHENTICATED and lost.
  // Queued events flush from the 'authenticated' handler (or the compat
  // fallback timer if the server never confirms).
  if (socket && socket.connected && isSocketAuthenticated && !reauthPromise) {
    socket.emit(event, payload, ack);
    return true;
  }

  if (queueIfOffline) {
    // A newer copy of the same logical emit replaces the queued one (the call
    // accept retry re-emits every ~2 s while the socket is still coming up —
    // without this every retry would flush as its own call:accept).
    if (dedupeKey) {
      for (let i = pendingEmitQueue.length - 1; i >= 0; i -= 1) {
        if (pendingEmitQueue[i]?.dedupeKey === dedupeKey) pendingEmitQueue.splice(i, 1);
      }
    }
    if (pendingEmitQueue.length >= MAX_PENDING_EMIT) {
      // Overflow drops the oldest ORDINARY emit — never a call signal.
      const victim = pendingEmitQueue.findIndex((q) => !q?.priority);
      pendingEmitQueue.splice(victim >= 0 ? victim : 0, 1);
    }
    const entry = { event, payload, ack, priority: !!priority, dedupeKey: dedupeKey || null };
    if (entry.priority) {
      // Call signals flush BEFORE everything else queued (a backlog of chat
      // emits must not delay the answer), FIFO among themselves.
      let at = 0;
      while (at < pendingEmitQueue.length && pendingEmitQueue[at]?.priority) at += 1;
      pendingEmitQueue.splice(at, 0, entry);
    } else {
      pendingEmitQueue.push(entry);
    }
  }

  return false;
};

export const initSocket = async (deviceInfo, navigation) => {
  try {
    currentNavigation = navigation || currentNavigation;
    currentDeviceInfo = deviceInfo || currentDeviceInfo;

    const auth = await getAuthStorage();

    if (!auth?.accessToken || !auth?.deviceId) {
      // Do NOT log out here — a transient storage-read miss (racing a concurrent
      // write) must not wipe a live session. Just skip socket init; a later
      // foreground/checkLoginStatus retries, and AuthContext's own token check
      // governs whether the login screen is actually shown.
      console.warn('⚠️ initSocket: missing accessToken/deviceId — skipping init (no logout)');
      return null;
    }

    accessTokenCache = String(auth.accessToken);
    deviceId = String(auth.deviceId);
    sessionId = String(auth.sessionId || sessionId || '');

    const authPayload = {
      token: accessTokenCache,
      deviceId,
      deviceInfo: getDeviceInfoPayload(currentDeviceInfo),
    };

    if (socket) {
      socket.auth = authPayload;
      attachCoreSocketListeners(navigation);
      if (!socket.connected) {
        updateSocketState({ status: 'reconnecting', connected: false });
        connectSocketSafely(socket);
      }
      return socket;
    }

    updateSocketState({ status: 'connecting', connected: false, lastError: null });
    socket = io(SOCKET_URL, {
      // Polling FIRST, then upgrade. A raw WebSocket handshake is materially
      // more fragile than HTTP long-polling on a mobile radio: carrier/Wi-Fi
      // handoff, NAT re-mapping and OS socket suspension (iOS especially) kill
      // an opening WS outright, which surfaced as an endless generic
      // `connect_error: websocket error` while plain REST kept working. Polling
      // tolerates those blips, and engine.io transparently upgrades to
      // WebSocket once the connection is stable — so this is a reorder, not a
      // capability change (the server accepts both: SOCKET_WEBSOCKET_ONLY=false).
      transports: ['polling', 'websocket'],
      upgrade: true,
      // The socket server answers `400 Bad request` to ANY request that
      // carries a non-empty Origin (verified 2026-09-25 with curl: no Origin
      // → 101, `Origin: <anything>` → 400). React Native's WebSocket adds
      // `origin: https://<host>` on its own, so the websocket upgrade failed on
      // EVERY connect on both platforms ("probe error: websocket error") and
      // the app lived on HTTP long-polling. An explicit empty origin replaces
      // RN's default (RN only adds one when none is given); engine.io hands
      // extraHeaders to the RN WebSocket, and to polling XHRs, which accept
      // it too. Backend fix is to allow the app's Origin; this stays harmless.
      extraHeaders: { origin: '' },
      // Must stay false: rememberUpgrade caches "websocket worked last time"
      // and makes the NEXT connect skip polling and go straight to a raw WS —
      // which is exactly the fragile path we just moved off.
      rememberUpgrade: false,
      auth: authPayload,
      reconnection: true,
      // Never give up reconnecting. The old cap (10 attempts ≈ a minute of bad
      // network) permanently killed signaling — calls/messages went silent until
      // the next cold start even though the app looked "online". Backoff below
      // keeps retries cheap; the media socket already retries forever.
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 7000,
      // Jitter the backoff so a tower/Wi-Fi flap doesn't have every client
      // retrying in lockstep on the same tick.
      randomizationFactor: 0.5,
      // Handshake budget. 12s was tight for a first polling round-trip on a
      // congested/slow radio, and a timeout here counts as a connect failure.
      timeout: 20000,
      autoConnect: true,
    });

    // Dev: why the engine closed ("transport close" alone doesn't say whether
    // polling, the websocket upgrade or the server ended it).
    if (__DEV__) {
      socket.io.on('open', () => {
        const engine = socket.io.engine;
        if (!engine) return;
        engine.on('upgrade', (t) => console.log('[SOCKET][engine] upgraded →', t && t.name));
        engine.on('upgradeError', (e) => console.log('[SOCKET][engine] upgrade error', e && e.message));
        // The probe's real failure (engine.io flattens it to "websocket error").
        const create = engine.createTransport && engine.createTransport.bind(engine);
        if (create) {
          engine.createTransport = (name) => {
            const t = create(name);
            if (name === 'websocket') {
              t.on('error', (err) => console.log('[SOCKET][engine] ws transport error', {
                desc: err && err.description && (err.description.message || err.description.type),
              }));
              t.on('close', (d) => console.log('[SOCKET][engine] ws transport close', {
                desc: d && (d.description || d.reason || d.message), code: d && d.context && d.context.code,
              }));
            }
            return t;
          };
        }
        engine.on('close', (reason, desc) => console.log('[SOCKET][engine] close', {
          reason, transport: engine.transport && engine.transport.name,
          desc: desc && (desc.message || desc.description || String(desc)),
        }));
      });
    }

    attachCoreSocketListeners(navigation);
    return socket;
  } catch (error) {
    console.error('❌ initSocket error:', error);
    return null;
  }
};

// Whether the screen is currently locked (Android keyguard). A locked phone is
// "not foreground" for presence even though AppState reports 'active' (because
// MainActivity is showWhenLocked). Tracked so the AppState + lock listeners stay
// in agreement and we don't double-emit.
let deviceLocked = false;

// Tell the server we've left the foreground (app backgrounded OR screen locked):
// announce away + stop the heartbeat. The server holds a short grace then
// finalizes offline. Idempotent — stopping an already-stopped heartbeat is a
// no-op, and a second presence:away inside the grace just resets the same timer.
const emitGoingBackground = () => {
  stopPresenceHeartbeat();
  if (socket && socket.connected) {
    socket.emit('app:state', { state: 'background' });
    socket.emit('presence:away', {});
  }
};

// Tell the server we're foreground & active again: announce active + resume the
// heartbeat (which refreshes the server's liveness key). Only call when the app
// is genuinely usable — foregrounded AND unlocked.
const emitBackToForeground = () => {
  emitSocketEvent('app:state', { state: 'foreground' });
  emitSocketEvent('presence:active');
  startPresenceHeartbeat();
};

// Connectivity-driven reconnect. socket.io's backoff can be sitting on a timer
// of up to reconnectionDelayMax, and on mobile that timer is often *stale*: the
// OS froze it while the app was suspended or while the radio was down, so after
// the network returns the app can sit "disconnected" for seconds with nothing
// in flight. Watching NetInfo lets us kick a connect attempt on the exact edge
// where it can actually succeed. Best-effort and idempotent via
// connectSocketSafely: a RAW socket.connect() is a no-op only when already
// connected — on a CONNECTING socket it sends a second CONNECT and the server
// force-closes the connection (call-drop audit, 2026-12-15).
const setupNetworkReconnect = (navigation) => {
  let unsub = () => {};
  let wasOnline = true;
  try {
    const NetInfo = require('@react-native-community/netinfo').default;
    unsub = NetInfo.addEventListener((state) => {
      const online = !!state?.isConnected && state?.isInternetReachable !== false;
      const cameBack = online && !wasOnline;
      wasOnline = online;
      if (!cameBack) return;
      if (!socket || socket.connected || reauthPromise) return;
      console.log('📶 network back — kicking socket reconnect');
      reconnectSocket(navigation).catch(() => {});
    });
  } catch (e) {
    console.warn('network reconnect wiring skipped (non-fatal):', e?.message);
  }
  return () => { try { unsub(); } catch (_) { /* */ } };
};

// ── In-call fast reconnect (server handoff 2026-12-19, item 2) ──────────────
// During a call the app socket carries the call's signalling (accept / end /
// the server's own call events). socket.io's backoff can sit up to
// reconnectionDelayMax (7 s) per attempt, and a phone took ~35 s to come back
// mid-call (Dec 18, transport close → forced close → ping timeout). While a
// call is live, retry every 2 s ourselves instead. connectSocketSafely never
// sends a second CONNECT on a socket that is already connecting.
let socketCallActive = false;
let inCallReconnectTimer = null;
const IN_CALL_RECONNECT_FIRST_MS = 300;
const IN_CALL_RECONNECT_EVERY_MS = 2000;

const clearInCallReconnect = () => {
  if (inCallReconnectTimer) { clearTimeout(inCallReconnectTimer); inCallReconnectTimer = null; }
};

function scheduleInCallReconnect(reason) {
  if (!socketCallActive || inCallReconnectTimer) return;
  if (reason) console.log('📞 socket dropped during a call — fast reconnect', { reason });
  const tick = (delay) => {
    inCallReconnectTimer = setTimeout(() => {
      inCallReconnectTimer = null;
      if (!socketCallActive || !socket || socket.connected) return;
      if (!reauthPromise) {
        try { connectSocketSafely(socket); } catch (_) { /* socket.io keeps retrying too */ }
      }
      tick(IN_CALL_RECONNECT_EVERY_MS);
    }, delay);
  };
  tick(IN_CALL_RECONNECT_FIRST_MS);
}

/** CallProvider tells the socket layer whether a call is live (ringing/connecting/active). */
export const setSocketCallActive = (on) => {
  socketCallActive = !!on;
  if (!socketCallActive) { clearInCallReconnect(); return; }
  if (socket && !socket.connected) scheduleInCallReconnect('call became active with the socket down');
};

/**
 * Bring the app socket up NOW for a call action, whatever the AppState (a
 * CallKit answer runs with the app in the background, where nothing else
 * starts or reconnects it). Never waits for the connection; idempotent.
 */
export const ensureSocketForCall = async (fallbackDeviceInfo = null) => {
  try {
    if (!socket) { await initSocket(currentDeviceInfo || fallbackDeviceInfo, currentNavigation); return; }
    if (socket.connected || reauthPromise) return;
    connectSocketSafely(socket);
  } catch (e) {
    console.warn('ensureSocketForCall failed:', e?.message || e);
  }
};

export const setupAppStateListener = (navigation) => {
  const handleAppStateChange = async (nextAppState) => {
    const goingBackground = nextAppState.match(/inactive|background/);
    const goingForeground = appState.match(/inactive|background/) && nextAppState === 'active';

    if (goingForeground) {
      if (!socket || !socket.connected) {
        await reconnectSocket(navigation);
      } else if (accessTokenCache) {
        socket.emit('token:validate', { token: accessTokenCache });
      }
      // Foregrounded — but if the device is still locked (showWhenLocked resumes
      // the app over the keyguard), we are NOT really active yet. Stay "away"
      // until the unlock event fires.
      if (!deviceLocked) emitBackToForeground();
    } else if (goingBackground && appState === 'active') {
      // App minimized / removed from recents → announce away + stop heartbeat.
      emitGoingBackground();
    }

    appState = nextAppState;
  };

  const subscription = AppState.addEventListener('change', handleAppStateChange);
  // The screen-lock listener is part of the same foreground-tracking lifecycle,
  // so register it here and fold its teardown into the returned cleanup — every
  // existing caller (AuthContext) then gets lock-aware presence for free.
  const unsubLock = setupDeviceLockPresence();
  const unsubNet = setupNetworkReconnect(navigation);
  return () => {
    subscription.remove();
    try { unsubLock(); } catch (_) { /* */ }
    try { unsubNet(); } catch (_) { /* */ }
  };
};

// Device screen lock/unlock → presence. This is the fix for "device locked but
// app was open → still online": because MainActivity is showWhenLocked, locking
// the screen does NOT background the app (AppState stays 'active'), so the
// heartbeat would otherwise keep the user falsely online. We key off the native
// keyguard signal instead: lock → away + stop heartbeat; unlock → active +
// resume (only if the app is also foregrounded). No-op off Android.
export const setupDeviceLockPresence = () => {
  let unsub = () => {};
  try {
    // Lazy require to avoid pulling the native call-UI module into modules that
    // never need it (and to keep this crash-safe when the module isn't built).
    const { addDeviceLockListener, isDeviceLockedNow } = require('../../../firebase/callNotifee');
    deviceLocked = !!isDeviceLockedNow?.();
    unsub = addDeviceLockListener((locked) => {
      if (locked === deviceLocked) return;
      deviceLocked = locked;
      if (locked) {
        emitGoingBackground();
      } else if (AppState.currentState === 'active') {
        // Unlocked AND foregrounded → genuinely active again.
        emitBackToForeground();
      }
    });
  } catch (e) {
    console.warn('device lock presence wiring skipped (non-fatal):', e?.message);
  }
  return () => { try { unsub(); } catch (_) { /* */ } };
};

export const emitLogoutCurrentDevice = async () => {
  try {
    const auth = await getAuthStorage();
    const payload = {
      deviceId: String(auth?.deviceId || deviceId || ''),
      logoutAll: false,
    };

    if (socket && socket.connected) {
      // Explicitly deregister this device's FCM push token BEFORE logout so push
      // stops immediately (G2). The backend also nulls the token when it
      // terminates the session, but emitting this first closes the window where a
      // message/call push could still fire between logout and session cleanup.
      // Best-effort: if it doesn't reach the server, session termination + the
      // FCM dead-token feedback path still clear the token.
      try {
        socket.emit('notification:device:unregister', { deviceId: payload.deviceId });
      } catch (e) {
        console.warn('device unregister emit failed (non-fatal):', e?.message);
      }
      // Final authoritative presence-offline + last-seen BEFORE we tear the
      // socket down (O1). Without this the user lingers "online" until the
      // server's heartbeat sweeper catches up.
      try {
        socket.emit('presence:offline', {});
      } catch (e) {
        console.warn('presence:offline emit failed (non-fatal):', e?.message);
      }
      socket.emit('logout', payload);
      console.log('📤 Emitted logout event:', payload);
    }

    return payload;
  } catch (error) {
    console.error('❌ emitLogoutCurrentDevice error:', error);
    return { deviceId: '', logoutAll: false };
  }
};

// `wipeLocalDB` force-destroys the on-device SQLite cache. An ordinary logout
// PRESERVES it (so a same-account return is instant + local-first); account
// deletion passes `wipeLocalDB: true` so the data does not survive.
export const clearLocalStorageAndDisconnect = async ({ wipeLocalDB = false } = {}) => {
  safeDisconnectSocket();
  updateSocketState({
    status: 'disconnected',
    connected: false,
    lastDisconnectedAt: Date.now(),
  });
  sessionId = '';
  deviceId = '';
  accessTokenCache = '';

  try {
    await performSessionReset({
      reason: wipeLocalDB ? 'account_deleted' : 'manual_logout',
      resetNavigation: false,
      clearAllStorage: true,
      wipeLocalDB,
    });
  } catch (error) {
    console.error('❌ Failed clearing session state:', error);
  }
};

export const emitDeviceTerminate = (targetSessionId = null) => {
  if (!socket || !socket.connected) return;
  const effectiveSessionId = targetSessionId || sessionId;
  if (!effectiveSessionId) return;

  socket.emit('device:terminate', {
    socketId: socket.id,
    sessionId: effectiveSessionId,
    deviceId,
  });
};

export const getSocket = () => socket;

export const getSessionId = () => sessionId;

export const isSocketConnected = () => !!(socket && socket.connected);
// Auth-aware check: the server binds socket.userId asynchronously after
// 'connect' — emits sent before this is true are rejected NOT_AUTHENTICATED
// and silently lost. Catch-up/sync paths must wait on this, not on connect.
export const isSocketAuthed = () => !!(socket && socket.connected && isSocketAuthenticated);

export const disconnectSocket = () => {
  safeDisconnectSocket();
  sessionId = '';
  updateSocketState({
    status: 'disconnected',
    connected: false,
    lastDisconnectedAt: Date.now(),
  });
};

export const reconnectSocket = async (navigation) => {
  if (reauthPromise) {
    return reauthPromise;
  }

  if (!socket) {
    return initSocket(currentDeviceInfo, navigation);
  }

  if (socket.connected) {
    return socket;
  }

  // Try simple reconnect first before full reauthentication
  try {
    updateSocketState({ status: 'reconnecting', connected: false });
    connectSocketSafely(socket);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.off('connect', onOk);
          socket.off('connect_error', onErr);
          reject(new Error('reconnect timeout'));
        }
      }, 8000);
      const onOk = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.off('connect_error', onErr);
        resolve();
      };
      const onErr = (err) => {
        // Same rule as the reauth path: a transport-level error is not a reason
        // to stop waiting — socket.io is retrying with backoff underneath, and
        // the 8s timer above is the real deadline. Only an auth-shaped
        // handshake rejection short-circuits.
        if (settled) return;
        if (!isAuthConnectError(err)) return;
        settled = true;
        clearTimeout(timer);
        socket.off('connect', onOk);
        socket.off('connect_error', onErr);
        reject(err);
      };
      socket.once('connect', onOk);
      socket.on('connect_error', onErr);
    });
    return socket;
  } catch (err) {
    // Escalate to a full reauthentication ONLY when the failure actually looks
    // like an auth problem. Escalating on a plain "reconnect timeout" (bad
    // signal, backgrounded radio) was the head of the reauth loop: every
    // foreground on a flaky network kicked off a reauth that then failed on its
    // own transport errors, while the access token was never the problem. On a
    // network failure we simply hand the socket back to socket.io's own
    // infinite-retry manager, which is already working the problem.
    if (!isAuthConnectError(err)) {
      console.log('🔁 reconnectSocket: network failure, leaving retry to socket.io:', err?.message || err);
      return socket;
    }
    return requestSocketReauthentication('manual_reconnect', navigation);
  }
};

export const reauthenticateSocket = async (navigation) => {
  return requestSocketReauthentication('manual_reauthenticate', navigation);
};

export default {
  initSocket,
  setupAppStateListener,
  emitDeviceTerminate,
  emitLogoutCurrentDevice,
  clearLocalStorageAndDisconnect,
  getSocket,
  getSocketStateSnapshot,
  subscribeSocketState,
  emitSocketEvent,
  getSessionId,
  isSocketConnected,
  disconnectSocket,
  reconnectSocket,
  reauthenticateSocket,
  setPushToken,
  setVoipToken,
  setVoipEnv,
  clearVoipToken,
};