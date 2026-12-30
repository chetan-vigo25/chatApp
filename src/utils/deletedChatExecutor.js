import ChatDatabase from '../services/ChatDatabase';
import ChatCache from '../services/ChatCache';
import { apiCall } from '../Config/Https';

const normalizeId = (id) => (id == null ? '' : String(id));

// Runs the pre-armed "deleted chats password" purge. Unlike the per-chat
// "clear" endpoints (which keep the chat row in the list), this uses the bulk
// DELETE endpoints so the selected chats are REMOVED from the chat list:
//   - scope 'me'       → user/chat/delete/bulk          (removes only my row)
//   - scope 'everyone' → user/chat/delete/bulk/everyone (removes BOTH sides'
//                        rows; the peer is notified over the socket so the chat
//                        leaves their list too)
// After the server confirms which chats were deleted, the same per-chat local
// cleanup ChatList uses runs (SQLite messages + tombstone + chat row delete +
// in-memory cache), and onChatDeleted(chatId) is invoked so the caller can drop
// the row from the in-memory realtime list immediately.
//
// onProgress(done, total) is invoked around the local cleanup loop.
//
// Phase 10 Step 2 — `all`: the account setting deleteAllChats is on. The server
// then deletes EVERY chat the user has at that moment (right after a correct
// password), whatever is in chatIds, and lists them all in deletedChatIds. So
// an empty list is not a reason to stop, and the local cleanup must follow
// deletedChatIds, not the ids we sent.
//
// Returns { ok, total, failures, deleted, deletedChatIds }. `ok` is false when
// the request failed — the caller must then keep the password.
const PURGE_TIMEOUT_MS = 120000;

export async function executeDeletedChatPurge({ chatIds, scope, all = false, onProgress, onChatDeleted } = {}) {
  const ids = Array.from(new Set((Array.isArray(chatIds) ? chatIds : []).map(normalizeId).filter(Boolean)));
  const wantAll = all === true;
  if (!wantAll && ids.length === 0) return { ok: true, total: 0, failures: 0, deleted: 0, deletedChatIds: [] };

  const endpoint = scope === 'everyone' ? 'user/chat/delete/bulk/everyone' : 'user/chat/delete/bulk';
  const body = wantAll ? { all: true, ...(ids.length ? { chatIds: ids } : {}) } : { chatIds: ids };
  const failedResult = { ok: false, total: ids.length, failures: ids.length, deleted: 0, deletedChatIds: [] };

  let deletedChatIds = [];
  let failures = 0;
  try {
    const response = await apiCall('POST', endpoint, body, { timeout: PURGE_TIMEOUT_MS });
    const failed = !response || (
      response.success === false ||
      response.status === false ||
      response.ok === false ||
      response.error
    );
    if (failed) return failedResult;
    const data = response?.data || {};
    if (Array.isArray(data.deletedChatIds)) {
      deletedChatIds = data.deletedChatIds.map(normalizeId).filter(Boolean);
    } else {
      deletedChatIds = wantAll ? [] : ids;
    }
    failures = Array.isArray(data.failed)
      ? data.failed.length
      : (wantAll ? 0 : Math.max(0, ids.length - deletedChatIds.length));
  } catch {
    // Server call failed entirely — nothing was deleted server-side.
    return failedResult;
  }

  // Local cleanup — ONLY for chats the server actually deleted.
  for (let i = 0; i < deletedChatIds.length; i++) {
    const chatId = deletedChatIds[i];
    if (typeof onProgress === 'function') onProgress(i, deletedChatIds.length);
    try { await ChatDatabase.clearChat(chatId, Date.now()); } catch {}
    try { await ChatDatabase.deleteChatRow(chatId); } catch {}
    try { ChatCache.clearMessages(chatId); } catch {}
    try { ChatCache.removeChat(chatId); } catch {}
    // Drop the row from the in-memory realtime list right away.
    try { if (typeof onChatDeleted === 'function') onChatDeleted(chatId); } catch {}
  }

  if (typeof onProgress === 'function') onProgress(deletedChatIds.length, deletedChatIds.length);
  return { ok: true, total: wantAll ? deletedChatIds.length : ids.length, failures, deleted: deletedChatIds.length, deletedChatIds };
}
