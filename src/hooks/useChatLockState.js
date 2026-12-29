/**
 * Re-renders on chat-lock changes and says whether a chat's content may be
 * shown here: false while it is locked and not opened this session (Step 30).
 */
import { useSyncExternalStore } from 'react';
import { isChatLocked, isChatUnlocked, subscribeChatLocks } from '../services/chatLockStore';

let version = 0;
const subscribe = (cb) => subscribeChatLocks(() => { version += 1; cb(); });
const getVersion = () => version;

export default function useChatLockState(...chatIds) {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const ids = chatIds.filter(Boolean).map(String);
  const lockedId = ids.find((id) => isChatLocked(id)) || null;
  return {
    locked: Boolean(lockedId),
    hidden: Boolean(lockedId && !isChatUnlocked(lockedId)),
  };
}
