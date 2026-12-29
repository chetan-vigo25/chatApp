/**
 * Status audience — who can see a status (Step 23).
 *
 * Same contract as the web app:
 *   contacts      → { visibility:'contacts' }
 *   except        → { visibility:'except', excludeUserIds:[…] }
 *   only          → { visibility:'only',   onlyUserIds:[…] }
 *   closeFriends  → { visibility:'closeFriends' }   (server uses the stored list)
 *   all           → { visibility:'all' }
 *
 * Pure helpers only — no React, no network — so they can be unit tested.
 */

export const AUDIENCE_OPTIONS = [
  { id: 'contacts', label: 'My contacts', icon: 'people-outline' },
  {
    id: 'except', label: 'My contacts except…', icon: 'person-remove-outline',
    listKey: 'excludeUserIds', pickTitle: 'Hide status from',
  },
  {
    id: 'only', label: 'Only share with…', icon: 'person-add-outline',
    listKey: 'onlyUserIds', pickTitle: 'Share status with',
  },
  {
    id: 'closeFriends', label: 'Close friends', icon: 'star-outline',
    listKey: 'closeFriendIds', pickTitle: 'Close friends',
  },
  { id: 'all', label: 'Everyone I chat with', icon: 'globe-outline' },
];

export const DEFAULT_AUDIENCE = Object.freeze({
  visibility: 'contacts',
  onlyUserIds: [],
  excludeUserIds: [],
  closeFriendIds: [],
});

export const audienceOption = (id) =>
  AUDIENCE_OPTIONS.find((o) => o.id === id) || AUDIENCE_OPTIONS[0];

const ids = (list) => (Array.isArray(list) ? list : [])
  .map((v) => (v == null ? '' : String(v)))
  .filter(Boolean)
  .filter((v, i, a) => a.indexOf(v) === i);

/** Fill in missing lists and drop duplicates / empty ids. */
export function normalizeAudience(a) {
  const src = a || {};
  return {
    visibility: audienceOption(src.visibility).id,
    onlyUserIds: ids(src.onlyUserIds),
    excludeUserIds: ids(src.excludeUserIds),
    closeFriendIds: ids(src.closeFriendIds),
  };
}

const people = (n) => `${n} ${n === 1 ? 'person' : 'people'}`;

/** Short text for the pill / row, e.g. "Only share with 2 people". */
export function audienceLabel(a) {
  const au = normalizeAudience(a);
  const opt = audienceOption(au.visibility);
  if (!opt.listKey) return opt.label;
  const n = au[opt.listKey].length;
  if (opt.id === 'except') return n ? `My contacts except ${people(n)}` : 'My contacts';
  if (opt.id === 'only') return `Only share with ${people(n)}`;
  return `Close friends · ${people(n)}`;
}

/** Why this audience can't be posted to, or null when it can. */
export function audienceError(a) {
  const au = normalizeAudience(a);
  if (au.visibility === 'only' && !au.onlyUserIds.length) {
    return 'Choose at least one person to share with';
  }
  if (au.visibility === 'closeFriends' && !au.closeFriendIds.length) {
    return 'Add someone to your close friends first';
  }
  return null;
}

/** The fields sent with a create / reshare request. */
export function audiencePayload(a) {
  const au = normalizeAudience(a);
  const out = { visibility: au.visibility };
  if (au.visibility === 'only') out.onlyUserIds = au.onlyUserIds;
  if (au.visibility === 'except') out.excludeUserIds = au.excludeUserIds;
  return out;
}

/** A status can be reshared only when its owner turned "Allow sharing" on. */
export function canReshareStatus(status, { isMine = false, isBroadcast = false } = {}) {
  if (!status || isMine || isBroadcast || status.isBroadcastStatus) return false;
  return status.allowSharing === true;
}

export function isResharedStatus(status) {
  return !!(status && (status.isReshared || status.resharedFrom?.statusId));
}
