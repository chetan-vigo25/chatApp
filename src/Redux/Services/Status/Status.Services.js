import { apiCall, apiCallForm } from '../../../Config/Https';
import { Alert } from 'react-native';

const showToast = (msg) => { if (msg) Alert.alert('', msg); };
// eslint-disable-next-line no-console
const devLog = (...args) => { if (__DEV__) console.log(...args); };
const BASE = 'user/status';

export const statusServices = {
  // ── CRUD ───────────────────────────────────────────────────────────────────

  async createStatus(data) {
    const response = await apiCall('POST', `${BASE}/create`, data);
    if (response?.statusCode === 200) return response;
    showToast(response?.message || 'Failed to create status');
    return Promise.reject(response?.message);
  },

  async getMyStatuses() {
    try {
      const response = await apiCall('POST', `${BASE}/my`, {}, { silent: true });
      if (response?.statusCode === 200) return response;
      return { data: [] };
    } catch (err) {
      devLog('[getMyStatuses] silent failure:', err?.code || err?.message);
      return { data: [] };
    }
  },

  /** Feed — contacts, grouped, Redis-cached 60 s.
   * Silent on error: background fetch, no user-facing alert on transient network failures. */
  async getStatusFeed() {
    try {
      const response = await apiCall('GET', `${BASE}/feed`, {}, { timeout: 30000, silent: true });
      if (response?.statusCode === 200) return response;
      return { data: [] };
    } catch (err) {
      devLog('[getStatusFeed] silent failure:', err?.code || err?.message);
      return { data: [] };
    }
  },

  async getContactStatuses() {
    return this.getStatusFeed();
  },

  /** Official application broadcast updates — visible to every user.
   * Silent on error: background fetch, no user-facing alert. */
  async getBroadcasts() {
    try {
      const response = await apiCall('GET', `${BASE}/broadcasts`, {}, { timeout: 30000, silent: true });
      if (response?.statusCode === 200) return response;
      return { data: { broadcasts: [] } };
    } catch (err) {
      devLog('[getBroadcasts] silent failure:', err?.code || err?.message);
      return { data: { broadcasts: [] } };
    }
  },

  async getStatusById(statusId) {
    try {
      const response = await apiCall('GET', `${BASE}/${statusId}`, {}, { silent: true });
      if (response?.statusCode === 200) return response;
      return null;
    } catch (err) {
      devLog('[getStatusById] silent failure:', err?.code || err?.message);
      return null;
    }
  },

  async deleteStatus(statusId) {
    const response = await apiCall('POST', `${BASE}/delete`, { statusId });
    if (response?.statusCode === 200) return response;
    showToast(response?.message || 'Failed to delete');
    return Promise.reject(response?.message);
  },

  // ── Link preview (server-side OG scrape) ──────────────────────────────────
  /**
   * Server-side OG fetch. Backend always responds 200 with a fallback
   * `{ title: url, ... }` even on failure, so this never rejects on UX paths.
   */
  async fetchLinkPreview(url) {
    try {
      const response = await apiCall(
        'GET',
        `${BASE}/link-preview?url=${encodeURIComponent(url)}`,
        {},
        { silent: true, timeout: 12000 }
      );
      if (response?.statusCode === 200) return response?.data || null;
      return null;
    } catch {
      return null;
    }
  },

  // ── Settings (public read-only) ────────────────────────────────────────────

  /**
   * Fetch the public status settings (driven by the admin DB row).
   * Backend always responds with sane defaults — never null fields.
   * Silent: this runs on boot and must not toast.
   */
  async getStatusSettings() {
    try {
      const response = await apiCall('GET', `${BASE}/settings`, {}, { silent: true });
      if (response?.statusCode === 200) return response;
      return null;
    } catch (err) {
      return null;
    }
  },

  // ── Media upload (batch) ───────────────────────────────────────────────────

  /**
   * Upload 1–10 files. Accepts a FormData with field name 'files' or 'file'.
   * Optional `{ signal, onProgress, timeoutMs }` for cancellation, byte-level
   * progress, and overriding the default upload timeout (300s — videos can be
   * large and slow to upload on mobile networks).
   */
  async uploadStatusMedia(formData, opts = {}) {
    const { signal, onProgress, timeoutMs = 300000 } = opts;
    const response = await apiCallForm('POST', `${BASE}/upload-media`, formData, {
      timeout: timeoutMs,
      signal,
      onUploadProgress: typeof onProgress === 'function'
        ? (evt) => {
            if (!evt || !evt.total) return;
            const percent = Math.min(100, Math.round((evt.loaded / evt.total) * 100));
            try { onProgress(percent, evt.loaded, evt.total); } catch {}
          }
        : undefined,
    });
    if (response?.statusCode === 200) return response;
    return Promise.reject(response?.message || 'Upload failed');
  },

  // ── Interactions ──────────────────────────────────────────────────────────

  async viewStatus(statusId) {
    try {
      const response = await apiCall('POST', `${BASE}/${statusId}/view`, {}, { silent: true });
      if (response?.statusCode === 200) return response;
      return Promise.reject(response?.message);
    } catch (err) {
      devLog('[viewStatus] silent failure:', err?.code || err?.message);
      return Promise.reject(err);
    }
  },

  async reactToStatus(statusId, reactionType) {
    try {
      const response = await apiCall('POST', `${BASE}/${statusId}/react`, { reactionType }, { silent: true });
      if (response?.statusCode === 200) return response;
      return Promise.reject(response?.message);
    } catch (err) {
      devLog('[reactToStatus] silent failure:', err?.code || err?.message);
      return Promise.reject(err);
    }
  },

  async replyToStatus(statusId, message) {
    // Client-generated idempotency key: the server keys the chat message on
    // (chatId, clientMessageId), so a network retry of this POST can never
    // create a duplicate reply bubble. Without it the server derived one from
    // Date.now(), which differs per attempt.
    const clientMessageId = `status-reply-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const response = await apiCall('POST', `${BASE}/${statusId}/reply`, { message, clientMessageId });
    if (response?.statusCode === 200) return response;
    showToast(response?.message || 'Failed to send reply');
    return Promise.reject(response?.message);
  },

  async reportStatus(statusId, reason, details = '') {
    const response = await apiCall('POST', `${BASE}/${statusId}/report`, { reason, details });
    if (response?.statusCode === 200) return response;
    return Promise.reject(response?.message);
  },

  async hideStatus(statusId) {
    const response = await apiCall('POST', `${BASE}/${statusId}/hide`);
    if (response?.statusCode === 200) return response;
    return Promise.reject(response?.message);
  },

  async downloadStatus(statusId) {
    const response = await apiCall('GET', `${BASE}/${statusId}/download`);
    if (response?.statusCode === 200) return response;
    return Promise.reject(response?.message);
  },

  /** Post someone else's status (allowSharing:true) to my own status.
   *  body = { visibility, onlyUserIds?, excludeUserIds?, allowSharing, caption? } */
  async reshareStatus(statusId, body) {
    const response = await apiCall('POST', `${BASE}/${statusId}/reshare`, body, { silent: true });
    if (response?.statusCode === 200) return response;
    return Promise.reject(response?.message || "Couldn't share this status");
  },

  // ── Close friends (stored on the server; visibility 'closeFriends' uses it) ──

  async getCloseFriends() {
    const response = await apiCall('GET', `${BASE}/close-friends`, {}, { silent: true });
    if (response?.statusCode === 200) {
      const list = response?.data?.userIds;
      return Array.isArray(list) ? list.map(String) : [];
    }
    return Promise.reject(response?.message || "Couldn't load close friends");
  },

  async setCloseFriends(userIds) {
    const response = await apiCall('POST', `${BASE}/close-friends`, { userIds }, { silent: true });
    if (response?.statusCode === 200) {
      const list = response?.data?.userIds;
      return Array.isArray(list) ? list.map(String) : (userIds || []).map(String);
    }
    return Promise.reject(response?.message || "Couldn't save the list");
  },

  async shareStatus(statusId, targetChatIds) {
    const response = await apiCall('POST', `${BASE}/${statusId}/share`, { targetChatIds });
    if (response?.statusCode === 200) return response;
    return Promise.reject(response?.message);
  },

  // ── Viewers (owner only) ───────────────────────────────────────────────────

  async getStatusViewers(statusId) {
    try {
      const response = await apiCall('POST', `${BASE}/viewers`, { statusId }, { silent: true });
      if (response?.statusCode === 200) return response;
      return { data: { viewCount: 0, viewers: [] } };
    } catch (err) {
      devLog('[getStatusViewers] silent failure:', err?.code || err?.message);
      return { data: { viewCount: 0, viewers: [] } };
    }
  },

  // ── Likers (owner only) ────────────────────────────────────────────────────

  async getStatusLikers(statusId) {
    try {
      const response = await apiCall('GET', `${BASE}/${statusId}/likes`, {}, { silent: true });
      if (response?.statusCode === 200) return response;
      return { data: { likedBy: [], total: 0 } };
    } catch (err) {
      devLog('[getStatusLikers] silent failure:', err?.code || err?.message);
      return { data: { likedBy: [], total: 0 } };
    }
  },
};
