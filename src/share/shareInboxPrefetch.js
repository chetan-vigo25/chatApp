/**
 * shareInboxPrefetch — the two async facts the "Send to…" picker needs before it
 * can lay out its sections: who I am (for the "(You)" row) and my "Frequently
 * contacted" chats (a SQLite query).
 *
 * They used to load AFTER ShareInbox mounted, so the list first painted as one
 * "Recent chats" block and a moment later the "Frequently contacted" section
 * appeared on top and pushed everything down (and "+91… " became "+91… (You)").
 *
 * ShareIntentGate now starts this the moment a share arrives (while its cover
 * hides the chat list), so the data is normally ready before the screen mounts;
 * the screen holds its list for at most a short moment when it is not.
 */
import ChatDatabase from '../services/ChatDatabase';
import { readCurrentUser } from '../services/messageCopies';

export const FREQUENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const FREQUENT_LIMIT = 5;
// Reuse a result this fresh instead of re-querying (back-to-back shares).
const FRESH_MS = 30000;

let cache = null; // { me, frequentIds, at }
let inFlight = null;

/** Last loaded result, or null. Synchronous: lets the screen's first render be final. */
export function peekShareInboxBasics() {
  if (cache && Date.now() - cache.at < FRESH_MS) return cache;
  return null;
}

/** Load (or join the running load of) the picker basics. Never rejects. */
export function loadShareInboxBasics() {
  const fresh = peekShareInboxBasics();
  if (fresh) return Promise.resolve(fresh);
  if (inFlight) return inFlight;
  inFlight = (async () => {
    let me = { id: '', name: '' };
    let frequentIds = [];
    try {
      me = (await readCurrentUser()) || me;
    } catch (_) { /* keep the empty user */ }
    try {
      if (me.id) {
        frequentIds = await ChatDatabase.getFrequentChatIds({
          senderId: me.id, sinceMs: Date.now() - FREQUENT_WINDOW_MS, limit: FREQUENT_LIMIT,
        });
      }
    } catch (_) { /* no frequent section is fine */ }
    cache = { me, frequentIds: Array.isArray(frequentIds) ? frequentIds : [], at: Date.now() };
    return cache;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

/** After a send the frequent ranking changes: make the next share re-query. */
export function invalidateShareInboxBasics() {
  cache = null;
}
