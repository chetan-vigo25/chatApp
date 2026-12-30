/**
 * Step 36 — hands the picked location from LocationPicker back to the chat that
 * opened it. The chat makes a requestId, opens the picker with it, and only
 * acts on a pick that carries the same id (a stale picker can't send into
 * another chat).
 */
import { DeviceEventEmitter } from 'react-native';

const EVENT = 'talkstry:location-picked';

export const newLocationRequestId = () => `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

/** pick: { requestId, latitude, longitude, kind: 'current'|'place', name?, address?, accuracy? } */
export const emitLocationPicked = (pick) => DeviceEventEmitter.emit(EVENT, pick);

/** Returns the unsubscribe function. */
export const onLocationPicked = (requestId, handler) => {
  const sub = DeviceEventEmitter.addListener(EVENT, (pick) => {
    if (pick && pick.requestId === requestId) handler(pick);
  });
  return () => sub.remove();
};

export default { newLocationRequestId, emitLocationPicked, onLocationPicked };
