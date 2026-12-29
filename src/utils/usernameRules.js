/**
 * Step 32 — username signup rules, checked in the app for instant feedback
 * (the server checks them again; APP_HANDOFF_2026-12-23 §2):
 *   username: 3-30 chars, a-z 0-9 _ . , not digits only, no '.' first/last
 *   password: at least 8 characters, at most 72 UTF-8 bytes, not the username
 */

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 30;
export const SIGNUP_PASSWORD_MIN = 8;
export const PASSWORD_MAX_BYTES = 72;

/** What the user typed → what we send: trimmed, lower-case, no leading '@'. */
export const normalizeUsername = (raw) => String(raw == null ? '' : raw).trim().replace(/^@+/, '').toLowerCase();

/** UTF-8 byte length without TextEncoder (Hermes-safe). */
export const utf8ByteLength = (str = '') => {
  const s = String(str);
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
};

/** Returns the server-style errorCode for a username, or null when it is valid. */
export const usernameError = (raw) => {
  const u = normalizeUsername(raw);
  if (u.length < USERNAME_MIN || u.length > USERNAME_MAX) return 'USERNAME_INVALID_LENGTH';
  if (!/^[a-z0-9_.]+$/.test(u)) return 'USERNAME_INVALID_FORMAT';
  if (u.startsWith('.') || u.endsWith('.')) return 'USERNAME_INVALID_FORMAT';
  if (/^[0-9]+$/.test(u)) return 'USERNAME_NUMERIC';
  return null;
};

/** errorCode for a new account password (+ confirmation), or null. */
export const signupPasswordError = (password, username, confirm) => {
  const p = typeof password === 'string' ? password : '';
  if (p.length < SIGNUP_PASSWORD_MIN) return 'WEAK_PASSWORD';
  if (utf8ByteLength(p) > PASSWORD_MAX_BYTES) return 'PASSWORD_TOO_LONG';
  const u = normalizeUsername(username);
  if (u && p.toLowerCase() === u) return 'PASSWORD_IS_USERNAME';
  if (confirm != null && p !== confirm) return 'PASSWORD_MISMATCH';
  return null;
};

/** Text for every signup errorCode (server's or the app's own). */
export const signupErrorText = (code, extra = {}) => {
  switch (code) {
    case 'USERNAME_INVALID_LENGTH':
      return `Use ${USERNAME_MIN} to ${USERNAME_MAX} characters.`;
    case 'USERNAME_INVALID_FORMAT':
      return 'Use only letters a-z, numbers, _ and . (not at the start or end).';
    case 'USERNAME_NUMERIC':
      return "A username can't be only numbers.";
    case 'USERNAME_RESERVED':
      return "This username can't be used. Try another.";
    case 'USERNAME_TAKEN':
      return 'This username is taken. Try another.';
    case 'WEAK_PASSWORD':
      return `Use at least ${SIGNUP_PASSWORD_MIN} characters.`;
    case 'PASSWORD_TOO_LONG':
      return 'This password is too long.';
    case 'PASSWORD_IS_USERNAME':
      return "Your password can't be the same as your username.";
    case 'PASSWORD_MISMATCH':
      return "The passwords don't match.";
    case 'RATE_LIMITED': {
      const s = Number(extra.retryAfterSeconds);
      return Number.isFinite(s) && s > 0
        ? `Too many tries. Wait ${s < 60 ? `${Math.ceil(s)} seconds` : `${Math.ceil(s / 60)} minutes`} and try again.`
        : 'Too many tries. Wait a moment and try again.';
    }
    case 'NETWORK':
      return "Couldn't reach the server. Check your connection and try again.";
    default:
      return "Couldn't create the account. Try again.";
  }
};

// ── Step 34: account recovery ────────────────────────────────────────────────

/** A recovery code as typed, spaces dropped. Case is kept: the server decides. */
export const normalizeRecoveryCode = (raw) => String(raw == null ? '' : raw).replace(/\s+/g, '');

/** Loose shape check only (enables the button) — the server decides. */
export const looksLikeRecoveryCode = (raw) => /^[A-Za-z0-9]{8,}$/.test(normalizeRecoveryCode(raw).replace(/-/g, ''));

export const normalizeEmail = (raw) => String(raw == null ? '' : raw).trim().toLowerCase();

export const isEmailLike = (raw) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeEmail(raw));

export const OTP_LENGTH = 6;

/** Text for every recovery errorCode; falls back to the signup texts. */
export const recoveryErrorText = (code, extra = {}) => {
  switch (code) {
    case 'INVALID_RECOVERY':
      return 'The username or recovery code is not correct.';
    case 'EMAIL_IN_USE':
      return 'This email is already used by another account.';
    case 'INVALID_EMAIL':
      return 'Enter a valid email address.';
    case 'WRONG_CODE':
    case 'WRONG_OTP':
    case 'OTP_INVALID':
      return 'That code is not correct.';
    case 'WRONG_PASSWORD':
    case 'INVALID_PASSWORD':
      return 'That password is not correct.';
    case 'NO_PASSWORD':
    case 'NO_ACCOUNT_PASSWORD':
      return "This account has no password, so it doesn't use a recovery code. You sign in with your phone number.";
    case 'RESET_EXPIRED':
      return 'This reset has expired. Start again.';
    case 'RATE_LIMITED':
    case 'NETWORK':
    case 'WEAK_PASSWORD':
    case 'PASSWORD_TOO_LONG':
    case 'PASSWORD_IS_USERNAME':
    case 'PASSWORD_MISMATCH':
      return signupErrorText(code, extra);
    default:
      return extra.fallback || 'Something went wrong. Try again.';
  }
};

export default {
  normalizeUsername, usernameError, signupPasswordError, signupErrorText, utf8ByteLength,
  USERNAME_MIN, USERNAME_MAX, SIGNUP_PASSWORD_MIN, PASSWORD_MAX_BYTES,
  normalizeRecoveryCode, looksLikeRecoveryCode, normalizeEmail, isEmailLike, recoveryErrorText, OTP_LENGTH,
};
