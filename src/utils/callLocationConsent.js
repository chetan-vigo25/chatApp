// utils/callLocationConsent.js
//
// The ONE gate for sending the user's location with a call (caller ring +
// `call:location`, and later the answerer's fix).
//
// The location is used only if the user said yes on the account-level consent
// ("Save your location on calls?", GET/POST user/location/consent). Until the
// app has that consent screen, nobody has said yes in the app, so this returns
// false and NO coordinates or address leave the phone on a call. Device info
// (platform, model, OS, app version, network) may still be sent.
//
// When the consent screen ships, only this function changes: return true when
// the cached consent status is 'granted'. Keep it synchronous and cached: the
// call path must never wait on it.
export const isCallLocationAllowed = () => false;

export default { isCallLocationAllowed };
