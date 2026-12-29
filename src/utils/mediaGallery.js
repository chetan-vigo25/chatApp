// Chat info gallery (Step 27): Media / Docs / Links of ONE chat, from the
// server's `message:search` with type media | document | link. Pure helpers —
// no React, no storage — so they are unit-tested.
//
// Server rules already applied (APP_HANDOFF chat info gallery): deleted,
// cleared and blocked messages are left out, View Once never comes back, and a
// group member gets nothing from before they joined. An album comes back as ONE
// message with `mediaItems[]`; the gallery shows one item per file.

export const GALLERY_TABS = [
  { key: 'media', label: 'Media', serverType: 'media' },
  { key: 'docs', label: 'Docs', serverType: 'document' },
  { key: 'links', label: 'Links', serverType: 'link' },
];

export const GALLERY_PAGE_LIMIT = 60;

const sid = (v) => {
  if (v == null || v === '') return '';
  if (typeof v === 'object') return String(v._id || v.id || v.$oid || v.userId || '');
  return String(v);
};

const toMs = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
};

const isRemote = (u) => /^https?:\/\//i.test(String(u || ''));

// One request of the gallery. `counts` only on a first page.
export const buildGalleryPayload = ({ chatId, tab = 'media', before = null, counts = false, limit = GALLERY_PAGE_LIMIT } = {}) => {
  if (!chatId) return null;
  const t = GALLERY_TABS.find((x) => x.key === tab) || GALLERY_TABS[0];
  const payload = { chatId: String(chatId), type: t.serverType, limit };
  if (before) payload.before = before;
  if (counts) payload.counts = true;
  return payload;
};

// counts: { media, docs, links } → numbers, or null when the server left it
// out (it can, when counting took too long: then no number is shown).
export const normaliseCounts = (counts) => {
  if (!counts || typeof counts !== 'object') return null;
  const n = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);
  const out = { media: n(counts.media), docs: n(counts.docs ?? counts.documents), links: n(counts.links) };
  if (out.media == null && out.docs == null && out.links == null) return null;
  return out;
};

export const totalCount = (counts) => {
  if (!counts) return null;
  const vals = [counts.media, counts.docs, counts.links].filter((v) => v != null);
  return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
};

const categoryOf = (value) => {
  const t = String(value || '').toLowerCase();
  if (t === 'photo' || t === 'image' || t === 'gif' || t === 'sticker') return 'image';
  if (t === 'video') return 'video';
  if (t === 'document' || t === 'file' || t === 'doc' || t === 'pdf') return 'document';
  if (t === 'audio' || t === 'voice') return 'audio';
  return t;
};

// http/https only (the handoff: never open another scheme from the gallery).
const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/gi;
export const extractLinks = (text) => {
  const s = String(text || '');
  const found = s.match(URL_RE) || [];
  return Array.from(new Set(found.map((u) => u.replace(/[),.;:!?\]}>]+$/, ''))))
    .filter((u) => /^https?:\/\/[^/\s]+\.[^/\s]/i.test(u) || /^https?:\/\/localhost/i.test(u));
};

export const isOpenableLink = (url) => /^https?:\/\//i.test(String(url || '').trim());

export const linkHost = (url) => {
  const m = /^https?:\/\/([^/?#:]+)/i.exec(String(url || ''));
  return m ? m[1].replace(/^www\./i, '') : '';
};

const senderIdOf = (m) => sid(m?.senderId);

// Server results → gallery items for `tab`, newest first, one per file.
// `existing` keys are skipped (pages overlap after a live reload).
export const explodeGalleryResults = (results, { tab = 'media', myUserId = null, existing = [] } = {}) => {
  const seen = new Set(existing.map((x) => x.key));
  const me = sid(myUserId);
  const out = [];
  const push = (it) => {
    if (!it.key || seen.has(it.key)) return;
    seen.add(it.key);
    out.push(it);
  };
  for (const m of Array.isArray(results) ? results : []) {
    if (!m || m.isDeleted || m.deleteForEveryone) continue;
    const messageId = sid(m.messageId || m._id);
    if (!messageId) continue;
    const base = {
      messageId,
      serverId: sid(m._id),
      seq: m.seq != null && m.seq !== '' ? Number(m.seq) : null,
      chatId: sid(m.chatId),
      groupId: sid(m.groupId) || null,
      createdAt: toMs(m.createdAt),
      senderId: senderIdOf(m),
      isMine: Boolean(me && senderIdOf(m) === me),
      text: typeof m.text === 'string' ? m.text : '',
      message: m,
    };
    if (tab === 'links') {
      const links = extractLinks(m.text);
      if (!links.length) continue;
      push({ ...base, key: `${messageId}:link`, kind: 'link', url: links[0], links });
      continue;
    }
    const wanted = tab === 'docs' ? ['document'] : ['image', 'video'];
    const items = Array.isArray(m.mediaItems) ? m.mediaItems.filter(Boolean) : [];
    if (items.length) {
      items.forEach((it, i) => {
        const kind = categoryOf(it.fileCategory || it.type);
        if (!wanted.includes(kind)) return;
        const mediaId = sid(it.mediaId);
        push({
          ...base,
          key: `${messageId}:${mediaId || i}`,
          kind,
          mediaId,
          albumIndex: i,
          inAlbum: items.length > 1,
          url: isRemote(it.mediaUrl) ? it.mediaUrl : null,
          thumbUrl: (isRemote(it.mediaThumbnailUrl) && it.mediaThumbnailUrl) || (kind === 'image' && isRemote(it.mediaUrl) ? it.mediaUrl : null),
          meta: it.mediaMeta || {},
        });
      });
      continue;
    }
    const kind = categoryOf(m.messageType);
    if (!wanted.includes(kind)) continue;
    const mediaId = sid(m.mediaId);
    push({
      ...base,
      key: `${messageId}:${mediaId || 0}`,
      kind,
      mediaId,
      albumIndex: null,
      inAlbum: false,
      url: isRemote(m.mediaUrl) ? m.mediaUrl : null,
      thumbUrl: (isRemote(m.mediaThumbnailUrl) && m.mediaThumbnailUrl) || (kind === 'image' && isRemote(m.mediaUrl) ? m.mediaUrl : null),
      meta: m.mediaMeta || {},
    });
  }
  return out;
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// "This month", "November" (this year), "December 2025" (older years).
export const monthLabel = (ms, now = new Date()) => {
  const d = new Date(Number(ms) || 0);
  if (!Number(ms)) return '';
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth()) return 'This month';
  if (d.getFullYear() === now.getFullYear()) return MONTHS[d.getMonth()];
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
};

// Items (newest first) → [{ label, items }] in the same order.
export const groupByMonth = (items, now = new Date()) => {
  const out = [];
  let cur = null;
  for (const it of Array.isArray(items) ? items : []) {
    const label = monthLabel(it.createdAt, now);
    if (!cur || cur.label !== label) {
      cur = { label, items: [] };
      out.push(cur);
    }
    cur.items.push(it);
  }
  return out;
};

// Sections → flat rows for one FlatList: a header row, then rows of `cols`
// tiles (media grid) or one row per item (docs / links: cols = 1).
export const toGridRows = (sections, cols = 3) => {
  const rows = [];
  for (const s of sections) {
    rows.push({ type: 'header', key: `h:${s.label}`, label: s.label });
    for (let i = 0; i < s.items.length; i += cols) {
      const chunk = s.items.slice(i, i + cols);
      rows.push({ type: 'row', key: `r:${chunk[0].key}`, items: chunk });
    }
  }
  return rows;
};

export const formatBytes = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(1).replace(/\.0$/, '')} GB`;
};

export const formatDuration = (sec) => {
  const s = Math.round(Number(sec) || 0);
  if (s <= 0) return '';
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
};

export const fileExtension = (name, mime) => {
  const m = /\.([A-Za-z0-9]{1,6})$/.exec(String(name || ''));
  if (m) return m[1].toUpperCase();
  const t = String(mime || '').split('/')[1] || '';
  return /^[a-z0-9]{2,5}$/i.test(t) ? t.toUpperCase() : 'FILE';
};

// A live event that may change this chat's gallery: the chat it belongs to
// and whether it is about files/links at all. Payload shapes differ per event
// (flat, { data }, { message }), so look in all three.
export const galleryEventInfo = (payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const m = p.message && typeof p.message === 'object' ? p.message
    : (p.data && typeof p.data === 'object' ? (p.data.message && typeof p.data.message === 'object' ? p.data.message : p.data) : p);
  const ids = [m.chatId, m.groupId, p.chatId, p.groupId, p.data?.chatId, p.data?.groupId].map(sid).filter(Boolean);
  const type = String(m.messageType || m.type || '').toLowerCase();
  const relevant = ['image', 'video', 'album', 'document', 'file', 'gif'].includes(type)
    || (Array.isArray(m.mediaItems) && m.mediaItems.length > 0)
    || extractLinks(m.text).length > 0;
  return { chatIds: Array.from(new Set(ids)), relevant, messageId: sid(m.messageId || m._id || p.messageId) };
};

// The 1:1 chat id the server uses: u_<a>_<b>, ids in string order.
export const privateChatIdFor = (a, b) => {
  const x = sid(a);
  const y = sid(b);
  if (!x || !y) return null;
  return x < y ? `u_${x}_${y}` : `u_${y}_${x}`;
};

export default {
  GALLERY_TABS, GALLERY_PAGE_LIMIT, buildGalleryPayload, normaliseCounts, totalCount,
  extractLinks, isOpenableLink, linkHost, explodeGalleryResults, monthLabel, groupByMonth,
  toGridRows, formatBytes, formatDuration, fileExtension, galleryEventInfo, privateChatIdFor,
};
