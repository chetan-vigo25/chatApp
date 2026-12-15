import { Platform } from 'react-native';
import { Audio, InterruptionModeIOS, InterruptionModeAndroid } from 'expo-av';
import { markCallEvent } from '../diagnostics/callDiagnostics';
import * as AudioRoute from '../native-engine/AudioRoute';

/**
 * Ringtone / ringback playback for the calling feature.
 *
 *  - Incoming call (callee, "user B"): loud, looping ringtone until the call is
 *    answered, rejected, or times out.
 *  - Outgoing call (caller): a classic telephone RINGBACK tone (dual 440+480Hz
 *    double-ring cadence, like a normal phone ringing) looped so the caller hears
 *    the other side being rung — same feel as a mobile/landline ringing tone.
 *
 * Audio routing is configured so the ringtone is audible even when the phone is
 * on silent (iOS) and is not ducked away on Android. We keep a single active
 * Sound instance and always stop/unload the previous one before starting a new
 * one, so a fast call → reject → call sequence can never stack tones.
 *
 * A monotonically increasing `gen` token guards the async createAsync(): if a
 * stop()/new start() happened while a sound was loading, the stale sound is
 * unloaded immediately instead of looping forever.
 */

// We ship these in assets/sounds. Looping a short clip gives a continuous ring.
const RINGTONE = require('../../../assets/sounds/notification_sound.wav');
// Caller ringback = a real telephone ringing tone (440+480Hz dual tone, 3s
// double-ring cadence) that loops seamlessly — sounds like a phone ringing.
const RINGBACK = require('../../../assets/sounds/call_ringback.wav');

let activeSound = null;
let gen = 0;

// COMPLETE audio mode, every key explicit. expo-av fills any missing key from
// the LAST mode set anywhere in the app — a voice-note recording leaves
// allowsRecordingIOS:true behind, which turned the ringback into an
// earpiece-only PlayAndRecord tone at 0.7 volume ("ring ki awaaz nahi aati").
// staysActiveInBackground:true keeps ringing when the screen locks / the app
// is backgrounded mid-ring (WhatsApp keeps ringing); UIBackgroundModes has
// "audio" on iOS. playThroughEarpieceAndroid:false = what expo-av already sent
// before (the key was always auto-filled as false), so Android call routing is
// unchanged.
const RING_MODE = {
  allowsRecordingIOS: false,
  playsInSilentModeIOS: true,
  interruptionModeIOS: InterruptionModeIOS.DoNotMix,
  staysActiveInBackground: true,
  shouldDuckAndroid: false,
  // DuckOthers = the value expo-av auto-filled before → same Android audio
  // focus request as today (InCallManager interplay unchanged).
  interruptionModeAndroid: InterruptionModeAndroid.DuckOthers,
  playThroughEarpieceAndroid: false,
};

const configureAudioMode = async () => {
  try {
    if (Platform.OS === 'ios') {
      // expo-av caches the category it last applied and skips setCategory
      // when the request is unchanged — but InCallManager (call teardown) and
      // WebRTC change the REAL AVAudioSession category behind its back, so a
      // cached "Playback" left the next ringback in the previous call's
      // PlayAndRecord/VoiceChat session (earpiece, call volume). Requesting
      // PlayAndRecord first busts that cache so the Playback request below is
      // always really applied.
      try { await Audio.setAudioModeAsync({ ...RING_MODE, allowsRecordingIOS: true }); } catch (_) { /* best-effort */ }
    }
    await Audio.setAudioModeAsync(RING_MODE);
  } catch (err) {
    try { markCallEvent('ring:audio-mode-failed', { msg: String(err?.message || err) }); } catch (_) { /* */ }
  }
};

const start = async (asset, volume) => {
  const myGen = ++gen; // invalidates any in-flight load and the current sound
  const prev = activeSound;
  activeSound = null;
  if (prev) {
    try { await prev.stopAsync(); } catch (_) {}
    try { await prev.unloadAsync(); } catch (_) {}
  }
  await configureAudioMode();
  try {
    const { sound } = await Audio.Sound.createAsync(asset, {
      shouldPlay: true,
      isLooping: true,
      volume,
    });
    // A stop() or newer start() superseded us while loading → discard.
    if (myGen !== gen) {
      try { await sound.stopAsync(); } catch (_) {}
      try { await sound.unloadAsync(); } catch (_) {}
      return;
    }
    activeSound = sound;
  } catch (err) {
    // Was silently swallowed — a silent ring left no trace anywhere.
    try { markCallEvent('ring:play-failed', { asset: asset === RINGBACK ? 'ringback' : 'ringtone', msg: String(err?.message || err) }); } catch (_) { /* */ }
  }
};

export const playRingtone = () => start(RINGTONE, 1.0);

// Android: once the call-stream ringback (InCallManager tone) takes over,
// drop the expo-av one so the two never ring together.
const stopExpoSound = async () => {
  gen += 1;
  const s = activeSound;
  activeSound = null;
  if (!s) return;
  try { await s.stopAsync(); } catch (_) {}
  try { await s.unloadAsync(); } catch (_) {}
};
AudioRoute.setRingbackHandoff(() => { stopExpoSound(); });

export const playRingback = () => {
  // Android: the ringback belongs on the VOICE-CALL stream (see AudioRoute —
  // the expo-av one follows the media volume and is silent when media is
  // muted). Inside the call session it starts right away; before it (the
  // short call:ring ack wait) expo-av covers, and is handed off the moment
  // the session starts.
  if (AudioRoute.usesCallStreamRingback()) {
    if (AudioRoute.startRingback()) return stopExpoSound();
  }
  return start(RINGBACK, 0.7);
};

export const stopRingtone = async () => {
  try { AudioRoute.stopRingback(); } catch (_) { /* */ }
  gen += 1; // cancel any in-flight load
  const s = activeSound;
  activeSound = null;
  if (!s) return;
  try { await s.stopAsync(); } catch (_) {}
  try { await s.unloadAsync(); } catch (_) {}
};
