// services/chatAutoDownloadRules.js
// Per-chat media auto-download rule (Step 20, 2026-12-28), shown as
// "Media auto-download" in Contact info / Group info.
//   mode 'default' → Settings → Storage and data decides (no stored rule)
//   mode 'on'      → this chat's own types + networks ('wifi' | 'all')
//   mode 'off'     → nothing downloads by itself here
// Saved PER ACCOUNT (kv): two accounts on one phone can share a group and each
// keeps its own rule. Keyed by the chat id (the group id for a group).
// Dropped when the chat is deleted (ChatDatabase.deleteChatRow); clearing a
// chat keeps it. Never sent to the server.
import { kv } from './kvStorage';
import { getCurrentUserId } from './currentUser';

const STORAGE_KEY = 'auto_download_chat_rules_v1';
const TYPES = ['image', 'video', 'audio', 'document'];

// "On" starts with Photos + Wi-Fi only (same as web).
export const DEFAULT_ON_RULE = {
  mode: 'on',
  types: { image: true, video: false, audio: false, document: false },
  networks: 'wifi',
};

const sid = (v) => (v == null || v === '' ? '' : String(v));

/** Same shape as web normalizeChatRule: anything unknown → null (= default). */
export const normalizeChatRule = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.mode === 'off') return { mode: 'off' };
  if (raw.mode !== 'on') return null;
  const types = {};
  TYPES.forEach((t) => { types[t] = Boolean(raw.types && raw.types[t]); });
  return { mode: 'on', types, networks: raw.networks === 'all' ? 'all' : 'wifi' };
};

let rules = null; // Map chatId -> rule
let loadedFor = null;
let loading = null;
const listeners = new Set();

const load = async () => {
  const owner = sid(getCurrentUserId());
  if (rules && loadedFor !== owner) rules = null;
  if (rules) return rules;
  if (loading) return loading;
  loading = (async () => {
    try {
      const raw = await kv.getItem(STORAGE_KEY);
      const obj = raw ? JSON.parse(raw) : null;
      const map = new Map();
      if (obj && typeof obj === 'object') {
        Object.entries(obj).forEach(([id, r]) => { const n = normalizeChatRule(r); if (n) map.set(id, n); });
      }
      rules = map;
      loadedFor = owner;
    } catch {
      rules = new Map();
      loadedFor = owner;
    } finally {
      loading = null;
    }
    return rules;
  })();
  return loading;
};

const persist = () => {
  if (!rules) return;
  kv.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(rules))).catch(() => {});
};

const notify = (chatId) => {
  listeners.forEach((fn) => { try { fn(chatId); } catch { /* ignore */ } });
};

/** null = "Same as Settings". */
export const getChatAutoDownloadRule = async (chatId) => {
  const id = sid(chatId);
  if (!id) return null;
  const map = await load();
  return map.get(id) || null;
};

/** rule = null / { mode:'default' } to go back to Settings. */
export const setChatAutoDownloadRule = async (chatId, rule) => {
  const id = sid(chatId);
  if (!id) return null;
  const map = await load();
  const n = normalizeChatRule(rule);
  if (n) map.set(id, n); else map.delete(id);
  persist();
  notify(id);
  return n;
};

/** The chat was deleted: forget its rule (clearing a chat keeps it). */
export const removeChatAutoDownloadRule = async (chatId) => {
  const id = sid(chatId);
  if (!id) return;
  const map = await load();
  if (map.delete(id)) { persist(); notify(id); }
};

export const subscribeChatAutoDownloadRules = (fn) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

const LABELS = { image: 'Photos', video: 'Videos', audio: 'Audio', document: 'Documents' };

/** Row subtitle: "Same as Settings" / "Off" / "On · Photos, Videos · Wi-Fi only". */
export const describeChatRule = (rule) => {
  const n = normalizeChatRule(rule);
  if (!n) return 'Same as Settings';
  if (n.mode === 'off') return 'Off for this chat';
  const on = TYPES.filter((t) => n.types[t]).map((t) => LABELS[t]);
  return `On · ${on.length ? on.join(', ') : 'No media'} · ${n.networks === 'all' ? 'Wi-Fi and mobile data' : 'Wi-Fi only'}`;
};

export default {
  getChatAutoDownloadRule,
  setChatAutoDownloadRule,
  removeChatAutoDownloadRule,
  subscribeChatAutoDownloadRules,
  normalizeChatRule,
  describeChatRule,
  DEFAULT_ON_RULE,
};
