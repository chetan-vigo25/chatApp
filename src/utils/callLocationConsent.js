// utils/callLocationConsent.js
//
// The ONE gate for sending the user's location with a call (caller ring +
// `call:location`, and the answerer's fix after accept).
//
// The location is used only if the user said yes on the account-level consent
// ("Save your location on calls?"):
//   GET  user/location/consent → { status: granted|declined|not_asked, version, decidedAt }
//   POST user/location/consent { granted, version, platform } — 409 = the text
//        changed: fetch again and ask again.
// A yes/no given on the web counts here too (the answer belongs to the account).
//
// isCallLocationAllowed() stays SYNCHRONOUS and cached: the call path must
// never wait on it. The cache lives in memory + the per-account kv (wiped on
// logout), refreshed once per launch / login and after every answer.
import { DeviceEventEmitter, Platform } from 'react-native';
import { kv } from '../services/kvStorage';
import { apiCall } from '../Config/Https';

const STORE_KEY = 'call_location_consent_v1';
const ENDPOINT = 'user/location/consent';
export const CONSENT_CHANGED_EVENT = 'talkstry:call-location-consent';
export const CONSENT_STATUSES = ['granted', 'declined', 'not_asked'];

let cache = null; // { status, version, decidedAt }
let owner = null;
let refreshing = null;
let askedThisLaunch = false;

const normalize = (d) => {
  const status = CONSENT_STATUSES.includes(d?.status) ? d.status : null;
  if (!status) return null;
  const version = Number(d?.version);
  return { status, version: Number.isFinite(version) ? version : null, decidedAt: d?.decidedAt || null };
};

const setCache = (v) => {
  cache = v;
  if (v) kv.setItem(STORE_KEY, JSON.stringify(v)).catch(() => {});
  DeviceEventEmitter.emit(CONSENT_CHANGED_EVENT, v);
};

/** Location may go with a call: only an explicit 'granted'. */
export const isCallLocationAllowed = () => cache?.status === 'granted';

/** Cached { status, version, decidedAt } or null (unknown yet). */
export const getCallLocationConsent = () => cache;

/** GET the account's answer (one request; concurrent callers share it). */
export const refreshCallLocationConsent = () => {
  if (refreshing) return refreshing;
  const forOwner = owner;
  refreshing = (async () => {
    try {
      const res = await apiCall('GET', ENDPOINT, {}, { silent: true });
      const v = normalize(res?.data);
      if (v && forOwner === owner) setCache(v);
      return v || cache;
    } catch (_) {
      return cache; // offline: keep the cached answer (a missing one stays "not allowed")
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
};

/**
 * Save Allow / Not now. → { ok:true, consent } | { ok:false, conflict?:true, offline?:true }
 * A 409 (text changed) refreshes the version: the caller shows the screen again.
 */
export const saveCallLocationConsent = async (granted) => {
  let version = cache?.version;
  if (version == null) version = (await refreshCallLocationConsent())?.version ?? 1;
  try {
    const res = await apiCall('POST', ENDPOINT, {
      granted: Boolean(granted), version, platform: Platform.OS === 'ios' ? 'ios' : 'android',
    }, { silent: true });
    const code = Number(res?.statusCode);
    if (code === 409) { await refreshCallLocationConsent(); return { ok: false, conflict: true }; }
    if (Number.isFinite(code) && code >= 400) return { ok: false };
    const v = normalize(res?.data)
      || { status: granted ? 'granted' : 'declined', version, decidedAt: new Date().toISOString() };
    setCache(v);
    return { ok: true, consent: v };
  } catch (err) {
    const code = Number(err?.statusCode ?? err?.status);
    if (code === 409) { await refreshCallLocationConsent(); return { ok: false, conflict: true }; }
    return { ok: false, offline: !code };
  }
};

/**
 * Login / account switch / launch: load this account's cached answer, then
 * refresh it from the server. Same user → just refresh at most once.
 */
export const initCallLocationConsent = async (userId) => {
  const uid = userId ? String(userId) : null;
  if (uid === owner) return cache;
  owner = uid;
  cache = null;
  askedThisLaunch = false; // a newly signed-in account is asked too
  DeviceEventEmitter.emit(CONSENT_CHANGED_EVENT, null);
  if (!uid) return null;
  try {
    const raw = await kv.getItem(STORE_KEY);
    const v = raw ? normalize(JSON.parse(raw)) : null;
    if (v && owner === uid) { cache = v; DeviceEventEmitter.emit(CONSENT_CHANGED_EVENT, v); }
  } catch (_) { /* no cache yet */ }
  return refreshCallLocationConsent();
};

/**
 * Should the consent screen open now? True once per launch (per account) while
 * the answer is `not_asked`. Back on the screen = no answer → next launch again.
 */
export const takeCallLocationConsentPrompt = () => {
  if (askedThisLaunch || cache?.status !== 'not_asked') return false;
  askedThisLaunch = true;
  return true;
};

export const subscribeCallLocationConsent = (cb) => {
  const sub = DeviceEventEmitter.addListener(CONSENT_CHANGED_EVENT, cb);
  return () => sub.remove();
};

export default {
  isCallLocationAllowed, getCallLocationConsent, refreshCallLocationConsent, saveCallLocationConsent,
  initCallLocationConsent, subscribeCallLocationConsent, takeCallLocationConsentPrompt, CONSENT_CHANGED_EVENT,
};
