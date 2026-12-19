/**
 * Message protocol between React Native (CallProvider) and the WebView call
 * engine that hosts the browser CallingSDK.
 *
 *  RN  → Engine : webRef.injectJavaScript(`window.__cmd(${JSON.stringify(JSON.stringify(msg))});true;`)
 *  Engine → RN  : window.ReactNativeWebView.postMessage(JSON.stringify({ type, payload }))
 *
 * Keeping the names in one place so the HTML glue and the RN side never drift.
 */

// RN → Engine commands
export const CMD = {
  CONNECT: 'connect',
  START_CALL: 'startCall',
  ACCEPT: 'accept',
  REJECT: 'reject',
  HANGUP: 'hangup',
  TOGGLE_MIC: 'toggleMic',
  TOGGLE_CAMERA: 'toggleCamera',
  SWITCH_CAMERA: 'switchCamera',
  // Screen share (getDisplayMedia → SFU producer {source:'screen'}). Supported
  // where the WebView/browser exposes getDisplayMedia; the engine reports an
  // `unsupported` screenShareError otherwise.
  TOGGLE_SCREEN: 'toggleScreen',
  // Mid-call group invite: ring more members into the LIVE group call (they get
  // a normal incoming-call request and join on accept).
  INVITE_TO_GROUP: 'inviteToGroup',
  // Stop re-inviting ONE member (they declined over the app socket / their ring
  // window closed) — the engine's re-invite loop must not re-ring them.
  STOP_INVITE: 'stopInvite',
  // Forget any local "I declined this group call" memory. The engine swallows a
  // media-server group ring for a short window after a decline, so the host's
  // re-invite loop can't ghost-re-ring. A CONFERENCE reuses ONE group id for its
  // whole life, so that window also swallowed a GENUINE re-invite of a member who
  // had declined moments earlier — silently, without the app ever seeing a ring.
  // The backend `call:incoming` is authoritative: when it rings us for a group /
  // conference call, any stale local decline must be dropped first.
  CLEAR_GROUP_DECLINE: 'clearGroupDecline',
  QUERY_PRESENCE: 'queryPresence',
  RESUME_AUDIO: 'resumeAudio',
  // iOS CallKit answered → the OS re-activated the process audio session UNDER
  // WebKit, silently killing the WebView's WebRTC audio units in BOTH directions
  // while every track still reads 'live'. Force-rebuild the pipeline: fresh mic
  // getUserMedia + replaceTrack on the producer, and re-attach every remote
  // stream so playback restarts under the new session.
  RESTART_AUDIO: 'restartAudio',
  SET_SPEAKER: 'setSpeaker',
  // Hand the engine the backend signaling callId. It rides along on joinRoom
  // so the media server can file its server-side recording against the right
  // call. Purely a correlation key — no UI, no user-visible effect.
  APP_CALL_ID: 'appCallId',
  // Fresh media-server join JWT ({ token, iceServers? }) — e.g. from the
  // backend's call:prewarm. Applied in place; never rebuilds the engine socket.
  SET_TOKEN: 'setToken',
  START_RECORDING: 'startRecording',
  STOP_RECORDING: 'stopRecording',
  // 1:1 peer identity for in-stage placeholders ({ peerId, name, avatar }) —
  // the WebView engine draws the peer's circular avatar over their tile while
  // their camera is off (peervideo). The native engine renders tiles in RN
  // (props on NativeVideoStage) and ignores this.
  PEER_META: 'peerMeta',
  // Ask the SDK to restart ICE (renegotiate transport) after a network change —
  // e.g. wifi↔cellular — so a live call recovers its media path instead of hanging.
  RESTART_ICE: 'restartIce',
  // Liveness probe: is the SDK instance alive and its socket connected? Used by
  // ensureConnected to catch a reloaded WebView page / dropped engine socket
  // BEFORE dialing (a stale "ready" otherwise fails the call with 'not connected').
  PING: 'ping',
  // 1:1 accept is parked (no media callId) → drop any pending ring this engine
  // holds for that peer. Such an entry makes the ring-reassert dedupe swallow
  // every fresh ring from the caller as a "duplicate", so the accept can never
  // reconcile ({ peerId }). Native engine only; the WebView engine ignores it.
  RELEASE_PEER_RING: 'releasePeerRing',
  // Caller side, 1:1: the callee ANSWERED on the app plane but the media dial
  // was dropped (a media-plane callDeclined, e.g. the server clearing the
  // killed callee's stale registration the moment their fresh one connects).
  // Re-arm the media dial loop so the callee's new registration gets rung.
  // No-op while a dial is alive or the room is live. Native engine only.
  RESUME_DIAL: 'resumeDial',
};

// Engine → RN events (SDK passthroughs + engine/control results)
export const EVT = {
  // engine lifecycle
  ENGINE_READY: 'engineReady',
  CONNECT_ERROR: 'connectError',
  LOG: 'log',
  // SDK passthroughs
  LOCALSTREAM: 'localstream',
  STREAM: 'stream',
  INCOMING: 'incoming',
  PEERLEFT: 'peerleft',
  ENDED: 'ended',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  PRESENCE: 'presence',
  CAMERACHANGED: 'camerachanged',
  PEERFACING: 'peerfacing',
  // Peer paused/resumed their camera producer mid-call (camera off/on without
  // closing it) — { peerId, on }. The UI swaps the frozen tile for the avatar.
  PEER_VIDEO: 'peervideo',
  // SFU active-speaker relay — { peerId } of whoever is currently talking (null
  // when nobody is). Both engines already emit it; the group UI highlights the tile.
  ACTIVE_SPEAKER: 'activeSpeaker',
  ERROR: 'error',
  // mid-call media-layer connection state (network resilience)
  MEDIA_DOWN: 'mediaDown',
  MEDIA_UP: 'mediaUp',
  // ENGINE-level (not media-level) lobby membership. The engine socket can drop
  // while NO call is up — the device silently leaves the media server's lobby and
  // every dial to it comes back "callee offline" even though the app is wide open
  // and the chat socket is fine. Nothing used to report that edge, so the app's
  // `engineReady` stayed true forever and its foreground re-warm no-opped. Both
  // edges are now reported so the app layer can rebuild proactively instead of
  // discovering the dead socket at ring time.
  ENGINE_DOWN: 'engineDown',
  ENGINE_UP: 'engineUp',
  // command results
  START_CALL_RESULT: 'startCallResult',
  START_CALL_ERROR: 'startCallError',
  PRESENCE_RESULT: 'presenceResult',
  // Result of CMD.INVITE_TO_GROUP — { ok, ids, message }. A mid-call invite goes
  // out on TWO planes (media server + backend conference API) and only the
  // backend one has an ack path. When the media-server half failed it did so
  // SILENTLY (engine-local log): the invitee still got the backend ring, joined
  // the roster, and then sat on "Connecting…" because no media ring ever reached
  // them. Surface it so the inviter is told the add didn't take.
  GROUP_INVITE_RESULT: 'groupInviteResult',
  PONG: 'pong',
  SCREEN_SHARE_STARTED: 'screenShareStarted',
  SCREEN_SHARE_STOPPED: 'screenShareStopped',
  SCREEN_SHARE_ERROR: 'screenShareError',
  SPEAKER_RESULT: 'speakerResult',
  NEEDS_UNMUTE_GESTURE: 'needsUnmuteGesture',
  CMD_ERROR: 'cmdError',
  // on-device recording (admin "Listen Live")
  RECORDING_CHUNK: 'recordingChunk',
  RECORDING_STARTED: 'recordingStarted',
  RECORDING_STOPPED: 'recordingStopped',
  RECORDING_ERROR: 'recordingError',
};

// Serialize a command for injection into the WebView.
export const buildCmdInjection = (msg) => {
  const json = JSON.stringify(JSON.stringify(msg));
  return `window.__cmd(${json});true;`;
};

// Parse an event coming up from the WebView. Returns { type, payload } or null.
export const parseEngineEvent = (raw) => {
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj.type === 'string') return { type: obj.type, payload: obj.payload || {} };
    return null;
  } catch (_) {
    return null;
  }
};
