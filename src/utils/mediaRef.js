// Media reference rules shared by every outbound send path.
//
// The server refuses a media message unless it names a file that finished
// uploading: a 24-hex `mediaId` (or, for an album, a 24-hex `mediaId` on EVERY
// item of `mediaItems`). Anything else — a "temp_…" placeholder, a locally
// minted "msg_…" id, the message's own UUID — is not a media reference.
//
// Refusals arrive as an ack `{ status:false, data:{ code, message, retryable,
// clientMessageId, tempId, chatId } }` (socket) or as the REST error body.
// The codes below are TERMINAL: re-sending the same payload can never succeed,
// so the row must go to 'failed' and leave the outbox instead of retrying.

export const TERMINAL_MEDIA_SEND_CODES = new Set([
  'MEDIA_REF_REQUIRED',
  'MEDIA_ACCESS_DENIED',
  'MEDIA_UNAVAILABLE',
]);

const OUTBOUND_MEDIA_TYPES = new Set([
  'image', 'photo', 'video', 'audio', 'voice', 'file', 'document', 'album',
]);

export const isServerMediaId = (value) => /^[a-f0-9]{24}$/i.test(String(value ?? '').trim());

export const isOutboundMediaType = (type) => OUTBOUND_MEDIA_TYPES.has(String(type || '').toLowerCase());

export const isRemoteUrl = (value) => /^https?:\/\//i.test(String(value || ''));

// Album items live on the row or inside its payload, depending on the writer.
export const getMediaItems = (msg) => {
  const items = Array.isArray(msg?.mediaItems) && msg.mediaItems.length
    ? msg.mediaItems
    : (Array.isArray(msg?.payload?.mediaItems) ? msg.payload.mediaItems : []);
  return items.filter(Boolean);
};

// Why an outbound payload is not a valid media send, or null when it is (or
// when it isn't media at all).
export const mediaRefProblem = (payload) => {
  if (!payload || !isOutboundMediaType(payload.messageType)) return null;
  const items = Array.isArray(payload.mediaItems) ? payload.mediaItems.filter(Boolean) : [];
  if (items.length > 0) {
    return items.every((item) => isServerMediaId(item?.mediaId)) ? null : 'album-item-missing-media-id';
  }
  if (String(payload.messageType).toLowerCase() === 'album') return 'album-without-items';
  return isServerMediaId(payload.mediaId) ? null : 'missing-media-id';
};

// Normalise a refusal from any transport (socket ack, REST body, thrown
// object) into { code, message, retryable, terminal }. null = not a refusal.
export const readSendRefusal = (response) => {
  if (!response || typeof response !== 'object') return null;
  const data = (response.data && typeof response.data === 'object') ? response.data : {};
  const refused = response.status === false || response.success === false
    || response.ok === false || Boolean(response.error);
  if (!refused) return null;
  const code = String(data.code || response.code || response.errorCode || '').toUpperCase() || null;
  const retryable = typeof data.retryable === 'boolean'
    ? data.retryable
    : (typeof response.retryable === 'boolean' ? response.retryable : null);
  return {
    code,
    message: data.message || response.message || (typeof response.error === 'string' ? response.error : null),
    retryable,
    terminal: (code && TERMINAL_MEDIA_SEND_CODES.has(code)) || retryable === false,
  };
};

const firstRemote = (...values) => values.map((v) => String(v || '')).find(isRemoteUrl) || '';

// The media reference a FORWARD must carry. A forward re-points at the file
// the server already holds — the ids are what the server checks; the URLs are
// only mirrors for older receivers and are never local file:// paths.
//
// Returns { ok, fields } — `fields` is spread into the send payload. ok=false
// means the message has nothing forwardable (no server id AND no remote URL:
// e.g. a own-device upload that never finished).
export const buildForwardMediaRef = (msg) => {
  const items = getMediaItems(msg);
  const meta = msg?.mediaMeta || msg?.payload?.mediaMeta || {};
  const mediaUrl = firstRemote(msg?.serverMediaUrl, msg?.mediaUrl, msg?.payload?.mediaUrl, msg?.previewUrl);
  const mediaThumbnailUrl = firstRemote(
    msg?.serverPreviewUrl, msg?.mediaThumbnailUrl, msg?.thumbnailUrl,
    msg?.payload?.mediaThumbnailUrl, msg?.payload?.thumbnailUrl,
  ) || mediaUrl;

  if (items.length > 1 || (items.length > 0 && String(msg?.type || msg?.mediaType || '').toLowerCase() === 'album')) {
    const wireItems = items
      .filter((item) => isServerMediaId(item?.mediaId))
      .map((item) => ({
        mediaId: String(item.mediaId),
        fileCategory: item.fileCategory || item.type || null,
        mediaUrl: firstRemote(item.mediaUrl, item.serverMediaUrl) || null,
        mediaThumbnailUrl: firstRemote(item.mediaThumbnailUrl, item.thumbnailUrl, item.mediaUrl) || null,
        mediaMeta: item.mediaMeta || {},
      }));
    if (!wireItems.length) return { ok: false, fields: {} };
    const first = wireItems[0];
    return {
      ok: true,
      fields: {
        messageType: wireItems.length > 1 ? 'album' : normaliseFileCategory(first.fileCategory),
        mediaGroupId: `mg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        mediaItems: wireItems,
        mediaId: first.mediaId,
        mediaUrl: first.mediaUrl || '',
        mediaThumbnailUrl: first.mediaThumbnailUrl || first.mediaUrl || '',
        mediaMeta: first.mediaMeta,
      },
    };
  }

  const single = items[0] || null;
  const mediaId = [msg?.mediaId, msg?.payload?.mediaId, meta?.mediaId, single?.mediaId].find(isServerMediaId);
  if (mediaId) {
    return {
      ok: true,
      fields: { mediaId: String(mediaId), mediaUrl, mediaThumbnailUrl, mediaMeta: meta },
    };
  }
  // No server id (old-server rows, business-template files): forward by URL
  // as before — the server decides; a refusal comes back as a terminal code.
  if (mediaUrl) return { ok: true, fields: { mediaUrl, mediaThumbnailUrl, mediaMeta: meta } };
  return { ok: false, fields: {} };
};

function normaliseFileCategory(value) {
  const type = String(value || '').toLowerCase();
  if (type === 'photo') return 'image';
  if (type === 'document') return 'file';
  return type || 'file';
}

export const normaliseOutboundType = normaliseFileCategory;

// ─── Receiver "File unavailable" state ──────────────────────────────────────
// The server marks a media message it can never serve with
// mediaStatus:"unavailable" + mediaUnavailableReason, /resolve answers
// `unavailable:{code,reason}`, and /download|/blob fail with an errorCode.
// All three collapse into one reason key that is stored in SQLite
// (media_status / media_unavailable_reason) and drives the bubble.

export const MEDIA_UNAVAILABLE_REASONS = {
  not_uploaded: "The sender's upload never finished",
  deleted: 'The file was deleted',
  lost: 'The file is missing from storage',
  expired: 'This file has expired',
};

const REASON_BY_CODE = {
  MEDIA_NOT_UPLOADED: 'not_uploaded',
  MEDIA_DELETED: 'deleted',
  MEDIA_LOST: 'lost',
  MEDIA_EXPIRED: 'expired',
};

export const normaliseUnavailableReason = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const byCode = REASON_BY_CODE[raw.toUpperCase()];
  if (byCode) return byCode;
  const key = raw.toLowerCase();
  if (key === 'legacy_expired') return 'expired';
  return MEDIA_UNAVAILABLE_REASONS[key] ? key : null;
};

export const unavailableReasonText = (reason) => (
  MEDIA_UNAVAILABLE_REASONS[normaliseUnavailableReason(reason)] || 'The file is no longer available'
);

// The server-side availability a message carries on the wire, or {} when it
// says nothing (a partial upsert must never wipe a stored state).
export const pickMediaAvailability = (src) => {
  if (!src || typeof src !== 'object') return {};
  const status = String(src.mediaStatus || src?.payload?.mediaStatus || '').toLowerCase();
  if (status === 'unavailable') {
    return {
      mediaStatus: 'unavailable',
      mediaUnavailableReason: normaliseUnavailableReason(
        src.mediaUnavailableReason || src?.payload?.mediaUnavailableReason,
      ),
    };
  }
  if (status === 'available') return { mediaStatus: 'available', mediaUnavailableReason: null };
  return {};
};

// An error that means "the server will never serve this file". Thrown by the
// download path with the reason key attached; the message keeps the words
// "media unavailable" so every existing classifier treats it as permanent.
export const makeMediaUnavailableError = (reason) => {
  const key = normaliseUnavailableReason(reason);
  const err = new Error(`media unavailable${key ? ` (${key})` : ''}`);
  err.mediaUnavailableReason = key;
  err.isMediaUnavailable = true;
  return err;
};

// Reason key from a /download or /blob error body, or null when the body is
// not one of the typed "file is gone" answers.
export const unavailableReasonFromBody = (body) => {
  if (!body || typeof body !== 'object') return null;
  const code = String(body.errorCode || body.code || body?.data?.errorCode || body?.data?.code || '').toUpperCase();
  return REASON_BY_CODE[code] || null;
};

// Logs must never carry a signed URL or token (server spec). The signature and
// credentials live in the query string, so drop it and keep the path, which is
// still enough to tell which object a log line is about.
export const redactUrls = (value) => {
  const text = typeof value === 'string' ? value : (() => {
    try { return JSON.stringify(value); } catch { return String(value); }
  })();
  return String(text ?? '').replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']*/gi, '$1?<redacted>');
};
