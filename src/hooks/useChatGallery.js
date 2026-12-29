// Step 27: one chat's Media / Docs / Links from the server (message:search,
// type media | document | link). One request per page — never polled. The
// first page is reloaded only when something can have changed it: a message
// with a file or a link arrives in this chat, a message of this chat is
// deleted/hidden/edited, the chat is cleared, or the socket reconnects.
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchGalleryPage } from '../services/chatSearchService';
import { getSocket, subscribeSocketState } from '../Redux/Services/Socket/socket';
import {
  buildGalleryPayload, explodeGalleryResults, galleryEventInfo, normaliseCounts, GALLERY_PAGE_LIMIT,
} from '../utils/mediaGallery';

const NEW_EVENTS = ['message:new', 'group:message:new', 'message:received', 'group:message:received', 'message:edited'];
const GONE_EVENTS = [
  'message:deleted', 'message:delete:everyone', 'message:hidden', 'group:message:deleted',
  'chat:cleared', 'chat:cleared:me', 'chat:cleared:everyone', 'message:clear:history', 'group:message:clear:history',
];
const RELOAD_DEBOUNCE_MS = 700;
// Empty pages in a row the hook walks through before stopping (a page of
// links-only results can explode to nothing for the media tab only in theory,
// but an album-only page with no wanted category can).
const MAX_EMPTY_HOPS = 3;

export default function useChatGallery({ chatId, tab = 'media', myUserId = null, enabled = true, limit = GALLERY_PAGE_LIMIT, live = true } = {}) {
  const [items, setItems] = useState([]);
  const [counts, setCounts] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const mountedRef = useRef(false);
  const reqRef = useRef(0);
  const nextBeforeRef = useRef(null);
  const itemsRef = useRef([]);
  const critRef = useRef({ chatId, tab, myUserId, limit });
  critRef.current = { chatId, tab, myUserId, limit };

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const setItemsBoth = (list) => { itemsRef.current = list; setItems(list); };

  // One page (hopping over pages that give no item for this tab).
  const fetchPage = useCallback(async (before, existing, withCounts) => {
    const c = critRef.current;
    let cursor = before;
    let collected = [];
    let more = false;
    let cnt = null;
    for (let hop = 0; hop <= MAX_EMPTY_HOPS; hop += 1) {
      const payload = buildGalleryPayload({ chatId: c.chatId, tab: c.tab, before: cursor, counts: withCounts && hop === 0, limit: c.limit });
      if (!payload) return { ok: false };
      // eslint-disable-next-line no-await-in-loop
      const res = await fetchGalleryPage(payload);
      if (!res.ok) return res;
      if (withCounts && hop === 0) cnt = normaliseCounts(res.counts);
      collected = collected.concat(explodeGalleryResults(res.results, {
        tab: c.tab, myUserId: c.myUserId, existing: existing.concat(collected),
      }));
      more = res.hasMore;
      cursor = res.nextBefore;
      if (collected.length || !more || c.limit < GALLERY_PAGE_LIMIT) break;
    }
    return { ok: true, items: collected, hasMore: more, nextBefore: cursor, counts: cnt };
  }, []);

  const reload = useCallback(async ({ quiet = false } = {}) => {
    const token = ++reqRef.current;
    if (!critRef.current.chatId) return;
    if (!quiet) setLoading(true);
    const res = await fetchPage(null, [], true);
    if (!mountedRef.current || token !== reqRef.current) return;
    if (res.ok) {
      nextBeforeRef.current = res.nextBefore;
      setItemsBoth(res.items);
      setHasMore(res.hasMore && critRef.current.limit >= GALLERY_PAGE_LIMIT);
      if (res.counts) setCounts(res.counts);
      setFailed(false);
    } else if (!quiet) {
      setFailed(true);
    }
    setLoaded(true);
    setLoading(false);
  }, [fetchPage]);

  useEffect(() => {
    reqRef.current += 1;
    nextBeforeRef.current = null;
    setItemsBoth([]);
    setHasMore(false);
    setLoaded(false);
    setFailed(false);
    if (!enabled || !chatId) { setLoading(false); return; }
    reload();
  }, [chatId, tab, enabled, myUserId, limit, reload]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMore || !hasMore || !nextBeforeRef.current) return;
    const token = reqRef.current;
    setLoadingMore(true);
    const res = await fetchPage(nextBeforeRef.current, itemsRef.current, false);
    if (!mountedRef.current || token !== reqRef.current) return;
    if (res.ok) {
      nextBeforeRef.current = res.nextBefore;
      setItemsBoth(itemsRef.current.concat(res.items));
      setHasMore(res.hasMore);
    }
    setLoadingMore(false);
  }, [loading, loadingMore, hasMore, fetchPage]);

  // ── live: reload the first page on events that can change it ──
  const reloadTimerRef = useRef(null);
  const scheduleReload = useCallback(() => {
    if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
    reloadTimerRef.current = setTimeout(() => {
      reloadTimerRef.current = null;
      if (mountedRef.current) reload({ quiet: true });
    }, RELOAD_DEBOUNCE_MS);
  }, [reload]);

  useEffect(() => {
    if (!enabled || !chatId || !live) return undefined;
    const mine = String(chatId);
    const touchesChat = (info) => info.chatIds.includes(mine);
    const onNew = (payload) => {
      const info = galleryEventInfo(payload);
      if (touchesChat(info) && info.relevant) scheduleReload();
    };
    const onGone = (payload) => {
      const info = galleryEventInfo(payload);
      if (touchesChat(info)) { scheduleReload(); return; }
      // Some delete events carry only the message id.
      if (!info.chatIds.length && info.messageId && itemsRef.current.some((x) => x.messageId === info.messageId || x.serverId === info.messageId)) {
        scheduleReload();
      }
    };
    let sock = null;
    const attach = () => {
      const s = getSocket();
      if (!s || s === sock) return;
      detach();
      sock = s;
      NEW_EVENTS.forEach((e) => s.on(e, onNew));
      GONE_EVENTS.forEach((e) => s.on(e, onGone));
    };
    const detach = () => {
      if (!sock) return;
      NEW_EVENTS.forEach((e) => sock.off(e, onNew));
      GONE_EVENTS.forEach((e) => sock.off(e, onGone));
      sock = null;
    };
    attach();
    let lastConnectedAt = null;
    const unsub = subscribeSocketState((st) => {
      if (!st?.connected) return;
      attach(); // the socket object can be a new one after a reconnect
      if (lastConnectedAt != null && st.lastConnectedAt !== lastConnectedAt) scheduleReload();
      lastConnectedAt = st.lastConnectedAt;
    });
    return () => {
      unsub();
      detach();
      if (reloadTimerRef.current) { clearTimeout(reloadTimerRef.current); reloadTimerRef.current = null; }
    };
  }, [chatId, enabled, live, scheduleReload]);

  return { items, counts, loading, loadingMore, hasMore, failed, loaded, loadMore, reload };
}
