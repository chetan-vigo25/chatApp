// Double-CONNECT guard (call-drop fix, 2026-12-15).
//
// socket.io-client 4.8.3: connect() is a no-op only when ALREADY connected.
// While our CONNECT packet is on the wire (transport open, no server reply yet)
// a second connect() sends a SECOND CONNECT on the same engine; the server
// treats it as an invalid state and force-closes the whole connection
// ("forced close" → app "transport close" → server call-teardown grace). On iOS
// foreground, AppState + NetInfo + screen reconnectSocket() all fire inside that
// window. Rule: never call socket.connect() directly — use connectSocketSafely.
//
// CommonJS, no React Native imports, so it runs under `node --test`.
// Reads the PRIVATE socket.io-client field io._readyState (checked on 4.8.3);
// rerun __tests__/socketConnectGuard.test.js after any socket.io-client upgrade.

/** True while our CONNECT is on the wire and the server has not answered yet. */
const isConnectInFlight = (s) => !!(s && !s.connected && s.active && s.io && s.io._readyState === 'open');

/**
 * Connect only when it cannot stack a second CONNECT on a live transport.
 * restartIfConnecting: the in-flight CONNECT carries stale auth (token just
 * refreshed), so drop it and start one clean connection instead.
 * Returns true when connect() was called.
 */
const connectSocketSafely = (s, { restartIfConnecting = false } = {}) => {
  if (!s || s.connected) return false;
  if (isConnectInFlight(s)) {
    if (!restartIfConnecting) return false; // the in-flight CONNECT will finish on its own
    try { s.disconnect(); } catch (_) { /* */ }
  }
  s.connect();
  return true;
};

module.exports = { isConnectInFlight, connectSocketSafely };
