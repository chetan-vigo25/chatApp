// utils/statusContent.js
// ONE reading of a status for every screen that shows it (Step 21, 2026-12-29):
// the viewer, the status-list ring, the link button and the mute icon.
//
// Media fields live under mediaItems[0] for OWN statuses (/my) but at the TOP
// LEVEL for other people's statuses (/feed and the socket fan-out). Reading
// only one shape is how the link button and the mute icon went missing on
// other people's statuses. Pure — unit-tested.

const str = (v) => (v == null ? '' : String(v));

const TYPE_ALIASES = {
  image: 'image', photo: 'image', picture: 'image', sticker: 'image',
  gif: 'gif',
  video: 'video',
  audio: 'audio', voice: 'audio', ptt: 'audio', music: 'audio',
  document: 'document', file: 'document', pdf: 'document', doc: 'document',
  text: 'text',
  link: 'link', url: 'link',
};

const kindFromMime = (mime) => {
  const m = str(mime).toLowerCase();
  if (!m) return null;
  if (m === 'image/gif') return 'gif';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('application/') || m.startsWith('text/')) return 'document';
  return null;
};

/**
 * Returns {
 *   kind: 'text'|'image'|'video'|'audio'|'document'|'link'|'unknown',
 *   isGif, rawType, mediaUrl, thumbUrl, fileName, fileSize, mimeType,
 *   durationMs, linkUrl, playable (video/audio), audible (video/audio)
 * }
 * GIFs are shown as images (expo-image animates them), so kind is 'image'
 * with isGif true.
 */
export const resolveStatusContent = (status) => {
  const s = status || {};
  const item = (Array.isArray(s.mediaItems) && s.mediaItems[0]) || null;
  const pick = (k) => (item && item[k] != null && item[k] !== '' ? item[k] : (s[k] != null && s[k] !== '' ? s[k] : null));

  const rawType = str(item?.mediaType || s.mediaType || s.type).toLowerCase();
  const mimeType = pick('mimeType') || item?.mediaMeta?.mimeType || s.mediaMeta?.mimeType || null;
  const hasOg = Boolean(s.ogMetadata && (s.ogMetadata.url || s.ogMetadata.title));
  const mediaUrl0 = pick('mediaUrl');
  const alias = TYPE_ALIASES[rawType] || null;
  const mimeKind = kindFromMime(mimeType);
  let kind;
  if (alias) {
    kind = alias;
    // A photo that is really a GIF still animates.
    if (alias === 'image' && (mimeKind === 'gif' || /\.gif(\?|$)/i.test(str(mediaUrl0)))) kind = 'gif';
  } else if (rawType) {
    // A type this app does not know: trust the mime, else never guess.
    kind = mimeKind || 'unknown';
  } else if (mimeKind) {
    kind = mimeKind;
  } else if (hasOg && !mediaUrl0) {
    kind = 'link';
  } else if (s.textContent && !mediaUrl0) {
    kind = 'text';
  } else {
    kind = 'unknown';
  }

  const isGif = kind === 'gif';
  if (isGif) kind = 'image';

  const thumbnailUrl = pick('thumbnailUrl');
  const mediaUrl = mediaUrl0 || null;
  const fileSize = Number(pick('fileSize') || item?.mediaMeta?.fileSize || s.mediaMeta?.fileSize || 0) || null;
  const fileName = str(
    pick('originalName') || pick('fileName') || item?.mediaMeta?.originalName || item?.mediaMeta?.fileName
    || s.mediaMeta?.originalName || s.mediaMeta?.fileName || '',
  ) || null;
  const duration = Number(pick('duration') || 0) || null;

  return {
    kind,
    isGif,
    rawType,
    mediaUrl,
    // Ring/placeholder image: never an .mp4 or a document as an <Image>.
    thumbUrl: thumbnailUrl || (kind === 'image' ? mediaUrl : null),
    fileName,
    fileSize,
    mimeType,
    // Server durations are seconds for status media.
    durationMs: duration ? (duration > 1000 ? duration : duration * 1000) : null,
    linkUrl: kind === 'link' ? (s.ogMetadata?.url || s.textContent || null) : null,
    playable: kind === 'video' || kind === 'audio',
    audible: kind === 'video' || kind === 'audio',
  };
};

/**
 * Step 24: the chat-side status reply card reads a SNAPSHOT (msg.statusPreview:
 * { mediaType, mediaUrl, thumbnailUrl, text, backgroundColor, mimeType?,
 * fileName? … }), not a status. Same type rules as the viewer, so an audio,
 * document or GIF status no longer shows up as "Text status".
 * Returns { kind: 'text'|'image'|'gif'|'video'|'audio'|'document'|'link'|'unknown',
 *           thumbUrl, fileName, mimeType }.
 * A snapshot with no type at all is a (legacy) text status.
 */
export const resolveStatusPreviewKind = (preview) => {
  const p = (preview && typeof preview === 'object') ? preview : {};
  const rawType = str(p.mediaType || p.type).toLowerCase();
  const mimeType = p.mimeType || p.mediaMeta?.mimeType || null;
  const fileName = str(p.fileName || p.originalName || p.mediaMeta?.originalName || '') || null;
  if (!rawType && !mimeType) {
    return { kind: 'text', thumbUrl: null, fileName: null, mimeType: null };
  }
  const c = resolveStatusContent({
    mediaType: rawType || null,
    mediaUrl: p.mediaUrl || null,
    thumbnailUrl: p.thumbnailUrl || null,
    mimeType,
    fileName,
    textContent: p.text || null,
  });
  const kind = c.isGif ? 'gif' : c.kind;
  // Only pictures go in the thumbnail box: never an .mp3/.pdf link as an image.
  const visual = kind === 'image' || kind === 'gif' || kind === 'video';
  return {
    kind,
    thumbUrl: visual ? (p.thumbnailUrl || (kind !== 'video' ? p.mediaUrl : null) || null) : null,
    fileName: c.fileName,
    mimeType: c.mimeType,
  };
};

export const formatStatusFileSize = (bytes) => {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
};

/** "PDF", "DOCX"… from the file name or mime type, for the document card. */
export const statusFileLabel = (fileName, mimeType) => {
  const ext = str(fileName).split('.').pop();
  if (ext && ext !== fileName && ext.length <= 5) return ext.toUpperCase();
  const sub = str(mimeType).split('/')[1];
  return sub ? sub.split(/[.+-]/).pop().toUpperCase().slice(0, 5) : 'FILE';
};

/**
 * Step 22: one slide per FILE. New posts already make one status per file,
 * but older statuses (and other clients) can hold several mediaItems in ONE
 * status — the viewer used to show only the first. Each extra file becomes its
 * own slide; all slides keep the status _id (views, reactions, replies and
 * delete still act on that one server status). `slideOf` tells them apart.
 * The status caption belongs to its first slide only.
 */
export const expandStatusSlides = (statuses) => {
  const out = [];
  (Array.isArray(statuses) ? statuses : []).forEach((st) => {
    const items = Array.isArray(st?.mediaItems) ? st.mediaItems.filter(Boolean) : [];
    if (items.length <= 1) { out.push(st); return; }
    const ordered = items
      .map((it, i) => ({ it, i }))
      .sort((a, b) => (Number(a.it.order ?? a.i) - Number(b.it.order ?? b.i)) || (a.i - b.i))
      .map((x) => x.it);
    ordered.forEach((it, index) => {
      out.push({
        ...st,
        mediaItems: [it],
        caption: index === 0 ? st.caption : (it.caption || null),
        slideOf: { statusId: String(st._id), index, total: ordered.length },
      });
    });
  });
  return out;
};

/** Ring segments / "N updates": one per file, as the viewer shows them. */
export const statusSlideCount = (statuses) => expandStatusSlides(statuses).length;

/**
 * Ring numbers counted in slides: { count, viewedCount }. A status the user
 * viewed counts all of its files as viewed (a view is per server status).
 * isViewed(status) → boolean.
 */
export const statusRingCounts = (statuses, isViewed) => {
  const slides = expandStatusSlides(statuses);
  let viewedCount = 0;
  slides.forEach((s) => { if (isViewed && isViewed(s)) viewedCount += 1; });
  return { count: slides.length, viewedCount };
};

export default {
  statusRingCounts, resolveStatusPreviewKind,
  resolveStatusContent, formatStatusFileSize, statusFileLabel, expandStatusSlides, statusSlideCount,
};
