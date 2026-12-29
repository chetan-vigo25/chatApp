import { useCallback, useEffect, useRef, useState } from 'react';
import { statusServices } from '../Redux/Services/Status/Status.Services';
import { DEFAULT_AUDIENCE, normalizeAudience } from '../utils/statusAudience';

/**
 * Audience state for posting / resharing a status (Step 23).
 * Loads the server-stored close friends list once on mount; saving the close
 * friends list goes to the server first and only then updates local state.
 */
export default function useStatusAudience(initialVisibility = 'contacts', { enabled = true } = {}) {
  const [audience, setAudience] = useState(() => normalizeAudience({
    ...DEFAULT_AUDIENCE,
    visibility: initialVisibility === 'all' ? 'all' : 'contacts',
  }));
  const [closeFriendsLoaded, setCloseFriendsLoaded] = useState(false);
  const loadedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  // `enabled` lets a screen defer the GET until its sheet is first opened.
  // The result is kept even if the sheet closes before it lands.
  useEffect(() => {
    if (!enabled || loadedRef.current) return;
    loadedRef.current = true;
    statusServices.getCloseFriends()
      .then((list) => {
        if (!mountedRef.current) return;
        setAudience((a) => normalizeAudience({ ...a, closeFriendIds: list }));
        setCloseFriendsLoaded(true);
      })
      .catch(() => {
        loadedRef.current = false; // try again next time the sheet opens
        if (mountedRef.current) setCloseFriendsLoaded(true);
      });
  }, [enabled]);

  const setVisibility = useCallback((visibility) => {
    setAudience((a) => normalizeAudience({ ...a, visibility }));
  }, []);

  /** Pick people for an option that has a list (except / only / closeFriends). */
  const setPeople = useCallback(async (option, userIds) => {
    let list = (userIds || []).map(String);
    if (option.id === 'closeFriends') list = await statusServices.setCloseFriends(list);
    setAudience((a) => normalizeAudience({ ...a, visibility: option.id, [option.listKey]: list }));
  }, []);

  return { audience, closeFriendsLoaded, setVisibility, setPeople };
}
