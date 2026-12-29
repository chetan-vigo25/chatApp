/**
 * Step 34 — the dismissible "Add a recovery email" card in Settings
 * (APP_HANDOFF_2026-12-23 §2.6).
 *
 * Shown only to an account with NO phone number (a phone account recovers by
 * SMS) and no verified email. "Dismissed" and "verified here" are kept per
 * account (kvStorage `kv`, wiped on logout / account switch).
 */
import { useCallback, useEffect, useState } from 'react';
import { kv } from '../services/kvStorage';
import { hasPhone } from './phoneText';

const DISMISSED_KEY = 'recovery_email_card_dismissed_v1';
const VERIFIED_KEY = 'recovery_email_verified_v1';

/** Pure rule (unit-tested): does this profile need the card at all? */
export const needsRecoveryEmailCard = (profile, flags = {}) => {
  if (!profile || typeof profile !== 'object') return false;
  if (flags.dismissed || flags.verified) return false;
  if (hasPhone(profile)) return false;
  if (profile.isEmailVerified && profile.email) return false;
  return true;
};

export const markRecoveryEmailVerified = () => {
  kv.setItem(VERIFIED_KEY, '1').catch(() => {});
};

export function useRecoveryEmailCard(profile) {
  const [flags, setFlags] = useState(null); // null until read: never flash the card
  useEffect(() => {
    let alive = true;
    Promise.all([kv.getItem(DISMISSED_KEY), kv.getItem(VERIFIED_KEY)])
      .then(([d, v]) => { if (alive) setFlags({ dismissed: d === '1', verified: v === '1' }); })
      .catch(() => { if (alive) setFlags({ dismissed: false, verified: false }); });
    return () => { alive = false; };
  }, [profile?.isEmailVerified, profile?.email]);

  const dismiss = useCallback(() => {
    setFlags((f) => ({ ...(f || {}), dismissed: true }));
    kv.setItem(DISMISSED_KEY, '1').catch(() => {});
  }, []);

  return { visible: Boolean(flags) && needsRecoveryEmailCard(profile, flags), dismiss };
}

export default { needsRecoveryEmailCard, markRecoveryEmailVerified, useRecoveryEmailCard };
