import { useSyncExternalStore } from 'react';

// Voice-note playback status (isPlaying / position / duration) ticks every
// 60ms. Kept OUT of ChatScreen state on purpose: as screen state every tick
// rebuilt renderItem and re-rendered the whole message FlatList ~16×/s, whose
// componentDidUpdate cell update chained into "Maximum update depth exceeded"
// and janked scrolling while a note played. Only the playing bubble
// subscribes (VoiceNoteLive), so a tick re-renders just that bubble.
const EMPTY = Object.freeze({});
let status = EMPTY;
const listeners = new Set();

export const audioPlaybackStore = {
  get: () => status,
  set: (next) => {
    const value = next || EMPTY;
    if (
      value.isPlaying === status.isPlaying
      && value.positionMillis === status.positionMillis
      && value.durationMillis === status.durationMillis
      && value.didJustFinish === status.didJustFinish
    ) return;
    status = value;
    listeners.forEach((fn) => { try { fn(); } catch { /* listener errors never break playback */ } });
  },
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

const subscribeNoop = () => () => {};
const getEmpty = () => EMPTY;

/** Render-prop: `active` bubbles get live status, every other bubble a static empty one. */
export function VoiceNoteLive({ active, children }) {
  const live = useSyncExternalStore(
    active ? audioPlaybackStore.subscribe : subscribeNoop,
    active ? audioPlaybackStore.get : getEmpty,
  );
  return children(active ? live : EMPTY);
}
