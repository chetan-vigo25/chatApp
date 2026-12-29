// In-chat search state (Step 25): text + type chip + date filter → server
// message:search, paged with nextBefore. Offline (or server unreachable) falls
// back to the messages saved on this phone.
//
// Never replaces the chat's `messages` — results are a separate list; picking
// one jumps the chat to it (ChatScreen: jumpToMessage + startPendingFocus).
import { useCallback, useEffect, useRef, useState } from 'react';
import ChatDatabase from '../services/ChatDatabase';
import { searchChatMessages } from '../services/chatSearchService';
import {
  buildSearchPayload, cleanSearchResults, hasSearchCriteria, localSearch, SEARCH_PAGE_LIMIT,
} from '../utils/chatSearch';

const TYPE_DEBOUNCE_MS = 300;
// A page can be all hidden rows (deleted for me / before Clear chat): fetch on
// a few more pages before showing "No messages found".
const MAX_EMPTY_PAGE_HOPS = 3;

export default function useChatSearch({ serverChatId, localChatId, myUserId, getLoadedMessages }) {
  const [query, setQuery] = useState('');
  const [type, setType] = useState(null);
  const [dateFilter, setDateFilter] = useState(null);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [offline, setOffline] = useState(false);
  const [searched, setSearched] = useState(false);

  const reqRef = useRef(0);
  const nextBeforeRef = useRef(null);
  const rowsRef = useRef([]);
  const mountedRef = useRef(true);
  const criteriaRef = useRef({ query: '', type: null, dateFilter: null });
  // Set true in the body too: Fast Refresh / StrictMode run the cleanup and
  // then the effect again on the same instance.
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const setRowsBoth = (list) => { rowsRef.current = list; setRows(list); };

  const runLocal = useCallback(async (crit, token) => {
    let clearedAt = 0;
    try { clearedAt = await ChatDatabase.getClearedAt(localChatId); } catch {}
    let source = [];
    const q = String(crit.query || '').trim();
    if (q && localChatId) {
      try { source = await ChatDatabase.searchMessages(localChatId, q, 300); } catch { source = []; }
    }
    if (!q) source = (typeof getLoadedMessages === 'function' ? getLoadedMessages() : []) || [];
    const list = localSearch(source, { ...crit, myUserId, clearedAt });
    if (!mountedRef.current || token !== reqRef.current) return;
    nextBeforeRef.current = null;
    setRowsBoth(list);
    setHasMore(false);
    setOffline(true);
  }, [localChatId, myUserId, getLoadedMessages]);

  // Fetch one server page (plus hops over all-hidden pages). Returns
  // { ok, rows, hasMore } without touching state.
  const fetchPage = useCallback(async (crit, before, existing) => {
    let clearedAt = 0;
    try { clearedAt = await ChatDatabase.getClearedAt(localChatId); } catch {}
    let cursor = before || null;
    let added = [];
    for (let hop = 0; hop <= MAX_EMPTY_PAGE_HOPS; hop += 1) {
      const payload = buildSearchPayload({
        chatId: serverChatId, ...crit, before: cursor, limit: SEARCH_PAGE_LIMIT, clearedAt,
      });
      if (!payload) return { ok: false };
      const res = await searchChatMessages(payload);
      if (!res.ok) return { ok: false, offline: res.offline || res.timeout };
      added = added.concat(cleanSearchResults(res.results, {
        myUserId, clearedAt, existing: existing.concat(added),
      }));
      cursor = res.nextBefore;
      if (added.length > 0 || !res.hasMore || !cursor) {
        return { ok: true, rows: added, hasMore: Boolean(res.hasMore && cursor), nextBefore: cursor };
      }
    }
    return { ok: true, rows: added, hasMore: Boolean(cursor), nextBefore: cursor };
  }, [serverChatId, localChatId, myUserId]);

  const run = useCallback(async (crit) => {
    const token = ++reqRef.current;
    if (!hasSearchCriteria(crit)) {
      nextBeforeRef.current = null;
      setRowsBoth([]);
      setHasMore(false);
      setLoading(false);
      setSearched(false);
      setOffline(false);
      return;
    }
    setLoading(true);
    const res = await fetchPage(crit, null, []);
    if (!mountedRef.current || token !== reqRef.current) return;
    if (res.ok) {
      nextBeforeRef.current = res.nextBefore;
      setRowsBoth(res.rows);
      setHasMore(res.hasMore);
      setOffline(false);
    } else {
      await runLocal(crit, token);
    }
    if (!mountedRef.current || token !== reqRef.current) return;
    setSearched(true);
    setLoading(false);
  }, [fetchPage, runLocal]);

  // Text: debounced. Chips / date: immediate.
  const debounceRef = useRef(null);
  useEffect(() => () => { if (debounceRef.current) clearTimeout(debounceRef.current); }, []);
  const schedule = useCallback((crit, immediate) => {
    criteriaRef.current = crit;
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (immediate) { run(crit); return; }
    if (hasSearchCriteria(crit)) setLoading(true);
    debounceRef.current = setTimeout(() => { debounceRef.current = null; run(criteriaRef.current); }, TYPE_DEBOUNCE_MS);
  }, [run]);

  const onChangeQuery = useCallback((q) => {
    setQuery(q);
    schedule({ ...criteriaRef.current, query: q }, false);
  }, [schedule]);
  const onChangeType = useCallback((t) => {
    setType(t);
    schedule({ ...criteriaRef.current, type: t }, true);
  }, [schedule]);
  const onChangeDate = useCallback((f) => {
    setDateFilter(f);
    schedule({ ...criteriaRef.current, dateFilter: f }, true);
  }, [schedule]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore || !nextBeforeRef.current) return;
    const token = reqRef.current;
    setLoadingMore(true);
    const res = await fetchPage(criteriaRef.current, nextBeforeRef.current, rowsRef.current);
    if (!mountedRef.current || token !== reqRef.current) return;
    if (res.ok) {
      nextBeforeRef.current = res.nextBefore;
      setRowsBoth(rowsRef.current.concat(res.rows));
      setHasMore(res.hasMore);
    }
    setLoadingMore(false);
  }, [loading, loadingMore, hasMore, fetchPage]);

  const reset = useCallback(() => {
    reqRef.current += 1;
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null; }
    criteriaRef.current = { query: '', type: null, dateFilter: null };
    nextBeforeRef.current = null;
    setQuery(''); setType(null); setDateFilter(null);
    setRowsBoth([]); setHasMore(false); setLoading(false); setLoadingMore(false);
    setSearched(false); setOffline(false);
  }, []);

  // Re-run the current criteria (e.g. "Retry" after coming back online).
  const retry = useCallback(() => run(criteriaRef.current), [run]);

  return {
    query, type, dateFilter, rows, loading, loadingMore, hasMore, offline, searched,
    hasCriteria: hasSearchCriteria({ query, type, dateFilter }),
    onChangeQuery, onChangeType, onChangeDate, loadMore, reset, retry,
  };
}
