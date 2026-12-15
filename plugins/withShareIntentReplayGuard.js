/**
 * Expo config plugin: stop Android from REPLAYING an old share into TalksTry.
 *
 * THE BUG (seen 2026-12-15 on A063, Android 15):
 *   Share a photo into TalksTry → send it → leave the app. Later, open TalksTry
 *   from Recents (or from the launcher after the process was killed) and the
 *   "Send to…" picker opens AGAIN with the same photo. One tap later it is sent
 *   a second time (the duplicate WA0004 / bathroom photo in the self chat).
 *
 * WHY: a task remembers the intent that started it. When that was a share,
 * Android hands the same ACTION_SEND back to MainActivity.onCreate when it
 *   - relaunches the task from Recents (flag FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY), or
 *   - recreates the activity after its process died (savedInstanceState != null).
 * expo-share-intent's lifecycle listener reads activity.intent in onCreate and
 * cannot tell a replay from a new share, so it reports it to JS as new.
 *
 * FIX: before super.onCreate, turn a replayed share into a plain launcher intent:
 *   - from Recents → always a replay;
 *   - recreated after process death → a replay only when it is the SAME share
 *     we already handed on (fingerprint kept in SharedPreferences), so a genuinely
 *     new share that happens to land on a recreated activity is never dropped.
 * Every share handed on from onCreate records its fingerprint. Shares that arrive
 * via onNewIntent need none: a replay is always the task's ORIGINAL (onCreate)
 * intent, never a later onNewIntent one.
 *
 * Idempotent: re-running prebuild (or this plugin) will not double-insert.
 * Mirror of the hand-applied code in android/app/src/main/java/.../MainActivity.kt
 * (android/ is gitignored; EAS builds regenerate it from this plugin).
 */
const { withMainActivity } = require('@expo/config-plugins');

const MARKER = 'dropReplayedShareIntent';

const HELPERS = `
  /**
   * Android hands a task's ORIGINAL launch intent back when the task is reopened
   * from Recents or recreated after its process died. For a task started by a
   * share that is the old ACTION_SEND, which expo-share-intent would report as a
   * NEW share (picker opens again → duplicate send). Replace such a replay with a
   * plain launcher intent before anything reads it. See
   * plugins/withShareIntentReplayGuard.js.
   */
  private fun dropReplayedShareIntent(savedInstanceState: Bundle?) {
    val current = intent ?: return
    if (!isShareIntent(current)) return
    val fromHistory = (current.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    val sameAsHandled = savedInstanceState != null &&
      shareFingerprint(current) == getSharedPreferences(SHARE_PREFS, MODE_PRIVATE).getString(SHARE_LAST_KEY, null)
    if (fromHistory || sameAsHandled) {
      android.util.Log.i("ShareReplayGuard", "dropped replayed share (fromHistory=$fromHistory, recreated=$sameAsHandled)")
      intent = Intent(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_LAUNCHER)
        setPackage(packageName)
      }
    } else {
      rememberShare(current)
    }
  }

  private fun isShareIntent(i: Intent): Boolean =
    i.action == Intent.ACTION_SEND || i.action == Intent.ACTION_SEND_MULTIPLE

  private fun rememberShare(i: Intent) {
    if (!isShareIntent(i)) return
    getSharedPreferences(SHARE_PREFS, MODE_PRIVATE).edit()
      .putString(SHARE_LAST_KEY, shareFingerprint(i)).apply()
  }

  private fun shareFingerprint(i: Intent): String {
    val parts = mutableListOf(i.action ?: "", i.type ?: "")
    try {
      val clip = i.clipData
      if (clip != null) for (n in 0 until clip.itemCount) {
        val item = clip.getItemAt(n)
        parts.add(item.uri?.toString() ?: item.text?.toString() ?: "")
      }
    } catch (_: Throwable) {}
    try { i.getStringExtra(Intent.EXTRA_TEXT)?.let { parts.add(it) } } catch (_: Throwable) {}
    return parts.joinToString("|")
  }

  companion object {
    private const val SHARE_PREFS = "talkstry_share_guard"
    private const val SHARE_LAST_KEY = "last_share"
  }
`;

const withShareIntentReplayGuard = (config) =>
  withMainActivity(config, (cfg) => {
    if (cfg.modResults.language !== 'kt') {
      throw new Error('[withShareIntentReplayGuard] expected a Kotlin MainActivity; got ' + cfg.modResults.language);
    }
    let contents = cfg.modResults.contents;
    if (contents.includes(MARKER)) return cfg;

    if (!contents.includes('import android.content.Intent')) {
      contents = contents.replace('import android.os.Bundle', 'import android.content.Intent\nimport android.os.Bundle');
    }

    // 1) Guard before super.onCreate (the template calls super.onCreate(null)).
    const onCreateRe = /(\n(\s*)super\.onCreate\((null|savedInstanceState)\))/;
    if (!onCreateRe.test(contents)) {
      throw new Error('[withShareIntentReplayGuard] could not find super.onCreate in MainActivity');
    }
    contents = contents.replace(onCreateRe, `\n$2${MARKER}(savedInstanceState)$1`);

    // 2) Helpers before getMainComponentName.
    const methodAnchor = '  override fun getMainComponentName()';
    if (!contents.includes(methodAnchor)) {
      throw new Error('[withShareIntentReplayGuard] could not find getMainComponentName in MainActivity');
    }
    contents = contents.replace(methodAnchor, `${HELPERS}\n${methodAnchor}`);

    cfg.modResults.contents = contents;
    return cfg;
  });

module.exports = withShareIntentReplayGuard;
