// Group member search (Step 28): match only what the member's ROW shows —
// the name shown (saved name / @handle / number of an unsaved member who does
// NOT hide it), the "~account name" line — or their @username. The number of a
// member who hides their contact is never matched, even when it is in the
// member record.
const norm = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim();
const digits = (v) => String(v || '').replace(/\D/g, '');

/**
 * member: { displayName, pushName, userName, hideContact }
 *   displayName — exactly the text the row shows (already privacy-resolved)
 *   pushName    — the "~name" line, or null (it is null for hidden members)
 */
export const memberMatchesQuery = (member, query) => {
  const raw = String(query || '').trim();
  if (!raw) return true;
  if (!member) return false;
  const q = norm(raw.replace(/^@+/, ''));
  if (!q) return true;
  const hidden = Boolean(member.hideContact);
  const shown = norm(member.displayName);
  const push = hidden ? '' : norm(member.pushName);
  const user = norm(member.userName);
  // A hidden member's row shows the @handle; anything number-like in it is
  // still fine, but a shown text that is a phone number would be a leak — the
  // resolver never produces one, and we refuse to match it here too.
  const shownSafe = hidden && digits(shown).length >= 6 && /^[+\d\s()-]+$/.test(String(member.displayName || '')) ? '' : shown;
  if (shownSafe && shownSafe.includes(q)) return true;
  if (push && push.includes(q)) return true;
  if (user && user.includes(q)) return true;
  // Digits typed with spaces / + (e.g. "+91 98"): compare digit runs, but only
  // against text the row actually shows, never for a hidden member.
  const qd = digits(raw);
  if (!hidden && qd.length >= 3 && qd.length === raw.replace(/[\s()+-]/g, '').length) {
    if (digits(shown).includes(qd)) return true;
  }
  return false;
};

export const filterMembers = (members, query, describe) => {
  const list = Array.isArray(members) ? members : [];
  if (!String(query || '').trim()) return list;
  return list.filter((m) => memberMatchesQuery(describe(m), query));
};

export default { memberMatchesQuery, filterMembers };
