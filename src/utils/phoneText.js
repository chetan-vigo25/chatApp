/**
 * Step 33 — one reading of a user's phone number.
 *
 * The server sends `mobile` as a string, a `{ code, number }` object, or — for
 * accounts made with a username (Step 32) — `{ code: null, number: null }`,
 * which is an OBJECT and therefore truthy. `a.mobile || b` then picks the empty
 * object, and rendering it crashes (<Text>{object}</Text>) or shows
 * "[object Object]". Everything that needs the number as text goes through
 * phoneText(); "is there a number?" through hasPhone().
 */

const clean = (v) => (v == null ? '' : String(v).trim());

/**
 * '+91 98…' style text for a string / number / { code, number } (also
 * countryCode), or null when there is no real number.
 */
export const phoneText = (value) => {
  if (value == null || value === false) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s || s === 'null' || s === 'undefined') return null;
    return /\d/.test(s) ? s : null;
  }
  if (typeof value === 'object') {
    const number = clean(value.number ?? value.phone ?? value.mobile);
    if (!number || number === 'null' || number === 'undefined' || !/\d/.test(number)) return null;
    const code = clean(value.code ?? value.countryCode);
    const c = code && code !== 'null' && code !== 'undefined' ? code : '';
    return `${c}${number}`;
  }
  return null;
};

/** First real number among the given values (mobile, mobileNumber, phone …). */
export const firstPhone = (...values) => {
  for (const v of values) {
    const t = phoneText(v);
    if (t) return t;
  }
  return null;
};

/** Does this user/peer object carry a real phone number? */
export const hasPhone = (user) => Boolean(user && typeof user === 'object'
  && firstPhone(user.mobile, user.mobileNumber, user.phone, user.phoneNumber));

/** '@handle' for a user without a usable name/number, or null. */
export const handleText = (user) => {
  const u = user && typeof user === 'object'
    ? clean(user.userName || user.username || user.publicUsername)
    : '';
  return u ? `@${u.replace(/^@+/, '')}` : null;
};

export default { phoneText, firstPhone, hasPhone, handleText };
