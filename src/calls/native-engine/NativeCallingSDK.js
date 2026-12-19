import { io } from 'socket.io-client';
import { Device } from 'mediasoup-client';
import { getWebrtc } from './webrtcGlobals';
import { Platform } from 'react-native';
import { showPicker as showIosBroadcastPicker } from 'expo-screen-broadcast';

/**
 * NATIVE port of the WebView engine's CallingSDK (callEngineHtml.js) — the
 * mediasoup SFU client for 1:1 + group calls, running on react-native-webrtc
 * instead of a browser. METHOD-FOR-METHOD parity with the field-proven
 * reference: same socket contract, same state fields, same event names/payload
 * shapes, same redial / re-invite / resume semantics. Server-side NOTHING
 * changes (docs/native-call-migration/PHASE_2_ARCHITECTURE.md).
 *
 * Deliberate differences from the WebView reference (all iOS-reliability wins):
 *  - getUserMedia is react-native-webrtc's — capture is legal in background
 *    under a CallKit call, so the 3×retry + empty-stream fallback machinery and
 *    the restartAudio/ensureLocalAudio watchdogs are NOT ported (the
 *    AVAudioSession conflict they patched around does not exist natively).
 *  - No <video>/<audio> elements: remote audio plays through the native WebRTC
 *    audio unit automatically; video surfaces publish via streamRegistry.
 *  - Speaker routing lives in AudioRoute (InCallManager), not setSinkId.
 *  - Screen share is not offered (parity with mobile WebView: unsupported).
 *
 * Events emitted (same as reference): incoming, localstream, stream,
 * streamremoved, peerleft, ended, rejected, cancelled, camerachanged,
 * mediaupgraded, mediaupgradefailed, activespeaker, disconnected, connected,
 * error, users.
 */
const RETRY_MS = 2500;
const RETRY_WINDOW_MS = 40000;
const REASSERT_MS = 5000; // min gap between ring reasserts after a successful dial
const PROMOTE_REASSERT_MS = 2000; // producer-state safety re-assert after the pre-answer promote
// A _pendingIn entry older than this is garbage: no server ring outlives the
// ring window (~40s). Entries normally die on callCancelled/accept/decline —
// but a cancel that lands while OUR socket is down is lost forever, and the
// stale entry then swallows EVERY future 1:1 ring from that peer via the
// duplicate-ring dedupe ("call ek baar me nahi lagti"). Prune by age instead.
const PENDING_IN_STALE_MS = 60000;
// How long a 1:1 decline/hangup keeps auto-declining rings from that peer.
// Only needs to cover IN-FLIGHT reassert ghosts (the caller stops re-ringing
// the moment our decline/end reaches them; reassert cadence is 5s) — 15s was
// so long it silently declined a GENUINE quick call-back from the same peer
// ("call lagte hi declined", observed live: instant declineCall, no ring).
const DECLINED_PEER_GUARD_MS = 4000;

// Camera capture + simulcast (media-server audit 2026-12-17). VP8 is
// software-encoded on iOS: 720p30 with a 1.2 Mbps top layer ran hot and
// dropped frames. Capture 540p at 24 fps; a 1:1 call needs only two layers
// (360p / 540p), a group keeps a small 180p layer for the grid tiles.
const CAM_CAPTURE = { width: 960, height: 540, frameRate: 24 };
const CAM_ENCODINGS_1TO1 = [
  { scaleResolutionDownBy: 1.5, maxBitrate: 300000, maxFramerate: 24 },
  { scaleResolutionDownBy: 1, maxBitrate: 900000, maxFramerate: 24 },
];
const CAM_ENCODINGS_GROUP = [
  { scaleResolutionDownBy: 3, maxBitrate: 150000, maxFramerate: 15 },
  { scaleResolutionDownBy: 1.5, maxBitrate: 400000, maxFramerate: 24 },
  { scaleResolutionDownBy: 1, maxBitrate: 900000, maxFramerate: 24 },
];

// Explicit voice-processing constraints — react-native-webrtc defaults most of
// these ON, but relying on defaults left it device-dependent (echo/level
// complaints on some OEMs). Idempotent where already the default.
const AUDIO_CONS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
// Opus voice tuning (WhatsApp-style): FEC hides packet loss (choppy-audio
// killer on weak networks), DTX stops sending during silence, MONO at a
// 32 kbps cap — voice needs no stereo/96k, and the lighter stream survives
// jittery mobile links far better (less loss = fewer robotic patches).
const MIC_CODEC_OPTIONS = { opusFec: true, opusDtx: true, opusStereo: false, opusMaxAverageBitrate: 32000 };

// Legacy token = base64(JSON { sub, name }); JWT mode carries identity in
// explicit opts instead. Same fallback semantics as the reference.
const b64ToJson = (b64) => {
  const norm = String(b64 || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const raw = global.atob
    ? global.atob(pad)
    : Buffer.from(pad, 'base64').toString('binary');
  const json = decodeURIComponent(Array.prototype.map.call(raw, (c) => (
    `%${(`00${c.charCodeAt(0).toString(16)}`).slice(-2)}`
  )).join(''));
  return JSON.parse(json);
};

const decodeToken = (token) => {
  const t = String(token || '');
  try {
    const obj = b64ToJson(t);
    if (obj && obj.sub) return { userId: String(obj.sub), name: obj.name || 'User' };
  } catch (_) { /* not a base64 envelope (JWT mode) */ }
  // JWT mode: identity normally arrives via explicit opts.userId, but a
  // caller with a broken/stale user object sends none — fall back to the
  // JWT payload's sub so connect never fails on "missing user identity".
  try {
    const parts = t.split('.');
    if (parts.length === 3) {
      const obj = b64ToJson(parts[1]);
      if (obj && obj.sub) return { userId: String(obj.sub), name: obj.name || 'User' };
    }
  } catch (_) { /* unreadable JWT payload */ }
  return null;
};

// JWT `exp` in ms (0 = unknown / not a JWT).
const jwtExpMs = (token) => {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return 0;
    const exp = Number(b64ToJson(parts[1]).exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch (_) { return 0; }
};
// Re-mint when the join token has less than this left. A call that starts
// (or resumes / self-heal rebuilds) late in a token's 2h life otherwise hit
// "invalid or expired token" at joinRoom and the callee never joined media.
const TOKEN_MIN_LIFE_MS = 10 * 60 * 1000;
const isTokenError = (msg) => /invalid or expired token|join token required/i.test(String(msg || ''));

export default class NativeCallingSDK {
  constructor(opts = {}) {
    this.url = String(opts.url || '').replace(/\/+$/, '');
    const id = decodeToken(opts.token);
    this.userId = String(opts.userId || (id && id.userId) || '');
    this.name = String(opts.name || (id && id.name) || 'User');
    // Forward ONLY a real JWT on joinRoom (the server verifies any provided
    // token; the legacy base64 envelope would fail verification).
    this._token = (typeof opts.token === 'string' && opts.token.split('.').length === 3)
      ? opts.token : '';
    this._fallbackIceServers = (Array.isArray(opts.iceServers) && opts.iceServers.length)
      ? opts.iceServers : null;
    // async () => freshJwtString — supplied by the engine; re-mints from the
    // backend. Optional (no provider → keep the current token).
    this._tokenProvider = typeof opts.tokenProvider === 'function' ? opts.tokenProvider : null;
    this._tokenStale = false;
    this._onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};

    this._handlers = {};
    this._socket = null;
    this._serverUrl = '';
    this._registered = false;
    this._device = null;
    this._sendTransport = null;
    this._recvTransport = null;
    this._localStream = null;
    this._screenStream = null;  // getDisplayMedia stream while sharing
    this._producers = {};       // 'mic' | 'camera' | 'screen' -> Producer
    this._consumers = {};       // consumerId -> Consumer
    this._consumed = {};        // producerId -> true
    this._peerStreams = {};     // streamKey (peerId | peerId#screen) -> MediaStream
    this._pendingIn = {};       // callId | groupId -> incoming info
    this._declined = {};        // groupId -> declined-at ms
    this._out = null;           // outgoing 1:1 { callId, roomId, to } (LATEST dial)
    this._dialTarget = null;    // 1:1 callee id for the current dial (redial/reassert/grace-sweep recovery)
    this._outIds = {};          // EVERY callId minted for the current dial (redials + ring reasserts)
    this._lastDialAt = 0;       // rate-limits the ring-reassert loop
    this._declinedPeer = {};    // 1:1 peerId -> declined-at ms (swallow ring reasserts after decline)
    this._declinedPeerApp = {}; // 1:1 peerId -> app (signal) call id that was declined
    this._acceptedFrom = null;  // 1:1 peerId whose call we accepted (dedupe post-accept reasserts)
    this._acceptedId = null;    // 1:1 callId accepted; waiting for callAccepted
    this._room = null;          // { roomId, groupId, callId, media, joined }
    this._userMicOff = false;   // user's own mute (toggleMic) — see _userTrackOff
    this._userCamOff = false;   // user's own camera-off (toggleCamera)
    // Bumped by hangup()/disconnect(). A GROUP/conference accept signals first
    // (joinGroupCall) and only assigns _room when that round trip resolves — up to
    // ~12s later behind _waitSocket. A teardown inside that window finds _room
    // still null, so it emits no leaveGroupCall and _teardownMedia has nothing to
    // clean; then the join resolves, assigns a FRESH _room and starts media —
    // rejoining the SFU and reopening the mic AFTER the app's UI has already ended
    // the call ("call cut ho gayi par background me chalti rehti hai"). _joinRoom's
    // own `superseded` check can't see it: that room was created after the
    // teardown, so it looks current. This counter is the missing epoch.
    this._callGen = 0;
    this._pendingProducers = [];
    this._pendingStreamEmits = []; // 'stream' payloads held until recv ICE/DTLS is up
    this._media = 'audio';
    this._facing = 'user';
    this._users = [];
    this._retryTimer = null;
    this._retryUntil = 0;
    this._mediaDown = false;
    this._groupInvitees = [];
    this._groupJoined = {};
  }

  on(ev, cb) { (this._handlers[ev] = this._handlers[ev] || []).push(cb); return this; }

  _emit(ev, data) {
    (this._handlers[ev] || []).forEach((cb) => { try { cb(data); } catch (_) {} });
  }

  _log(msg) { this._onLog(`[sdk] ${msg}`); }

  // Resolve once the join token is good for at least TOKEN_MIN_LIFE_MS (or the
  // server just rejected it). Never rejects — a failed re-mint keeps the old
  // token and lets joinRoom report the real error.
  _freshToken() {
    const exp = jwtExpMs(this._token);
    const needs = this._tokenStale || !this._token || (exp && exp - Date.now() < TOKEN_MIN_LIFE_MS);
    if (!needs || !this._tokenProvider) return Promise.resolve();
    if (this._tokenRefresh) return this._tokenRefresh;
    this._log(`join token ${this._tokenStale ? 'rejected' : 'near expiry'} — re-minting`);
    this._tokenRefresh = Promise.resolve()
      .then(() => this._tokenProvider())
      .then((t) => {
        if (typeof t === 'string' && t.split('.').length === 3) { this._token = t; this._tokenStale = false; }
      })
      .catch((e) => { this._log(`token re-mint failed: ${e && e.message}`); })
      .then(() => { this._tokenRefresh = null; });
    return this._tokenRefresh;
  }

  _req(event, data) {
    return new Promise((resolve, reject) => {
      if (!this._socket || !this._socket.connected) { reject(new Error(`${event}: not connected`)); return; }
      const t = setTimeout(() => reject(new Error(`${event} timeout`)), 10000);
      this._socket.emit(event, data || {}, (res) => {
        clearTimeout(t);
        if (res && res.error) reject(new Error(res.error)); else resolve(res || {});
      });
    });
  }

  // Retry-safe request for the pause/resume CONTROL PLANE. These commands are
  // idempotent server-side but were fire-and-forget — a socket flap at the
  // accept moment silently ate resumeProducer/resumeConsumer and the call sat
  // CONNECTED BUT SILENT forever (a server-paused producer DROPS the client's
  // RTP; a server-paused consumer forwards nothing).
  _reqRetry(event, data, tries = 4) {
    let left = tries;
    const attempt = () => this._waitSocket(4000).then(() => this._req(event, data))
      .catch((e) => {
        left -= 1;
        if (left <= 0) { this._log(`${event} FAILED after retries: ${e && e.message}`); throw e; }
        return new Promise((r) => setTimeout(r, 800)).then(attempt);
      });
    return attempt();
  }

  // STATE-CONVERGENT producer sync. NEVER retry a raw pause/resume command:
  // a delayed pauseProducer retry (pre-answer privacy hold) can land AFTER the
  // promote's resumeProducer and leave the server-side producer paused FOREVER
  // — RTP silently dropped, total one-way silence. Every attempt re-reads
  // pr.paused NOW and asserts that; after success it re-checks and converges
  // if the state flipped mid-flight.
  _syncProducerState(pr, tries = 4) {
    let left = tries;
    const attempt = () => {
      if (!pr || pr.closed) return Promise.resolve();
      const wantPaused = !!pr.paused;
      const ev = wantPaused ? 'pauseProducer' : 'resumeProducer';
      return this._waitSocket(4000).then(() => this._req(ev, { producerId: pr.id }))
        .then(() => {
          // State flipped while the request was in flight → converge again.
          if (!pr.closed && !!pr.paused !== wantPaused) return attempt();
          return null;
        })
        .catch((e) => {
          left -= 1;
          if (left <= 0) { this._log(`${ev} sync FAILED: ${e && e.message}`); throw e; }
          return new Promise((r) => setTimeout(r, 800)).then(attempt);
        });
    };
    return attempt();
  }

  // Produce the mic with the opus voice tuning; if the device rejects the
  // codecOptions, fall back to a PLAIN produce — tuning must never be the
  // reason a call has no audio at all.
  //
  // stopTracks:false — mediasoup-client's default STOPS the track when the
  // producer closes. _rebuildMedia closes every producer and re-produces the SAME
  // local tracks, which then failed "track ended" and left this side sending
  // nothing for the rest of the call. Teardown stops the tracks itself.
  _produceMic(track) {
    return this._sendTransport.produce({ track, stopTracks: false, codecOptions: MIC_CODEC_OPTIONS, appData: { source: 'mic' } })
      .catch((e) => {
        this._log(`mic produce with codecOptions failed (${e && e.message}) — retrying plain`);
        return this._sendTransport.produce({ track, stopTracks: false, appData: { source: 'mic' } });
      });
  }

  // After a reconnect the server may have missed pause/resume commands sent
  // while the old socket was dying. LOCAL state is the source of truth —
  // re-assert every producer's pause state and re-resume every consumer
  // (all idempotent server-side).
  _reassertMediaState() {
    Object.keys(this._producers || {}).forEach((k) => {
      const pr = this._producers[k];
      if (!pr || pr.closed) return;
      this._syncProducerState(pr, 3).catch(() => {});
    });
    Object.keys(this._consumers || {}).forEach((k) => {
      const c = this._consumers[k];
      if (!c || c.closed) return;
      this._reqRetry('resumeConsumer', { consumerId: c.id }, 3).catch(() => {});
    });
    this._log('media pause/resume state re-asserted after reconnect');
  }

  _waitSocket(ms) {
    if (this._socket && this._socket.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const s = this._socket;
      if (!s) { reject(new Error('not connected')); return; }
      let t = null;
      const onC = () => { cleanup(); resolve(); };
      const cleanup = () => { clearTimeout(t); try { s.off('connect', onC); } catch (_) {} };
      t = setTimeout(() => { cleanup(); reject(new Error('not connected')); }, ms || 6000);
      s.on('connect', onC);
    });
  }

  _reqDial(event, data) {
    // 12s: a CallKit/killed-app answer boots the engine COLD — socket connect
    // + register can exceed the old 6s on a weak network, and the timeout
    // rejected acceptCall with 'not connected' → the just-answered call was
    // torn down ("pick karte hi cut"). The ring window (30s+) bounds this.
    return this._waitSocket(12000).then(() => this._req(event, data));
  }

  // ---- connection ----
  connect() {
    if (!this.userId) return Promise.reject(new Error('missing user identity'));
    return new Promise((resolve, reject) => {
      let settled = false;
      this._connectTo(this.url, (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err); else resolve();
      });
    });
  }

  _connectTo(url, done) {
    if (this._socket) { try { this._socket.removeAllListeners(); this._socket.disconnect(); } catch (_) {} }
    const s = io(url, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 800,
      reconnectionDelayMax: 4000,
      timeout: 8000,
    });
    this._socket = s;
    this._serverUrl = url;
    // Diagnostics: when did the media server last send us ANYTHING? A half-open
    // socket still reads `connected`; this is what tells it apart in a failure
    // report. The Manager is shared per URL across rebuilds, so re-bind one
    // handler instead of stacking listeners.
    try {
      s.onAny(() => { this._lastInboundAt = Date.now(); });
      if (!this._onMgrPing) this._onMgrPing = () => { this._lastInboundAt = Date.now(); };
      s.io.off('ping', this._onMgrPing);
      s.io.on('ping', this._onMgrPing);
    } catch (_) { /* diagnostics only */ }
    s.on('connect', () => {
      // Cancels sent while we were offline are gone for good — drop any ring
      // entry old enough that its server-side call can no longer exist, so the
      // duplicate-ring dedupe can't swallow the NEXT genuine ring on this peer.
      this._prunePendingIn();
      this._req('register', { name: this.name, sessionId: this.userId }).then((res) => {
        this._users = (res && res.users) || [];
        this._registered = true;
        this._log(`registered on ${url} as ${this.userId}`);
        if (done) { const d = done; done = null; d(null); }
        // Back in the lobby. socket.io's own reconnect re-runs this handler, so
        // this is also how a drop that self-healed tells the app layer to put
        // `engineReady` back up — without it the app would rebuild the whole
        // engine on a socket that had already recovered.
        else this._emit('engineup', {});
        // Socket came back while in a call → resume the room media. Only a
        // FULLY-JOINED room resumes: a half-joined one still has its fresh
        // joinRoom in flight, and firing _resume() beside it ran TWO joins
        // concurrently — they clobbered each other's device/transports and the
        // accept died with "Could not connect the call media". A join whose
        // acks were lost to the flap times out and the resilient-start retry
        // rebuilds it on this new socket.
        if (this._room && this._room.joined) this._resume();
      }).catch((err) => {
        this._log(`register failed: ${err && err.message}`);
        if (done) { const d = done; done = null; d(err || new Error('register failed')); }
      });
    });
    s.on('connect_error', (err) => {
      if (done) { const d = done; done = null; d(err || new Error('connect failed')); }
    });
    s.on('disconnect', (reason) => {
      this._log(`socket disconnected: ${reason}`);
      // We have LEFT the media server's lobby. Until socket.io reconnects AND
      // re-registers, every dial to this device answers "callee offline" — so
      // the reuse path must not hand this socket back as registered.
      this._registered = false;
      if (this._room && this._room.joined) { this._emitDown(`signal:${reason}`); return; }
      // IDLE drop (no call up). This edge was previously SILENT: the app layer's
      // engineReady stayed true, its foreground re-warm no-opped on that stale
      // flag, and the device sat UNREGISTERED with the app wide open — every
      // incoming call then died with "callee offline on media server" (observed
      // live: iOS app running, absent from the lobby while 8 other users were
      // present). Report it so the app can rebuild before the next ring.
      this._emit('enginedown', { reason: String(reason || '') });
    });
    this._wire(s);
  }

  // The app answered a 1:1 from `peerId` but never received this engine's ring
  // for it (no media callId). Any pending ring we still hold for that peer is
  // therefore one the app doesn't know about — and it makes the reassert dedupe
  // in 'incomingCall' swallow every FRESH ring from the caller as a duplicate,
  // so the answer can never reconcile and the call dies on "Connecting…"
  // (reproduced 2026-09-23). Drop those entries; the caller's next reassert
  // (every REASSERT_MS) then reaches the app. accept() handles a 1:1 without a
  // pending entry, so nothing depends on the dropped ones.
  releasePendingFrom(peerId) {
    const id = String(peerId);
    if (this._room || this._acceptedId) return 0; // a call is already being set up
    let n = 0;
    Object.keys(this._pendingIn).forEach((k) => {
      const q = this._pendingIn[k];
      if (q && !q.group && q.from && String(q.from.id) === id) {
        delete this._pendingIn[k];
        n += 1;
      }
    });
    this._log(`release pending rings from ${id}: ${n} dropped`);
    return n;
  }

  // Read-only snapshot for call-failure reports (src/calls/diagnostics). Never
  // mutates state; every field is best-effort.
  diagSnapshot() {
    const now = Date.now();
    const s = this._socket;
    const ageOf = (ts) => (ts ? now - ts : null);
    return {
      url: this._serverUrl || this.url || null,
      socketId: (s && s.id) || null,
      socketConnected: !!(s && s.connected),
      registered: !!this._registered,
      lastInboundAgoMs: ageOf(this._lastInboundAt),
      pendingIn: Object.keys(this._pendingIn || {}).map((k) => {
        const q = this._pendingIn[k] || {};
        return { callId: k, from: q.from && q.from.id != null ? String(q.from.id) : null, group: !!q.group, ageMs: ageOf(q.ts) };
      }),
      acceptedFrom: this._acceptedFrom || null,
      acceptedId: this._acceptedId || null,
      room: this._room
        ? { roomId: this._room.roomId || null, joined: !!this._room.joined, preAnswer: !!this._room.preAnswer }
        : null,
      declinedPeerAgeMs: Object.fromEntries(Object.entries(this._declinedPeer || {}).map(([k, v]) => [k, ageOf(v)])),
      outgoing: this._out ? { callId: this._out.callId || null, to: this._out.to || null } : null,
      dialRetryActive: !!this._retryTimer,
      lastDialAgoMs: ageOf(this._lastDialAt),
    };
  }

  // Round-trip liveness probe for the CONNECT-reuse path. A backgrounded app's
  // socket can be HALF-OPEN: `connected` still reads true client-side while the
  // TCP path is dead — reusing it would strand the next dial/accept until the
  // 10s request timeout. `register` doubles as the probe: it is idempotent
  // server-side and re-asserts the lobby registration (clearing any pending
  // disconnect-grace timer for this session) — so a successful probe also
  // REFRESHES our registration. Resolves true/false, never rejects.
  verifyAlive(ms) {
    return new Promise((resolve) => {
      const s = this._socket;
      if (!s || !s.connected) { resolve(false); return; }
      const t = setTimeout(() => resolve(false), ms || 2500);
      try {
        s.emit('register', { name: this.name, sessionId: this.userId }, (res) => {
          clearTimeout(t);
          if (res && res.users) this._users = res.users;
          resolve(!(res && res.error));
        });
      } catch (_) {
        clearTimeout(t);
        resolve(false);
      }
    });
  }

  // Cluster room-affinity: move the socket to the server that owns the room.
  _migrate(url) {
    this._log(`migrating to room server ${url}`);
    return new Promise((resolve, reject) => {
      this._connectTo(url, (err) => { if (err) reject(err); else resolve(); });
    });
  }

  // Drop _pendingIn entries past the ring window (see PENDING_IN_STALE_MS).
  // Silent: the server call behind a stale entry is already dead, so there is
  // no UI to dismiss and no decline worth sending.
  _prunePendingIn() {
    const now = Date.now();
    Object.keys(this._pendingIn).forEach((k) => {
      const q = this._pendingIn[k];
      if (!q || !q.ts || (now - q.ts) > PENDING_IN_STALE_MS) {
        this._log(`pruned stale pending ring ${k}`);
        delete this._pendingIn[k];
      }
    });
  }

  _wire(s) {
    s.on('users', (users) => {
      this._users = users || [];
      this._redialOnLobbyChange();
    });

    s.on('incomingCall', (p = {}) => {
      this._prunePendingIn();
      const key = String(p.callId);
      if (this._pendingIn[key]) { this._log(`ring ${key} already pending — ignored`); return; }
      const fromId = p.from && p.from.id != null ? String(p.from.id) : null;
      if (fromId) {
        // Ring-REASSERT dedupe: the caller re-emits callUser every few seconds
        // (each mints a NEW callId on the server) so the ring reaches us even
        // when the first one hit our dead grace-period socket. A second ring
        // from the SAME peer while we already ring/answer them is the SAME
        // logical call — swallow it silently. It must never reach the app
        // layer: the provider would auto-reject it as "busy", the caller would
        // read that declineCall as a rejection and kill the live dial.
        const dupRinging = Object.keys(this._pendingIn).some((k) => {
          const q = this._pendingIn[k];
          return q && !q.group && q.from && String(q.from.id) === fromId;
        });
        const dupActive = this._acceptedFrom === fromId && (this._acceptedId || this._room);
        // We already ANSWERED this peer but with an id the lobby may not know
        // (banner/CallKit accept used the app-signaling `sig_…` id before this
        // engine ring delivered the real one). This ring IS that call — re-issue
        // the accept with the real id instead of swallowing, or the alias
        // retries die NOT FOUND when the record was re-minted server-side.
        if (dupActive && this._acceptedId && !this._room && String(this._acceptedId) !== key) {
          this._log(`ring ${key} from accepted peer ${fromId} — re-accepting with real id`);
          this._acceptedId = key;
          this._acceptWithRetry(key).catch(() => {});
          return;
        }
        if (dupRinging || dupActive) { this._log(`duplicate 1:1 ring from ${fromId} (${key}) — swallowed`); return; }
        // Just declined this peer → swallow their in-flight ring REASSERTS
        // instead of ghost-re-ringing. Two rules learned live (Oct-12):
        //  • a ring for a DIFFERENT app call than the one we declined is a fresh
        //    call-back, not a ghost — never touch it (web parity);
        //  • otherwise SWALLOW, never declineCall: auto-declining killed a
        //    genuine redial made ~3s after a decline (caller saw "Call declined"
        //    while this phone kept ringing on the app plane for 40s). A real
        //    redial is re-delivered by the caller's 2.5s reassert loop once the
        //    window passes / the new app call id lands; a ghost just dies.
        let dec = this._declinedPeer[fromId];
        const decApp = this._declinedPeerApp && this._declinedPeerApp[fromId];
        if (dec && decApp && this._appCallId && decApp !== this._appCallId) dec = 0;
        if (dec && (Date.now() - dec) < DECLINED_PEER_GUARD_MS) {
          this._log(`ring ${key} from just-declined peer ${fromId} — swallowed (reassert window)`);
          return;
        }
        delete this._declinedPeer[fromId];
      }
      this._pendingIn[key] = { group: false, callId: key, from: p.from || {}, media: p.callType === 'video' ? 'video' : 'audio', ts: Date.now() };
      this._emit('incoming', {
        callId: key,
        from: { id: p.from && p.from.id != null ? String(p.from.id) : null, name: (p.from && p.from.name) || '' },
        media: p.callType === 'video' ? 'video' : 'audio',
        isGroup: false, groupId: null, groupName: null, members: [],
      });
    });

    s.on('incomingGroupCall', (p = {}) => {
      this._prunePendingIn();
      const key = String(p.groupId);
      // Already IN this group call → this is the host's re-invite loop echoing
      // (their engine hadn't marked us joined yet). Surfacing it would make the
      // app busy-reject OUR OWN call (declineGroupCall while connected).
      if (this._room && this._room.groupId === key) {
        this._log(`re-invite for group ${key} swallowed (already in the call)`);
        return;
      }
      if (this._pendingIn[key]) return;
      if (this._declined[key] && (Date.now() - this._declined[key]) < 15000) {
        try { s.emit('declineGroupCall', { groupId: p.groupId }); } catch (_) {}
        return;
      }
      delete this._declined[key];
      this._pendingIn[key] = { group: true, groupId: p.groupId, roomId: p.roomId, from: p.from || {}, media: p.callType === 'video' ? 'video' : 'audio', name: p.name, ts: Date.now() };
      this._emit('incoming', {
        callId: key,
        from: { id: p.from && p.from.id != null ? String(p.from.id) : null, name: (p.from && p.from.name) || '' },
        media: p.callType === 'video' ? 'video' : 'audio',
        isGroup: true, groupId: key, groupName: p.name || null, members: [],
      });
    });

    // Both sides of a 1:1 get this once the callee accepts → join the room.
    s.on('callAccepted', (p = {}) => {
      const cid = p.callId != null ? String(p.callId) : '';
      // Match ANY callId minted for this dial — the callee may have accepted an
      // EARLIER redial/reassert id than the latest one in _out; matching only
      // _out.callId dropped the accept on the floor (caller kept ringing while
      // the callee sat alone in the room until the watchdog cut the call).
      // …or ANY accept for the room we are sitting in pre-answer: the dial-id
      // bookkeeping can be cleared under us (grace sweep / redial / reassert),
      // and dropping that accept left the caller's mic paused for the whole call.
      const preRoom = !!(this._room && this._room.preAnswer && p.roomId != null
        && String(this._room.roomId) === String(p.roomId));
      const mine = preRoom || !!this._outIds[cid] || (this._out && this._out.callId === cid) || this._acceptedId === cid;
      if (!mine) return;
      // NEVER cancelCall the sibling reassert ids here: the server relays every
      // cancel to the callee as callCancelled, and a WEBVIEW-engine callee
      // (Android / older bundle) still holds those siblings in pendingIn — its
      // SDK would emit 'cancelled' and the app layer would KILL the call that
      // was just accepted (accept → instant disconnect on both sides). Stale
      // ids die on their own: the callee's hangup declines what it stored, and
      // we ignore late declines once the room is up.
      this._out = null;
      this._outIds = {};
      this._acceptedId = null;
      this._clearRetry();
      this._media = p.callType === 'video' ? 'video' : 'audio';
      // Caller pre-joined this room during the ring → the media pipeline is
      // already up (or building). Promote it: bind the callId, un-pause the
      // producers (privacy hold ends at accept). The callee consumes our
      // existing producer the moment they join — no caller-side work left.
      const pre = this._room && this._room.preAnswer;
      if (pre && String(this._room.roomId) === String(p.roomId)
        && (!p.serverUrl || p.serverUrl === this._serverUrl)) {
        this._promotePreAnswer(String(p.callId), 'accepted');
        return;
      }
      if (pre) {
        // Pre-joined a STALE room (redial re-minted / cluster moved the room) —
        // drop the warm-up and join the real one from scratch.
        this._teardownMedia(true);
      }
      this._room = { roomId: p.roomId, groupId: null, callId: String(p.callId), media: this._media, joined: false };
      this._startMediaResilient(p.serverUrl, this._room);
    });

    s.on('callDeclined', (p) => {
      const cid = p && p.callId != null ? String(p.callId) : '';
      // A PRE-ANSWER room is only the ring-time warm-up — a decline must still
      // end the dial (and tear the warm-up down); only a LIVE room shields
      // against stale sibling-id declines.
      if (this._room && !this._room.preAnswer) return;
      if ((this._out && this._out.callId === cid) || this._outIds[cid]) {
        // No sibling cancelCall here either (see callAccepted) — a WebView
        // callee holding a sibling in pendingIn would surface 'cancelled'.
        this._out = null;
        this._outIds = {};
        this._clearRetry();
        if (this._room && this._room.preAnswer) this._teardownMedia(true);
        this._emit('rejected', {});
      }
    });
    s.on('callCancelled', (p) => {
      const key = p && p.callId != null ? String(p.callId) : null;
      if (key && this._pendingIn[key]) { delete this._pendingIn[key]; this._emit('cancelled', {}); }
    });
    s.on('callEnded', (p) => {
      // callEnded on an UN-ANSWERED outgoing dial is not a user action — it's
      // the server's disconnect-grace sweep deleting the callee's stale
      // registration ALONG WITH our pending call (killed app whose old socket
      // expired mid-ring). Ending here cut the caller the moment (or seconds
      // before) the callee answered on CallKit. Drop the dead id and keep
      // re-dialing — the fresh registration the callee is booting right now
      // will receive the next ring; the signaling ring window bounds the loop.
      if ((!this._room || this._room.preAnswer) && !this._acceptedId && this._out && this._dialTarget) {
        const deadId = p && p.callId != null ? String(p.callId) : this._out.callId;
        delete this._outIds[deadId];
        this._out = null;
        this._lastDialAt = 0; // let the next tick redial immediately
        this._log(`SFU call leg ${deadId} ended pre-answer (grace sweep) — re-arming dial loop`);
        // The pre-joined warm-up room (if any) stays up; the tick re-points it
        // when the redial mints a different roomId.
        this._armRetry(() => this._dial1to1Tick(this._dialTarget));
        return;
      }
      // SCOPE the end to the CURRENT call. The lobby's disconnect grace sweep
      // ends every stale 1:1 record a dead session left behind (dev reloads /
      // crashes) — an UNSCOPED handler let one of those stale callEnded events
      // tear down a live call. Seen in the field: a member joins a GROUP call
      // and a stale 1:1 callEnded kills their leg seconds later ("3rd person
      // accepts → their call ends"). Only OUR ids may end us.
      const cid = p && p.callId != null ? String(p.callId) : null;
      const mine = !!cid && (
        (this._room && this._room.callId === cid)
        || this._acceptedId === cid
        || !!this._outIds[cid]
        || (this._out && this._out.callId === cid)
      );
      if (!mine) { this._log(`callEnded ${cid || '?'} ignored (not current call)`); return; }
      this._onRemoteEnded();
    });
    s.on('groupCallEnded', (p) => {
      const gid = p && p.groupId != null ? String(p.groupId) : null;
      // A ring we haven't answered → treat as cancelled, not an end.
      if (gid && this._pendingIn[gid]) { delete this._pendingIn[gid]; this._emit('cancelled', {}); return; }
      // Same scoping rule as callEnded: only the group we're actually IN.
      if (!this._room || !this._room.groupId || (gid && this._room.groupId !== gid)) {
        this._log(`groupCallEnded ${gid || '?'} ignored (not current call)`);
        return;
      }
      this._onRemoteEnded();
    });
    s.on('groupDeclined', (p) => {
      const uid = p && p.userId != null ? String(p.userId) : null;
      if (uid) this._groupJoined[uid] = true; // stop re-inviting them
      this._log(`group invite declined by ${uid}`);
    });
    s.on('groupParticipantJoined', (p) => {
      const u = p && p.user;
      if (u && u.id != null) this._groupJoined[String(u.id)] = true;
    });
    s.on('callPromotedToGroup', (p) => {
      if (this._room) {
        this._room.groupId = p && p.groupId != null ? String(p.groupId) : this._room.groupId;
        this._room.callId = null;
      }
    });

    s.on('newProducer', (p) => {
      if (this._room && this._room.joined) {
        this._consume(p).catch((e) => {
          // A transient failure here silently loses the peer's track for the
          // whole call (their VIDEO tile never appears / one-way audio) — retry
          // once before giving up.
          this._log(`consume error: ${e && e.message} — retrying once`);
          setTimeout(() => {
            if (this._room && this._room.joined) {
              this._consume(p).catch((e2) => this._log(`consume retry failed: ${e2 && e2.message}`));
            }
          }, 1200);
        });
      } else if (this._room) {
        // Peer produced while WE are still building transports — queue it, the
        // join drains the queue (dropping = connected-but-SILENT call).
        this._log(`newProducer queued (join in progress) from ${p && p.peerId}`);
        this._pendingProducers.push(p);
      }
    });
    s.on('peerLeft', (p) => {
      const pid = p && p.peerId != null ? String(p.peerId) : null;
      // STALE-ROOM POISON GUARD. The server never unsubscribes a socket from a
      // finished call's socket.io room, and it broadcasts `peerLeft` into OLD
      // rooms (stale-session cleanup on a fresh joinRoom, and the disconnect
      // grace sweep). Repeated calls between the same two users (dev reloads,
      // crashes) therefore delivered a previous call's peerLeft DURING the next
      // call's accept — the app read it as "caller left" and cut the call the
      // moment it was answered. A peerLeft can only be meaningful when we have
      // a live/pending room, and never for OUR OWN peer id (that's the echo of
      // our own stale peer being cleaned out of an old room).
      if (!pid || pid === this.userId) return;
      if (!this._room) { this._log(`peerLeft ${pid} ignored (no room — stale)`); return; }
      // Room-scoped filter: the server now stamps peerLeft with its roomId. A
      // stale room's event between the SAME two users carries the SAME peerId
      // as the live call's peer — only the roomId can tell them apart. (Absent
      // roomId = older server → fall through to the guards above.)
      const evRoom = p && p.roomId != null ? String(p.roomId) : null;
      if (evRoom && String(this._room.roomId) !== evRoom) {
        this._log(`peerLeft ${pid} ignored (room ${evRoom} ≠ current ${this._room.roomId})`);
        return;
      }
      this._dropPeer(pid);
      this._emit('peerleft', { id: pid });
    });
    s.on('producerClosed', (p) => {
      const pid = p && p.producerId;
      if (!pid) return;
      delete this._consumed[pid];
      Object.keys(this._consumers).forEach((cid) => {
        const c = this._consumers[cid];
        if (c && c.producerId === pid) {
          const peerId = (c.appData && c.appData.peerId) || (p.peerId != null ? String(p.peerId) : null);
          const streamKey = (c.appData && c.appData.streamKey) || peerId;
          const stream = streamKey ? this._peerStreams[streamKey] : null;
          if (stream) { try { stream.removeTrack(c.track); } catch (_) {} }
          try { c.close(); } catch (_) {}
          delete this._consumers[cid];
          if (streamKey && streamKey.indexOf('#screen') >= 0) {
            delete this._peerStreams[streamKey];
            this._emit('streamremoved', { peerId, source: 'screen' });
          } else if (streamKey) {
            // Camera/mic producer closed (peer turned their camera off or
            // re-produces after a rejoin) — tell the UI layer to re-read the
            // stream's tracks so a dead video tile doesn't stay up frozen.
            this._emit('streamchanged', { peerId, streamKey });
          }
        }
      });
    });
    s.on('consumerClosed', (p) => {
      const cid = p && p.consumerId;
      const c = cid ? this._consumers[cid] : null;
      if (c) {
        delete this._consumed[c.producerId];
        try { c.close(); } catch (_) {}
        delete this._consumers[cid];
      }
    });
    // Peer paused/resumed their CAMERA producer (camera toggled off/on — the
    // producer stays alive, frames just stop, so the tile would freeze). Relay
    // it so the UI can show the avatar instead, WhatsApp style. Mic pauses are
    // filtered by kind; screen shares by streamKey. NOTE: the caller's
    // pre-answer privacy hold pauses/resumes through here too — the resume at
    // accept simply confirms "camera on", which the UI already assumes.
    const peerVideoPause = (p, paused) => {
      const pid = p && p.producerId;
      if (!pid) return;
      Object.keys(this._consumers).forEach((cid) => {
        const c = this._consumers[cid];
        if (c && c.producerId === pid && c.kind === 'video') {
          const peerId = c.appData && c.appData.peerId != null ? String(c.appData.peerId) : null;
          const streamKey = (c.appData && c.appData.streamKey) || peerId;
          if (streamKey && String(streamKey).indexOf('#screen') >= 0) return;
          this._emit('peervideo', { peerId, on: !paused });
        }
      });
    };
    s.on('producerPaused', (p) => peerVideoPause(p, true));
    s.on('producerResumed', (p) => peerVideoPause(p, false));
    // Media server: a peer's upstream media path died / recovered (ICE consent).
    s.on('peerMediaState', (p) => {
      if (!p || !this._room || (p.roomId && String(p.roomId) !== String(this._room.roomId))) return;
      this._emit('peermedia', { peerId: p.peerId != null ? String(p.peerId) : null, state: p.state });
    });
    s.on('activeSpeaker', (p) => {
      this._emit('activespeaker', { peerId: p && p.peerId != null ? String(p.peerId) : null });
    });
  }

  _onRemoteEnded() {
    if (!this._room && !this._acceptedId && !this._out) return;
    this._clearRetry();
    this._acceptedId = null;
    this._acceptedFrom = null;
    this._out = null;
    this._outIds = {};
    this._dialTarget = null;
    // leaveRoom even on a REMOTE end — a stale membership makes the NEXT
    // call's joinRoom fail with "already in a room".
    this._teardownMedia(true);
    this._emit('ended', {});
  }

  // ---- outgoing ----
  startCall(to, media, opts = {}) {
    const targets = (Array.isArray(to) ? to : [to]).map(String).filter(Boolean);
    this._media = media === 'video' ? 'video' : 'audio';
    // Redial/reassert must cover the WHOLE ring the app shows, not a fixed 40s:
    // the ring length is server-configurable (10–180s) and a callee that
    // registers after the loop stopped can never receive the call (the media
    // server keeps no record for an offline callee — verified 2026-09-24).
    const ringMs = Number(opts.ringMs);
    this._retryWindowMs = Number.isFinite(ringMs) && ringMs > 0
      ? Math.max(RETRY_WINDOW_MS, ringMs + 5000)
      : RETRY_WINDOW_MS;
    if (!targets.length) return Promise.reject(new Error('no callee'));
    this._outIds = {};        // fresh dial — never inherit a previous dial's ids
    this._acceptedFrom = null;
    return this._capture().then(() => {
      if (targets.length > 1) return this._startGroup(targets);
      return this._start1to1(targets[0]);
    });
  }

  _start1to1(target) {
    this._dialTarget = target;
    return this._reqDial('callUser', { toUserId: target, callType: this._media }).then((res) => {
      const cid = String(res.callId);
      this._out = { callId: cid, roomId: res.roomId, to: target };
      this._outIds[cid] = true;
      this._lastDialAt = Date.now();
      // Ring REASSERT: a "successful" callUser is NOT proof the callee heard it —
      // during the server's reconnect grace a killed app's stale registration
      // accepts the call and incomingCall goes to a DEAD socket. Keep re-dialing
      // (the server reuses the same callId/roomId for a live dial; the callee's
      // SDK swallows duplicates) until callAccepted / callDeclined / hangup /
      // the ring window ends. This is the fix for "callee accepts on CallKit
      // but the call cuts — their engine never received the SFU ring".
      this._armRetry(() => this._dial1to1Tick(target));
      // Warm the media path WHILE the callee's phone rings: join the room,
      // build both transports and produce the mic PAUSED (no audio leaves this
      // device until the accept). On accept the callee finds our producer in
      // existingProducers and consumes instantly — the whole caller-side join +
      // send handshake is off the post-accept critical path.
      this._preJoinOut(res.roomId);
      return { callId: cid, offline: [] };
    }).catch((e) => {
      const msg = String((e && e.message) || '').toLowerCase();
      if (msg.indexOf('offline') >= 0 || msg.indexOf('not found') >= 0) {
        // Callee not registered on the media server yet — the app-socket ring +
        // push wake them; keep REDIALING so the WebRTC leg exists the moment
        // their engine registers. Ring window / RN hangup bounds the loop.
        this._log('callee offline on media server — arming redial loop');
        this._armRetry(() => this._dial1to1Tick(target));
        return { callId: null, offline: [target] };
      }
      if (msg.indexOf('busy') >= 0) return { callId: null, offline: [] };
      throw e;
    });
  }

  // Caller, 1:1: the callee answered on the APP plane but our media dial is
  // gone — a media-plane callDeclined cleared it. Live repro 2026-12-19: killed
  // iPhone answered on the lock screen; its fresh engine registered ~1s later
  // and the media server declined the pending call that was parked on the
  // killed app's dead registration. The caller stopped dialing, the new
  // registration was never rung, and the callee's media-ring watchdog cut the
  // call ~22s later. Re-arm the dial loop so the next callUser reaches the new
  // registration (the callee's parked accept takes it from there).
  resumeDial() {
    const target = this._dialTarget;
    if (!target || this._acceptedId) return false;
    if (this._room && !this._room.preAnswer) return false; // call is live
    if (this._out || this._retryTimer) return false;        // dial still alive
    this._lastDialAt = 0;
    this._log(`resuming media dial to ${target} (answered on the app plane, media dial was dropped)`);
    this._armRetry(() => this._dial1to1Tick(target));
    this._dial1to1Tick(target);
    return true;
  }

  // EVENT-driven redial. The retry loop runs on setInterval, and Android pauses
  // JS timers while the activity is paused — so a caller who locked the phone /
  // pocketed it right after dialing never re-dialed, and a callee that came
  // online a few seconds later (killed app woken by push) rang with no media
  // leg: answered → "Connecting…" → cut (reproduced 2026-09-24, iPhone callee).
  // The media server broadcasts `users` whenever anyone (un)registers, and
  // socket events are delivered even while timers are paused — so dial the
  // moment our pending callee shows up in the lobby.
  _redialOnLobbyChange() {
    const target = this._dialTarget;
    if (!target || this._out || this._acceptedId || (this._room && !this._room.preAnswer)) return;
    // Only while THIS dial is still live: decline / accept / hangup all clear the
    // retry loop, so a callee re-joining the lobby later is never re-rung.
    if (!this._retryTimer) return;
    if (!this._retryUntil || Date.now() > this._retryUntil) return; // ring window over
    const present = (this._users || []).some((u) => u && String(u.id) === String(target));
    if (!present) return;
    this._log(`callee ${target} joined the lobby — dialing now`);
    this._dial1to1Tick(target);
  }

  // One retry-loop tick for a 1:1 dial. Two jobs, same mechanics:
  //  - REDIAL: callee was offline on the media server → first successful
  //    callUser puts the ring up the moment their engine registers.
  //  - REASSERT: after a success, re-ring every REASSERT_MS in case the last
  //    incomingCall landed on a dead grace-period socket (fresh callId each
  //    time; the callee dedupes by peer). callAccepted/callDeclined/hangup
  //    clear the loop; _retryUntil (ring window) bounds it.
  _dial1to1Tick(target) {
    // A PRE-ANSWER room is the ring-time warm-up, not a live call — the loop
    // must keep re-asserting through it.
    if ((this._room && !this._room.preAnswer) || this._acceptedId) return Promise.resolve(true);
    if (this._out && (Date.now() - this._lastDialAt) < REASSERT_MS) return Promise.resolve(false);
    // ONE dial in flight at a time. The lobby-event redial and the interval tick
    // can fire together (and `users` arrives in bursts); two concurrent callUser
    // requests made the server mint SEPARATE call records/rooms for one call —
    // callee accepted one, caller warmed up another, both sat alone in their
    // rooms with no audio until the connect watchdog cut it (2026-09-24).
    if (this._dialInFlight) return Promise.resolve(false);
    this._dialInFlight = true;
    return this._req('callUser', { toUserId: target, callType: this._media }).then((res) => {
      // The call may have been ANSWERED while this request was in flight —
      // never resurrect dial state over a live call (the id becomes harmless
      // server-side garbage; the callee dedupes/declines it).
      if ((this._room && !this._room.preAnswer) || this._acceptedId) return true;
      // HUNG UP while this dial was in flight (instant cancel): hangup() had no
      // minted id to cancel yet, so without this the freshly created lobby
      // record lived on — the callee rang a DEAD call for the whole window and
      // the record was re-delivered if they reconnected within it ("A ne turant
      // kaata phir bhi B par ring aati rahi"). Cancel it NOW and stop. A new
      // dial to the SAME target falls through safely (the lobby REASSERT-reuses
      // this very record for it).
      if (!this._dialTarget || String(this._dialTarget) !== String(target)) {
        this._log('dial cancelled while in flight — cancelling minted id ' + String(res.callId));
        try { this._socket && this._socket.emit('cancelCall', { callId: String(res.callId) }); } catch (_) {}
        return true;
      }
      const cid = String(res.callId);
      const isReassert = !!this._out;
      this._out = { callId: cid, roomId: res.roomId, to: target };
      this._outIds[cid] = true;
      this._lastDialAt = Date.now();
      this._log(`${isReassert ? 'ring reassert' : 'redial'} ok — callId ${cid}`);
      // Keep the warm-up aligned with the dial: first success pre-joins; a NEW
      // roomId (the grace sweep deleted the old record and this redial minted a
      // fresh call) re-points the warm-up at the room the callee will accept.
      if (!this._room) this._preJoinOut(res.roomId);
      else if (this._room.preAnswer && String(this._room.roomId) !== String(res.roomId)) {
        this._teardownMedia(true);
        this._preJoinOut(res.roomId);
      }
      return false; // keep looping until answered/declined/window end
    }).catch((e) => {
      // Was silent: a redial that never succeeded left no trace at all, so a
      // callee who "was ready" but never got the ring could not be diagnosed.
      this._log(`redial to ${target} failed: ${(e && e.message) || e}`);
      return false;
    }).then((v) => { this._dialInFlight = false; return v; });
  }

  // Ring-time warm-up for an outgoing 1:1: join the room + build transports +
  // produce the mic PAUSED while the callee is still ringing. Privacy: nothing
  // is audible until callAccepted resumes the producer. Failure is non-fatal —
  // the accept path simply joins from scratch as before.
  _preJoinOut(roomId) {
    if (!roomId || this._room || this._acceptedId) return;
    const room = {
      roomId: String(roomId), groupId: null, callId: null, media: this._media, joined: false, preAnswer: true,
    };
    this._room = room;
    this._log(`pre-joining room ${roomId} during ring (caller warm-up)`);
    this._startMedia(null).catch((e) => {
      this._log(`pre-join failed (${e && e.message})`);
      if (this._room !== room) return; // superseded by a re-pre-join / teardown
      if (room.preAnswer) {
        // Still ringing — drop the half-built pipeline; accept joins fresh.
        this._teardownMedia(true);
      } else if (!room.joined) {
        // Promoted (accepted) while this join was failing — rebuild for real.
        this._teardownMedia(true);
        this._room = { roomId: room.roomId, groupId: null, callId: room.callId, media: this._media, joined: false };
        this._startMediaResilient(null, this._room);
      }
    });
  }

  _startGroup(targets) {
    return this._reqDial('startGroupCall', { callType: this._media, inviteeIds: targets }).then((res) => {
      const gid = String(res.groupId);
      this._room = { roomId: res.roomId, groupId: gid, callId: null, media: this._media, joined: false };
      this._groupInvitees = targets.slice();
      this._groupJoined = {};
      // Re-invite members whose engine registers late (push-woken app).
      this._armRetry(() => this._reinviteGroup(gid));
      this._startMediaResilient(res.serverUrl, this._room);
      return { callId: gid, offline: [] };
    });
  }

  /**
   * Forget the post-decline swallow window for a group call (all of them when
   * `groupId` is omitted). `_declined[groupId]` exists so the HOST's re-invite
   * loop can't ghost-re-ring a call we just declined — but a CONFERENCE keeps ONE
   * groupId for its entire life, so that window also swallowed a GENUINE re-invite
   * of a member who declined moments earlier: the ring was auto-declined right
   * here (`declineGroupCall`) and the app never even saw an `incoming` event.
   *
   * The app calls this from the backend `call:incoming` path, which is
   * authoritative and has already run its own just-ended guards — so anything
   * still in `_declined` at that point is stale by definition. Group-scoped on
   * purpose: `_declinedPeer` (the 1:1 equivalent) is NOT touched, so 1:1 decline
   * behaviour is bit-for-bit unchanged.
   */
  clearGroupDecline(groupId) {
    if (groupId == null) { this._declined = {}; return; }
    delete this._declined[String(groupId)];
  }

  _reinviteGroup(gid) {
    if (!this._room || this._room.groupId !== gid) return Promise.resolve(true);
    const missing = (this._groupInvitees || []).filter((id) => !this._groupJoined[id]);
    if (!missing.length) return Promise.resolve(true);
    return this._req('inviteToGroupCall', { groupId: gid, inviteeIds: missing })
      .then(() => false)
      .catch(() => false);
  }

  _armRetry(fn) {
    this._clearRetry();
    this._retryUntil = Date.now() + (this._retryWindowMs || RETRY_WINDOW_MS);
    this._retryTimer = setInterval(() => {
      if (Date.now() > this._retryUntil) { this._clearRetry(); return; }
      Promise.resolve().then(fn).then((done) => { if (done) this._clearRetry(); }).catch(() => {});
    }, RETRY_MS);
  }

  _clearRetry() {
    if (this._retryTimer) { clearInterval(this._retryTimer); this._retryTimer = null; }
  }

  inviteToGroup(ids) {
    const list = (ids || []).map(String).filter(Boolean);
    if (!list.length) return Promise.resolve();
    if (!this._room) return Promise.reject(new Error('not in a call'));
    // Live 1:1 call → PROMOTE it to a group/conference on the media server
    // first (same room, group record replaces the 1:1 record), then the normal
    // invite/re-invite machinery takes over. callPromotedToGroup also lands on
    // the peer so their SDK flips to group bookkeeping too.
    if (!this._room.groupId) {
      const callId = this._room.callId || this._acceptedId;
      if (!callId) return Promise.reject(new Error('no live call to promote'));
      list.forEach((id) => {
        if (this._groupInvitees.indexOf(id) < 0) this._groupInvitees.push(id);
        delete this._groupJoined[id];
      });
      this._log(`promoting 1:1 ${callId} to group for ${list.length} invitee(s)`);
      return this._req('promoteToGroup', { callId, inviteeIds: list }).then((res) => {
        const gid = String((res && res.groupId) || (`group_${callId}`));
        if (this._room) { this._room.groupId = gid; this._room.callId = null; }
        this._armRetry(() => this._reinviteGroup(gid));
        return res;
      });
    }
    const gid = this._room.groupId;
    list.forEach((id) => {
      if (this._groupInvitees.indexOf(id) < 0) this._groupInvitees.push(id);
      delete this._groupJoined[id]; // re-invite even someone who declined earlier
    });
    this._armRetry(() => this._reinviteGroup(gid));
    this._log(`inviting ${list.length} more member(s) into group ${gid}`);
    return this._req('inviteToGroupCall', { groupId: gid, inviteeIds: list });
  }

  stopInviting(id) {
    if (id != null) this._groupJoined[String(id)] = true;
  }

  // acceptCall with bounded retries. The user's ANSWER must not die with one
  // lost frame on a flapping socket (field repro: engine registered + got the
  // ring, but the single-shot acceptCall never reached the lobby → both sides
  // stuck "Connecting…" until the watchdog). acceptCall is idempotent
  // server-side; retries stop the moment the call is answered (callAccepted
  // set _room) or torn down.
  _acceptWithRetry(callId) {
    const attempt = (n) => this._reqDial('acceptCall', { callId }).catch((e) => {
      if (n >= 2) throw e;
      if (!this._acceptedId || this._room) throw e; // ended, or already answered meanwhile
      this._log(`acceptCall attempt ${n + 1} failed (${e && e.message}) — retrying`);
      return new Promise((r) => setTimeout(r, 800 * (n + 1))).then(() => {
        if (!this._acceptedId || this._room) return {}; // resolved while we waited
        return attempt(n + 1);
      });
    });
    return attempt(0);
  }

  // ---- incoming ----
  accept(callId, media, opts = {}) {
    const key = String(callId);
    const p = this._pendingIn[key];
    // Epoch for THIS answer. A hangup/disconnect while the joinGroupCall round
    // trip is in flight bumps _callGen — see the field's note: without this the
    // late resolve rebuilt the room and reopened the mic on a call the app had
    // already ended. Also releases the server-side seat we may have taken.
    const gen = this._callGen;
    const joinAborted = (groupId) => {
      if (this._callGen === gen) return false;
      this._log(`join for group ${groupId} ABANDONED — the call was torn down while joining`);
      try { this._socket && this._socket.emit('leaveGroupCall', { groupId }); } catch (_) {}
      return true;
    };
    if (!p && opts.isGroup !== true) {
      // The app can answer with the app-socket signaling id (`sig_…`) when the
      // engine ring hasn't reconciled yet. If a live pending 1:1 ring from the
      // same peer exists, THAT lobby id is the real call — accept with it so
      // the server finds the record first try (no alias-reconciliation needed).
      const peerId = opts.peerId != null ? String(opts.peerId) : null;
      const altKey = Object.keys(this._pendingIn).find((k) => {
        const q = this._pendingIn[k];
        return q && !q.group && (!peerId || (q.from && String(q.from.id) === peerId));
      });
      if (altKey) {
        this._log(`accept: mapped unknown id ${key} → pending ring ${altKey}`);
        return this.accept(altKey, media, opts);
      }
    }
    if (!p) {
      // No pending entry. A KNOWN 1:1 (the app layer reconciled the real SFU
      // callId but this SDK instance lost/never had the ring — engine reconnect
      // mid-ring) is accepted DIRECTLY: acceptCall only needs the callId.
      // Previously this fell into joinGroupCall with a 1:1 id → server error →
      // the call cut the instant the user accepted.
      if (opts.isGroup === false) {
        this._log(`accept: no pending entry for 1:1 ${key} — accepting directly`);
        this._media = media === 'video' ? 'video' : 'audio';
        this._acceptedFrom = opts.peerId != null ? String(opts.peerId) : null;
        this._acceptedId = key;
        // Capture runs CONCURRENTLY with acceptCall — getUserMedia (slow on a
        // cold mic) used to sit between the user's tap and the caller even
        // LEARNING the call was answered. _capture is memoized, so the join
        // pipeline reuses this same attempt.
        return Promise.all([
          this._capture(),
          this._acceptWithRetry(key),
        ]).then(([, ack]) => ack);
      }
      // Group ids are joinable directly.
      this._log(`accept: no pending entry for ${key} — trying joinGroupCall directly`);
      delete this._declined[key];
      this._media = media === 'video' ? 'video' : this._media;
      this._capture().catch(() => {}); // kick off; _startMedia awaits the memoized attempt
      return this._reqDial('joinGroupCall', { groupId: key }).then((res) => {
        if (joinAborted(key)) return null;
        this._media = res.callType === 'video' ? 'video' : this._media;
        this._room = { roomId: res.roomId, groupId: key, callId: null, media: this._media, joined: false };
        this._groupInvitees = [];
        this._groupJoined = {};
        return this._startMedia(res.serverUrl);
      });
    }
    this._media = p.media === 'video' ? 'video' : 'audio';
    delete this._pendingIn[key];
    if (p.group) {
      this._capture().catch(() => {}); // concurrent with the join round trip
      return this._reqDial('joinGroupCall', { groupId: p.groupId }).then((res) => {
        if (joinAborted(p.groupId)) return null;
        this._media = res.callType === 'video' ? 'video' : this._media;
        this._room = { roomId: res.roomId, groupId: String(p.groupId), callId: null, media: this._media, joined: false };
        this._groupInvitees = [];
        this._groupJoined = {};
        return this._startMedia(res.serverUrl);
      });
    }
    // 1:1 — the server answers with callAccepted (both sides), which carries
    // roomId + serverUrl; media starts in that handler.
    this._acceptedFrom = p.from && p.from.id != null ? String(p.from.id) : (opts.peerId != null ? String(opts.peerId) : null);
    // Drop sibling reassert entries from the same caller quietly (same
    // logical call, different minted ids) — a later hangup must not decline
    // them, which the caller would read as a rejection.
    if (this._acceptedFrom) {
      Object.keys(this._pendingIn).forEach((k) => {
        const q = this._pendingIn[k];
        if (q && !q.group && q.from && String(q.from.id) === this._acceptedFrom) delete this._pendingIn[k];
      });
    }
    this._acceptedId = key;
    // acceptCall goes out IMMEDIATELY; capture (the slow part) overlaps it.
    return Promise.all([
      this._capture(),
      this._acceptWithRetry(key),
    ]).then(([, ack]) => ack);
  }

  reject(callId) {
    const key = String(callId);
    const p = this._pendingIn[key];
    delete this._pendingIn[key];
    // Remember the declined peer so their ring reasserts (fresh callIds every
    // few seconds) are quietly declined instead of ghost-re-ringing.
    if (p && !p.group && p.from && p.from.id != null) {
      this._declinedPeer[String(p.from.id)] = Date.now();
      this._declinedPeerApp[String(p.from.id)] = this._appCallId || null;
    }
    try {
      if (p && p.group) { this._declined[key] = Date.now(); this._socket && this._socket.emit('declineGroupCall', { groupId: p.groupId }); }
      else this._socket && this._socket.emit('declineCall', { callId: key });
    } catch (_) {}
  }

  // ---- teardown ----
  hangup() {
    this._callGen += 1;
    this._clearRetry();
    Object.keys(this._pendingIn).forEach((key) => {
      const p = this._pendingIn[key];
      try {
        if (p.group) { this._declined[key] = Date.now(); this._socket && this._socket.emit('declineGroupCall', { groupId: p.groupId }); }
        else this._socket && this._socket.emit('declineCall', { callId: key });
      } catch (_) {}
    });
    this._pendingIn = {};
    try {
      if (this._room && this._room.groupId) this._socket && this._socket.emit('leaveGroupCall', { groupId: this._room.groupId });
      else if (this._room && this._room.callId) this._socket && this._socket.emit('endCall', { callId: this._room.callId });
      else if (this._acceptedId) {
        this._socket && this._socket.emit('endCall', { callId: this._acceptedId });
        // Hangup in the answered-but-not-joined window: the caller's dial loop
        // may re-ring on the pre-answer callEnded — quietly decline those
        // reasserts instead of ghost-re-ringing.
        if (this._acceptedFrom) {
          this._declinedPeer[this._acceptedFrom] = Date.now();
          this._declinedPeerApp[this._acceptedFrom] = this._appCallId || null;
        }
      }
      else {
        // Cancel EVERY id minted for this dial (redials + reasserts), not just
        // the latest — stale server entries otherwise ring/linger.
        const ids = Object.keys(this._outIds);
        if (this._out && ids.indexOf(this._out.callId) < 0) ids.push(this._out.callId);
        ids.forEach((cid) => { try { this._socket && this._socket.emit('cancelCall', { callId: cid }); } catch (_) {} });
      }
    } catch (_) {}
    this._acceptedId = null;
    this._acceptedFrom = null;
    this._out = null;
    this._outIds = {};
    this._dialTarget = null;
    this._teardownMedia(true);
  }

  disconnect() {
    this._callGen += 1;
    this._clearRetry();
    this._acceptedId = null;
    this._acceptedFrom = null;
    this._out = null;
    this._outIds = {};
    this._dialTarget = null;
    this._teardownMedia(false);
    if (this._socket) { try { this._socket.removeAllListeners(); this._socket.disconnect(); } catch (_) {} }
    this._socket = null;
    this._registered = false;
  }

  _teardownMedia(leaveRoom) {
    this._stopStats();
    this._clearRecovery();
    // Drop any pending ICE-disconnected debounce timers (transports are about
    // to close; a late fire would emitDown on a dead call).
    if (this._softDown) {
      Object.values(this._softDown).forEach((tm) => { try { clearTimeout(tm); } catch (_) {} });
      this._softDown = {};
    }
    // Invalidate any in-flight getUserMedia so its late stream can't become a
    // leaked _localStream after this teardown.
    this._capGen = (this._capGen || 0) + 1;
    this._capturing = null;
    this._producingLocal = false;
    // leaveRoom whenever a room EXISTS, not only when `joined` flipped — a
    // teardown racing an in-flight joinRoom otherwise leaves a ghost peer in
    // the room server-side (socket.io orders the frames, so the server sees
    // join → leave cleanly; leaveRoom on a never-joined socket is a no-op).
    try { if (leaveRoom && this._socket && this._room) this._socket.emit('leaveRoom'); } catch (_) {}
    if (leaveRoom) this._srvRoomId = null;
    Object.keys(this._producers).forEach((k) => { try { this._producers[k].close(); } catch (_) {} });
    this._producers = {};
    Object.keys(this._consumers).forEach((k) => { try { this._consumers[k].close(); } catch (_) {} });
    this._consumers = {};
    this._consumed = {};
    this._peerStreams = {};
    try { this._sendTransport && this._sendTransport.close(); } catch (_) {}
    try { this._recvTransport && this._recvTransport.close(); } catch (_) {}
    this._sendTransport = null;
    this._recvTransport = null;
    this._device = null;
    if (this._localStream) { try { this._localStream.getTracks().forEach((t) => t.stop()); } catch (_) {} }
    this._localStream = null;
    if (this._screenStream) { try { this._screenStream.getTracks().forEach((t) => t.stop()); } catch (_) {} }
    this._screenStream = null;
    this._room = null;
    this._userMicOff = false;
    this._userCamOff = false;
    this._pendingProducers = [];
    this._pendingStreamEmits = [];
    this._mediaDown = false;
    this._groupInvitees = [];
    this._groupJoined = {};
  }

  // ---- local media ----
  _capture() {
    if (this._localStream) return Promise.resolve(this._localStream);
    // In-flight memo: accept()/startMedia run capture CONCURRENTLY with
    // signalling, so a second caller shares the same getUserMedia attempt
    // (two parallel captures = two mic handles, one leaked).
    if (this._capturing) return this._capturing;
    // Generation guard: a hangup during a slow capture must not let the late
    // stream resurrect itself as _localStream (leaked mic after teardown).
    const gen = this._capGen || 0;
    const webrtc = getWebrtc();
    if (!webrtc) return Promise.reject(new Error('react-native-webrtc unavailable'));
    const { mediaDevices } = webrtc;
    const wantVideo = this._media === 'video';
    const constraints = wantVideo
      ? { audio: AUDIO_CONS, video: { facingMode: this._facing, ...CAM_CAPTURE } }
      : { audio: AUDIO_CONS, video: false };
    let attempt = mediaDevices.getUserMedia(constraints);
    if (wantVideo) {
      attempt = attempt
        .catch((e) => {
          // Exact constraints (resolution/fps) can be over-constrained on some
          // cameras — retry with just the facing mode before giving up on video.
          this._log(`video capture failed (${e && e.message}) — retrying with facingMode only`);
          return mediaDevices.getUserMedia({ audio: AUDIO_CONS, video: { facingMode: this._facing } });
        })
        .catch((e) => {
          this._log(`video capture failed again (${e && e.message}) — retrying with video:true`);
          return mediaDevices.getUserMedia({ audio: AUDIO_CONS, video: true });
        })
        .catch((e) => {
          // Camera capture failed every way → audio-only downgrade (reference
          // parity): the call proceeds as voice rather than failing outright.
          this._log(`video capture failed (${e && e.message}) — falling back to audio-only`);
          return mediaDevices.getUserMedia({ audio: AUDIO_CONS, video: false });
        });
    }
    this._capturing = attempt
      .then((stream) => {
        this._capturing = null;
        if ((this._capGen || 0) !== gen) {
          try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
          throw new Error('capture aborted (call torn down)');
        }
        this._localStream = stream;
        this._emit('localstream', stream);
        return stream;
      }, (e) => {
        this._capturing = null;
        throw e;
      });
    return this._capturing;
  }

  // ---- room media ----
  // Fire-and-forget media start with self-heal. A join that dies to a socket
  // flap (lost acks → timeout) gets rebuilt on the reconnected socket instead
  // of instantly surfacing the fatal "Could not connect the call media" — that
  // error killed just-accepted calls whose network merely blinked. Superseded
  // joins (a newer join/rebuild took over) are silent non-errors.
  _startMediaResilient(serverUrl, room) {
    const fail = (msg) => {
      this._log(`media start failed: ${msg}`);
      this._emit('error', { message: 'Could not connect the call media' });
    };
    const retry = (n, err) => {
      const msg = String((err && err.message) || '');
      if (this._room !== room || /superseded|torn down/i.test(msg)) return; // no longer this call's join
      if (n >= 2) { fail(msg); return; }
      this._log(`media start failed (${msg}) — rebuilding (attempt ${n + 1}/2)`);
      this._waitSocket(8000)
        .then(() => (this._room === room ? this._rebuildMedia() : null))
        .catch((e2) => retry(n + 1, e2));
    };
    this._startMedia(serverUrl).catch((e) => retry(0, e));
  }

  _startMedia(serverUrl) {
    let pre = Promise.resolve();
    if (serverUrl && serverUrl !== this._serverUrl) pre = this._migrate(serverUrl);
    return pre.then(() => {
      // Kick capture but DON'T serialize the room join behind it — the join
      // handshake (several round trips + ICE/DTLS) runs while getUserMedia
      // warms up; _produceLocal awaits the memoized capture when it needs the
      // tracks (and surfaces its failure there).
      this._capture().catch(() => {});
      return this._joinRoom();
    });
  }

  _joinRoom() {
    const room = this._room;
    if (!room) return Promise.reject(new Error('no room'));
    // Join GENERATION: only the newest join may touch shared pipeline state
    // (_device/_sendTransport/_recvTransport). A reconnect-triggered rebuild
    // racing an accept-time join used to interleave — each loaded its own
    // Device into this._device and neither pipeline came up ("double joinRoom,
    // no ICE" on the server). An older join aborts at its next checkpoint.
    const gen = this._joinGen = (this._joinGen || 0) + 1;
    const superseded = () => (this._joinGen !== gen || this._room !== room);
    let joinRes = null;
    let device = null;
    // Drop a stale server-side membership ONLY when it is a DIFFERENT room.
    // Re-joining the SAME room (self-heal rebuild, join retry, resume fallback)
    // must NOT leaveRoom first: the server broadcasts `peerLeft` on leaveRoom and
    // the remote 1:1 client hung up — the recovery path itself killed the call.
    // The server silently replaces a same-session peer in the same room
    // (signaling.js stale-replace) and auto-leaves a different room on join.
    if (this._srvRoomId && String(this._srvRoomId) !== String(room.roomId)) {
      try { this._socket && this._socket.emit('leaveRoom'); } catch (_) {}
    }
    return this._freshToken().then(() => this._req('joinRoom', {
      roomId: room.roomId, name: this.name, sessionId: this.userId, token: this._token || undefined,
      appCallId: this._appCallId || undefined,
    })).catch((e) => {
      // Mark the token so the resilient retry re-mints before re-joining.
      if (isTokenError(e && e.message)) this._tokenStale = true;
      throw e;
    }).then((res) => {
      if (superseded()) throw new Error('join superseded');
      this._srvRoomId = room.roomId;
      joinRes = res || {};
      device = this._makeDevice();
      return device.load({ routerRtpCapabilities: joinRes.rtpCapabilities });
    }).then(() => {
      if (superseded()) throw new Error('join superseded');
      this._device = device;
      // These three server round trips are independent of each other — batch
      // them instead of paying three sequential RTTs on the connect path.
      return Promise.all([
        this._req('setRtpCapabilities', { rtpCapabilities: device.rtpCapabilities }),
        this._req('createWebRtcTransport', { direction: 'send' }),
        this._req('createWebRtcTransport', { direction: 'recv' }),
      ]);
    })
      .then(([, sp, rp]) => {
        // Torn down (hangup/remote end) while the join round trips were in
        // flight — building transports / re-capturing on the dead state would
        // leak a mic and mark a stale room joined.
        if (superseded()) throw new Error('call torn down during join');
        const ice = (joinRes.iceServers && joinRes.iceServers.length) ? joinRes.iceServers : (this._fallbackIceServers || []);
        this._sendTransport = this._device.createSendTransport({ ...sp, iceServers: ice });
        this._wireTransport(this._sendTransport);
        this._recvTransport = this._device.createRecvTransport({ ...rp, iceServers: ice });
        this._wireTransport(this._recvTransport);
        room.joined = true;
        const queued = this._pendingProducers;
        this._pendingProducers = [];
        const list = (joinRes.existingProducers || []).concat(queued);
        this._log(`room joined — producing + consuming ${list.length} (existing+queued)`);
        // All consumes fire CONCURRENTLY (each is an independent consume +
        // resumeConsumer pair; mediasoup-client serializes what it must
        // internally) — the old serial chain made every extra producer add a
        // full round trip before the first audio could flow.
        const consumeAll = Promise.all(list.map((p) => (
          this._consume(p).catch((e) => this._log(`consume failed: ${e && e.message}`))
        )));
        // Produce (send-side ICE/DTLS) and consume (recv-side ICE/DTLS) in
        // PARALLEL — serializing them stacked the two handshakes back to back,
        // which was most of the "Connecting…" wait after an answer. Local
        // produce first awaits the (memoized) capture for its tracks.
        this._producingLocal = true;
        const produceAll = this._capture()
          .then(() => this._produceLocal())
          .then(
            (v) => { this._producingLocal = false; return v; },
            (e) => { this._producingLocal = false; throw e; },
          );
        return Promise.all([produceAll, consumeAll]);
      });
  }

  // react-native-webrtc is unified-plan; tell mediasoup-client explicitly so it
  // never mis-detects the environment (registerGlobals makes auto-detection
  // work too — this is belt and braces, with auto as the fallback).
  // NOTE: mediasoup-client 3.18's RN handler is named 'ReactNative106' (for
  // react-native-webrtc >= 106); 'ReactNativeUnifiedPlan' does not exist and
  // always threw into the fallback.  fd
  _makeDevice() {
    try {
      return new Device({ handlerName: 'ReactNative106' });
    } catch (e) {
      this._log(`ReactNative106 handler unavailable (${e && e.message}) — using auto-detection`);
      return new Device();
    }
  }

  _wireTransport(t) {
    t.on('connect', (args, cb, eb) => {
      this._req('connectTransport', { transportId: t.id, dtlsParameters: args.dtlsParameters }).then(cb).catch(eb);
    });
    if (t.direction === 'send') {
      t.on('produce', (args, cb, eb) => {
        this._req('produce', { transportId: t.id, kind: args.kind, rtpParameters: args.rtpParameters, appData: args.appData })
          .then((r) => { cb({ id: r.id }); }).catch(eb);
      });
    }
    t.on('connectionstatechange', (state) => {
      this._log(`transport ${t.direction} → ${state}`);
      if (!this._softDown) this._softDown = {};
      if (state === 'failed') {
        // Hard failure — react immediately.
        if (this._softDown[t.id]) { clearTimeout(this._softDown[t.id]); delete this._softDown[t.id]; }
        this._emitDown(`ice:${state}`);
        if (this._socket && this._socket.connected) this._restartIceOn(t);
      } else if (state === 'disconnected') {
        // SOFT state: ICE 'disconnected' frequently self-recovers in 1-2s on a
        // radio blip. Reacting instantly flashed "Reconnecting…" and fired a
        // needless ICE restart on every blip. Only treat it as down if it
        // PERSISTS past a short debounce; 'failed' above stays immediate.
        if (this._softDown[t.id]) return;
        this._softDown[t.id] = setTimeout(() => {
          delete this._softDown[t.id];
          if (!this._room) return; // torn down while we waited
          const st = t.connectionState;
          if (st === 'disconnected' || st === 'failed') {
            this._emitDown('ice:disconnected');
            if (this._socket && this._socket.connected) this._restartIceOn(t);
          }
        }, 2500);
      } else if (state === 'connected' || state === 'completed') {
        if (this._softDown[t.id]) { clearTimeout(this._softDown[t.id]); delete this._softDown[t.id]; }
        this._emitUp('ice:connected');
        if (t.direction === 'recv') this._flushPendingStreams();
        this._startStats();
      }
    });
  }

  // ── Call-quality telemetry (diagnostics only — never drives UI state) ──
  // Every 10s while transports exist: getStats() on both transports → one
  // compact summary ('stats' event). The provider keeps the latest and writes
  // it into the CallLog's qualityMetrics at hang-up; the path line (host/srflx/
  // relay + udp/tcp) is logged whenever it changes so a bad call is
  // diagnosable from logs alone.
  _startStats() {
    if (this._statsTimer) return;
    this._statsAgg = { rttSum: 0, rttN: 0, jitSum: 0, jitN: 0, path: null };
    this._statsTimer = setInterval(() => { this._sampleStats(); }, 10000);
    setTimeout(() => this._sampleStats(), 3000); // first sample soon after connect
  }

  _stopStats() {
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
  }

  _sampleStats() {
    const agg = this._statsAgg;
    const ts = [this._sendTransport, this._recvTransport].filter((t) => t && !t.closed);
    if (!agg || !ts.length) return;
    Promise.all(ts.map((t) => t.getStats().then((r) => ({ t, r })).catch(() => null))).then((list) => {
      let lost = 0; let recv = 0; let framesDecoded = 0; let rtt = null; let jit = null;
      let candidateType = null; let protocol = null; let iceState = null;
      list.filter(Boolean).forEach(({ t, r }) => {
        iceState = iceState || t.connectionState;
        r.forEach((st) => {
          if (st.type === 'candidate-pair' && st.state === 'succeeded' && (st.nominated || st.selected)) {
            if (typeof st.currentRoundTripTime === 'number') rtt = st.currentRoundTripTime * 1000;
            const local = r.get && r.get(st.localCandidateId);
            if (local) { candidateType = local.candidateType || candidateType; protocol = local.protocol || local.relayProtocol || protocol; }
          }
          if (st.type === 'inbound-rtp') {
            if (typeof st.jitter === 'number') jit = Math.max(jit || 0, st.jitter * 1000);
            if (typeof st.packetsLost === 'number') lost += Math.max(0, st.packetsLost);
            if (typeof st.packetsReceived === 'number') recv += st.packetsReceived;
            if (typeof st.framesDecoded === 'number') framesDecoded += st.framesDecoded;
          }
        });
      });
      if (rtt != null) { agg.rttSum += rtt; agg.rttN += 1; }
      if (jit != null) { agg.jitSum += jit; agg.jitN += 1; }
      const path = candidateType ? `${candidateType}/${protocol || '?'}` : null;
      if (path && path !== agg.path) { agg.path = path; this._log(`[stats] media path ${path}`); }
      const total = lost + recv;
      this._emit('stats', {
        iceConnectionState: iceState,
        turnUsed: candidateType === 'relay',
        candidateType,
        protocol,
        avgRttMs: agg.rttN ? Math.round(agg.rttSum / agg.rttN) : null,
        jitterMs: agg.jitN ? Math.round((agg.jitSum / agg.jitN) * 10) / 10 : null,
        packetLossPct: total > 0 ? Math.round((lost / total) * 1000) / 10 : null,
        lastRttMs: rtt != null ? Math.round(rtt) : null,
        framesDecoded,
        // Cumulative inbound RTP packets — growth between samples is the proof
        // that the peer's media is reaching us (the app clears its reconnect
        // watchdog on it).
        packetsReceived: recv,
      });
    }).catch(() => {});
  }

  // Producers created during a PRE-ANSWER warm-up start PAUSED — nothing is
  // audible/visible to anyone until callAccepted promotes the room and resumes
  // them. (A consumer of a paused producer receives silence, so even a client
  // that joined the room early hears nothing.)
  _pauseIfPreAnswer(pr) {
    if (this._room && this._room.preAnswer && pr && !pr.closed) {
      try { pr.pause(); } catch (_) {}
      // State-sync: retries re-read pr.paused, so a slow pause attempt can
      // NEVER land after the promote resume and mute the call forever.
      this._syncProducerState(pr).catch(() => {});
    }
  }

  // The user's mute / camera-off as last set through toggleMic / toggleCamera.
  // A media rebuild re-produces the same track on a NEW producer, and the
  // pre-answer promote resumes every producer — both left the server-side
  // producer un-paused while the user was muted, so the other side showed
  // "unmuted" / a black tile instead of camera-off. Kept as explicit flags,
  // NOT read off track.enabled: the mic producer uses mediasoup's default
  // disableTrackOnPause, so the pre-answer privacy pause itself disables the
  // track and would read as "user muted" — the caller then stayed silent.
  _userTrackOff(kind) {
    return kind === 'camera' ? this._userCamOff === true : this._userMicOff === true;
  }

  _pauseIfUserOff(pr, kind) {
    if (!pr || pr.closed || !this._userTrackOff(kind)) return;
    try { pr.pause(); } catch (_) {}
    this._syncProducerState(pr).catch(() => {});
  }

  // End the pre-answer privacy hold: bind the callId and un-pause the
  // producers. Reached from callAccepted, OR from the first peer track we
  // consume while still pre-answer — the callee only joins the room after
  // accepting, so their media IS the accept. Without that fallback a lost /
  // guard-dropped callAccepted left the caller's mic server-paused for the
  // whole call (callee hears nothing, caller hears fine, UI says connected).
  _promotePreAnswer(callId, why) {
    const room = this._room;
    if (!room || !room.preAnswer) return;
    if (why !== 'accepted') {
      // callAccepted never ran — settle the dial state it would have cleared,
      // or the redial loop keeps re-ringing an answered call.
      callId = callId || (this._out && this._out.callId) || this._acceptedId || null;
      this._out = null;
      this._outIds = {};
      this._acceptedId = null;
      this._clearRetry();
    }
    room.callId = callId != null ? String(callId) : room.callId;
    room.media = this._media;
    room.preAnswer = false;
    ['mic', 'camera'].forEach((k) => {
      const pr = this._producers[k];
      if (pr && !pr.closed) {
        // Keep a mute / camera-off the user set while it rang.
        if (this._userTrackOff(k)) { try { pr.pause(); } catch (_) {} } else { try { pr.resume(); } catch (_) {} }
        // STATE-SYNC (not raw retry): this is the single message that
        // un-mutes the caller for the whole call — and a stale queued
        // pause must never be able to land after it.
        this._syncProducerState(pr).catch(() => {});
      }
    });
    this._log(why === 'accepted'
      ? 'accepted — pre-joined room promoted (media already warm)'
      : `pre-joined room promoted by ${why} (callAccepted missed)`);
    // Safety tick: re-assert the producers' local state once the call has
    // settled, so a resumeProducer lost on a flapping socket can't leave the
    // server-side producer paused (idempotent when everything already agrees).
    setTimeout(() => {
      if (this._room !== room || room.preAnswer) return;
      ['mic', 'camera'].forEach((k) => {
        const pr = this._producers[k];
        if (pr && !pr.closed) this._syncProducerState(pr, 3).catch(() => {});
      });
    }, PROMOTE_REASSERT_MS);
  }

  _produceLocal() {
    let chain = Promise.resolve();
    const audio = this._localStream ? this._localStream.getAudioTracks()[0] : null;
    if (audio && !this._producers.mic) {
      chain = chain.then(() => this._produceMic(audio)
        .then((pr) => { this._producers.mic = pr; this._pauseIfPreAnswer(pr); this._pauseIfUserOff(pr, 'mic'); }));
    }
    if (this._media === 'video') {
      const video = this._localStream ? this._localStream.getVideoTracks()[0] : null;
      if (video && !this._producers.camera) {
        chain = chain.then(() => {
          const codecs = (this._device.rtpCapabilities && this._device.rtpCapabilities.codecs) || [];
          const vp8 = codecs.find((c) => String(c.mimeType).toLowerCase() === 'video/vp8') || null;
          const opts = {
            track: video,
            encodings: (this._room && this._room.groupId) ? CAM_ENCODINGS_GROUP : CAM_ENCODINGS_1TO1,
            codecOptions: { videoGoogleStartBitrate: 1000 },
            // Pausing the producer (the pre-answer privacy hold while it rings)
            // must NOT disable the local track: mediasoup-client's default
            // (disableTrackOnPause) sets track.enabled=false, and
            // react-native-webrtc stops the CAMERA CAPTURER when a video track is
            // disabled — the caller's own preview froze on its last frame for the
            // whole ring ("CameraCapturer: Stop capture" ~0.7s after start, then
            // 0 frames). The pause still stops everything being SENT; and the
            // user's camera-off toggle disables the track itself (toggleCamera).
            disableTrackOnPause: false,
            // Keep the track alive when a media rebuild closes this producer
            // (see _produceMic).
            stopTracks: false,
            appData: { source: 'camera' },
          };
          if (vp8) opts.codec = vp8;
          return this._sendTransport.produce(opts).then((pr) => { this._producers.camera = pr; this._pauseIfPreAnswer(pr); this._pauseIfUserOff(pr, 'camera'); });
        });
      }
    }
    return chain;
  }

  _consume(p) {
    const producerId = p && p.producerId;
    const peerId = p && p.peerId != null ? String(p.peerId) : 'peer';
    const source = (p && p.source) || (p && p.appData && p.appData.source) || null;
    const isScreen = source === 'screen';
    const streamKey = isScreen ? `${peerId}#screen` : peerId;
    if (!producerId || this._consumed[producerId]) return Promise.resolve();
    if (!this._recvTransport || !this._device) return Promise.resolve();
    this._consumed[producerId] = true;
    let consumedPaused = false; // producer already paused when we consumed (camera was off)
    return this._req('consume', {
      transportId: this._recvTransport.id, producerId, rtpCapabilities: this._device.rtpCapabilities,
    }).then((params) => {
      consumedPaused = !!params.producerPaused;
      return this._recvTransport.consume({
        id: params.id, producerId: params.producerId, kind: params.kind, rtpParameters: params.rtpParameters,
      });
    }).then((consumer) => {
      this._consumers[consumer.id] = consumer;
      consumer.appData = consumer.appData || {};
      consumer.appData.peerId = peerId;
      consumer.appData.streamKey = streamKey;
      const webrtc = getWebrtc();
      let stream = this._peerStreams[streamKey];
      if (!stream) {
        stream = new webrtc.MediaStream();
        this._peerStreams[streamKey] = stream;
      }
      // Replace any older track of the same kind (camera re-produce etc.).
      stream.getTracks().forEach((t) => {
        if (t.kind === consumer.track.kind && t !== consumer.track) { try { stream.removeTrack(t); } catch (_) {} }
      });
      stream.addTrack(consumer.track);
      // RETRY-SAFE: a lost resumeConsumer left this stream server-paused —
      // the call looked connected but this direction stayed silent forever.
      return this._reqRetry('resumeConsumer', { consumerId: consumer.id }).then(() => {
        this._groupJoined[peerId] = true;
        this._log(`consuming ${consumer.track.kind}${isScreen ? ' (screen)' : ''} from ${peerId}`);
        // Peer media while still pre-answer = the callee accepted and joined.
        if (this._room && this._room.preAnswer) this._promotePreAnswer(null, `media from ${peerId}`);
        // Joined while the peer's camera was ALREADY paused (camera off before
        // we consumed) — no producerPaused event will come, so seed the state
        // from the consume response.
        if (consumer.kind === 'video' && !isScreen && consumedPaused) {
          this._emit('peervideo', { peerId, on: false });
        }
        this._emitStreamWhenLive({ peerId, stream, source });
      });
    }).catch((e) => {
      delete this._consumed[producerId];
      throw e;
    });
  }

  // Emit 'stream' only once the recv transport is actually CONNECTED (ICE+DTLS
  // done = media genuinely flowing). CallProvider starts the call timer on this
  // event; emitting at consumer-creation produced "connected + duration running"
  // with dead media while ICE was still negotiating or had failed.
  _emitStreamWhenLive(payload) {
    const t = this._recvTransport;
    const st = t && t.connectionState;
    if (st === 'connected' || st === 'completed') { this._emit('stream', payload); return; }
    this._pendingStreamEmits.push(payload);
  }

  _flushPendingStreams() {
    const list = this._pendingStreamEmits;
    this._pendingStreamEmits = [];
    list.forEach((p) => this._emit('stream', p));
  }

  _dropPeer(peerId) {
    Object.keys(this._consumers).forEach((cid) => {
      const c = this._consumers[cid];
      if (c && c.appData && c.appData.peerId === peerId) {
        delete this._consumed[c.producerId];
        try { c.close(); } catch (_) {}
        delete this._consumers[cid];
      }
    });
    delete this._peerStreams[peerId];
    delete this._peerStreams[`${peerId}#screen`];
  }

  // ---- reconnection / network resilience ----
  _emitDown(why) {
    if (this._mediaDown) return;
    this._mediaDown = true;
    this._log(`media DOWN (${why})`);
    // Keep RETRYING the recovery, not just the single restartIce fired by the
    // state-change handler: a mid-call NAT rebind / network flap often needs a
    // second or third ICE restart once the path settles — one failed attempt
    // used to leave the call stuck on "Reconnecting…" until the watchdog cut
    // it ("kuch der baad Connecting… dikhta hai").
    this._armRecovery();
    this._emit('disconnected', { reason: why });
  }

  _emitUp(why) {
    if (!this._mediaDown) return;
    this._mediaDown = false;
    this._clearRecovery();
    this._log(`media UP (${why})`);
    // The break may have eaten in-flight pause/resume commands (mute state,
    // promote un-mute, consumer resume) — re-assert from local truth so a
    // recovered call never comes back half-silent.
    if (why !== 'rejoin') this._reassertMediaState();
    this._emit('connected', { reason: why });
  }

  _armRecovery() {
    this._clearRecovery();
    this._recoverUntil = Date.now() + 30000; // provider watchdog owns the final verdict
    const downSince = Date.now();
    let escalated = false;
    this._recoverTimer = setInterval(() => {
      if (!this._mediaDown || !this._room || Date.now() > this._recoverUntil) {
        this._clearRecovery();
        return;
      }
      if (this._socket && this._socket.connected) {
        // ESCALATION: ~12s of failed ICE restarts on a LIVE socket means the
        // transports themselves are wedged (NAT gave our ports away, DTLS
        // stuck) — restartIce alone will never heal that. Rebuild the media
        // pipeline in place: fresh transports on the same room reconnect in
        // ~1s instead of the call dying at the watchdog.
        if (!escalated && Date.now() - downSince > 12000) {
          escalated = true;
          this._log('recovery escalation — full media rebuild');
          this._rebuildMedia().catch((e) => this._log(`rebuild failed: ${e && e.message}`));
          return;
        }
        this._log('media recovery tick — restarting ICE');
        this.restartIce();
      }
      // Socket down → socket.io's reconnect + the 'connect' handler's _resume()
      // own the recovery; this loop resumes ICE restarts once it's back.
    }, 3000);
  }

  _clearRecovery() {
    if (this._recoverTimer) { clearInterval(this._recoverTimer); this._recoverTimer = null; }
  }

  _resume() {
    const room = this._room;
    if (!room) return;
    this._freshToken().then(() => this._req('joinRoom', {
      roomId: room.roomId, name: this.name, sessionId: this.userId, resume: true, token: this._token || undefined,
      appCallId: this._appCallId || undefined,
    })).then((res) => {
      this._resumeTokenRetried = false;
      if (res && res.resumed) {
        this.restartIce();
        // Heal any pause/resume command the dying socket ate mid-flap.
        this._reassertMediaState();
        (res.existingProducers || []).forEach((p) => { this._consume(p).catch(() => {}); });
        this._emitUp('resume');
        this._log('call resumed after reconnect');
        return null;
      }
      // Grace expired server-side — rebuild the media pipeline from scratch.
      this._log('resume not available — rebuilding media pipeline');
      return this._rebuildMedia();
    }).catch((e) => {
      this._log(`resume failed: ${e && e.message}`);
      // An expired token is fixable right now: re-mint and resume once more
      // instead of waiting for a reconnect that may never come.
      if (isTokenError(e && e.message) && !this._resumeTokenRetried && this._room === room) {
        this._resumeTokenRetried = true;
        this._tokenStale = true;
        this._resume();
        return;
      }
      // Next socket reconnect retries; RN's reconnect watchdog bounds the wait.
    });
  }

  // Tear the transports/producers/consumers down and re-join the SAME room
  // fresh. Used when a resume isn't possible (server grace expired) AND as the
  // mid-call self-heal escalation: ICE restarts that keep failing mean the
  // transports themselves are wedged — a fresh join re-negotiates everything
  // in ~1s (WhatsApp-style recover-in-place, not drop-the-call).
  _rebuildMedia() {
    const room = this._room;
    if (!room) return Promise.resolve();
    Object.keys(this._producers).forEach((k) => { try { this._producers[k].close(); } catch (_) {} });
    this._producers = {};
    Object.keys(this._consumers).forEach((k) => { try { this._consumers[k].close(); } catch (_) {} });
    this._consumers = {};
    this._consumed = {};
    this._peerStreams = {};
    this._pendingStreamEmits = [];
    try { this._sendTransport && this._sendTransport.close(); } catch (_) {}
    try { this._recvTransport && this._recvTransport.close(); } catch (_) {}
    this._sendTransport = null;
    this._recvTransport = null;
    this._device = null;
    room.joined = false;
    return this._joinRoom().then(() => {
      if (this._room !== room) return; // torn down while rebuilding
      this._emitUp('rejoin');
      this._log('call rejoined after rebuild');
    });
  }

  restartIce() {
    [this._sendTransport, this._recvTransport].forEach((t) => { if (t) this._restartIceOn(t); });
  }

  _restartIceOn(t) {
    this._req('restartIce', { transportId: t.id })
      .then(async (r) => {
        // A2 (server call audit): the ack may carry FRESH TURN credentials —
        // the join-time ones expire, so a restart late in a long call could
        // not relay. Apply them before the restart; old servers omit the field.
        if (r && Array.isArray(r.iceServers) && r.iceServers.length && typeof t.updateIceServers === 'function') {
          try { await t.updateIceServers({ iceServers: r.iceServers }); } catch (e) { this._log(`ICE servers update failed ${t.direction}: ${e && e.message}`); }
        }
        return t.restartIce({ iceParameters: r.iceParameters });
      })
      .then(() => this._log(`ICE restarted ${t.direction}`))
      .catch((e) => this._log(`ICE restart failed ${t.direction}: ${e && e.message}`));
  }

  // ---- in-call controls ----

  // Recovery pass after a CallKit audio-session (re)activation or an OS audio
  // interruption. The session handshake itself (RTCAudioSession sync) happens
  // in the engine BEFORE this; here we repair what a dead-session window can
  // break at the track level: an OS-force-ended mic track is re-captured and
  // replaceTrack'd into the live producer, preserving the mute state. Resolves
  // true only when a re-capture actually happened (idempotent otherwise).
  restartAudio() {
    const stream = this._localStream;
    const old = stream ? stream.getAudioTracks()[0] : null;
    if (!stream || (old && old.readyState !== 'ended')) return Promise.resolve(false);
    const webrtc = getWebrtc();
    if (!webrtc) return Promise.resolve(false);
    const wasEnabled = old ? old.enabled !== false : true;
    return webrtc.mediaDevices.getUserMedia({ audio: AUDIO_CONS, video: false }).then((s) => {
      const fresh = s.getAudioTracks()[0];
      if (!fresh) return false;
      fresh.enabled = wasEnabled;
      if (old) { try { stream.removeTrack(old); old.stop(); } catch (_) {} }
      try { stream.addTrack(fresh); } catch (_) {}
      const p = this._producers.mic;
      if (p && !p.closed) {
        return p.replaceTrack({ track: fresh }).then(() => {
          this._log('mic track re-captured after session interruption');
          return true;
        });
      }
      this._log('mic track re-captured (no producer yet)');
      return true;
    }).catch((e) => {
      this._log(`restartAudio re-capture failed: ${e && e.message}`);
      return false;
    });
  }

  toggleMic(on) {
    this._userMicOff = !on;
    const p = this._producers.mic;
    // Track-level enable ALWAYS (mute works even before the producer exists).
    if (this._localStream) {
      try { this._localStream.getAudioTracks().forEach((t) => { t.enabled = !!on; }); } catch (_) {}
    }
    if (!p) return;
    // Local state first, then CONVERGENT sync (a lost/late request can never
    // leave the server in the opposite mute state).
    if (on) { try { p.resume(); } catch (_) {} } else { try { p.pause(); } catch (_) {} }
    this._syncProducerState(p).catch(() => {});
  }

  toggleCamera(on) {
    this._userCamOff = !on;
    const p = this._producers.camera;
    if (!p || p.closed) {
      // Camera ON with no producer covers TWO cases with the same mechanics:
      //  • WhatsApp-style upgrade of an AUDIO call to video, and
      //  • RECOVERY of a VIDEO call whose camera never captured — an iOS
      //    CallKit answer from the background can't open the camera (only the
      //    mic is legal there), so _capture() downgraded to audio-only and each
      //    side saw only ONE video tile. The app re-sends toggleCamera(on) on
      //    foreground; this path captures + produces the camera then.
      // While the join pipeline's own capture→produce is still in flight, let
      // it land first (it produces the camera for a video call itself — racing
      // it here made a duplicate camera producer).
      if (on && this._room && this._room.joined && this._sendTransport
          && !this._capturing && !this._producingLocal) {
        this._upgradeToVideo().catch((e) => {
          this._log(`video upgrade failed: ${e && e.message}`);
          this._emit('mediaupgradefailed', { message: (e && e.message) || 'Could not start the camera' });
        });
      }
      return;
    }
    const track = this._localStream ? this._localStream.getVideoTracks()[0] : null;
    // Producer exists but its track is gone/OS-ended (backgrounded video call:
    // iOS force-ends the camera track) → re-capture and swap it into the live
    // producer instead of resuming a dead track (which stays black both ways).
    if (on && (!track || track.readyState === 'ended')) {
      this._recaptureCamera(p);
      return;
    }
    if (this._localStream) {
      try { this._localStream.getVideoTracks().forEach((t) => { t.enabled = !!on; }); } catch (_) {}
    }
    // Local state first, then CONVERGENT sync (see toggleMic).
    if (on) { try { p.resume(); } catch (_) {} } else { try { p.pause(); } catch (_) {} }
    this._syncProducerState(p).catch(() => {});
  }

  // Fresh camera capture + replaceTrack on the live producer (mute state and
  // producing continue seamlessly on the other side). Foreground-only by nature:
  // a background attempt fails capture and resolves false (retried on the next
  // foreground pass).
  _recaptureCamera(producer) {
    const webrtc = getWebrtc();
    if (!webrtc) return Promise.resolve(false);
    const { mediaDevices } = webrtc;
    return mediaDevices.getUserMedia({ video: { facingMode: this._facing } })
      .catch(() => mediaDevices.getUserMedia({ video: true }))
      .then((s) => {
        const fresh = s.getVideoTracks()[0];
        if (!fresh) {
          try { s.getTracks().forEach((t) => t.stop()); } catch (_) {}
          throw new Error('no camera track');
        }
        const old = this._localStream ? this._localStream.getVideoTracks()[0] : null;
        if (old) { try { this._localStream.removeTrack(old); old.stop(); } catch (_) {} }
        if (this._localStream) { try { this._localStream.addTrack(fresh); } catch (_) {} }
        return producer.replaceTrack({ track: fresh }).then(() => {
          try { producer.resume(); } catch (_) {}
          this._syncProducerState(producer).catch(() => {});
          this._log('camera track re-captured (foreground recovery)');
          // Same event the audio→video upgrade fires: the engine refreshes the
          // local tile registry and the app re-asserts the video UI.
          this._emit('mediaupgraded', { media: 'video' });
          return true;
        });
      })
      .catch((e) => { this._log(`camera re-capture failed: ${e && e.message}`); return false; });
  }

  _upgradeToVideo() {
    if (this._producers.camera) return Promise.resolve();
    const webrtc = getWebrtc();
    if (!webrtc) return Promise.reject(new Error('react-native-webrtc unavailable'));
    const { mediaDevices } = webrtc;
    return mediaDevices.getUserMedia({ video: { facingMode: this._facing, ...CAM_CAPTURE } })
      .catch((e) => {
        this._log(`upgrade facingMode capture failed (${e && e.name}) — retrying without constraint`);
        return mediaDevices.getUserMedia({ video: true });
      })
      .then((stream) => {
        const track = stream.getVideoTracks()[0];
        if (!track) {
          try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
          throw new Error('No camera track');
        }
        if (this._localStream) {
          try { this._localStream.addTrack(track); } catch (_) {}
        } else {
          this._localStream = stream;
        }
        this._media = 'video';
        if (this._room) this._room.media = 'video';
        return this._produceLocal().then(() => {
          this._log('call upgraded to video (camera producing)');
          this._emit('mediaupgraded', { media: 'video' });
        });
      });
  }

  // ---- screen share ----
  // Android: react-native-webrtc implements getDisplayMedia natively via
  // MediaProjection + its own bundled foreground service (WhatsApp-style
  // whole-screen capture). Needs FOREGROUND_SERVICE_MEDIA_PROJECTION in
  // app.json (re-added 2026-10 with the in-call Share button — Android 14+
  // refuses to start the service without it; Play Console wants the
  // foreground-service declaration + demo video for it). iOS: getDisplayMedia
  // opens a socket that the ReplayKit broadcast extension (TalksTryScreenShare,
  // same App Group) streams frames into; the system sheet that starts the
  // broadcast is opened here via expo-screen-broadcast, and the user must tap
  // Start Broadcast (iOS rule). Receiving a peer's shared screen works
  // everywhere regardless.
  startScreenShare() {
    if (this._producers.screen && !this._producers.screen.closed) return Promise.resolve(true);
    if (!this._room || !this._room.joined || !this._sendTransport) {
      return Promise.reject(new Error('not in a connected call'));
    }
    const webrtc = getWebrtc();
    const md = webrtc && webrtc.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== 'function') {
      const e = new Error("Screen sharing isn't supported on this device");
      e.unsupported = true;
      return Promise.reject(e);
    }
    return md.getDisplayMedia({ video: true }).then((stream) => {
      const track = stream.getVideoTracks()[0];
      if (!track) {
        try { stream.getTracks().forEach((t) => t.stop()); } catch (_) {}
        throw new Error('no screen track');
      }
      this._screenStream = stream;
      // Pin VP8 (same as the camera and as the web's own screen share) and
      // bound the stream. Unpinned, the device's preferred codec won — H.264 on
      // many Androids — and the capture is the FULL display (e.g. 1080x2412),
      // which exceeds what a hardware H.264 encoder accepts: the encoder never
      // started, nothing was sent, and the web showed a black screen tile. One
      // software-VP8 layer at ~0.66x, 15fps, 1.2 Mbps is sharp enough to read
      // and cheap enough to hold.
      const codecs = (this._device && this._device.rtpCapabilities && this._device.rtpCapabilities.codecs) || [];
      const vp8 = codecs.find((c) => String(c.mimeType).toLowerCase() === 'video/vp8') || null;
      const opts = {
        track,
        // Closing a producer must not stop the capture track (the default) —
        // the diagnostic retry re-produces the SAME track.
        stopTracks: false,
        encodings: [{ maxBitrate: 1200000, maxFramerate: 15, scaleResolutionDownBy: 1.5 }],
        codecOptions: { videoGoogleStartBitrate: 800 },
        appData: { source: 'screen' },
      };
      if (vp8) opts.codec = vp8;
      return this._sendTransport.produce(opts).catch((e) => {
        // Tuning must never block sharing — retry plain once.
        this._log(`screen produce with tuning failed (${e && e.message}) — retrying plain`);
        return this._sendTransport.produce({ track, stopTracks: false, appData: { source: 'screen' } });
      }).then((pr) => {
        this._producers.screen = pr;
        // The OS "stop sharing" affordance (status-bar chip / notification)
        // ends the track underneath us — mirror it as a clean stop so the UI
        // flag and the remote tile both clear.
        pr.on('trackended', () => {
          this.stopScreenShare().catch(() => {});
          this._emit('screenshare', { on: false });
        });
        this._log('screen share started (native capture)');
        this._watchScreenTrackEnd(pr, track);
        if (Platform.OS === 'ios') {
          // The track exists but carries nothing until the user starts the
          // broadcast in the system sheet.
          return showIosBroadcastPicker().then(() => {
            this._awaitIosBroadcast(pr, track);
            return true;
          }, (e) => {
            this._log(`[screen] iOS broadcast picker failed: ${e && e.message}`);
            return this.stopScreenShare().then(() => { throw e; });
          });
        }
        this._watchScreenSend(pr, track, 0);
        return true;
      });
    }).catch((e) => {
      if (this._screenStream) {
        try { this._screenStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
        this._screenStream = null;
      }
      // A user cancelling the OS capture prompt is a normal outcome, not a
      // device limitation — only flag `unsupported` when the API is missing.
      throw e;
    });
  }

  // Sender-side proof that the shared screen is actually leaving the phone.
  // The remote tile can only say "waiting for the first frame" — whether the
  // capture, the encoder or the network is at fault was invisible, so every
  // report was "black / waiting" with nothing to go on. Samples the producer's
  // outbound-rtp 3s after it starts (and again after a retry) and logs the
  // numbers; if NOTHING was encoded, re-produces once with the plain default
  // settings (in case the tuned codec/layer was what the device rejected).
  _screenOutboundStats(pr) {
    return pr.getStats().then((report) => {
      const out = { frames: 0, bytes: 0, w: 0, h: 0, codec: null, encoder: null, limit: null, found: false };
      const codecs = {};
      report.forEach((st) => { if (st.type === 'codec') codecs[st.id] = st.mimeType; });
      report.forEach((st) => {
        if (st.type !== 'outbound-rtp') return;
        if ((st.kind || st.mediaType) !== 'video') return;
        out.found = true;
        out.frames += Number(st.framesEncoded || 0);
        out.bytes += Number(st.bytesSent || 0);
        out.w = Math.max(out.w, Number(st.frameWidth || 0));
        out.h = Math.max(out.h, Number(st.frameHeight || 0));
        out.codec = codecs[st.codecId] || out.codec;
        out.encoder = st.encoderImplementation || out.encoder;
        out.limit = st.qualityLimitationReason || out.limit;
      });
      return out;
    });
  }

  _watchScreenSend(pr, track, attempt, delay = 3000) {
    setTimeout(() => {
      if (!pr || pr.closed || this._producers.screen !== pr) return;
      this._screenOutboundStats(pr).then((o) => {
        this._log(`[screen] outbound#${attempt}: frames=${o.frames} bytes=${o.bytes} ${o.w}x${o.h} codec=${o.codec} encoder=${o.encoder} limit=${o.limit} trackState=${track && track.readyState} muted=${track && track.muted}`);
        if (o.frames > 0) return;
        // Android only delivers capture frames when the screen changes, so a
        // quiet screen can look "dead" early — look again before acting.
        if (attempt === 0) { this._watchScreenSend(pr, track, 1, 6000); return; }
        if (attempt >= 3) return;
        // Nothing encoded: retry once with the plain defaults.
        this._log('[screen] no frames encoded — re-producing with default settings');
        const old = pr;
        delete this._producers.screen;
        this._req('closeProducer', { producerId: old.id }).catch(() => {});
        try { old.close(); } catch (_) {}
        this._sendTransport.produce({ track, stopTracks: false, appData: { source: 'screen' } }).then((np) => {
          this._producers.screen = np;
          np.on('trackended', () => {
            this.stopScreenShare().catch(() => {});
            this._emit('screenshare', { on: false });
          });
          this._watchScreenSend(np, track, 3, 6000);
        }).catch((e) => {
          this._log(`[screen] re-produce failed: ${e && e.message}`);
          this.stopScreenShare().catch(() => {});
          this._emit('screenshare', { on: false });
        });
      }).catch((e) => { this._log(`[screen] stats failed: ${e && e.message}`); });
    }, delay);
  }

  // Backstop for a share stopped by the OS rather than our button — Android's
  // "Stop sharing" (cast chip / notification), iOS's red status-bar pill — when
  // the producer's 'trackended' never fires. The capture track flips to
  // 'ended'; close the producer so every peer drops the `#screen` tile and gets
  // the normal video call back, instead of a frozen last frame.
  _watchScreenTrackEnd(pr, track) {
    const tick = () => {
      if (!pr || pr.closed || this._producers.screen !== pr) return;
      if (track && track.readyState === 'ended') {
        this._log('[screen] capture track ended by the OS — stopping the share');
        this.stopScreenShare().catch(() => {});
        this._emit('screenshare', { on: false });
        return;
      }
      setTimeout(tick, 2000);
    };
    setTimeout(tick, 2000);
  }

  // iOS: wait for the first broadcast frames. If the user dismisses the
  // system sheet (or never taps Start Broadcast) nothing ever arrives — stop
  // the share so the chip and the remote "waiting for screen" tile clear.
  _awaitIosBroadcast(pr, track, waitedMs = 0) {
    const STEP_MS = 2000;
    const GIVE_UP_MS = 30000;
    setTimeout(() => {
      if (!pr || pr.closed || this._producers.screen !== pr) return;
      this._screenOutboundStats(pr).then((o) => {
        if (o.frames > 0) {
          this._log(`[screen] iOS broadcast live: frames=${o.frames} ${o.w}x${o.h} codec=${o.codec}`);
          return;
        }
        const waited = waitedMs + STEP_MS;
        if (waited >= GIVE_UP_MS) {
          this._log('[screen] iOS broadcast never started — stopping the share');
          this.stopScreenShare().catch(() => {});
          this._emit('screenshare', { on: false });
          return;
        }
        this._awaitIosBroadcast(pr, track, waited);
      }).catch((e) => { this._log(`[screen] stats failed: ${e && e.message}`); });
    }, STEP_MS);
  }

  stopScreenShare() {
    const pr = this._producers.screen;
    delete this._producers.screen;
    if (pr && !pr.closed) {
      // closeProducer tells the SFU to broadcast producerClosed so every peer
      // drops the `<peerId>#screen` tile immediately.
      this._req('closeProducer', { producerId: pr.id }).catch(() => {});
      try { pr.close(); } catch (_) {}
    }
    if (this._screenStream) {
      try { this._screenStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
      this._screenStream = null;
    }
    return Promise.resolve(!!pr);
  }

  switchCamera() {
    const track = this._localStream ? this._localStream.getVideoTracks()[0] : null;
    const next = this._facing === 'user' ? 'environment' : 'user';
    // react-native-webrtc flips the capture in place — no re-getUserMedia, no
    // replaceTrack, no renegotiation (the reference's whole switch dance).
    if (track && typeof track._switchCamera === 'function') {
      try { track._switchCamera(); } catch (e) { return Promise.reject(e); }
      this._facing = next;
      this._emit('camerachanged', { facingMode: next });
      return Promise.resolve(next);
    }
    return Promise.reject(new Error('no camera track'));
  }

  queryPresence(ids) {
    const list = (ids || []).map(String);
    const build = (users) => {
      const online = {};
      (users || []).forEach((u) => { if (u && u.id != null) online[String(u.id)] = true; });
      const map = {};
      list.forEach((id) => { map[id] = !!online[id]; });
      return map;
    };
    return this._req('getUsers', {}).then((r) => {
      if (r && r.users) this._users = r.users;
      return build(this._users);
    }).catch(() => build(this._users));
  }
}
