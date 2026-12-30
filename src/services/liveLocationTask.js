/**
 * The background location task for live-location sharing.
 *
 * TaskManager tasks must be defined at module scope, before the app tree
 * mounts (index.js imports this file first-thing), so the OS can deliver
 * locations whenever the task runs. The task itself only forwards the newest
 * fix to whatever services/liveLocationShare registered; that module owns the
 * shares, the throttling and the socket.
 */
export const LIVE_LOCATION_TASK = 'talkstry-live-location';

let handler = null;

/** liveLocationShare registers its fix handler here. */
export const setLiveLocationTaskHandler = (fn) => { handler = typeof fn === 'function' ? fn : null; };

// Lazy + guarded: a binary built before expo-task-manager was added has no
// native module, and a top-level import would crash the app at launch.
let available = false;
/** True when this binary has expo-task-manager (the task got defined). */
export const isLiveLocationTaskAvailable = () => available;
try {
  const TaskManager = require('expo-task-manager');
  TaskManager.defineTask(LIVE_LOCATION_TASK, ({ data, error }) => {
    if (error) return;
    const locations = Array.isArray(data?.locations) ? data.locations : [];
    if (!locations.length || !handler) return;
    // Newest last; one fix per batch is enough for the share throttle.
    try { handler(locations[locations.length - 1]); } catch (_) { /* never throw out of a task */ }
  });
  available = true;
} catch (_) {
  // expo-task-manager missing in this binary (old build): foreground-only sharing.
}

export default { LIVE_LOCATION_TASK, setLiveLocationTaskHandler, isLiveLocationTaskAvailable };
