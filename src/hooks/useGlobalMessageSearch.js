// Chat-list "Messages" search (Step 26): text and/or type/date filters across
// every chat via message:search:global, paged with nextBefore. Criteria are
// owned by the caller (the chat list's search bar + chips). Offline (or server
// unreachable) falls back to messages saved on this phone.
import { useCallback, useEffect, useRef, useState } from 'react';
import ChatDatabase from '../services/ChatDatabase';
import { searchAllChats } from '../services/chatSearchService';
import { isChatLocked } from '../services/chatLockStore';
import {
  buildGlobalSearchPayload, cleanGlobalResults, hasSearchCriteria, localSearch, SEARCH_PAGE_LIMIT,
} from '../utils/chatSearch';

const DEBOUNCE_MS = 300;
const MAX_EMPTY_PAGE_HOPS = 3;

// chatId → cleared-at ms, read once per chat per hook instance.
const loadClearedAt = async (rows, cache) => {
  const ids = new Set();
  rows.forEach((m) => {
    if (m?.chatId) ids.add(String(m.chatId));
    if (m?.groupId) ids.add(String(m.groupId?._id || m.groupId));
  });
  for (const id of ids) {
    if (cache[id] !== undefined) continue;
    try { cache[id] = Number(await ChatDatabase.getClearedAt(id)) || 0; } catch { cache[id] = 0; }
  }
  return cache;
};

export default function useGlobalMessageSearch({ query, type, dateFilter, enabled = true, myUserId, isGroupChatId }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [offline, setOffline] = useState(false);
  const [searched, setSearched] = useState(false);

  const reqRef = useRef(0);
  const nextBeforeRef = useRef(null);
  const rowsRef = useRef([]);
  const clearedRef = useRef({});
  const mountedRef = useRef(true);
  // Set true in the body too: Fast Refresh runs the cleanup and then the effect again.
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  // Locked chats (Step 30) never show here: the server already leaves them out
  // of message:search:global; this also covers the offline SQLite scan and a
  // chat locked while results were on screen.
  const setRowsBoth = (list) => {
    const visible = (list || []).filter((r) => !isChatLocked(r?.chatId) && !isChatLocked(r?.groupId));
    rowsRef.current = visible;
    setRows(visible);
  };

  const crit = { query, type, dateFilter };
  const active = enabled && hasSearchCriteria(crit);
  const critKey = active ? JSON.stringify([String(query || '').trim(), type || null, dateFilter || null]) : '';

  const fetchPage = useCallback(async (c, before, existing) => {
    let cursor = before || null;
    let added = [];
    for (let hop = 0; hop <= MAX_EMPTY_PAGE_HOPS; hop += 1) {
      const res = await searchAllChats(buildGlobalSearchPayload({ ...c, before: cursor, limit: SEARCH_PAGE_LIMIT }));
      if (!res.ok) return { ok: false };
      await loadClearedAt(res.results, clearedRef.current);
      added = added.concat(cleanGlobalResults(res.results, {
        myUserId, clearedAtByChat: clearedRef.current, existing: existing.concat(added),
      }));
      cursor = res.nextBefore;
      if (added.length > 0 || !res.hasMore || !cursor) {
        return { ok: true, rows: added, hasMore: Boolean(res.hasMore && cursor), nextBefore: cursor };
      }
    }
    return { ok: true, rows: added, hasMore: Boolean(cursor), nextBefore: cursor };
  }, [myUserId]);

  const runLocal = useCallback(async (c) => {
    const q = String(c.query || '').trim();
    if (!q) return []; // filter-only offline: nothing loaded app-wide to scan
    let source = [];
    try { source = await ChatDatabase.searchAllMessages(q, 300); } catch { source = []; }
    // localSearch does the type/date filter; per-chat clears applied here.
    await loadClearedAt(source, clearedRef.current);
    const list = localSearch(source, { ...c, myUserId })
      .map((row, i) => {
        const src = source.find((m) => String(m.serverMessageId || m.messageId || m.id || m.tempId || '') === row.id) || {};
        const chatId = src.chatId ? String(src.chatId) : null;
        const group = typeof isGroupChatId === 'function' && chatId ? isGroupChatId(chatId) : false;
        return { ...row, chatId, groupId: group ? chatId : null, isGroup: group, chatType: group ? 'group' : 'private', _i: i };
      })
      .filter((row) => {
        const cleared = Number(clearedRef.current[row.chatId] || 0);
        return !(cleared && row.createdAt && row.createdAt <= cleared);
      });
    return list;
  }, [myUserId, isGroupChatId]);

  useEffect(() => {
    const token = ++reqRef.current;
    if (!active) {
      nextBeforeRef.current = null;
      setRowsBoth([]); setHasMore(false); setLoading(false); setSearched(false); setOffline(false);
      return undefined;
    }
    setLoading(true);
    const c = { query, type, dateFilter };
    const t = setTimeout(async () => {
      const res = await fetchPage(c, null, []);
      if (!mountedRef.current || token !== reqRef.current) return;
      if (res.ok) {
        nextBeforeRef.current = res.nextBefore;
        setRowsBoth(res.rows); setHasMore(res.hasMore); setOffline(false);
      } else {
        const list = await runLocal(c);
        if (!mountedRef.current || token !== reqRef.current) return;
        nextBeforeRef.current = null;
        setRowsBoth(list); setHasMore(false); setOffline(true);
      }
      setSearched(true);
      setLoading(false);
    }, DEBOUNCE_MS);
    return () => clearTimeout(t);
    // critKey captures query/type/dateFilter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [critKey, fetchPage, runLocal]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore || !nextBeforeRef.current) return;
    const token = reqRef.current;
    setLoadingMore(true);
    const res = await fetchPage({ query, type, dateFilter }, nextBeforeRef.current, rowsRef.current);
    if (!mountedRef.current || token !== reqRef.current) return;
    if (res.ok) {
      nextBeforeRef.current = res.nextBefore;
      setRowsBoth(rowsRef.current.concat(res.rows));
      setHasMore(res.hasMore);
    }
    setLoadingMore(false);
  }, [loading, loadingMore, hasMore, fetchPage, query, type, dateFilter]);

  return { active, rows, loading, loadingMore, hasMore, offline, searched, loadMore };
}
