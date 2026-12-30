import * as SQLite from 'expo-sqlite';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { normalizeStoredReactions } from '../utils/reactionShape';
import * as FileSystem from 'expo-file-system/legacy';
import { isMongoObjectId, sqlIsObjectId, dropAlternateIdTwins } from '../utils/messageIdentity';
import { upsertWithRetry } from '../utils/catchupChunks';
import { createEarlyReceiptBuffer, statusAtAck, watermarkTickDecision } from '../utils/receiptStatus';
import { shouldApplyEdit } from '../utils/messageEditPolicy';
import { normaliseUnavailableReason, pickMediaAvailability } from '../utils/mediaRef';
import { removeChatAutoDownloadRule } from './chatAutoDownloadRules';
import { mergeLocationField } from '../utils/locationMessage';

// T-A-01: delivered/seen receipts that arrive before the temp->server id swap
// match no row. Remembered here (60 s, bounded) by every id they name and
// replayed, forward-only, when acknowledgeMessage swaps the id. Shared with the
// open thread via peekEarlyReceipt() so its in-memory row agrees.
const earlyReceipts = createEarlyReceiptBuffer({ ttlMs: 60000, max: 500 });
const peekEarlyReceipt = (ids) => earlyReceipts.peek(ids);

const DB_NAME = 'TalksTry.db';
const DB_VERSION = 18;

// Where the destructive recreate stashes pending unsent messages, and where the
// last init outcome is recorded for telemetry. See _deleteCorruptDB / _recordOutcome.
const OUTBOX_BACKUP_KEY = '@chatdb/outboxBackup';
const DB_OUTCOME_KEY = '@chatdb/lastInitOutcome';
// Persistent "delete for me" registry. Delete-for-me hard-removes the SQLite row
// for instant UX, but a later message:sync / history / catch-up can re-return the
// same doc and resurrect it. This registry is the anti-resurrection guard: an id
// added here is filtered out of every load AND every upsert, and survives restart.
const DELETED_FOR_ME_KEY = '@chatdb/deletedForMe';

let _db = null;
let _hasReplyColumns = false;

// Dedicated READ-ONLY connection. The single shared `_db` connection serialized
// every read behind the writer's cold-start/post-login catch-up storm (BEGIN
// EXCLUSIVE batches), so a chat-open's first-paint SELECT waited for the storm
// to drain — WAL's "1 writer + N concurrent readers" only applies across
// SEPARATE connections. Routing the hot read path (loadMessages / counts /
// clearedAt) through this second connection lets first paint read the last
// committed snapshot immediately while writes keep draining on `_db`. It is a
// pure optimization: any failure falls back to `_db` (prior behavior).
let _readDb = null;
let _readDbInitPromise = null;
// Set if a dedicated reader connection can't be opened on this device/build, so
// we stop re-attempting on every read and just use the primary connection. Reset
// on a full DB teardown (_closeReadDB) so a later recreate gets a fresh try.
let _readerUnavailable = false;

// ─── DATABASE INIT ──────────────────────────────────────
let _dbInitPromise = null;

// ---- in-flight statement tracking (crash guard) ----
// expo-sqlite's native `closeAsync` frees the sqlite3 handle even while another
// statement on the SAME connection is still executing natively — a use-after-free
// SEGV that hard-crashes the app (seen as "app reloads while answering a call":
// the answer-time catch-up storm has SELECTs in flight when a close lands).
// Guard: every opened handle gets its async statement methods wrapped so the
// handle knows its in-flight promises, and every close goes through
// _drainThenClose, which waits for those to settle BEFORE closeAsync. The wait
// is bounded (4s) so a wedged statement can't hang teardown forever.
const _track = (db) => {
  if (!db || db.__opsTracked) return db;
  db.__opsTracked = true;
  db.__inflight = new Set();
  const wrap = (name) => {
    const orig = db[name];
    if (typeof orig !== 'function') return;
    db[name] = function tracked(...args) {
      const p = orig.apply(this, args);
      if (p && typeof p.then === 'function') {
        db.__inflight.add(p);
        const drop = () => { db.__inflight.delete(p); };
        p.then(drop, drop);
      }
      return p;
    };
  };
  [
    'getFirstAsync', 'getAllAsync', 'runAsync', 'execAsync',
    'withTransactionAsync', 'withExclusiveTransactionAsync',
  ].forEach(wrap);
  return db;
};

const _drainThenClose = async (db) => {
  if (!db) return;
  try {
    const deadline = Date.now() + 4000;
    while (db.__inflight && db.__inflight.size && Date.now() < deadline) {
      await Promise.allSettled(Array.from(db.__inflight));
    }
  } catch {}
  // No await boundary between the final empty-set check above and this call, so
  // a new statement can't start on the handle in between (single JS thread).
  try { await db.closeAsync(); } catch {}
};

const getDB = async () => {
  if (_db) {
    // Verify connection is still alive
    try {
      await _db.getFirstAsync('SELECT 1');
      return _db;
    } catch {
      await _drainThenClose(_db);
      _db = null;
      _dbInitPromise = null;
      // Primary handle died → drop the reader too so it re-opens cleanly.
      await _closeReadDB();
    }
  }
  // Prevent concurrent init attempts
  if (_dbInitPromise) return _dbInitPromise;
  _dbInitPromise = _initDB();
  try {
    const db = await _dbInitPromise;
    // Crucial: never return null. Callers (saveMessagesToLocal, etc.) immediately
    // call methods on the result; null would crash them with "Cannot read property
    // X of null". Surface a real error instead so the caller's try/catch handles it.
    if (!db) throw new Error('ChatDB unavailable: all init attempts failed');
    return db;
  } finally {
    _dbInitPromise = null;
  }
};

// `clearedAt` gates every message read, so refreshMessagesFromDB awaits it
// BEFORE it can even issue the message query — two serial round-trips on the
// first-paint critical path. It only ever changes when the user clears a chat,
// so memoize it: `clearChat` writes through, and `getClearedAtSync` lets the
// open path skip the await entirely for any chat already read this session.
const _clearedAtCache = new Map();

const _invalidateMemoryCaches = () => {
  // Any handle teardown (logout, account switch, corrupt-DB recreate) can change
  // what the file holds — drop every in-memory memo so nothing survives it.
  try { _clearedAtCache.clear(); } catch {}
};

const _closeReadDB = async () => {
  // Every teardown path (_safeClose on recreate, closeDB, closeCleanly on
  // logout) funnels through here, so this is the one place that reliably
  // invalidates the in-memory memos.
  _invalidateMemoryCaches();
  const r = _readDb;
  _readDb = null;
  _readDbInitPromise = null;
  _readerUnavailable = false;
  // Only close if it's a genuinely independent handle. If expo-sqlite handed back
  // the SAME connection as the writer (shared cache), closing it here would close
  // the WRITER's connection out from under it.
  if (r && r !== _db) { await _drainThenClose(r); }
};

const _safeClose = async () => {
  // The reader points at the same file; tear it down with the primary so a
  // recreate/recovery never leaves a stale reader handle on a deleted DB.
  await _closeReadDB();
  if (!_db) return;
  await _drainThenClose(_db);
  _db = null;
};

// Open (once) a second connection to the same DB file for read-only queries.
// `getDB()` runs first so the file + schema/migrations already exist, then we
// open an independent handle. Defensive throughout: on ANY failure we resolve to
// the primary connection so reads always work.
const getReadDB = async () => {
  if (_readDb) return _readDb;
  if (_readerUnavailable) return getDB(); // already known to be unsupported here
  if (_readDbInitPromise) return _readDbInitPromise;
  _readDbInitPromise = (async () => {
    const primary = await getDB(); // ensures file exists + migrations have run
    try {
      // `useNewConnection: true` is REQUIRED and is the whole point of this
      // function. expo-sqlite caches the NATIVE connection by (path, options);
      // opening the same DB_NAME with the same options hands back a fresh JS
      // wrapper around the WRITER'S connection. Statements serialize per native
      // connection, so without this flag every "reader" query queued behind
      // whatever the writer was doing — which is exactly what made opening a
      // chat sit on a spinner during the post-login/reconnect write storm.
      // The `handle === primary` guard below could never catch it either:
      // openDatabaseSync always constructs a new SQLiteDatabase object, so the
      // identity check was always false and the fallback never fired.
      //
      // With a genuinely separate connection, WAL gives real read concurrency:
      // this reader sees the last committed snapshot immediately, never blocked
      // by an in-flight write. Still no `PRAGMA query_only = ON` — the flag is
      // connection-scoped and harmless here, but it costs nothing to omit and
      // keeps this handle usable if a future caller needs a write.
      const OPEN_OPTS = { useNewConnection: true };
      const handle = _track(typeof SQLite.openDatabaseSync === 'function'
        ? SQLite.openDatabaseSync(DB_NAME, OPEN_OPTS)
        : await SQLite.openDatabaseAsync(DB_NAME, OPEN_OPTS));
      // Belt and braces: if some future expo-sqlite really does hand back the
      // same JS instance, there is no concurrency to gain — use the primary.
      if (handle === primary) {
        _readDb = null;
        _readerUnavailable = true;
        return primary;
      }
      await handle.getFirstAsync('SELECT 1');
      // busy_timeout only (mirrors the writer); never query_only — see above.
      try { await handle.execAsync('PRAGMA busy_timeout = 10000;'); } catch {}
      _readDb = handle;
      return handle;
    } catch (e) {
      // Could not open a dedicated reader (e.g. native handle issue) — fall back
      // to the shared primary connection. Reads still work, just without the
      // concurrency win. Mark unavailable so we don't re-attempt on every read.
      _readDb = null;
      _readerUnavailable = true;
      return primary;
    } finally {
      _readDbInitPromise = null;
    }
  })();
  return _readDbInitPromise;
};

// Run a read-only query through the dedicated reader. If the reader handle is
// dead/missing, reset it and transparently retry on the primary connection.
const _readQuery = async (fn) => {
  try {
    const rdb = await getReadDB();
    return await fn(rdb);
  } catch (e) {
    await _closeReadDB();
    const db = await getDB();
    return await fn(db);
  }
};

// This user's own still-pending scheduled rows, across all chats. Used by
// utils/scheduledListSync to reconcile against the server's
// message:scheduled:list (restore after reinstall, drop ones cancelled on
// another device). Read-only.
const getPendingScheduledRows = async (senderId) => {
  if (!senderId) return [];
  try {
    const rows = await _readQuery((db) => db.getAllAsync(
      `SELECT * FROM messages WHERE sender_id = $s AND status IN ('scheduled', 'processing')`,
      { $s: String(senderId) },
    ));
    return (rows || []).map(rowToMsg).filter(Boolean);
  } catch (e) {
    console.warn('[ChatDB] getPendingScheduledRows error:', e?.message);
    return [];
  }
};


const MAX_INIT_ATTEMPTS = 6;

// Fire-and-forget telemetry: record the outcome of EACH init so recurrence of
// the corruption/native-mismatch failure is visible (queryable from AsyncStorage
// / a debug screen) instead of guessed. Intentionally NOT awaited — it must never
// gate or slow the init hot path.
const _recordOutcome = (outcome, extra = {}) => {
  AsyncStorage.setItem(
    DB_OUTCOME_KEY,
    JSON.stringify({ outcome, at: Date.now(), ...extra }),
  ).catch(() => {});
};

// Build a file:// URI for a DB sidecar (-wal / -shm) in SQLite's own directory.
const _sidecarUri = (suffix) => {
  let dir = SQLite.defaultDatabaseDirectory || '';
  if (!dir) return null;
  if (!dir.startsWith('file://')) dir = `file://${dir}`;
  if (!dir.endsWith('/')) dir += '/';
  return `${dir}${DB_NAME}${suffix}`;
};

// `deleteDatabaseAsync` SHOULD remove the -wal/-shm sidecars too, but that is not
// contractually guaranteed across expo-sqlite versions/platforms — and a
// truncated/leftover WAL is ITSELF a primary cause of the corrupt-open NPE. So we
// also unlink the sidecars explicitly (idempotent: missing files don't throw) to
// guarantee the recreate starts from a truly clean slate.
const _deleteSidecars = async () => {
  for (const suffix of ['-wal', '-shm']) {
    const uri = _sidecarUri(suffix);
    if (!uri) continue;
    try { await FileSystem.deleteAsync(uri, { idempotent: true }); } catch {}
  }
};

// Best-effort: read the durable `outbox` (pending, not-yet-acked outbound
// messages) BEFORE the wipe and stash it in AsyncStorage. The local DB is a
// re-syncable cache for RECEIVED messages, but the outbox is the ONLY record of
// locally-composed sends the server hasn't confirmed — deleting it loses real
// user messages. If the file is too corrupt to read the outbox, we cannot save
// it; warn loudly so the loss is visible in telemetry, never silent.
const _backupOutboxBeforeNuke = async () => {
  let probeDb = null;
  try {
    probeDb = SQLite.openDatabaseSync(DB_NAME);
    await probeDb.getFirstAsync('SELECT 1');
    const rows = await probeDb.getAllAsync('SELECT * FROM outbox');
    if (Array.isArray(rows) && rows.length) {
      await AsyncStorage.setItem(OUTBOX_BACKUP_KEY, JSON.stringify(rows));
      console.warn(`[ChatDB] preserved ${rows.length} pending outbox message(s) before DB wipe; restoring after recreate`);
    }
  } catch (e) {
    const m = String(e?.message || '').toLowerCase();
    // "no such table: outbox" → pre-V8 DB with nothing to preserve (not a loss).
    if (!m.includes('no such table')) {
      console.warn('[ChatDB] could not preserve outbox before DB wipe — pending unsent messages may be lost:', e?.message);
      _recordOutcome('outbox_preserve_failed', { error: e?.message });
    }
  } finally {
    if (probeDb) { try { await probeDb.closeAsync(); } catch {} }
  }
};

// Re-insert any outbox rows preserved before the wipe into the freshly recreated
// (migrated) DB, set next_retry_at=0 so the worker drains them immediately, then
// clear the backup. Behaviour-preserving: mirrors the columns outboxEnqueue uses.
const _restoreOutboxBackup = async (db) => {
  let raw = null;
  try { raw = await AsyncStorage.getItem(OUTBOX_BACKUP_KEY); } catch {}
  if (!raw) return;
  let rows = [];
  try { rows = JSON.parse(raw) || []; } catch { rows = []; }
  let restored = 0;
  for (const r of rows) {
    if (!r?.client_message_id || !r?.chat_id) continue;
    try {
      await db.runAsync(
        `INSERT OR REPLACE INTO outbox
           (client_message_id, chat_id, payload, attempts, max_attempts, next_retry_at, last_error, created_at, updated_at, record_type)
         VALUES ($c,$cid,$p,$a,$m,0,$e,$ca,$ua,$rt)`,
        {
          $c: r.client_message_id,
          $cid: r.chat_id,
          $p: typeof r.payload === 'string' ? r.payload : JSON.stringify(r.payload || {}),
          $a: r.attempts || 0,
          $m: r.max_attempts || 6,
          $e: r.last_error || null,
          $ca: r.created_at || Date.now(),
          $ua: Date.now(),
          $rt: r.record_type || 'message',
        },
      );
      restored++;
    } catch {}
  }
  try { await AsyncStorage.removeItem(OUTBOX_BACKUP_KEY); } catch {}
  if (restored) console.warn(`[ChatDB] restored ${restored} pending outbox message(s); they will retry on next drain`);
};

// Delete the on-disk database (and its -wal/-shm sidecars) as a LAST-RESORT
// recovery. A corrupted or locked DB file makes the native open return a
// half-initialized handle whose internal pointer is null, so EVERY subsequent
// prepareAsync rejects with a bare NullPointerException no matter how we reopen
// the SAME file — the plain retry loop can never escape that. The local DB is a
// cache (the backend is the sync source of truth: messages re-sync on next
// connect), so recreating it empty is far better than a permanently dead chat —
// EXCEPT the outbox, which we preserve first (see _backupOutboxBeforeNuke).
let _didNukeThisRun = false;        // sticky across the process (drives the final cause-A log)
let _deletedThisSequence = false;   // reset per _initDB run (prevents re-nuking attempts 5/6)
const _deleteCorruptDB = async () => {
  await _safeClose();
  // 1. Save pending sends BEFORE anything is destroyed.
  await _backupOutboxBeforeNuke();
  // 2. Delete the main DB file...
  try {
    if (typeof SQLite.deleteDatabaseAsync === 'function') {
      await SQLite.deleteDatabaseAsync(DB_NAME);
    } else if (typeof SQLite.deleteDatabaseSync === 'function') {
      SQLite.deleteDatabaseSync(DB_NAME);
    }
  } catch (e) {
    console.warn('[ChatDB] could not delete corrupt database (non-fatal):', e?.message);
  }
  // 3. ...and its WAL/SHM sidecars, so the recreate is from a truly clean slate.
  await _deleteSidecars();
  _didNukeThisRun = true;
  _deletedThisSequence = true;
  console.warn('[ChatDB] deleted corrupt database + WAL/SHM sidecars; recreating empty (received messages re-sync from server)');
};

// Open a fresh native handle. The strategy ESCALATES per attempt:
//   1      → async open                      (fast path)
//   2, 3   → sync open                       (dodges the async close→reopen race;
//                                             the sync opener doesn't hit it)
//   4, 5, 6→ DELETE the file, then sync open  (self-heal a corrupt/locked DB —
//                                             the only thing that breaks the
//                                             "reopen the same dead file" loop)
// Anti-loop guard: the destructive delete runs AT MOST ONCE per init sequence
// (_deletedThisSequence). Attempts 5/6 then just reopen the already-recreated
// empty file — re-deleting would clobber the outbox backup with the empty DB.
const _openHandle = async (attempt) => {
  if (attempt >= 4 && !_deletedThisSequence) {
    await _deleteCorruptDB();
  }
  if (attempt >= 2 && typeof SQLite.openDatabaseSync === 'function') {
    return SQLite.openDatabaseSync(DB_NAME);
  }
  return await SQLite.openDatabaseAsync(DB_NAME);
};

const _initDB = async () => {
  // Reset the per-sequence delete guard so THIS init run can self-heal once if
  // needed (without re-nuking on attempts 5/6). _didNukeThisRun stays sticky.
  _deletedThisSequence = false;
  // Each attempt opens a FRESH handle (closing the previous one) and PROBES it
  // with a trivial query before doing any real work. The Android NPE surfaces on
  // that probe for a dead handle, so it retries with a new (eventually sync)
  // handle instead of limping into runMigrations and failing there.
  for (let attempt = 1; attempt <= MAX_INIT_ATTEMPTS; attempt++) {
    try {
      await _safeClose();
      _db = _track(await _openHandle(attempt));

      // Small tick lets the native side finish wiring up the handle before the
      // first call; a touch longer on retries.
      await new Promise((r) => setTimeout(r, attempt === 1 ? 50 : 150));

      // Probe FIRST: if the handle is dead this throws the NPE and drops us into
      // the catch → retry, rather than silently warning through every PRAGMA and
      // only blowing up inside runMigrations.
      await _db.getFirstAsync('SELECT 1');

      // PRAGMAs are best-effort optimizations — log and continue on failure
      // rather than tearing down a handle that already passed the probe.
      for (const pragma of [
        'PRAGMA journal_mode = WAL;',
        'PRAGMA synchronous = NORMAL;',
        'PRAGMA foreign_keys = ON;',
        // Defensive: guarantee the WRITER connection is never read-only. The
        // shared-cache reader used to set `query_only = ON`; if that ever lands on
        // the shared connection, writes fail with "attempt to write a readonly
        // database". Force it OFF on the writer so a stale state can't brick it.
        'PRAGMA query_only = OFF;',
        // busy_timeout makes SQLite block up to 10s for a write lock instead of
        // failing immediately with "database is locked" — critical for the
        // upsertMessages path where many batches contend on the WAL writer.
        'PRAGMA busy_timeout = 10000;',
      ]) {
        try { await _db.execAsync(pragma); }
        catch (e) { console.warn(`[ChatDB] ${pragma} failed (non-fatal):`, e?.message); }
      }

      await runMigrations(_db);
      // Recreated this run → restore any preserved pending sends, then record the
      // healed outcome (cause B). A clean open just records success.
      if (_deletedThisSequence) {
        await _restoreOutboxBackup(_db);
        _recordOutcome('recovered_via_recreate', { attempt });
        console.warn('[ChatDB] recovered via delete-and-recreate (cause B: corrupt/locked DB, healed)');
      } else {
        _recordOutcome(attempt === 1 ? 'ok' : 'recovered_after_retry', { attempt });
      }
      return _db;
    } catch (err) {
      console.warn(`[ChatDB] init attempt ${attempt}/${MAX_INIT_ATTEMPTS} failed: ${err?.message}; will retry`);
      await _safeClose();
      if (attempt < MAX_INIT_ATTEMPTS) await new Promise(r => setTimeout(r, 250 * attempt));
    }
  }
  // If we got here we even tried DELETING and recreating the file and it STILL
  // can't prepare a statement. That is no longer a corrupt-file problem — the
  // native expo-sqlite module is returning null handles, which almost always
  // means the installed native build is out of sync with JS expo-sqlite
  // (New Architecture enabled / deps bumped without a clean prebuild). No JS
  // retry can fix that — the app must be rebuilt:
  //   npx expo install expo-sqlite
  //   npx expo prebuild --clean -p android
  //   npx expo run:android        (or rebuild the dev client / EAS build)
  _recordOutcome(
    _didNukeThisRun ? 'failed_after_recreate_native_rebuild_required' : 'failed_all_attempts',
  );
  console.error(
    _didNukeThisRun
      ? '[ChatDB] All DB init attempts failed AFTER deleting the file → native expo-sqlite build is stale/mismatched (cause A). Rebuild the app: `npx expo install expo-sqlite` then `npx expo prebuild --clean -p android` then `npx expo run:android`.'
      : '[ChatDB] All DB init attempts failed.'
  );
  return null;
};

const runMigrations = async (db) => {
  const result = await db.getFirstAsync('PRAGMA user_version;');
  const currentVersion = result?.user_version ?? 0;
  if (currentVersion >= DB_VERSION) {
    await _detectReplyColumns(db);
    return;
  }

  try {
    if (currentVersion < 1) {
      await db.execAsync(`
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY NOT NULL,
          server_message_id TEXT, temp_id TEXT, chat_id TEXT NOT NULL, group_id TEXT,
          sender_id TEXT, sender_name TEXT, sender_type TEXT, receiver_id TEXT,
          text TEXT, type TEXT DEFAULT 'text', status TEXT DEFAULT 'sent',
          timestamp INTEGER NOT NULL, created_at TEXT, synced INTEGER DEFAULT 0,
          is_deleted INTEGER DEFAULT 0, deleted_for TEXT, deleted_by TEXT, placeholder_text TEXT,
          is_edited INTEGER DEFAULT 0, edited_at TEXT,
          media_url TEXT, media_type TEXT, preview_url TEXT, local_uri TEXT, media_id TEXT,
          reactions TEXT, delivered_to TEXT, read_by TEXT, payload TEXT, extra TEXT,
          reply_to_message_id TEXT, reply_preview_text TEXT, reply_preview_type TEXT,
          reply_sender_name TEXT, reply_sender_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages(chat_id);
        CREATE INDEX IF NOT EXISTS idx_messages_server_id ON messages(server_message_id);
        CREATE INDEX IF NOT EXISTS idx_messages_temp_id ON messages(temp_id);
        CREATE INDEX IF NOT EXISTS idx_messages_chat_timestamp ON messages(chat_id, timestamp DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
        CREATE INDEX IF NOT EXISTS idx_messages_media ON messages(media_id);

        CREATE TABLE IF NOT EXISTS message_status (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id TEXT NOT NULL, user_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'sent', updated_at INTEGER,
          UNIQUE(message_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_status_message ON message_status(message_id);

        CREATE TABLE IF NOT EXISTS reactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          message_id TEXT NOT NULL, user_id TEXT NOT NULL, emoji TEXT NOT NULL,
          created_at INTEGER, UNIQUE(message_id, user_id, emoji)
        );
        CREATE INDEX IF NOT EXISTS idx_reactions_message ON reactions(message_id);

        CREATE TABLE IF NOT EXISTS chat_meta (
          chat_id TEXT PRIMARY KEY NOT NULL,
          cleared_at INTEGER DEFAULT 0, last_message_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS message_replies (
          message_id TEXT PRIMARY KEY NOT NULL,
          reply_to_message_id TEXT NOT NULL,
          reply_preview_text TEXT, reply_preview_type TEXT,
          reply_sender_name TEXT, reply_sender_id TEXT
        );
      `);
    }

    // Add reply columns to existing databases
    if (currentVersion >= 1 && currentVersion < 4) {
      const cols = [
        'reply_to_message_id TEXT', 'reply_preview_text TEXT', 'reply_preview_type TEXT',
        'reply_sender_name TEXT', 'reply_sender_id TEXT',
      ];
      for (const col of cols) {
        try { await db.execAsync(`ALTER TABLE messages ADD COLUMN ${col};`); } catch {}
      }
      try {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS message_replies (
            message_id TEXT PRIMARY KEY NOT NULL,
            reply_to_message_id TEXT NOT NULL,
            reply_preview_text TEXT, reply_preview_type TEXT,
            reply_sender_name TEXT, reply_sender_id TEXT
          );
        `);
      } catch {}
    }

    // V5: Add unique index on server_message_id to prevent duplicate rows
    if (currentVersion < 5) {
      try {
        // Step 1: Remove duplicate rows that share the same server_message_id (keep the one with reply data, or the newest)
        await db.execAsync(`
          DELETE FROM messages WHERE server_message_id IS NOT NULL AND rowid NOT IN (
            SELECT MAX(rowid) FROM messages WHERE server_message_id IS NOT NULL
            GROUP BY server_message_id
          );
        `);
        // Step 2: Remove temp rows that have a content-matching server-confirmed row
        await db.execAsync(`
          DELETE FROM messages WHERE id LIKE 'temp_%' AND EXISTS (
            SELECT 1 FROM messages s WHERE s.id NOT LIKE 'temp_%'
            AND s.sender_id = messages.sender_id AND s.text = messages.text
            AND s.chat_id = messages.chat_id
            AND ABS(s.timestamp - messages.timestamp) < 5000
          );
        `);
        // Step 3: Add unique index (nullable — only enforced for non-NULL values)
        await db.execAsync(`
          DROP INDEX IF EXISTS idx_messages_server_id;
          CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_server_id ON messages(server_message_id) WHERE server_message_id IS NOT NULL;
        `);
      } catch (e) {
        console.warn('[ChatDB] V5 migration warning:', e?.message);
      }
    }

    // V6: Add chats table (chatlist in SQLite) + sync_meta table
    if (currentVersion < 6) {
      try {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS chats (
            chat_id TEXT PRIMARY KEY NOT NULL,
            chat_type TEXT DEFAULT 'private',
            is_group INTEGER DEFAULT 0,
            peer_user TEXT,
            group_data TEXT,
            group_id TEXT,
            chat_name TEXT,
            chat_avatar TEXT,
            last_message_text TEXT,
            last_message_type TEXT DEFAULT 'text',
            last_message_sender_id TEXT,
            last_message_sender_name TEXT,
            last_message_status TEXT,
            last_message_at TEXT,
            last_message_id TEXT,
            last_message_is_edited INTEGER DEFAULT 0,
            last_message_is_deleted INTEGER DEFAULT 0,
            last_message_system_event TEXT,
            unread_count INTEGER DEFAULT 0,
            is_pinned INTEGER DEFAULT 0,
            pinned_at TEXT,
            is_muted INTEGER DEFAULT 0,
            mute_until TEXT,
            is_archived INTEGER DEFAULT 0,
            members TEXT,
            member_count INTEGER DEFAULT 0,
            created_at TEXT,
            updated_at INTEGER DEFAULT 0,
            raw_data TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_chats_last_message_at ON chats(last_message_at DESC);
          CREATE INDEX IF NOT EXISTS idx_chats_pinned ON chats(is_pinned);
          CREATE INDEX IF NOT EXISTS idx_chats_archived ON chats(is_archived);
          CREATE INDEX IF NOT EXISTS idx_chats_group_id ON chats(group_id);

          CREATE TABLE IF NOT EXISTS sync_meta (
            key TEXT PRIMARY KEY NOT NULL,
            value TEXT,
            updated_at INTEGER DEFAULT 0
          );
        `);
      } catch (e) {
        console.warn('[ChatDB] V6 migration warning:', e?.message);
      }
    }

    // V7: Status-reply preview is stored inside the `payload` JSON column
    // (keys `statusRef` + `statusPreview`), mirroring how forwardedFrom and
    // isScheduled are persisted. No schema change is required; the bump is
    // here so older clients re-read payload on next sync.

    // V8: Realtime pipeline upgrade
    //  - `messages.client_message_id` — client-generated UUID, idempotency key.
    //  - `messages.seq`               — server-allocated monotonic seq (per chat).
    //  - `messages.seen_by`           — JSON array, mirrors Mongo `seenBy`.
    //  - `messages.status_ref` + `messages.status_preview` — promoted out of payload JSON.
    //  - `messages.reply_preview_*`   — sender/text/type already existed; add media fields.
    //  - `chats.cleared_at`           — mirrors server ChatSummary.clearedAt.
    //  - `chats.read_up_to_seq` / `delivered_up_to_seq` — peer's watermark for our ticks.
    //  - `outbox`                     — durable pending-send queue with retry.
    //  - `reactions_v2`               — reaction store (single row per user-per-message).
    if (currentVersion < 8) {
      const addCol = async (table, col) => {
        try { await db.execAsync(`ALTER TABLE ${table} ADD COLUMN ${col};`); } catch {}
      };
      await addCol('messages', 'client_message_id TEXT');
      await addCol('messages', 'seq INTEGER');
      await addCol('messages', 'seen_by TEXT');
      await addCol('messages', 'status_ref TEXT');
      await addCol('messages', 'status_preview TEXT');
      await addCol('messages', 'forwarded_from TEXT');
      await addCol('messages', 'forwarded_count INTEGER DEFAULT 0');
      await addCol('messages', 'reaction_counts TEXT');
      await addCol('chats',    'cleared_at INTEGER DEFAULT 0');
      await addCol('chats',    'read_up_to_seq INTEGER DEFAULT 0');
      await addCol('chats',    'delivered_up_to_seq INTEGER DEFAULT 0');

      try {
        await db.execAsync(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_uuid
            ON messages(client_message_id) WHERE client_message_id IS NOT NULL;
          CREATE INDEX IF NOT EXISTS idx_messages_chat_seq
            ON messages(chat_id, seq);

          CREATE TABLE IF NOT EXISTS outbox (
            client_message_id TEXT PRIMARY KEY NOT NULL,
            chat_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            attempts INTEGER DEFAULT 0,
            max_attempts INTEGER DEFAULT 6,
            next_retry_at INTEGER DEFAULT 0,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_outbox_next_retry ON outbox(next_retry_at);
          CREATE INDEX IF NOT EXISTS idx_outbox_chat       ON outbox(chat_id);

          CREATE TABLE IF NOT EXISTS reactions_v2 (
            message_id TEXT NOT NULL,
            chat_id    TEXT NOT NULL,
            user_id    TEXT NOT NULL,
            emoji      TEXT NOT NULL,
            skin_tone  TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (message_id, user_id)
          );
          CREATE INDEX IF NOT EXISTS idx_reactions_v2_message ON reactions_v2(message_id);
        `);
      } catch (e) {
        console.warn('[ChatDB] V8 migration warning:', e?.message);
      }
    }

    // V9: Official application broadcast statuses cache (offline cold-render)
    if (currentVersion < 9) {
      try {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS broadcasts (
            id TEXT PRIMARY KEY NOT NULL,
            data TEXT NOT NULL,
            published_at INTEGER DEFAULT 0,
            expires_at INTEGER DEFAULT 0,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_broadcasts_published ON broadcasts(published_at DESC);
          CREATE INDEX IF NOT EXISTS idx_broadcasts_expires   ON broadcasts(expires_at);
        `);
      } catch (e) {
        console.warn('[ChatDB] V9 migration warning:', e?.message);
      }
    }

    // V10: Contact status-feed cache (chat-list status rings, offline cold-render)
    if (currentVersion < 10) {
      try {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS status_feed (
            user_id TEXT PRIMARY KEY NOT NULL,
            data TEXT NOT NULL,
            latest_at INTEGER DEFAULT 0,
            has_unseen INTEGER DEFAULT 0,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_status_feed_latest ON status_feed(latest_at DESC);
        `);
      } catch (e) {
        console.warn('[ChatDB] V10 migration warning:', e?.message);
      }
    }

    // V11: WhatsApp-style media albums — one message carries N attachments.
    //  - `messages.media_group_id` — shared id for the album.
    //  - `messages.media_items`    — JSON array of attachment descriptors
    //    [{ mediaId, fileCategory, mediaUrl, mediaThumbnailUrl, localUri,
    //       mediaMeta, uploadStatus, uploadProgress }].
    if (currentVersion < 11) {
      try {
        await db.execAsync(`ALTER TABLE messages ADD COLUMN media_group_id TEXT;`);
      } catch {}
      try {
        await db.execAsync(`ALTER TABLE messages ADD COLUMN media_items TEXT;`);
      } catch {}
      try {
        await db.execAsync(`CREATE INDEX IF NOT EXISTS idx_messages_media_group ON messages(media_group_id);`);
      } catch (e) {
        console.warn('[ChatDB] V11 migration warning:', e?.message);
      }
    }

    // V12 — user-to-user blocked contacts cache (offline cold render + sync).
    if (currentVersion < 12) {
      try {
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS blocked_contacts (
            user_id TEXT PRIMARY KEY NOT NULL,
            full_name TEXT,
            phone TEXT,
            profile_image TEXT,
            blocked_at INTEGER DEFAULT 0
          );
        `);
        await db.execAsync(`CREATE INDEX IF NOT EXISTS idx_blocked_at ON blocked_contacts(blocked_at DESC);`);
      } catch (e) {
        console.warn('[ChatDB] V12 migration warning:', e?.message);
      }
    }

    if (currentVersion < 13) {
      try {
        // V13: presence cache — last-known online/away/offline + lastSeen per user
        // so the UI can render presence instantly (incl. while offline) and
        // reconcile once the socket reconnects. Mirrors backend presence:update.
        await db.execAsync(`
          CREATE TABLE IF NOT EXISTS presence_cache (
            user_id TEXT PRIMARY KEY NOT NULL,
            status TEXT,
            last_seen INTEGER,
            updated_at INTEGER NOT NULL
          );
        `);
      } catch (e) {
        console.warn('[ChatDB] V13 migration warning:', e?.message);
      }
    }

    // V14: the durable outbox gained a `record_type` discriminator (kept for
    // devices already migrated; 'message'/NULL rows behave unchanged).
    if (currentVersion < 14) {
      try {
        await db.execAsync(`ALTER TABLE outbox ADD COLUMN record_type TEXT DEFAULT 'message';`);
      } catch {}
      try {
        await db.execAsync(`CREATE INDEX IF NOT EXISTS idx_outbox_record_type ON outbox(record_type);`);
      } catch (e) {
        console.warn('[ChatDB] V14 migration warning:', e?.message);
      }
    }

    // V15: group system notices ("X added Y") keep their STRUCTURED event on the
    // chat row, so the cold-start list renders the names with this device's own
    // address book instead of the actor's account name the server had to freeze
    // into last_message_text.
    if (currentVersion < 15) {
      try {
        await db.execAsync(`ALTER TABLE chats ADD COLUMN last_message_system_event TEXT;`);
      } catch (e) {
        // Already present (a partially-applied migration) — not a fault.
        if (!/duplicate column/i.test(e?.message || '')) {
          console.warn('[ChatDB] V15 migration warning:', e?.message);
        }
      }
    }

    // V16: undo blue ticks that were never earned. Older builds (and a server
    // that let a message's author "read" it / a chat-wide read-all) stored
    // 'seen' on OUR OWN messages the peer had not read, and the local merge only
    // ever moves a tick UP — so the wrong blue survived every later sync. The
    // peer's read watermark (chats.read_up_to_seq) is the proof: an own private
    // message above it cannot have been seen. The chat-list tick is re-derived
    // from the message row. True reads are restored by the watermark/receipts on
    // the next catch-up. Private chats only (group ticks are a server aggregate).
    if (currentVersion < 16) {
      try {
        const raw = await AsyncStorage.getItem('userInfo');
        const me = raw ? (JSON.parse(raw)?._id || JSON.parse(raw)?.id) : null;
        if (me) {
          await db.runAsync(
            `UPDATE messages SET status = 'delivered'
             WHERE sender_id = $uid AND status IN ('seen', 'read') AND chat_id LIKE 'u_%'
               AND (seq IS NULL
                    OR seq > COALESCE((SELECT read_up_to_seq FROM chats WHERE chats.chat_id = messages.chat_id), 0))`,
            { $uid: String(me) },
          );
          await db.runAsync(
            `UPDATE chats SET last_message_status = COALESCE(
               (SELECT m.status FROM messages m
                 WHERE m.id = chats.last_message_id OR m.server_message_id = chats.last_message_id LIMIT 1),
               'delivered')
             WHERE last_message_sender_id = $uid AND last_message_status IN ('seen', 'read')
               AND chat_id LIKE 'u_%'`,
            { $uid: String(me) },
          );
        }
      } catch (e) {
        console.warn('[ChatDB] V16 tick repair skipped:', e?.message);
      }
    }

    // V17: edit ordering (message-edit audit E-A-07). Nullable monotonic
    // `edit_version` from the server's additive `editVersion`; NULL/0 = never
    // versioned (old server or never edited). Guards every edit applier.
    if (currentVersion < 17) {
      try {
        await db.execAsync(`ALTER TABLE messages ADD COLUMN edit_version INTEGER;`);
      } catch (e) {
        if (!/duplicate column/i.test(e?.message || '')) {
          console.warn('[ChatDB] V17 migration warning:', e?.message);
        }
      }
    }

    // V18: receiver "File unavailable" state (media reliability contract).
    // `media_status` = 'available' | 'unavailable' (NULL = server said nothing),
    // `media_unavailable_reason` = not_uploaded | deleted | lost | expired.
    // Written only when a source actually carries the state, so a later partial
    // upsert never wipes it (see _runInsert); cleared by message:media:attached.
    if (currentVersion < 18) {
      for (const col of ['media_status TEXT', 'media_unavailable_reason TEXT']) {
        try {
          await db.execAsync(`ALTER TABLE messages ADD COLUMN ${col};`);
        } catch (e) {
          if (!/duplicate column/i.test(e?.message || '')) {
            console.warn('[ChatDB] V18 migration warning:', e?.message);
          }
        }
      }
    }

    // The tracking module was removed — drop any leftover queued tracking rows
    // so they are never replayed as location fixes.
    try {
      await db.execAsync(`DELETE FROM outbox WHERE record_type = 'tracking';`);
    } catch {}

    await db.execAsync(`PRAGMA user_version = ${DB_VERSION};`);
  } catch (err) {
    console.error('[ChatDB] Migration error:', err);
  }

  await _detectReplyColumns(db);
};

const _detectReplyColumns = async (db) => {
  try {
    const info = await db.getAllAsync('PRAGMA table_info(messages);');
    _hasReplyColumns = info.some(c => c.name === 'reply_to_message_id');
  } catch {
    _hasReplyColumns = false;
  }
  // Always ensure message_replies table exists
  try {
    await db.execAsync(`CREATE TABLE IF NOT EXISTS message_replies (message_id TEXT PRIMARY KEY NOT NULL, reply_to_message_id TEXT NOT NULL, reply_preview_text TEXT, reply_preview_type TEXT, reply_sender_name TEXT, reply_sender_id TEXT);`);
  } catch {}
};

// ─── HELPERS ────────────────────────────────────────────

const formatTime = (ts, ca) => {
  if (!ts && !ca) return null;
  const d = ts ? new Date(ts) : new Date(ca);
  if (isNaN(d.getTime())) return null;
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  const ampm = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return `${String(h).padStart(2, '0')}:${m} ${ampm}`;
};

const formatDate = (ts, ca) => {
  if (!ts && !ca) return null;
  const d = ts ? new Date(ts) : new Date(ca);
  if (isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// `queued` is the local-first contract's name for the optimistic pre-ack state
// (MESSAGING_CONTRACT.md §3); it is an alias of `sending` and shares its rank so
// it never beats an acked status and is never downgraded onto an in-flight row.
const STATUS_PRIORITY = { scheduled: 0, cancelled: 0, processing: 0, queued: 1, sending: 1, uploaded: 2, sent: 3, delivered: 4, seen: 5, read: 5 };

const parseJSON = (val) => {
  if (!val) return null;
  try { return JSON.parse(val); } catch { return val; }
};

const rowToMsg = (row) => {
  if (!row) return null;
  const ts = row.timestamp;
  const ca = row.created_at;
  const pp = parseJSON(row.payload);

  const msg = {
    id: row.id,
    seq: row.seq != null ? Number(row.seq) : null,
    serverMessageId: row.server_message_id,
    tempId: row.temp_id,
    // The send's idempotency key (= the optimistic temp id). Lets the in-memory
    // dedup and the upload-queue flush recognise a confirmed row as the SAME
    // send as a stale temp/`msg_` copy (the server row has no temp_id).
    clientMessageId: row.client_message_id || null,
    chatId: row.chat_id,
    groupId: row.group_id,
    senderId: row.sender_id,
    senderName: row.sender_name,
    senderType: row.sender_type,
    receiverId: row.receiver_id,
    text: row.text,
    type: row.type,
    status: row.status,
    timestamp: ts,
    createdAt: ca,
    time: formatTime(ts, ca),
    date: formatDate(ts, ca),
    synced: Boolean(row.synced),
    isDeleted: Boolean(row.is_deleted),
    deletedFor: parseJSON(row.deleted_for),
    deletedBy: row.deleted_by,
    placeholderText: row.placeholder_text,
    isEdited: Boolean(row.is_edited),
    editedAt: row.edited_at,
    editVersion: row.edit_version != null ? Number(row.edit_version) : 0,
    // Server-confirmed availability (V18). The bubble derives "File
    // unavailable" + reason from these two fields only.
    mediaStatus: row.media_status || null,
    mediaUnavailableReason: row.media_unavailable_reason || null,
    mediaUrl: row.media_url,
    mediaType: row.media_type,
    previewUrl: row.preview_url,
    localUri: row.local_uri,
    mediaId: row.media_id,
    // Album (multi-attachment) fields — persisted in payload JSON (same
    // pattern as mediaMeta); V11 columns kept as fallback for older writers.
    mediaGroupId: pp?.mediaGroupId || row.media_group_id || null,
    mediaItems: (Array.isArray(pp?.mediaItems) && pp.mediaItems.length ? pp.mediaItems : parseJSON(row.media_items)) || null,
    // Heals rows where a raw server ARRAY was stored (rendered as a bogus "0" key).
    reactions: normalizeStoredReactions(parseJSON(row.reactions)),
    deliveredTo: parseJSON(row.delivered_to),
    readBy: parseJSON(row.read_by),
    payload: pp,
    // Restore mediaMeta from payload (not stored as a column)
    mediaMeta: pp?.mediaMeta || pp?.contact || null,
    // Step 35: server location object (payload-only).
    location: (pp?.location && typeof pp.location === 'object') ? pp.location : null,
    // Restore forwarded flag from payload (not a column)
    isForwarded: Boolean(pp?.isForwarded || pp?._isForwarded || pp?.forwarded || pp?.forwardedMessage),
    forwardedFrom: pp?.forwardedFrom || pp?._forwardedFrom || pp?.originalMessageId || null,
    // Restore scheduled message data from payload
    isScheduled: Boolean(pp?.isScheduled),
    scheduleTime: pp?.scheduleTime || null,
    scheduleTimeLabel: pp?.scheduleTimeLabel || null,
    // Group system event — see the payload writer above.
    systemEvent: pp?.systemEvent || null,
    // Status reply / share — snapshot persisted in payload
    statusRef: pp?.statusRef || null,
    statusPreview: pp?.statusPreview || null,
    // Business-API template layout (header/body/footer) — payload-only.
    templateParts: pp?.templateParts || null,
    // Download-ticks marker (see the payload writer).
    downloadGate: pp?.downloadGate === true,
    // View Once — metadata only (never a local media copy)
    isViewOnce: Boolean(pp?.isViewOnce),
    viewOnce: pp?.viewOnce || null,
    // Reply: check column first, then payload fallback
    replyToMessageId: row.reply_to_message_id || pp?._replyToMessageId || null,
    replyPreviewText: row.reply_preview_text || pp?._replyPreviewText || null,
    replyPreviewType: row.reply_preview_type || pp?._replyPreviewType || null,
    replySenderName: row.reply_sender_name || pp?._replySenderName || null,
    replySenderId: row.reply_sender_id || pp?._replySenderId || null,
    // Media-quote poster snapshot (payload-only — no dedicated column).
    replyPreviewThumbnail: pp?.replyPreviewThumbnail
      || pp?._replyPreviewThumbnail
      || pp?.replyTo?.mediaThumbnailUrl
      || null,
  };
  // Fix corrupted replyToMessageId stored as stringified object e.g. "{_id=abc, senderId=x, text=Hi}"
  if (msg.replyToMessageId && typeof msg.replyToMessageId === 'string' && msg.replyToMessageId.startsWith('{') && msg.replyToMessageId.includes('_id=')) {
    const idMatch = msg.replyToMessageId.match(/_id=([a-f0-9]+)/);
    const textMatch = msg.replyToMessageId.match(/text=([^,}]*)/);
    const senderMatch = msg.replyToMessageId.match(/senderId=([a-f0-9]+)/);
    if (idMatch) msg.replyToMessageId = idMatch[1];
    if (textMatch && !msg.replyPreviewText) msg.replyPreviewText = textMatch[1].trim();
    if (senderMatch && !msg.replySenderId) msg.replySenderId = senderMatch[1];
  }
  return msg;
};

// ─── REPLY TABLE (permanent, never overwritten) ────────

// `dbOverride` lets callers (notably the upsertMessages transaction) pass in
// the already-resolved handle so this function does NOT call getDB() again.
// getDB()'s heartbeat can swap `_db` if it thinks the connection is stale,
// which would orphan the in-flight transaction onto the old handle — exactly
// the kind of state that produces "database is locked" on finalizeAsync.
const saveReplyData = async (messageId, data, dbOverride = null) => {
  if (!messageId || !data?.replyToMessageId) return;
  const db = dbOverride || await getDB();
  const params = { $mid: messageId, $rid: data.replyToMessageId, $text: data.replyPreviewText || null, $type: data.replyPreviewType || null, $name: data.replySenderName || null, $sid: data.replySenderId || null };
  const sql = `INSERT OR IGNORE INTO message_replies (message_id, reply_to_message_id, reply_preview_text, reply_preview_type, reply_sender_name, reply_sender_id) VALUES ($mid, $rid, $text, $type, $name, $sid)`;
  try {
    await db.runAsync(sql, params);
  } catch (err) {
    // Don't re-create the table inside a transaction (would itself try a write
    // and can deadlock). Just swallow — the table is created in migrations.
    if (!dbOverride) {
      try {
        await db.execAsync(`CREATE TABLE IF NOT EXISTS message_replies (message_id TEXT PRIMARY KEY NOT NULL, reply_to_message_id TEXT NOT NULL, reply_preview_text TEXT, reply_preview_type TEXT, reply_sender_name TEXT, reply_sender_id TEXT);`);
        await db.runAsync(sql, params);
      } catch {}
    }
  }
};

const getReplyData = async (messageId) => {
  if (!messageId) return null;
  const db = await getDB();
  try {
    const r = await db.getFirstAsync(`SELECT * FROM message_replies WHERE message_id = $id LIMIT 1`, { $id: messageId });
    if (!r) return null;
    return { replyToMessageId: r.reply_to_message_id, replyPreviewText: r.reply_preview_text, replyPreviewType: r.reply_preview_type, replySenderName: r.reply_sender_name, replySenderId: r.reply_sender_id };
  } catch { return null; }
};

// ─── UPSERT ─────────────────────────────────────────────

const cleanBeforeUpsert = async (db, msg) => {
  const id = msg.serverMessageId || msg.id || msg.tempId;
  const tempId = msg.tempId;
  const serverId = msg.serverMessageId;

  // Rescue reactions from any row that's about to be deleted so the incoming msg preserves them.
  // Only when the incoming msg carries NO reactions field: an explicit {} means the server
  // said "no reactions" and must win (reaction sync rule).
  if (msg.reactions == null) {
    try {
      const lookupIds = [tempId, serverId, id].filter(Boolean);
      for (const lid of lookupIds) {
        const existing = await db.getFirstAsync(
          `SELECT reactions FROM messages WHERE (id = $lid OR server_message_id = $lid OR temp_id = $lid) AND reactions IS NOT NULL AND reactions != 'null' AND reactions != '{}' LIMIT 1`,
          { $lid: lid }
        );
        if (existing?.reactions) {
          const parsed = parseJSON(existing.reactions);
          if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
            msg.reactions = parsed;
            break;
          }
        }
      }
    } catch {}
  }

  // 0. Alternate-id bridge: the same server message can reach us keyed by its
  //    UUID `messageId` (realtime path) or its Mongo `_id` (older sync/REST
  //    normalizers, or rows persisted before the normalizers were unified).
  //    When the incoming msg carries the other form, delete any row stored
  //    under it — otherwise the two forms coexist as duplicate bubbles that
  //    no other rule can match (both have non-null, different ids).
  //    A raw server doc spread into the message (catch-up) carries the form as
  //    `_id` rather than `mongoId`.
  const altMongoId = msg.mongoId || msg._id;
  if (altMongoId && isMongoObjectId(altMongoId) && String(altMongoId) !== String(id)) {
    // The row about to be deleted may be the one that carries the DOWNLOADED FILE
    // (`local_uri`): hand it over to the incoming message, or the bubble forgets that
    // the media is on this device and shows the download button again.
    if (!msg.localUri) {
      try {
        const doomed = await db.getFirstAsync(
          `SELECT local_uri FROM messages WHERE (id = $alt OR server_message_id = $alt) AND id != $id AND local_uri IS NOT NULL AND local_uri != '' LIMIT 1`,
          { $alt: String(altMongoId), $id: id }
        );
        if (doomed?.local_uri) msg.localUri = doomed.local_uri;
      } catch {}
    }
    await db.runAsync(
      `DELETE FROM messages WHERE (id = $alt OR server_message_id = $alt) AND id != $id`,
      { $alt: String(altMongoId), $id: id }
    );
  }
  //    Twin bridge — the same pair when the incoming copy names NEITHER form of
  //    the other (see utils/messageIdentity): one sender + one type + one exact
  //    server timestamp in one chat is one message. The UUID-keyed row always
  //    survives; the ObjectId-keyed copy only hands over local state (downloaded
  //    file, reactions, a further-along tick). Returns 'alternate' when the
  //    INCOMING copy is the ObjectId form of a row already stored canonically —
  //    the caller skips that write instead of re-creating the duplicate.
  const twinTs = Number(msg.timestamp || new Date(msg.createdAt || 0).getTime() || 0);
  if (twinTs > 0 && msg.chatId && msg.senderId && !String(id).startsWith('temp_')) {
    const incomingIsObjectId = isMongoObjectId(id);
    const twins = await db.getAllAsync(
      `SELECT id, local_uri, reactions, status FROM messages WHERE chat_id = $cid AND sender_id = $sid AND timestamp = $ts AND type = $type AND id != $id AND id NOT LIKE 'temp_%'`,
      { $cid: msg.chatId, $sid: String(msg.senderId), $ts: twinTs, $type: msg.type || 'text', $id: id }
    );
    for (const twin of twins) {
      // Two ids of the same shape at the same instant are not proven one message.
      if (isMongoObjectId(twin.id) === incomingIsObjectId) continue;
      if (incomingIsObjectId) {
        if (msg.localUri) {
          await db.runAsync(
            `UPDATE messages SET local_uri = COALESCE(local_uri, $lu) WHERE id = $t`,
            { $lu: msg.localUri, $t: twin.id }
          );
        }
        return 'alternate';
      }
      if (!msg.localUri && twin.local_uri) msg.localUri = twin.local_uri;
      // Take the twin's reactions only when the incoming msg has no reactions field.
      if (msg.reactions == null && twin.reactions) {
        const r = parseJSON(twin.reactions);
        if (r && typeof r === 'object' && Object.keys(r).length > 0) msg.reactions = r;
      }
      if ((STATUS_PRIORITY[twin.status] || 0) > (STATUS_PRIORITY[msg.status] || 0)) msg.status = twin.status;
      await db.runAsync(`DELETE FROM messages WHERE id = $t`, { $t: twin.id });
    }
  }
  //    Same idea for the cross-transport idempotency key: an optimistic /
  //    REST-created row may be keyed by the clientMessageId itself.
  if (msg.clientMessageId && msg.clientMessageId !== id) {
    await db.runAsync(
      `DELETE FROM messages WHERE (id = $cmid OR temp_id = $cmid OR client_message_id = $cmid) AND id != $id`,
      { $cmid: String(msg.clientMessageId), $id: id }
    );
  }
  //    Call rows get a THIRD bridge, on the call's own id. Every leg of a call
  //    writes an optimistic local row keyed `call_<callId>` so the bubble is
  //    instant, and the backend later fans out its canonical copy. That copy is
  //    supposed to carry `clientMessageId: "call_<callId>"` (the rule above
  //    catches it), but a leg whose server payload omits it would otherwise
  //    leave the optimistic row behind as a duplicate bubble. `callId` is one
  //    immortal id for the whole call, so matching on it collapses them
  //    regardless. Scoped to type='call' — no other row has a payload callId.
  const incomingCallId = msg?.payload?.callId || msg?.callDetails?.callId || null;
  if (incomingCallId && (msg.type === 'call' || msg.messageType === 'call')) {
    await db.runAsync(
      `DELETE FROM messages WHERE type = 'call' AND id != $id AND (id = $local OR client_message_id = $local)`,
      { $local: `call_${String(incomingCallId)}`, $id: id }
    );
  }

  // 1. If we know the tempId→serverId link, remove the temp row
  if (serverId && tempId && serverId !== tempId) {
    await db.runAsync(`DELETE FROM messages WHERE (id = $t OR temp_id = $t) AND id != $s`, { $t: tempId, $s: serverId });
  }
  // 2. Remove stale rows sharing the same temp_id
  if (tempId && tempId !== id) {
    await db.runAsync(`DELETE FROM messages WHERE temp_id = $t AND id != $id`, { $t: tempId, $id: id });
  }
  // 3. Remove other rows sharing the same server_message_id
  if (serverId) {
    await db.runAsync(`DELETE FROM messages WHERE server_message_id = $s AND id != $id`, { $s: serverId, $id: id });
  }
  // 4. Content-based: delete temp/unconfirmed rows from same sender with same text
  //    within 30s. TEXT ONLY — media rows are captionless (text='') or share a
  //    filename, so matching on text would delete a DIFFERENT in-flight upload's
  //    row (duplicate/disappearing media). Media is deduped only by the
  //    temp_id↔server_message_id link (#1/#2/#3/#5), which is exact and safe.
  const isMediaMsg = ['image', 'video', 'audio', 'file', 'album'].includes(
    String(msg.type || msg.mediaType || '')
  );
  //    LAST-RESORT and ONE-TO-ONE. The old rule deleted every same-sender,
  //    same-text row within 30s that lacked server_message_id — which is how a
  //    normally-received message is stored — so a second genuine "ok" deleted
  //    the first one from SQLite (reproduced on device: the row vanished, came
  //    back only when the server page was re-fetched, and would have been lost
  //    for good beyond that page). Now it may remove AT MOST ONE row, only an
  //    optimistic `temp_%` row, and only when the incoming copy carries no
  //    link key (a link-keyed copy is fully handled by the exact rules above).
  const hasLinkKey = !!(msg.clientMessageId || (tempId && tempId !== id));
  if (!isMediaMsg && !hasLinkKey && msg.senderId && msg.timestamp && !String(id).startsWith('temp_')) {
    const ts = Number(msg.timestamp || 0);
    if (ts > 0) {
      await db.runAsync(
        `DELETE FROM messages WHERE rowid = (
           SELECT rowid FROM messages
            WHERE chat_id = $cid AND sender_id = $sid AND id != $id AND id LIKE 'temp_%'
              AND type = 'text' AND text = $text AND ABS(timestamp - $ts) < 30000
            ORDER BY ABS(timestamp - $ts) LIMIT 1)`,
        { $cid: msg.chatId, $sid: msg.senderId, $id: id, $text: msg.text || '', $ts: ts }
      );
    }
  }
  // 5. Also search by server_message_id in temp_id field (acknowledgeMessage stores it there)
  if (serverId) {
    await db.runAsync(`DELETE FROM messages WHERE temp_id = $s AND id != $id AND id LIKE 'temp_%'`, { $s: serverId, $id: id });
  }
  // 6. Album reconcile by mediaGroupId. The backend may NOT echo clientMessageId
  //    on synced/list messages, so a confirmed server album can't always match
  //    its optimistic temp row via id/temp_id/clientMessageId (#0–#5) — leaving
  //    the temp album stuck at "0/N sending" RIGHT NEXT TO the delivered copy
  //    (the visible duplicate). The client-generated mediaGroupId (`mg_…`) IS
  //    echoed and is unique per album, so use it to drop the orphaned temp album.
  //    Stored only inside the payload JSON, so match there (underscores escaped —
  //    `mg_` ids are full of them and `_` is a LIKE wildcard). Confirmed rows only.
  if (serverId && msg.mediaGroupId && !String(id).startsWith('temp_')) {
    const mg = String(msg.mediaGroupId);
    const likeEsc = mg.replace(/[\\%_]/g, (c) => `\\${c}`);
    await db.runAsync(
      `DELETE FROM messages WHERE chat_id = $cid AND id LIKE 'temp_%' AND id != $id AND (media_group_id = $mg OR payload LIKE $like ESCAPE '\\')`,
      { $cid: msg.chatId, $id: id, $mg: mg, $like: `%"mediaGroupId":"${likeEsc}"%` }
    );
  }
};

// Single-message upsert. Delegates to the batch path so it runs through the
// SAME global write mutex (`runExclusive`) + transaction (`withTransactionAsync`)
// as every other write batch.
//
// Why: the old implementation ran its multi-statement DELETE…+INSERT sequence
// BARE on the shared connection — no mutex, no transaction. When it fired
// concurrently with a batch (`upsertMessages`, which DOES hold a transaction),
// the two contended for the single WAL writer lock and rejected with
// "database is locked" on finalizeAsync. That is exactly the `handleSendText`
// optimistic-write failure: the user sends a message (single upsert) while an
// incoming-message sync batch is mid-commit. `_runUpsertBatch` performs the
// identical 5-step flow (reply-recovery → clean dupes → preserve local state →
// insert → save reply rows), so delegating is behaviour-preserving and removes
// the race entirely.
const upsertMessage = async (msg) => {
  if (!msg) return;
  return upsertMessages([msg]);
};

// Global write mutex — serializes ALL multi-statement write batches on the
// single SQLite connection (upsertMessages, saveStatusFeed, saveBroadcasts, …).
// Two batches running concurrently contend for the WAL writer lock and reject
// with "database is locked" on finalizeAsync — and parallel BEGIN TRANSACTIONs
// also throw "cannot start a transaction within a transaction". Chaining every
// batch onto one promise guarantees serial, conflict-free execution per process.
// True for the transient SQLite contention errors that resolve once the
// contending writer drains its statement: a plain "database is locked"/"busy",
// OR the generic expo-sqlite "NativeStatement.finalizeAsync has been rejected →
// Error code" that a WAL writer-lock conflict surfaces as (no "locked" text).
// These are safe to retry/skip — the row is re-upserted on the next sync/ack.
const isTransientLockError = (err) => {
  const m = String(err?.message || '').toLowerCase();
  return m.includes('locked') || m.includes('busy') || m.includes('finalizeasync');
};

let _writeChain = Promise.resolve();
// Global write mutex — STRICT FIFO. Every write (single-statement AND batch)
// chains here, so no two writes ever overlap on EITHER connection: the shared
// main connection used by single statements, or the dedicated BEGIN EXCLUSIVE
// connection that `withExclusiveTransactionAsync` opens for batches.
//
// WHY NOT re-entrant/inline: a previous version returned
// `Promise.resolve().then(task)` whenever another write was mid-flight, so a
// re-entrant write would run inline instead of deadlocking. But that let a
// single-statement write (e.g. upsertPresenceCache) run OUTSIDE chain order —
// the inlined write could still be executing on the MAIN connection when the
// NEXT batch grabbed BEGIN EXCLUSIVE on the DEDICATED connection, and the two
// connections then collided → recurring "database is locked" (SQLITE_BUSY) on
// finalizeAsync. Strict serialization removes that entire class.
//
// Trade-off: a writer must NEVER be called from INSIDE another writer's task
// (that would deadlock) — batch internals write through the passed tx/db handle
// instead (as _runUpsertBatch / saveReplyData already do). No such nested call
// exists in this module, so strict FIFO is safe here.
// ── Write seal (account switch) ───────────────────────────────────────────
// Between "the previous user signed out" and "the next user is stamped as the
// owner", the cache belongs to NOBODY and must accept no writes. Without this
// the wipe was racy: clearSyncData emptied the tables, then in-flight writers
// from the OLD session (queued SqliteWriter jobs, ChatCache flushes, socket
// handlers still draining) re-inserted the previous account's chats — the next
// user opened the app and saw them. Sealing is a hard gate, not a hint: every
// write funnels through runExclusive, so one flag closes all of them at once.
let _writesSealed = false;
const sealWrites = () => { _writesSealed = true; };
const unsealWrites = () => { _writesSealed = false; };
const areWritesSealed = () => _writesSealed;

const runExclusive = (task, { bypassSeal = false } = {}) => {
  // Sealed: drop the write. Callers get a resolved promise, so a stale writer
  // finishes quietly instead of throwing into a realtime handler.
  if (_writesSealed && !bypassSeal) return Promise.resolve(undefined);
  const next = _writeChain.then(task, task);
  _writeChain = next.catch(() => {}); // swallow so a failure never breaks the chain
  return next;
};

// Heavy DEDICATED-CONNECTION batch writers (upsertMessages, saveStatusFeed,
// saveBroadcasts, deduplicateChat, clearSyncData, saveBlockedContacts — all via
// `withExclusiveTransactionAsync`) share the SAME chain. Now identical to
// runExclusive; kept as a named alias for call-site clarity.
const runExclusiveBatch = runExclusive;

// Busy-retry wrapper for high-frequency single-statement writers (presence
// cache, coalesced status flush). Even fully chained, a write can still catch
// SQLITE_BUSY when another CONNECTION holds the lock past busy_timeout (the
// reader's snapshot during a checkpoint, or the exclusive-tx dedicated
// connection winding down). Those windows are milliseconds — retry with
// backoff instead of surfacing a scary warn; only a persistent lock escalates.
const _isBusyError = (e) => /database is locked|SQLITE_BUSY/i.test(String(e?.message || e || ''));
const runExclusiveWithRetry = async (task, attempts = 3) => {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await runExclusive(task);
    } catch (e) {
      if (i === attempts || !_isBusyError(e)) throw e;
      await new Promise((r) => setTimeout(r, 200 * i));
    }
  }
  return undefined;
};

// Run a multi-statement cache write as ONE atomic transaction, retrying on a
// transient "database is locked".
//
// `withExclusiveTransactionAsync` (NOT `withTransactionAsync`) is the key: it
// runs on a dedicated connection and queues *all* other DB access for the
// transaction's duration, so the high-frequency single-statement writers
// (receipts / message-status / unread) can't interleave into our DELETE+INSERT
// batch. The retry then absorbs the brief window where one of those writers
// already holds the WAL writer lock when our transaction starts. The task
// MUST use the handle it is passed (`tx`), never the outer `db`.
/** One attempt at a dedicated-connection cache write. No retry, no mutex. */
const _runCacheWriteOnce = async (task) => {
  const db = await getDB();
  if (!db) return;
  if (typeof db.withExclusiveTransactionAsync === 'function') {
    await db.withExclusiveTransactionAsync(async (tx) => { await task(tx); });
  } else if (typeof db.withTransactionAsync === 'function') {
    await db.withTransactionAsync(async () => { await task(db); });
  } else {
    await task(db);
  }
};

/**
 * Run a snapshot cache write (status feed, broadcasts, blocked contacts, …) on
 * the dedicated connection, retrying on SQLITE_BUSY.
 *
 * The retry RE-ACQUIRES the global write mutex on every attempt instead of
 * looping inside it. That matters: `BEGIN EXCLUSIVE` can only lose to ANOTHER
 * connection (the reader's snapshot during a WAL checkpoint, or the previous
 * exclusive transaction winding down). Sleeping while still holding the mutex
 * blocked every other writer for the whole backoff AND gave the lock holder no
 * chance to drain — so the retries reliably failed together and the write was
 * dropped with a warning. Releasing between attempts lets the contending work
 * finish, which is the only thing that actually clears the lock.
 *
 * Exponential backoff with jitter so several writers that collide don't line up
 * and retry in lockstep. Best-effort by contract: these are replaceable
 * snapshots, so a persistent lock warns and moves on rather than throwing into
 * a realtime handler.
 */
const _runCacheWrite = async (label, task, { attempts = 6, bypassSeal = false } = {}) => {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      // `bypassSeal` must survive the unwrap: the full wipe is the one write
      // allowed through a sealed session (account switch / deletion).
      await runExclusiveBatch(() => _runCacheWriteOnce(task), { bypassSeal });
      return;
    } catch (e) {
      lastErr = e;
      if (!_isBusyError(e) || i === attempts) break;
      // 40, 80, 160, 320, 640ms (+0-40ms jitter) ≈ 1.3s of real waiting, all of
      // it with the mutex RELEASED.
      const backoff = 40 * (2 ** (i - 1)) + Math.floor(Math.random() * 40);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  console.warn(`[ChatDB] ${label} failed:`, lastErr?.message);
};

// Stable identity of a message for per-row outcome reporting (same precedence
// _runInsert uses to pick the primary key).
const _upsertKey = (m) => m?.serverMessageId || m?.id || m?.tempId || null;

// Bounded in-line retry of rows that failed inside a committed batch (lock
// contention that outlasts the 25ms yield). Total extra passes, not per row.
const UPSERT_ROW_RETRY_PASSES = 2;

/**
 * Upsert a batch of messages. Never throws (old callers rely on that) but now
 * REPORTS what happened: resolves `{ committedIds, failedIds }`.
 *  - committedIds: ids written (or deliberately skipped: delete-for-me /
 *    alternate-id twin — nothing left to retry for those).
 *  - failedIds: ids that are NOT in SQLite after the bounded in-line retries.
 * A sealed write (account switch) resolves `undefined`; callers must treat
 * that as "nothing committed". Callers that ignore the return keep working.
 */
const upsertMessages = async (messages) => {
  if (!Array.isArray(messages) || messages.length === 0) return { committedIds: [], failedIds: [] };

  // Ensure the delete-for-me registry is warm so _runUpsertBatch can filter
  // resurrected rows synchronously inside the transaction.
  await ensureDeletedForMeLoaded();

  // One transactional pass over `msgs`. Resolves { committed:[msg], failed:[msg] };
  // a batch-level (transaction) failure rolls everything back, so ALL of `msgs`
  // are reported failed for that pass.
  const writePass = async (db, msgs) => {
    // Prefer the EXCLUSIVE transaction wrapper: it runs on a dedicated connection
    // and queues all other DB access for the transaction's duration, so the
    // high-frequency single-statement writers (delivery receipts / message-status
    // / unread — now app-wide) can't interleave into this batch and reject a
    // statement with "NativeStatement.finalizeAsync … Error code" (a WAL
    // writer-lock conflict). Retry a few times to absorb the brief window where
    // one of those writers already holds the writer lock when we start. Falls back
    // to the plain transaction wrapper, then manual BEGIN/COMMIT, on older SDKs.
    if (typeof db.withExclusiveTransactionAsync === 'function') {
      for (let i = 1; i <= 4; i++) {
        try {
          let out = null;
          await db.withExclusiveTransactionAsync(async (tx) => {
            out = await _runUpsertBatch(tx, msgs);
          });
          return out || { committed: [], failed: msgs };
        } catch (err) {
          if (isTransientLockError(err) && i < 4) {
            await new Promise((r) => setTimeout(r, 60 * i));
            continue;
          }
          console.warn('[ChatDB] upsertMessages transaction error:', err?.message);
          return { committed: [], failed: msgs };
        }
      }
      return { committed: [], failed: msgs };
    }

    if (typeof db.withTransactionAsync === 'function') {
      try {
        let out = null;
        await db.withTransactionAsync(async () => {
          out = await _runUpsertBatch(db, msgs);
        });
        return out || { committed: [], failed: msgs };
      } catch (err) {
        console.warn('[ChatDB] upsertMessages transaction error:', err?.message);
        return { committed: [], failed: msgs };
      }
    }

    // Fallback for older expo-sqlite: manual BEGIN/COMMIT
    await db.execAsync('BEGIN TRANSACTION');
    try {
      const out = await _runUpsertBatch(db, msgs);
      await db.execAsync('COMMIT');
      return out;
    } catch (err) {
      await db.execAsync('ROLLBACK').catch(() => {});
      console.warn('[ChatDB] upsertMessages transaction error:', err?.message);
      return { committed: [], failed: msgs };
    }
  };

  const run = async () => {
    const db = await getDB();
    const out = await upsertWithRetry((msgs) => writePass(db, msgs), messages, {
      retryPasses: UPSERT_ROW_RETRY_PASSES,
      keyOf: _upsertKey,
    });
    if (out.failedIds.length) {
      // A row that still failed after the retries is NOT in SQLite. It is reported
      // to the caller (which must not advance past it / ack it), never swallowed.
      console.warn(`[ChatDB] upsertMessages: ${out.failedIds.length} row(s) not committed after retries`);
    }
    return out;
  };

  // Serialize against every other write batch (status feed, broadcasts, …) too,
  // not just other upsertMessages calls. Uses the dedicated-connection batch
  // path so no single-statement writer can inline onto the main connection while
  // this exclusive transaction holds the writer lock.
  return runExclusiveBatch(run);
};

const _runUpsertBatch = async (db, messages) => {
  const committed = [];
  const failed = [];
  for (const msg of messages) {
    try {
        // Anti-resurrection: never re-insert a message the user delete-for-me'd.
        if (isDeletedForMe(msg.serverMessageId, msg.id, msg.tempId)) { committed.push(msg); continue; }
        // Same 5-step flow as upsertMessage
        let replyData = null;
        const needsRecovery = !msg.replyToMessageId || (msg.replyToMessageId && !msg.replyPreviewText);
        if (needsRecovery) {
          const msgId = msg.serverMessageId || msg.id || msg.tempId;
          if (msgId) {
            replyData = await getReplyData(msgId);
            if (!replyData) {
              try {
                const ex = await db.getFirstAsync(`SELECT payload FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`, { $id: msgId });
                if (ex?.payload) {
                  const p = JSON.parse(ex.payload);
                  if (p?._replyToMessageId) replyData = { replyToMessageId: p._replyToMessageId, replyPreviewText: p._replyPreviewText, replyPreviewType: p._replyPreviewType, replySenderName: p._replySenderName, replySenderId: p._replySenderId };
                }
              } catch {}
            }
          }
        }
        const finalMsg = replyData
          ? {
              ...msg,
              replyToMessageId: msg.replyToMessageId || replyData.replyToMessageId,
              replyPreviewText: msg.replyPreviewText || replyData.replyPreviewText,
              replyPreviewType: msg.replyPreviewType || replyData.replyPreviewType,
              replySenderName: msg.replySenderName || replyData.replySenderName,
              replySenderId: msg.replySenderId || replyData.replySenderId,
            }
          : msg;
        // 'alternate': this is the Mongo-_id copy of a message already stored
        // under its UUID — writing it would re-create the duplicate bubble.
        if (await cleanBeforeUpsert(db, finalMsg) === 'alternate') { committed.push(msg); continue; }
        const merged = await _preserveLocalState(db, finalMsg);
        const writeMsg = merged || finalMsg;
        await _runInsert(db, writeMsg);
        if (writeMsg.replyToMessageId) {
          const ids = [writeMsg.serverMessageId, writeMsg.id, writeMsg.tempId].filter(Boolean);
          // Pass db explicitly so saveReplyData stays on the same handle as
          // the open transaction — see saveReplyData() docstring.
          for (const rid of ids) {
            try { await saveReplyData(rid, writeMsg, db); } catch {}
          }
        }
        committed.push(msg);
    } catch (err) {
      // A transient lock/busy/finalize rejection mid-transaction is recoverable
      // once the contending statement drains; downgrade to a quiet yield. The row
      // is reported FAILED (not "re-upserted on the next sync" — a later committed
      // seq moves the derived cursor past it), so upsertMessages retries it in-line
      // and the caller holds its cursor/receipt if it still fails.
      if (isTransientLockError(err)) {
        // brief yield gives the busy writer time to finalize before we move on
        await new Promise((r) => setTimeout(r, 25));
      } else {
        console.warn('[ChatDB] upsertMessages row error:', err?.message);
      }
      failed.push(msg);
    }
  }
  return { committed, failed };
};

// Call-log render fields from a payload and/or wire `callDetails`, or null when
// neither carries an outcome (a payload holding only statusPreview etc.).
const pickCallFields = (payload, callDetails) => {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const cd = (callDetails && typeof callDetails === 'object') ? callDetails : {};
  const outcome = p.outcome || cd.outcome || null;
  if (!outcome) return null;
  const callId = p.callId || cd.callId || null;
  return {
    kind: 'call',
    ...(callId ? { callId: String(callId) } : {}),
    media: (p.media || cd.media) === 'video' ? 'video' : 'audio',
    outcome,
    durationSec: Math.max(0, Number(p.durationSec ?? cd.durationSec) || 0),
  };
};

/**
 * Actually run the INSERT SQL. Uses reply columns if available, falls back to base.
 */
const _runInsert = async (db, msg, _retried = false) => {
  // A delete-for-everyone that landed before this row existed (see
  // _pendingEveryoneDeletes) — write the row as deleted, never the original.
  const pendingDel = !msg?.isDeleted ? _pendingEveryoneDeleteFor(msg) : null;
  if (pendingDel) {
    msg = {
      ...msg,
      isDeleted: true,
      deletedFor: 'everyone',
      deletedBy: pendingDel.by,
      placeholderText: pendingDel.ph,
      text: pendingDel.ph,
      type: 'system',
      mediaUrl: null,
      mediaType: null,
      previewUrl: null,
      localUri: null,
    };
  }
  let id = msg.serverMessageId || msg.id || msg.tempId || `unknown_${Date.now()}`;

  // CRITICAL: If we're about to insert a temp row, check if a server-confirmed version
  // already exists with matching content. If so, redirect the insert to update THAT row
  // instead. This prevents duplicates when saveMessagesToLocal writes stale state back.
  // Content-based redirect is TEXT-ONLY. A captionless media temp row has
  // text='' — matching it against a sibling captionless media's server row
  // (also text='') within 30s would merge the still-uploading media into the
  // wrong row and drop its "sending" bubble. Media never redirects by content;
  // its tempId link handles reconciliation.
  const _insType = String(msg.type || msg.mediaType || 'text');
  const _insIsMedia = ['image', 'video', 'audio', 'file', 'album'].includes(_insType);
  if (id.startsWith('temp_') && !_insIsMedia && !msg.serverMessageId && msg.senderId && msg.timestamp) {
    const ts = Number(msg.timestamp || 0);
    if (ts > 0) {
      try {
        // EXACT link only (the confirmed copy that names this temp id as its
        // clientMessageId / temp_id). The old content match redirected a NEW
        // "ok" into the PREVIOUS confirmed "ok" within 30s, so the new message
        // was never stored as its own row.
        const serverRow = await db.getFirstAsync(
          `SELECT id FROM messages WHERE chat_id = $cid AND id NOT LIKE 'temp_%' AND (client_message_id = $tid OR temp_id = $tid) LIMIT 1`,
          { $cid: msg.chatId, $tid: id }
        );
        if (serverRow) {
          // Server version exists — update it instead of creating a temp duplicate
          id = serverRow.id;
        }
      } catch {}
    }
  }

  // A MEDIA temp row whose send is already confirmed — a server row names this
  // exact temp id as its client_message_id / temp_id — is a stale copy (the
  // in-memory list wrote it back after the ack swapped it out). Writing it
  // re-created a "Failed • Tap to retry" ghost next to the delivered bubble
  // after a network-drop retry. Exact key only, never content: a sibling
  // upload still in flight has no confirmed row carrying its temp id.
  if (id.startsWith('temp_') && _insIsMedia && !msg.serverMessageId && msg.chatId) {
    try {
      const confirmed = await db.getFirstAsync(
        `SELECT id FROM messages WHERE chat_id = $cid AND id NOT LIKE 'temp_%' AND (client_message_id = $tid OR temp_id = $tid) LIMIT 1`,
        { $cid: msg.chatId, $tid: id }
      );
      if (confirmed) {
        await db.runAsync(`DELETE FROM messages WHERE id = $tid`, { $tid: id });
        return;
      }
    } catch { /* fall through to the normal write */ }
  }

  // Read existing payload to carry forward fields a later partial upsert might
  // otherwise drop: the _reply* quote data AND the status-reply snapshot
  // (statusRef/statusPreview). Without the latter, a status-update/tick upsert
  // that omits the snapshot would strip the StatusReplyPreview card.
  let existingReplyInPayload = null;
  let existingStatusInPayload = null;
  let existingViewOnceInPayload = null;
  let existingMentionsInPayload = null;
  let existingCallInPayload = null;
  let existingTemplateInPayload = null;
  // Step 35: server `location` object (kind/name/live fields). Payload-only;
  // carried forward and merged (a stop is sticky) — see utils/locationMessage.
  let existingLocationInPayload = null;
  const incomingLocation = (msg.location && typeof msg.location === 'object')
    ? msg.location
    : (msg.payload?.location && typeof msg.payload.location === 'object' ? msg.payload.location : null);
  // A delivered scheduled message keeps its "Scheduled <time>" label
  // (payload.wasScheduled + scheduleTimeLabel, written by clearScheduleData).
  // The server copy carries neither, so a sync re-upsert used to drop it.
  let existingSchedInPayload = null;
  // Server "blue tick only after download" marker. Sticky: a later partial
  // upsert (a tick) never clears it. Payload-only, no column.
  let existingDownloadGate = false;
  const incomingDownloadGate = msg.downloadGate === true || msg.payload?.downloadGate === true;
  // Business-API template layout (header/body/footer). Top-level on the wire,
  // payload-only here; carried forward like statusPreview.
  const incomingTemplate = (msg.templateParts && typeof msg.templateParts === 'object')
    ? msg.templateParts
    : (msg.payload?.templateParts && typeof msg.payload.templateParts === 'object' ? msg.payload.templateParts : null);
  const incomingMentions = Array.isArray(msg.mentions) && msg.mentions.length
    ? msg.mentions
    : (Array.isArray(msg.payload?.mentions) && msg.payload.mentions.length ? msg.payload.mentions : null);
  // Call log details. The wire carries them as top-level `callDetails` (REST /
  // sync / socket) and the local optimistic row as `payload.*`; CallMessageBubble
  // reads only the payload. The global ingest paths never passed either, so a
  // call that landed with the thread closed was saved with no duration/outcome
  // and the bubble showed a bare time (iOS, whenever the call ended off-screen).
  const isCallRow = (msg.type || msg.messageType) === 'call';
  const incomingCall = isCallRow ? pickCallFields(msg.payload, msg.callDetails) : null;
  if (!msg.replyToMessageId || !msg.statusRef || !msg.statusPreview || !msg.viewOnce || !incomingMentions
    || (isCallRow && !incomingCall) || !incomingTemplate
    || (msg.type || msg.messageType) === 'location') {
    try {
      const ex = await db.getFirstAsync(`SELECT payload FROM messages WHERE id = $id LIMIT 1`, { $id: id });
      if (ex?.payload) {
        const ep = JSON.parse(ex.payload);
        if (ep?._replyToMessageId) existingReplyInPayload = ep;
        if (ep?.statusRef || ep?.statusPreview) existingStatusInPayload = ep;
        if (ep?.isViewOnce || ep?.viewOnce) existingViewOnceInPayload = ep;
        if (Array.isArray(ep?.mentions) && ep.mentions.length) existingMentionsInPayload = ep.mentions;
        if (isCallRow) existingCallInPayload = pickCallFields(ep, null);
        if (ep?.templateParts && typeof ep.templateParts === 'object') existingTemplateInPayload = ep.templateParts;
        if (ep?.location && typeof ep.location === 'object') existingLocationInPayload = ep.location;
        if (ep?.downloadGate === true) existingDownloadGate = true;
        if (ep?.wasScheduled) existingSchedInPayload = { wasScheduled: true, ...(ep.scheduleTimeLabel ? { scheduleTimeLabel: ep.scheduleTimeLabel } : {}) };
      }
    } catch {}
  }
  // The server keeps isScheduled:true on a scheduled message forever, also
  // after delivering it (with scheduledSentAt + a sent/delivered/read status).
  // Writing that flag back re-armed the clock and dropped the
  // "Scheduled <time>" label clearScheduleData had kept.
  const schedDueMs = Date.parse(msg.scheduleTime || '');
  const schedPending = Boolean(msg.isScheduled) && !msg.scheduledSentAt && !existingSchedInPayload
    && !(['sent', 'delivered', 'read', 'seen'].includes(String(msg.status || '').toLowerCase())
      && Number.isFinite(schedDueMs) && schedDueMs <= Date.now());

  // Reply id to persist. The server's `replyTo` is the quoted message's Mongo
  // _id, which matches no local row (rows are keyed by the UUID messageId); a
  // later echo/sync carrying only that must not overwrite a UUID already
  // stored — that is how a quote lost its image thumbnail.
  const existingReplyId = existingReplyInPayload?._replyToMessageId || null;
  const replyIdToWrite = (msg.replyToMessageId && existingReplyId
    && isMongoObjectId(msg.replyToMessageId) && !isMongoObjectId(existingReplyId))
    ? existingReplyId
    : (msg.replyToMessageId || null);

  // Build payload — merge existing fields if incoming doesn't have them
  const payloadObj = {
    ...(msg.payload && typeof msg.payload === 'object' ? msg.payload : {}),
    // Preserve mediaMeta (location, contact data) in payload so it survives SQLite round-trip
    ...(msg.mediaMeta && typeof msg.mediaMeta === 'object' && !msg.payload?.mediaMeta ? { mediaMeta: msg.mediaMeta } : {}),
    // WhatsApp-style album: persist the attachments array + group id so the
    // grid bubble survives the SQLite round-trip.
    ...(Array.isArray(msg.mediaItems) && msg.mediaItems.length ? { mediaItems: msg.mediaItems } : {}),
    ...(msg.mediaGroupId ? { mediaGroupId: String(msg.mediaGroupId) } : {}),
    // Preserve forwarded flag in payload so it survives SQLite round-trip
    ...(msg.isForwarded ? { isForwarded: true, _isForwarded: true } : {}),
    ...(msg.forwardedFrom ? { forwardedFrom: msg.forwardedFrom, _forwardedFrom: msg.forwardedFrom } : {}),
    // Preserve scheduled message data in payload
    ...(schedPending ? { isScheduled: true, scheduleTime: msg.scheduleTime, scheduleTimeLabel: msg.scheduleTimeLabel } : {}),
    ...(!schedPending && (msg.wasScheduled || existingSchedInPayload)
      ? {
        wasScheduled: true,
        ...((msg.scheduleTimeLabel || existingSchedInPayload?.scheduleTimeLabel)
          ? { scheduleTimeLabel: msg.scheduleTimeLabel || existingSchedInPayload.scheduleTimeLabel } : {}),
      }
      : {}),
    // Group system messages ("X added Y") carry a structured event so each
    // viewer can render the NAMES from their own address book. The payload is
    // an explicit allowlist, so without this line the event is dropped on the
    // SQLite round-trip and a reload silently falls back to the server's
    // frozen, account-name text.
    ...(msg.systemEvent && typeof msg.systemEvent === 'object' ? { systemEvent: msg.systemEvent } : {}),
    // @mentions. `messages` has no mentions column, so the payload JSON is the
    // ONLY thing that survives a reload — and because this object is an
    // explicit allowlist, a writer that puts the array at the TOP level of the
    // message (which is where the socket contract carries it) had it silently
    // dropped, leaving the receiver with flat, unhighlighted text.
    // Carried forward too: a later partial upsert (a delivered/seen tick) omits
    // the array, and must not strip the highlighting off an existing bubble.
    ...(incomingMentions
      ? { mentions: incomingMentions }
      : (existingMentionsInPayload ? { mentions: existingMentionsInPayload } : {})),
    // Carry forward existing reply data from old payload
    ...(existingReplyInPayload ? {
      _replyToMessageId: existingReplyInPayload._replyToMessageId,
      _replyPreviewText: existingReplyInPayload._replyPreviewText || null,
      _replyPreviewType: existingReplyInPayload._replyPreviewType || null,
      _replySenderName: existingReplyInPayload._replySenderName || null,
      _replySenderId: existingReplyInPayload._replySenderId || null,
      _replyPreviewThumbnail: existingReplyInPayload._replyPreviewThumbnail || null,
    } : {}),
    // Override with current reply data if present — a partial echo never blanks
    // what an earlier, fuller write already stored.
    ...(msg.replyToMessageId ? {
      _replyToMessageId: replyIdToWrite,
      _replyPreviewText: msg.replyPreviewText || existingReplyInPayload?._replyPreviewText || null,
      _replyPreviewType: msg.replyPreviewType || existingReplyInPayload?._replyPreviewType || null,
      _replySenderName: msg.replySenderName || existingReplyInPayload?._replySenderName || null,
      _replySenderId: msg.replySenderId || existingReplyInPayload?._replySenderId || null,
      _replyPreviewThumbnail: msg.replyPreviewThumbnail || existingReplyInPayload?._replyPreviewThumbnail || null,
    } : {}),
    // Status reply / share — snapshot kept so the preview survives status expiry
    // AND later partial upserts (carry forward the existing snapshot if the
    // incoming msg doesn't include it).
    ...((msg.statusRef || existingStatusInPayload?.statusRef)
      ? { statusRef: String(msg.statusRef || existingStatusInPayload.statusRef) }
      : {}),
    ...(msg.statusPreview && typeof msg.statusPreview === 'object'
      ? { statusPreview: msg.statusPreview }
      : (existingStatusInPayload?.statusPreview
          ? { statusPreview: existingStatusInPayload.statusPreview }
          : {})),
    // View Once — metadata-only (mediaType/byteSize/myStatus/…); the media
    // blob itself is NEVER persisted locally. Carried forward across partial
    // upserts (a tick update must not strip the bubble's state).
    ...((msg.isViewOnce || existingViewOnceInPayload?.isViewOnce) ? { isViewOnce: true } : {}),
    ...(msg.viewOnce && typeof msg.viewOnce === 'object'
      ? { viewOnce: msg.viewOnce }
      : (existingViewOnceInPayload?.viewOnce
          ? { viewOnce: existingViewOnceInPayload.viewOnce }
          : {})),
    // Step 35: location — merged so a tick upsert can't strip it and a stale
    // copy can't revive a stopped live share.
    ...((incomingLocation || existingLocationInPayload)
      ? { location: mergeLocationField(existingLocationInPayload, incomingLocation) }
      : {}),
    // Business template layout — incoming wins, else carry forward.
    ...((incomingTemplate || existingTemplateInPayload)
      ? { templateParts: incomingTemplate || existingTemplateInPayload }
      : {}),
    // Call log — incoming details win, else carry forward (a tick upsert must
    // not strip the duration off the bubble).
    ...(incomingCall || existingCallInPayload || {}),
    ...((incomingDownloadGate || existingDownloadGate) ? { downloadGate: true } : {}),
    ...((incomingCall && existingCallInPayload && !incomingCall.durationSec
      && existingCallInPayload.durationSec && incomingCall.outcome === existingCallInPayload.outcome)
      ? { durationSec: existingCallInPayload.durationSec } : {}),
  };

  const baseParams = {
    $id: id,
    // Server-allocated monotonic per-chat seq. Persisting it is what makes the
    // reconnect catch-up (`message:sync:catchup` keyed on getLatestSeq) actually
    // work — without it getLatestSeq is always 0 and messages that arrived while
    // the app was killed are never backfilled into the thread.
    $seq: (msg.seq != null && !Number.isNaN(Number(msg.seq))) ? Number(msg.seq) : null,
    $server_message_id: msg.serverMessageId || null,
    $temp_id: msg.tempId || null,
    // Cross-transport idempotency key. This is the ONLY durable join between
    // an optimistic/acked local row and the same message refetched later from
    // the server under its canonical UUID — without it those two rows could
    // never be bridged and survived as permanent duplicate bubbles.
    $client_message_id: msg.clientMessageId || null,
    $chat_id: msg.chatId || null,
    $group_id: msg.groupId || null,
    $sender_id: msg.senderId || null,
    $sender_name: msg.senderName || null,
    $sender_type: msg.senderType || null,
    $receiver_id: msg.receiverId || null,
    $text: msg.text ?? null,
    $type: msg.type || 'text',
    $status: msg.status || 'sent',
    $timestamp: Number(msg.timestamp || new Date(msg.createdAt || 0).getTime() || 0),
    $created_at: msg.createdAt || null,
    $synced: msg.synced ? 1 : 0,
    $is_deleted: msg.isDeleted ? 1 : 0,
    $deleted_for: typeof msg.deletedFor === 'string' ? msg.deletedFor : (msg.deletedFor ? JSON.stringify(msg.deletedFor) : null),
    $deleted_by: msg.deletedBy || null,
    $placeholder_text: msg.placeholderText || null,
    $is_edited: (msg.isEdited || msg.editedAt) ? 1 : 0,
    $edited_at: msg.editedAt || null,
    $media_url: msg.mediaUrl || null,
    $media_type: msg.mediaType || null,
    $preview_url: msg.previewUrl || null,
    $local_uri: msg.localUri || null,
    $media_id: msg.mediaId || null,
    // Reaction sync rule: non-empty → stored; explicit empty {} → '{}' so the
    // COALESCE in the upsert below CLEARS a stale local copy; missing → NULL so
    // COALESCE keeps what the row already has.
    // Server rows carry an ARRAY [{userId, emoji}] — always store the MAP.
    $reactions: (msg.reactions && typeof msg.reactions === 'object')
      ? (() => {
        const map = normalizeStoredReactions(msg.reactions);
        return map && Object.keys(map).length > 0 ? JSON.stringify(map) : '{}';
      })()
      : null,
    $delivered_to: msg.deliveredTo ? JSON.stringify(msg.deliveredTo) : null,
    $read_by: msg.readBy ? JSON.stringify(msg.readBy) : null,
    $payload: JSON.stringify(payloadObj),
    $extra: null,
  };

  const runSQL = async () => {
  if (_hasReplyColumns) {
    // Use full SQL with reply columns
    await db.runAsync(`INSERT INTO messages (
      id, seq, server_message_id, temp_id, chat_id, group_id,
      sender_id, sender_name, sender_type, receiver_id,
      text, type, status, timestamp, created_at, synced,
      is_deleted, deleted_for, deleted_by, placeholder_text,
      is_edited, edited_at, media_url, media_type, preview_url,
      local_uri, media_id, reactions, delivered_to, read_by, payload, extra, client_message_id,
      reply_to_message_id, reply_preview_text, reply_preview_type, reply_sender_name, reply_sender_id
    ) VALUES (
      $id, $seq, $server_message_id, $temp_id, $chat_id, $group_id,
      $sender_id, $sender_name, $sender_type, $receiver_id,
      $text, $type, $status, $timestamp, $created_at, $synced,
      $is_deleted, $deleted_for, $deleted_by, $placeholder_text,
      $is_edited, $edited_at, $media_url, $media_type, $preview_url,
      $local_uri, $media_id, $reactions, $delivered_to, $read_by, $payload, $extra, $client_message_id,
      $reply_to_message_id, $reply_preview_text, $reply_preview_type, $reply_sender_name, $reply_sender_id
    ) ON CONFLICT(id) DO UPDATE SET
      client_message_id = COALESCE($client_message_id, client_message_id),
      seq = COALESCE($seq, seq),
      server_message_id = COALESCE($server_message_id, server_message_id),
      temp_id = COALESCE($temp_id, temp_id),
      chat_id = COALESCE($chat_id, chat_id),
      group_id = COALESCE($group_id, group_id),
      sender_id = COALESCE($sender_id, sender_id),
      sender_name = COALESCE($sender_name, sender_name),
      sender_type = COALESCE($sender_type, sender_type),
      receiver_id = COALESCE($receiver_id, receiver_id),
      text = CASE WHEN $is_deleted = 1 THEN $text WHEN is_edited = 1 AND $is_edited = 0 THEN text ELSE $text END,
      type = COALESCE($type, type),
      status = CASE
        WHEN $status IN ('seen','read') THEN $status
        WHEN $status = 'delivered' AND status NOT IN ('seen','read') THEN $status
        WHEN $status = 'sent' AND status NOT IN ('seen','read','delivered') THEN $status
        ELSE COALESCE($status, status) END,
      timestamp = COALESCE($timestamp, timestamp),
      created_at = COALESCE($created_at, created_at),
      synced = MAX(synced, $synced),
      is_deleted = MAX(is_deleted, $is_deleted),
      deleted_for = COALESCE($deleted_for, deleted_for),
      deleted_by = COALESCE($deleted_by, deleted_by),
      placeholder_text = COALESCE($placeholder_text, placeholder_text),
      is_edited = MAX(is_edited, $is_edited),
      edited_at = COALESCE($edited_at, edited_at),
      media_url = COALESCE($media_url, media_url),
      media_type = COALESCE($media_type, media_type),
      preview_url = COALESCE($preview_url, preview_url),
      local_uri = COALESCE($local_uri, local_uri),
      media_id = COALESCE($media_id, media_id),
      reactions = COALESCE($reactions, reactions),
      delivered_to = COALESCE($delivered_to, delivered_to),
      read_by = COALESCE($read_by, read_by),
      payload = COALESCE($payload, payload),
      extra = COALESCE($extra, extra),
      reply_to_message_id = COALESCE($reply_to_message_id, reply_to_message_id),
      reply_preview_text = COALESCE($reply_preview_text, reply_preview_text),
      reply_preview_type = COALESCE($reply_preview_type, reply_preview_type),
      reply_sender_name = COALESCE($reply_sender_name, reply_sender_name),
      reply_sender_id = COALESCE($reply_sender_id, reply_sender_id)`,
    { ...baseParams,
      $reply_to_message_id: replyIdToWrite,
      $reply_preview_text: msg.replyPreviewText || null,
      $reply_preview_type: msg.replyPreviewType || null,
      $reply_sender_name: msg.replySenderName || null,
      $reply_sender_id: msg.replySenderId || null,
    });
  } else {
    // Fallback: reply data only in payload JSON
    await db.runAsync(`INSERT INTO messages (
      id, seq, server_message_id, temp_id, chat_id, group_id,
      sender_id, sender_name, sender_type, receiver_id,
      text, type, status, timestamp, created_at, synced,
      is_deleted, deleted_for, deleted_by, placeholder_text,
      is_edited, edited_at, media_url, media_type, preview_url,
      local_uri, media_id, reactions, delivered_to, read_by, payload, extra, client_message_id
    ) VALUES (
      $id, $seq, $server_message_id, $temp_id, $chat_id, $group_id,
      $sender_id, $sender_name, $sender_type, $receiver_id,
      $text, $type, $status, $timestamp, $created_at, $synced,
      $is_deleted, $deleted_for, $deleted_by, $placeholder_text,
      $is_edited, $edited_at, $media_url, $media_type, $preview_url,
      $local_uri, $media_id, $reactions, $delivered_to, $read_by, $payload, $extra, $client_message_id
    ) ON CONFLICT(id) DO UPDATE SET
      client_message_id = COALESCE($client_message_id, client_message_id),
      seq = COALESCE($seq, seq),
      server_message_id = COALESCE($server_message_id, server_message_id),
      temp_id = COALESCE($temp_id, temp_id),
      chat_id = COALESCE($chat_id, chat_id),
      group_id = COALESCE($group_id, group_id),
      sender_id = COALESCE($sender_id, sender_id),
      sender_name = COALESCE($sender_name, sender_name),
      sender_type = COALESCE($sender_type, sender_type),
      receiver_id = COALESCE($receiver_id, receiver_id),
      text = CASE WHEN $is_deleted = 1 THEN $text WHEN is_edited = 1 AND $is_edited = 0 THEN text ELSE $text END,
      type = COALESCE($type, type),
      status = CASE
        WHEN $status IN ('seen','read') THEN $status
        WHEN $status = 'delivered' AND status NOT IN ('seen','read') THEN $status
        WHEN $status = 'sent' AND status NOT IN ('seen','read','delivered') THEN $status
        ELSE COALESCE($status, status) END,
      timestamp = COALESCE($timestamp, timestamp),
      created_at = COALESCE($created_at, created_at),
      synced = MAX(synced, $synced),
      is_deleted = MAX(is_deleted, $is_deleted),
      deleted_for = COALESCE($deleted_for, deleted_for),
      deleted_by = COALESCE($deleted_by, deleted_by),
      placeholder_text = COALESCE($placeholder_text, placeholder_text),
      is_edited = MAX(is_edited, $is_edited),
      edited_at = COALESCE($edited_at, edited_at),
      media_url = COALESCE($media_url, media_url),
      media_type = COALESCE($media_type, media_type),
      preview_url = COALESCE($preview_url, preview_url),
      local_uri = COALESCE($local_uri, local_uri),
      media_id = COALESCE($media_id, media_id),
      reactions = COALESCE($reactions, reactions),
      delivered_to = COALESCE($delivered_to, delivered_to),
      read_by = COALESCE($read_by, read_by),
      payload = COALESCE($payload, payload),
      extra = COALESCE($extra, extra)`,
    baseParams);
  }
  }; // end runSQL

  try {
    await runSQL();
    // Keep the highest known edit version (E-A-07); a separate statement so the
    // two large upserts above stay untouched.
    const ev = Number(msg.editVersion);
    if (Number.isFinite(ev) && ev > 0) {
      try {
        await db.runAsync(
          `UPDATE messages SET edit_version = MAX(COALESCE(edit_version, 0), $v) WHERE id = $id`,
          { $v: ev, $id: id },
        );
      } catch {}
    }
    // Media availability (V18) — same separate-statement pattern. Only written
    // when the incoming message carries it, so tick/partial upserts keep the
    // stored state.
    const avail = pickMediaAvailability(msg);
    if (avail.mediaStatus) {
      try {
        await db.runAsync(
          `UPDATE messages SET media_status = $s, media_unavailable_reason = $r WHERE id = $id`,
          { $s: avail.mediaStatus, $r: avail.mediaUnavailableReason || null, $id: id },
        );
      } catch {}
    }
  } catch (err) {
    // Handle unique constraint violation on server_message_id:
    // Another row with the same server_message_id but different id exists
    if (!_retried && err?.message?.includes('UNIQUE') && (msg.serverMessageId || msg.clientMessageId)) {
      if (msg.serverMessageId) {
        await db.runAsync(`DELETE FROM messages WHERE server_message_id = $s AND id != $id`, { $s: msg.serverMessageId, $id: id });
      }
      // idx_messages_client_uuid: an older row already claimed this
      // clientMessageId under a different id — it IS this same logical
      // message, so drop it and let the canonical insert win.
      if (msg.clientMessageId) {
        await db.runAsync(`DELETE FROM messages WHERE client_message_id = $c AND id != $id`, { $c: String(msg.clientMessageId), $id: id });
      }
      return _runInsert(db, msg, true);
    }
    throw err;
  }
};

/**
 * Preserve locally edited/deleted state when server sends stale data.
 */
const _preserveLocalState = async (db, msg) => {
  const id = msg.serverMessageId || msg.id || msg.tempId;
  if (!id) return null;

  let existing = null;
  try {
    existing = await db.getFirstAsync(`SELECT * FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`, { $id: id });
  } catch {}

  // Timestamp-only fallback link (no content match). MUST be restricted to TEXT
  // temp rows: media messages reconcile through their reliable tempId /
  // clientMessageId link (acknowledgeMessage), never by a ±5s timestamp guess.
  // Without the `type = 'text'` guard this content-AGNOSTIC delete would grab a
  // still-uploading media "sending" temp row when ANY nearby server message from
  // the same sender was synced (e.g. on a chat-list refresh) and silently delete
  // it — the "uploading media disappears on reopen" bug. Also skip entirely when
  // the incoming message is itself media (it links by id/tempId, above).
  const incomingType = String(msg.type || msg.mediaType || 'text');
  const isIncomingMedia = ['image', 'video', 'audio', 'file', 'album'].includes(incomingType);
  // Also requires the SAME text and an incoming copy with no link key: the
  // content-agnostic version deleted "hi" (still sending) the moment the
  // confirmed "how are you" from the same sender arrived within 5s. A copy that
  // carries clientMessageId is linked exactly above and never reaches here.
  if (!existing && !isIncomingMedia && !msg.clientMessageId && msg.senderId && msg.timestamp) {
    const ts = Number(msg.timestamp || 0);
    if (ts > 0) {
      try {
        existing = await db.getFirstAsync(
          `SELECT * FROM messages WHERE chat_id = $cid AND sender_id = $sid AND id LIKE 'temp_%' AND type = 'text' AND text = $text AND ABS(timestamp - $ts) < 5000 ORDER BY ABS(timestamp - $ts) ASC, is_edited DESC LIMIT 1`,
          { $cid: msg.chatId, $sid: msg.senderId, $text: msg.text || '', $ts: ts }
        );
        if (existing?.id) await db.runAsync(`DELETE FROM messages WHERE id = $id`, { $id: existing.id });
      } catch {}
    }
  }

  if (!existing) return null;

  let merged = null;
  if (existing.is_edited && !msg.isEdited && !msg.editedAt) merged = { ...msg, text: existing.text, isEdited: true, editedAt: new Date().toISOString() };
  if (!merged && existing.is_deleted && !msg.isDeleted) merged = { ...msg, text: 'This message was deleted', isDeleted: true, deletedFor: existing.deleted_for, mediaUrl: null, previewUrl: null, localUri: null };
  if (!merged && existing.local_uri && !msg.localUri) merged = { ...msg, localUri: existing.local_uri, previewUrl: msg.previewUrl || existing.local_uri };

  if (!merged) {
    const ip = STATUS_PRIORITY[msg.status] || 0;
    const ep = STATUS_PRIORITY[existing.status] || 0;
    // Don't override an explicitly-set 'scheduled'/'processing' status with a higher-priority one
    if (ep > ip && msg.status !== 'scheduled' && msg.status !== 'processing') merged = { ...msg, status: existing.status };
    // Protect existing 'scheduled'/'processing' status from being overwritten by server sync data
    // Only clearScheduleData() or updateMessageStatus() should transition scheduled → sent
    if ((existing.status === 'scheduled' || existing.status === 'processing') && msg.status !== 'scheduled' && msg.status !== 'processing') {
      const existPayload = parseJSON(existing.payload);
      // ...unless it is the server reporting the DELIVERY: scheduleTime has
      // passed and the server says sent/delivered/read. The sender missed the
      // message:sent:ack (app closed at delivery time) — protecting the row
      // here left a clock icon, and a Cancel the server refuses, forever.
      const dueMs = Date.parse(existPayload?.scheduleTime || '');
      const deliveredNow = ['sent', 'delivered', 'read', 'seen'].includes(String(msg.status || '').toLowerCase())
        && Number.isFinite(dueMs) && dueMs <= Date.now();
      if (deliveredNow) {
        merged = {
          ...msg,
          isScheduled: false,
          scheduleTime: null,
          wasScheduled: true,
          scheduleTimeLabel: existPayload?.scheduleTimeLabel || null,
        };
      } else if (existPayload?.isScheduled) {
        merged = { ...msg, status: existing.status, isScheduled: true, scheduleTime: existPayload.scheduleTime, scheduleTimeLabel: existPayload.scheduleTimeLabel };
      }
    }
  }

  // Preserve reactions only when the incoming msg has NO reactions field (undefined/null).
  // An explicit empty {} is the server saying "no reactions" → let it clear the row.
  if (existing.reactions && msg.reactions == null) {
    try {
      const r = JSON.parse(existing.reactions);
      if (r && Object.keys(r).length > 0) {
        if (merged) merged.reactions = r; else merged = { ...msg, reactions: r };
      }
    } catch {}
  }

  return merged;
};

// ─── LOAD ───────────────────────────────────────────────

const loadMessages = async (chatId, opts = {}) => {
  if (!chatId) return [];
  const { limit = 50, offset = 0, afterTimestamp = 0, beforeTimestamp = 0, beforeId = null, skipCleanup = false } = opts;

  // ── STEP 1: Lightweight cleanup — only run on first load (not every refresh) ──
  // This is a WRITE on the read path; route it through the write mutex so it can't
  // race the exclusive-transaction batch writers (was a silent SQLITE_BUSY source).
  if (!skipCleanup) {
    // FIRE-AND-FORGET: this write used to be AWAITED, which parked the
    // first-paint read behind the write mutex — right after a chat-list
    // refresh (upsertChats) or the first-sync warm holds it, opening a chat
    // sat on the loader until the whole write drained. Display correctness
    // doesn't need it synchronously: the in-memory dedup already suppresses
    // temp/server twins; this just tidies the stored rows for later reads.
    runExclusive(async () => {
      const wdb = await getDB();
      await wdb.runAsync(
        `DELETE FROM messages WHERE chat_id = $cid AND id LIKE 'temp_%' AND server_message_id IS NOT NULL`,
        { $cid: chatId }
      );
    }).catch(() => {});
  }

  // ── STEP 2: Load raw rows using indexed query ──
  // `beforeTimestamp` is the OLDER-history pagination cursor: it loads the page of
  // messages strictly older than the oldest one currently shown. Cursor-based
  // paging is immune to the offset drift that happens when the displayed list
  // count (after dedup + optimistic/scheduled rows) diverges from the SQLite row
  // count — the old `offset` paging could skip rows or get stuck and never reveal
  // older history on a cold-start scroll-up.
  //
  // Run on the dedicated READER connection so this first-paint query reads the
  // last committed snapshot immediately instead of queueing behind the writer
  // storm on the shared connection.
  const rows = await _readQuery(async (db) => {
    if (beforeTimestamp > 0) {
      // Composite (timestamp, id) keyset: with `beforeId`, rows sharing the
      // exact boundary timestamp are paged too (strict `timestamp <` alone
      // skipped same-millisecond ties at the page edge forever). `id DESC`
      // matches the ORDER BY tiebreak so the cursor is deterministic.
      if (beforeId) {
        return db.getAllAsync(
          `SELECT * FROM messages WHERE chat_id = $cid AND (timestamp < $bts OR (timestamp = $bts AND id < $bid)) ORDER BY timestamp DESC, id DESC LIMIT $lim`,
          { $cid: chatId, $bts: beforeTimestamp, $bid: String(beforeId), $lim: limit }
        );
      }
      return db.getAllAsync(
        `SELECT * FROM messages WHERE chat_id = $cid AND timestamp < $bts ORDER BY timestamp DESC, id DESC LIMIT $lim`,
        { $cid: chatId, $bts: beforeTimestamp, $lim: limit }
      );
    }
    if (afterTimestamp > 0) {
      return db.getAllAsync(
        `SELECT * FROM messages WHERE chat_id = $cid AND timestamp > $ts ORDER BY timestamp DESC, id DESC LIMIT $lim OFFSET $off`,
        { $cid: chatId, $ts: afterTimestamp, $lim: limit, $off: offset }
      );
    }
    return db.getAllAsync(
      `SELECT * FROM messages WHERE chat_id = $cid ORDER BY timestamp DESC, id DESC LIMIT $lim OFFSET $off`,
      { $cid: chatId, $lim: limit, $off: offset }
    );
  });

  if (rows.length === 0) return [];

  // ── STEP 3: Batch-lookup reply data ──
  let replyMap = {};
  try {
    const allIds = [];
    for (const row of rows) {
      if (row.id) allIds.push(row.id);
      if (row.server_message_id && row.server_message_id !== row.id) allIds.push(row.server_message_id);
      if (row.temp_id && row.temp_id !== row.id) allIds.push(row.temp_id);
    }
    if (allIds.length > 0) {
      const BATCH = 200;
      for (let i = 0; i < allIds.length; i += BATCH) {
        const batch = allIds.slice(i, i + BATCH);
        const ph = batch.map(() => '?').join(',');
        const replyRows = await _readQuery((db) => db.getAllAsync(`SELECT * FROM message_replies WHERE message_id IN (${ph})`, batch));
        for (const r of replyRows) {
          replyMap[r.message_id] = {
            replyToMessageId: r.reply_to_message_id,
            replyPreviewText: r.reply_preview_text,
            replyPreviewType: r.reply_preview_type,
            replySenderName: r.reply_sender_name,
            replySenderId: r.reply_sender_id,
          };
        }
      }
    }
  } catch {}

  // ── STEP 4: Convert rows + enrich with reply data ──
  // Hydrate the delete-for-me registry once so any row that was delete-for-me'd
  // (and later resurrected by a sync/upsert race) is filtered out on read too.
  await ensureDeletedForMeLoaded();
  const allMsgs = [];
  for (const row of rows) {
    const msg = rowToMsg(row);
    if (!msg) continue;
    if (isDeletedForMe(msg.serverMessageId, msg.id, msg.tempId)) continue;
    if (!msg.replyToMessageId) {
      const rd = replyMap[msg.id] || replyMap[msg.serverMessageId] || replyMap[msg.tempId];
      if (rd) Object.assign(msg, rd);
    }
    allMsgs.push(msg);
  }

  // ── STEP 5: Fast ID-based dedup (fingerprint only needed for temp rows) ──
  // A message stored under both its UUID and its Mongo _id shares no id —
  // dropAlternateIdTwins keeps the UUID row until deduplicateChat removes the
  // other one from disk.
  const seenIds = new Set();
  const result = [];

  for (const msg of dropAlternateIdTwins(allMsgs)) {
    // Identity only. clientMessageId links an optimistic temp row to its
    // confirmed copy exactly; the old text fingerprint also dropped a genuine
    // second "ok" that was still sending when a confirmed "ok" sat within 30s.
    const ids = [msg.serverMessageId, msg.id, msg.tempId, msg.clientMessageId].filter(Boolean);
    if (ids.some(id => seenIds.has(id))) continue;

    for (const id of ids) seenIds.add(id);
    result.push(msg);
  }

  return result;
};

const getMessage = async (messageId) => {
  if (!messageId) return null;
  const db = await getDB();
  const row = await db.getFirstAsync(`SELECT * FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`, { $id: messageId });
  return rowToMsg(row);
};

const findTempRowByContent = async (chatId, senderId, text, timestamp) => {
  if (!chatId || !senderId) return null;
  const db = await getDB();
  try {
    // TEXT-ONLY link. This resolves a self-echo that arrived WITHOUT a tempId by
    // matching content; a captionless text/echo (text='') must never resolve to a
    // still-uploading captionless MEDIA temp row and acknowledge it prematurely.
    // Media self-echoes always carry their clientMessageId/tempId and link there.
    const row = await db.getFirstAsync(
      `SELECT * FROM messages WHERE chat_id = $cid AND sender_id = $sid AND id LIKE 'temp_%' AND type = 'text' AND text = $text AND ABS(timestamp - $ts) < 10000 LIMIT 1`,
      { $cid: chatId, $sid: senderId, $text: text || '', $ts: timestamp || 0 }
    );
    return row ? rowToMsg(row) : null;
  } catch { return null; }
};

/**
 * The still-unacknowledged local row for a media send, found by its mediaId.
 *
 * Companion to findTempRowByContent for the case that helper deliberately cannot
 * serve: a captionless photo/video has text='', so content matching can neither
 * identify it nor tell it apart from another captionless upload. The mediaId is
 * the server's own handle for the uploaded file and comes back on the echo, so it
 * identifies the send exactly.
 *
 * Only rows that ORIGINATED as an optimistic send on this device are eligible
 * (they carry a temp_id), and `excludeId` skips the echo's own row so an already
 * acknowledged send never matches itself. The send path mints a client-side
 * messageId while the ack is outstanding, so the row being looked for is often
 * NOT under a temp_ id any more — which is why the temp_id column, not the id
 * shape, is the test. Without this, a broadcast echo carrying no clientMessageId
 * became a SECOND row next to the one already on screen: the uploading bubble and
 * the sent bubble at once.
 */
const findPendingRowByMediaId = async (chatId, senderId, mediaId, timestamp, excludeId = null) => {
  if (!chatId || !senderId || !mediaId) return null;
  const db = await getDB();
  try {
    const row = await db.getFirstAsync(
      `SELECT * FROM messages
         WHERE chat_id = $cid AND sender_id = $sid AND media_id = $mid
           AND (temp_id IS NOT NULL OR id LIKE 'temp_%')
           AND id != $ex AND COALESCE(server_message_id, '') != $ex
           AND ABS(timestamp - $ts) < 120000
         ORDER BY ABS(timestamp - $ts) ASC
         LIMIT 1`,
      {
        $cid: chatId, $sid: senderId, $mid: String(mediaId),
        $ts: timestamp || 0, $ex: excludeId ? String(excludeId) : '\u0000',
      }
    );
    return row ? rowToMsg(row) : null;
  } catch { return null; }
};

const messageExists = async (messageId) => {
  if (!messageId) return false;
  const db = await getDB();
  const r = await db.getFirstAsync(`SELECT 1 FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`, { $id: messageId });
  return Boolean(r);
};

// Has this send (its temp id = client_message_id) already been confirmed by the
// server? Used by the media upload-queue flush so a stale queue row never
// re-uploads a delivered file.
const hasConfirmedSend = async (chatId, tempId) => {
  if (!tempId) return false;
  const db = await getDB();
  if (!db) return false;
  const row = await db.getFirstAsync(
    `SELECT id FROM messages WHERE id NOT LIKE 'temp_%' AND id NOT LIKE 'msg_%'
       AND (client_message_id = $t OR temp_id = $t) ${chatId ? 'AND chat_id = $c' : ''} LIMIT 1`,
    chatId ? { $t: String(tempId), $c: String(chatId) } : { $t: String(tempId) }
  );
  return Boolean(row);
};

const acknowledgeMessage = async (tempId, serverMessageId, seq = null) => {
  if (!tempId || !serverMessageId) return;
  return runExclusive(async () => {
  const db = await getDB();

  const serverRow = await db.getFirstAsync(`SELECT id, is_edited, status FROM messages WHERE id = $s OR server_message_id = $s LIMIT 1`, { $s: serverMessageId });
  const tempRow = await db.getFirstAsync(`SELECT id, is_edited, status, payload, reply_to_message_id, reply_preview_text, reply_preview_type, reply_sender_name, reply_sender_id FROM messages WHERE id = $t OR temp_id = $t LIMIT 1`, { $t: tempId });

  // Preserve 'scheduled'/'processing' status — don't overwrite it with 'sent' during acknowledge.
  // Also preserve any HIGHER status (delivered/seen/read) that may already be on the temp OR
  // server row from prior status events — without this, re-acknowledging an already-delivered
  // message on chat re-open silently downgrades the bubble back to single tick.
  const tempPayload = tempRow ? parseJSON(tempRow.payload) : null;
  const isScheduledMsg = tempRow?.status === 'scheduled' || tempRow?.status === 'processing' || tempPayload?.isScheduled;
  const pickHigher = (a, b) => ((STATUS_PRIORITY[a] || 0) >= (STATUS_PRIORITY[b] || 0) ? a : b);
  let ackStatus = isScheduledMsg
    ? (tempRow?.status || 'scheduled')
    : pickHigher(pickHigher(tempRow?.status || 'sent', serverRow?.status || 'sent'), 'sent');
  // T-A-01: lift the ack status with a receipt that beat the ack, and with the
  // stored peer watermark when it already covers this seq (forward-only).
  if (!isScheduledMsg) {
    try {
      const early = earlyReceipts.peek([serverMessageId, tempId, tempRow?.id]);
      const _seq = Number(seq);
      let wm = null;
      if (Number.isFinite(_seq) && _seq > 0) {
        const cidRow = await db.getFirstAsync(
          `SELECT c.read_up_to_seq AS r, c.delivered_up_to_seq AS d
             FROM messages m JOIN chats c ON c.chat_id = m.chat_id
            WHERE (m.id = $t OR m.temp_id = $t OR m.id = $s OR m.server_message_id = $s) AND COALESCE(c.is_group, 0) = 0 LIMIT 1`,
          { $t: tempId, $s: serverMessageId }
        );
        if (cidRow) wm = cidRow;
      }
      const lifted = statusAtAck({
        stored: ackStatus, early, seq,
        readUpToSeq: wm?.r || 0, deliveredUpToSeq: wm?.d || 0,
      });
      if (lifted && (STATUS_PRIORITY[lifted] || 0) > (STATUS_PRIORITY[ackStatus] || 0)) ackStatus = lifted;
    } catch {}
  }

  if (serverRow && tempRow && serverRow.id !== tempRow.id) {
    // Rescue reactions from temp row before it gets deleted
    let tempReactions = null;
    try {
      const tempFull = await db.getFirstAsync(`SELECT reactions FROM messages WHERE id = $t LIMIT 1`, { $t: tempRow.id });
      if (tempFull?.reactions) tempReactions = tempFull.reactions;
    } catch {}

    if (tempRow.is_edited && !serverRow.is_edited) {
      await db.runAsync(`DELETE FROM messages WHERE id = $s`, { $s: serverRow.id });
      await db.runAsync(`UPDATE messages SET id = $s, server_message_id = $s, synced = 1, status = $st WHERE id = $t`, { $s: serverMessageId, $t: tempRow.id, $st: ackStatus });
    } else {
      // Before deleting temp row, copy its reply data and reactions to the server row
      if (_hasReplyColumns && tempRow.reply_to_message_id) {
        await db.runAsync(
          `UPDATE messages SET
            reply_to_message_id = COALESCE(reply_to_message_id, $rid),
            reply_preview_text = COALESCE(reply_preview_text, $rtext),
            reply_preview_type = COALESCE(reply_preview_type, $rtype),
            reply_sender_name = COALESCE(reply_sender_name, $rname),
            reply_sender_id = COALESCE(reply_sender_id, $rsid),
            temp_id = COALESCE(temp_id, $tempId)
          WHERE id = $s`,
          {
            $s: serverRow.id,
            $rid: tempRow.reply_to_message_id,
            $rtext: tempRow.reply_preview_text || null,
            $rtype: tempRow.reply_preview_type || null,
            $rname: tempRow.reply_sender_name || null,
            $rsid: tempRow.reply_sender_id || null,
            $tempId: tempId,
          }
        );
      }
      // Copy reactions from temp row to server row if server row has none
      if (tempReactions) {
        await db.runAsync(
          `UPDATE messages SET reactions = COALESCE(reactions, $r), temp_id = COALESCE(temp_id, $tempId) WHERE id = $s`,
          { $s: serverRow.id, $r: tempReactions, $tempId: tempId }
        );
      }
      await db.runAsync(`DELETE FROM messages WHERE id = $t`, { $t: tempRow.id });
    }
  } else if (tempRow && !serverRow) {
    await db.runAsync(`UPDATE messages SET id = $s, server_message_id = $s, synced = 1, status = $st WHERE temp_id = $t OR id = $t`, { $s: serverMessageId, $t: tempId, $st: ackStatus });
  }

  // Copy reply data to serverId in permanent table. Awaited WITH the held
  // connection: fire-and-forget here could run after the enclosing
  // runExclusive released the mutex — a bare write racing the batch writers.
  const rd = await getReplyData(tempId);
  if (rd) {
    try { await saveReplyData(serverMessageId, rd, db); } catch {}
  }

  // The ack carries the server-allocated per-chat `seq`. It was dropped here,
  // so every message THIS device sent stayed seq-less locally (verified: own
  // rows seq=null while the receiver's copy had it) — the seq cursor that the
  // reconnect catch-up and read watermarks depend on then had holes exactly at
  // our own messages. Write it once; never overwrite a known seq.
  const _ackSeq = Number(seq);
  if (Number.isFinite(_ackSeq) && _ackSeq > 0) {
    try {
      await db.runAsync(
        `UPDATE messages SET seq = $q WHERE (id = $s OR server_message_id = $s) AND (seq IS NULL OR seq = 0)`,
        { $q: _ackSeq, $s: serverMessageId }
      );
    } catch {}
  }
  // T-A-01/03: (a) when the server row survived the swap (echo upsert won), lift
  // its status forward-only to the ack status; (b) the chat row's stored last
  // message id was written with the TEMP id at send time and receipts carry the
  // server id: swap it, and lift its tick forward-only.
  try {
    const ap = STATUS_PRIORITY[ackStatus] || 0;
    if (ap > STATUS_PRIORITY.sent) {
      const lowerSt = Object.entries(STATUS_PRIORITY).filter(([, p]) => p > 0 && p < ap).map(([k]) => k);
      const ph = lowerSt.map(() => '?').join(',');
      await db.runAsync(
        `UPDATE messages SET status = ? WHERE (id = ? OR server_message_id = ?) AND status IN (${ph})`,
        [ackStatus, serverMessageId, serverMessageId, ...lowerSt]
      );
    }
    const chatRef = await db.getFirstAsync(
      `SELECT chat_id FROM messages WHERE id = $s OR server_message_id = $s LIMIT 1`,
      { $s: serverMessageId }
    );
    if (chatRef?.chat_id) {
      await db.runAsync(
        `UPDATE chats SET last_message_id = $s WHERE chat_id = $cid AND last_message_id IN ($t, $tid)`,
        { $s: serverMessageId, $cid: chatRef.chat_id, $t: String(tempId), $tid: String(tempRow?.id || tempId) }
      );
      const chatTick = ap >= STATUS_PRIORITY.seen ? 'seen' : (ap >= STATUS_PRIORITY.delivered ? 'delivered' : null);
      if (chatTick) {
        const lowerChat = chatTick === 'seen' ? ['sent', 'delivered'] : ['sent'];
        const ph2 = lowerChat.map(() => '?').join(',');
        await db.runAsync(
          `UPDATE chats SET last_message_status = ?, updated_at = ?
            WHERE chat_id = ? AND last_message_id = ? AND last_message_status IN (${ph2})`,
          [chatTick, Date.now(), chatRef.chat_id, serverMessageId, ...lowerChat]
        );
      }
    }
  } catch {}
  // NUCLEAR CLEANUP: after acknowledge, delete ALL remaining temp rows that could
  // be orphans of this same message (matched by sender + text + timestamp).
  // This catches stale temp rows re-created by saveMessagesToLocal race conditions.
  try {
    const finalRow = await db.getFirstAsync(`SELECT chat_id, sender_id, text, timestamp FROM messages WHERE id = $s OR server_message_id = $s LIMIT 1`, { $s: serverMessageId });
    if (finalRow && finalRow.sender_id && finalRow.timestamp) {
      // TEXT-ONLY: a captionless media has text='' — an unscoped delete here would
      // wipe a sibling captionless media still uploading (same empty text, within
      // 30s). Media temp rows are removed via their exact tempId link above, never
      // by this content-based sweep.
      // Orphans of THIS send only — matched by its exact key. The old
      // content sweep deleted EVERY temp "ok" within 30s, including a second
      // genuine "ok" still being sent.
      await db.runAsync(
        `DELETE FROM messages WHERE chat_id = $cid AND id LIKE 'temp_%' AND (id = $t OR temp_id = $t OR client_message_id = $t)`,
        { $cid: finalRow.chat_id, $t: String(tempId) }
      );
    }
  } catch {}
  });
};

// ── Coalesced message-status writer ──────────────────────────────────────
// Delivery/read receipts arrive PER-MESSAGE in bursts; writing each as its own
// UPDATE was the dominant SQLITE_BUSY source (each raced the exclusive-transaction
// batch writers for the WAL lock). We buffer status changes for a short window and
// flush them as ONE multi-row UPDATE per target status — through `runExclusive`, so
// they serialize with every other writer. Monotonic by construction: a row is only
// advanced from a strictly-lower standard status (priority > 0 and < target), so
// out-of-order/replayed events never downgrade, and protected statuses
// (scheduled/cancelled/processing/failed = priority 0) are never overwritten.
const STATUS_COALESCE_MS = 150;
let _statusBuffer = new Map();      // messageId -> highest-rank target status
let _statusFlushTimer = null;
let _statusFlushPromise = null;
let _statusFlushResolve = null;

const _flushStatusBuffer = async () => {
  _statusFlushTimer = null;
  const resolveFlush = _statusFlushResolve;
  _statusFlushResolve = null;
  _statusFlushPromise = null;
  if (_statusBuffer.size === 0) { if (resolveFlush) resolveFlush(); return; }

  const buf = _statusBuffer;
  _statusBuffer = new Map();

  // Group ids by target status so each status is one UPDATE … WHERE id IN (…).
  const byStatus = new Map();
  for (const [id, status] of buf) {
    if (!byStatus.has(status)) byStatus.set(status, []);
    byStatus.get(status).push(String(id));
  }

  try {
    await runExclusiveWithRetry(async () => {
      const db = await getDB();
      for (const [status, ids] of byStatus) {
        const tp = STATUS_PRIORITY[status] || 0;
        // Only standard statuses strictly below the target (excludes the
        // priority-0 protected set automatically).
        const lower = Object.entries(STATUS_PRIORITY)
          .filter(([, p]) => p > 0 && p < tp)
          .map(([s]) => s);
        // T-A-12: a retry ('sending') may lift a row out of 'failed' so a stale
        // red icon does not survive a re-read. Receipts (rank >= sent) never
        // touch 'failed' here.
        // Same for an upload the user cancelled and then retried: without this
        // the retry ran while SQLite kept 'cancelled', and the next re-read put
        // the Cancelled/Retry face back over a live upload.
        if (status === 'sending' || status === 'queued') lower.push('failed', 'cancelled');
        if (!lower.length) continue;
        const CHUNK = 200; // keep bound SQLite variable count sane
        for (let i = 0; i < ids.length; i += CHUNK) {
          const slice = ids.slice(i, i + CHUNK);
          const idPh = slice.map(() => '?').join(',');
          const stPh = lower.map(() => '?').join(',');
          await db.runAsync(
            `UPDATE messages SET status = ?
             WHERE (id IN (${idPh}) OR server_message_id IN (${idPh}) OR temp_id IN (${idPh}))
               AND status IN (${stPh})`,
            [status, ...slice, ...slice, ...slice, ...lower]
          );
        }
      }
    });
  } catch (err) {
    console.warn('[ChatDB] status flush error:', err?.message);
  } finally {
    if (resolveFlush) resolveFlush();
  }
};

// Public API unchanged: callers still call updateMessageStatus(id, status) and may
// await the returned promise (resolves when the coalesced flush lands).
const updateMessageStatus = async (messageId, newStatus) => {
  if (String(newStatus) === 'failed') console.warn('[FAILED-TRACE] ChatDatabase.updateMessageStatus', { messageId });
  if (!messageId || !newStatus) return false;
  const np = STATUS_PRIORITY[newStatus] || 0;

  // (markSendRefused below is the one 'failed' write that skips the T-A-12 guard.)
  // Protected / unknown target (scheduled/cancelled/processing/failed → priority 0):
  // not part of the monotonic forward chain, so write it directly (serialized),
  // bypassing the coalescer. Rare path (e.g. marking a send failed).
  if (np <= 0) {
    // T-A-12: 'failed' must never downgrade a row the server already accepted
    // (sent/delivered/seen, or carrying a server id): a late send-failure from
    // a duplicate path was flipping delivered rows red.
    // An upload cancel gets the same guard: it must never mark a row the
    // server already accepted (late tap racing the ack).
    const guardFailed = newStatus === 'failed' || newStatus === 'cancelled';
    if (guardFailed) {
      // a buffered retry/send write must not resurrect the row after this
      const buffered = _statusBuffer.get(String(messageId));
      if (buffered && (STATUS_PRIORITY[buffered] || 0) <= STATUS_PRIORITY.sending) _statusBuffer.delete(String(messageId));
    }
    return runExclusive(async () => {
      const db = await getDB();
      await db.runAsync(
        `UPDATE messages SET status = $s WHERE (id = $id OR server_message_id = $id OR temp_id = $id)
         ${guardFailed ? `AND status NOT IN ('sent','delivered','seen','read') AND (server_message_id IS NULL OR server_message_id = '')` : ''}`,
        { $s: newStatus, $id: String(messageId) }
      );
      return true;
    }).catch((err) => { console.warn('[ChatDB] updateMessageStatus(direct) error:', err?.message); return false; });
  }

  const key = String(messageId);
  // T-A-01: remember delivered/seen so an ack that lands later can replay it.
  if (np >= STATUS_PRIORITY.delivered) earlyReceipts.record(key, newStatus);
  const prev = _statusBuffer.get(key);
  if (!prev || (STATUS_PRIORITY[prev] || 0) < np) {
    _statusBuffer.set(key, newStatus); // keep only the highest-rank target
  }
  // Big burst → flush now rather than waiting out the window.
  if (_statusBuffer.size >= 200) {
    if (_statusFlushTimer) { clearTimeout(_statusFlushTimer); _statusFlushTimer = null; }
    _flushStatusBuffer().catch(() => {});
  } else if (!_statusFlushTimer) {
    _statusFlushTimer = setTimeout(() => { _flushStatusBuffer().catch(() => {}); }, STATUS_COALESCE_MS);
  }
  // Resolve immediately: callers are fire-and-forget and the UI reads live state
  // from Redux, not this cache. The buffered row lands within the coalesce window.
  // (Returning the flush promise here would block SqliteWriter._drain ~150ms per
  // op and defeat coalescing.)
  return true;
};

// Chat-list tick follows the LAST MESSAGE ROW: bump chats.last_message_status
// to 'seen' only when that very message is now seen (a bounded read must not
// turn the preview tick blue for a newer, unread last message).
const _syncChatLastStatusSeen = async (db, chatId) => {
  await db.runAsync(
    `UPDATE chats SET last_message_status = 'seen', updated_at = $n
     WHERE chat_id = $cid AND last_message_status IN ('sent', 'delivered')
       AND EXISTS (SELECT 1 FROM messages m
                   WHERE m.chat_id = $cid AND m.status IN ('seen', 'read')
                     AND (m.id = chats.last_message_id OR m.server_message_id = chats.last_message_id))`,
    { $n: Date.now(), $cid: chatId }
  );
};

// Bulk-mark outgoing (sent/delivered) messages in a chat as 'seen' (blue tick)
// Called when the peer reads the chat — e.g. message:read:all:ack arrives.
//
// ALWAYS BOUNDED: an unbounded UPDATE here turned messages the peer had never
// seen (sent after the read) blue. The bound, in order of preference:
//   1. bound.upToSeq        — event carried readUpToSeq        → seq <= it
//   2. bound.upToTimestamp  — event carried its own time        → timestamp <= it
//   3. the stored peer read watermark (chats.read_up_to_seq)    → seq <= it
// With none of those available nothing is marked; the message:read:upto
// watermark (applyPeerWatermarkToOwnMessages) catches the rows up when it lands.
const updateAllSentMessagesInChatToSeen = async (chatId, myUserId, bound = {}) => {
  if (!chatId || !myUserId) return 0;
  const upToSeq = Number(bound?.upToSeq);
  const upToTs = Number(bound?.upToTimestamp);
  let boundSql;
  const params = { $cid: chatId, $uid: myUserId };
  if (Number.isFinite(upToSeq) && upToSeq > 0) {
    boundSql = 'AND seq IS NOT NULL AND seq <= $bseq';
    params.$bseq = upToSeq;
  } else if (Number.isFinite(upToTs) && upToTs > 0) {
    boundSql = 'AND timestamp <= $bts';
    params.$bts = upToTs;
  } else {
    boundSql = `AND seq IS NOT NULL
                AND seq <= COALESCE((SELECT read_up_to_seq FROM chats WHERE chat_id = $cid), 0)`;
  }
  // Serialize through the global write mutex. This is a high-frequency single
  // statement writer (fires on every message:read:all:ack); run bare it raced the
  // exclusive-transaction batch writers (upsertMessages / status feed / presence)
  // for the WAL writer lock and threw "database is locked". runExclusive queues it
  // behind any in-flight batch instead of competing for the lock.
  try {
    return await runExclusive(async () => {
      const db = await getDB();
      const result = await db.runAsync(
        `UPDATE messages SET status = 'seen'
         WHERE chat_id = $cid
           AND sender_id = $uid
           AND status IN ('sent', 'delivered')
           AND (is_deleted = 0 OR is_deleted IS NULL)
           ${boundSql}`,
        params
      );
      if (result?.changes) await _syncChatLastStatusSeen(db, chatId);
      return result?.changes || 0;
    });
  } catch (err) {
    console.warn('[ChatDB] updateAllSentMessagesInChatToSeen error:', err?.message);
    return 0;
  }
};

// Apply the peer's read/delivered watermark to OUR outgoing rows (monotonic:
// sent -> delivered -> seen only, never backwards). Rows with seq <= readUpTo
// become 'seen'; rows with seq <= deliveredUpTo become 'delivered'.
const applyPeerWatermarkToOwnMessages = async (chatId, myUserId, readUpToSeq, deliveredUpToSeq) => {
  if (!chatId || !myUserId) return 0;
  const r = Number(readUpToSeq) || 0;
  const d = Number(deliveredUpToSeq) || 0;
  if (r <= 0 && d <= 0) return 0;
  try {
    return await runExclusive(async () => {
      const db = await getDB();
      let changes = 0;
      if (r > 0) {
        const res = await db.runAsync(
          `UPDATE messages SET status = 'seen'
           WHERE chat_id = $cid AND sender_id = $uid
             AND status IN ('sent', 'delivered')
             AND seq IS NOT NULL AND seq <= $r
             AND (is_deleted = 0 OR is_deleted IS NULL)`,
          { $cid: chatId, $uid: myUserId, $r: r }
        );
        changes += res?.changes || 0;
        if (res?.changes) await _syncChatLastStatusSeen(db, chatId);
      }
      if (d > 0) {
        const res = await db.runAsync(
          `UPDATE messages SET status = 'delivered'
           WHERE chat_id = $cid AND sender_id = $uid
             AND status = 'sent'
             AND seq IS NOT NULL AND seq <= $d
             AND (is_deleted = 0 OR is_deleted IS NULL)`,
          { $cid: chatId, $uid: myUserId, $d: d }
        );
        changes += res?.changes || 0;
      }
      return changes;
    });
  } catch (err) {
    console.warn('[ChatDB] applyPeerWatermarkToOwnMessages error:', err?.message);
    return 0;
  }
};

// Update the last_message_status column in the chats table (chat list tick)
const updateChatLastMessageStatus = async (chatId, newStatus) => {
  if (!chatId || !newStatus) return;
  try {
    await runExclusive(async () => {
      const db = await getDB();
      await db.runAsync(
        `UPDATE chats SET last_message_status = $s, updated_at = $n WHERE chat_id = $id`,
        { $s: newStatus, $n: Date.now(), $id: chatId }
      );
    });
  } catch (err) {
    console.warn('[ChatDB] updateChatLastMessageStatus error:', err?.message);
  }
};

// Clear schedule data from payload when a scheduled message is delivered
const clearScheduleData = async (messageId, newStatus = 'sent') => {
  if (!messageId) return;
  try {
    await runExclusive(async () => {
      const db = await getDB();
      const row = await db.getFirstAsync(
        `SELECT id, payload FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`,
        { $id: messageId }
      );
      if (!row) return;
      const payload = parseJSON(row.payload);
      if (payload) {
        delete payload.isScheduled;
        delete payload.scheduleTime;
        // Keep scheduleTimeLabel for visual indicator on delivered scheduled messages
        payload.wasScheduled = true;
        await db.runAsync(
          `UPDATE messages SET status = $s, payload = $p WHERE id = $rid`,
          { $s: newStatus, $p: JSON.stringify(payload), $rid: row.id }
        );
      } else {
        await db.runAsync(
          `UPDATE messages SET status = $s WHERE id = $rid`,
          { $s: newStatus, $rid: row.id }
        );
      }
    });
  } catch (err) {
    console.warn('[ChatDB] clearScheduleData error:', err);
  }
};

// ─── DELETE-FOR-ME REGISTRY (anti-resurrection) ─────────────────────────────
// Lazily hydrated from AsyncStorage on first use, then kept in-memory so the hot
// load/upsert paths stay synchronous once warm.
let _deletedForMeSet = null;
let _deletedForMeLoad = null;

const _ensureDeletedForMe = async () => {
  if (_deletedForMeSet) return _deletedForMeSet;
  if (_deletedForMeLoad) return _deletedForMeLoad;
  _deletedForMeLoad = (async () => {
    try {
      const raw = await AsyncStorage.getItem(DELETED_FOR_ME_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      _deletedForMeSet = new Set(Array.isArray(arr) ? arr.map((x) => String(x)) : []);
    } catch {
      _deletedForMeSet = new Set();
    } finally {
      _deletedForMeLoad = null;
    }
    return _deletedForMeSet;
  })();
  return _deletedForMeLoad;
};

const _persistDeletedForMe = async () => {
  try {
    await AsyncStorage.setItem(DELETED_FOR_ME_KEY, JSON.stringify(Array.from(_deletedForMeSet || [])));
  } catch {}
};

// True if ANY of a message's ids has been delete-for-me'd. Synchronous — callers
// on the hot path must call ensureDeletedForMeLoaded() once beforehand.
const isDeletedForMe = (...ids) => {
  if (!_deletedForMeSet) return false;
  for (const id of ids) {
    if (id != null && _deletedForMeSet.has(String(id))) return true;
  }
  return false;
};

const ensureDeletedForMeLoaded = () => _ensureDeletedForMe();

const registerDeletedForMe = async (messageId) => {
  if (!messageId) return;
  await _ensureDeletedForMe();
  _deletedForMeSet.add(String(messageId));
  await _persistDeletedForMe();
};

// Delete-for-everyone that may arrive BEFORE its row is written (the insert of
// a message deleted seconds after it arrived can still be queued behind a slow
// write). markMessageDeleted's UPDATE then matches nothing and the late insert
// would store the original text. _runInsert consults this map and writes the
// row as deleted instead. In-memory, short-lived: the race window is seconds.
const PENDING_DELETE_TTL_MS = 10 * 60 * 1000;
const _pendingEveryoneDeletes = new Map(); // id -> { by, ph, at }

const _notePendingEveryoneDelete = (messageId, deletedBy, placeholderText) => {
  const now = Date.now();
  for (const [k, v] of _pendingEveryoneDeletes) {
    if (now - v.at > PENDING_DELETE_TTL_MS) _pendingEveryoneDeletes.delete(k);
  }
  _pendingEveryoneDeletes.set(String(messageId), {
    by: deletedBy || null,
    ph: placeholderText || 'This message was deleted',
    at: now,
  });
};

const _pendingEveryoneDeleteFor = (msg) => {
  if (!_pendingEveryoneDeletes.size || !msg) return null;
  for (const v of [msg.serverMessageId, msg.messageId, msg.id, msg.tempId]) {
    if (v == null) continue;
    const hit = _pendingEveryoneDeletes.get(String(v));
    if (hit && Date.now() - hit.at <= PENDING_DELETE_TTL_MS) return hit;
  }
  return null;
};

const markMessageDeleted = async (messageId, deletedBy, placeholderText) => {
  if (!messageId) return;
  _notePendingEveryoneDelete(messageId, deletedBy, placeholderText);
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(
      `UPDATE messages SET is_deleted = 1, deleted_for = 'everyone', deleted_by = $by, placeholder_text = $ph, text = $ph, type = 'system', media_url = NULL, media_type = NULL, preview_url = NULL, local_uri = NULL WHERE id = $id OR server_message_id = $id OR temp_id = $id`,
      { $id: messageId, $by: deletedBy || null, $ph: placeholderText || 'This message was deleted' }
    );
  });
};

// Undo a delete-for-everyone tombstone (used to roll back an optimistic delete
// that the server rejected). Directly clears the delete flags and rewrites the
// original content — the upsert merge can only RAISE is_deleted, so a plain
// upsert can't un-delete; this UPDATE can.
const restoreDeletedMessage = async (messageId, restored = {}) => {
  if (!messageId) return;
  _pendingEveryoneDeletes.delete(String(messageId));
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(
      `UPDATE messages SET is_deleted = 0, deleted_for = NULL, deleted_by = NULL, placeholder_text = NULL,
         text = $text, type = COALESCE($type, type), media_url = $media_url, media_type = COALESCE($media_type, media_type),
         preview_url = $preview_url, local_uri = $local_uri
       WHERE id = $id OR server_message_id = $id OR temp_id = $id`,
      {
        $id: messageId,
        $text: restored?.text ?? '',
        $type: restored?.type || null,
        $media_url: restored?.mediaUrl || null,
        $media_type: restored?.mediaType || null,
        $preview_url: restored?.previewUrl || restored?.mediaThumbnailUrl || null,
        $local_uri: restored?.localUri || null,
      }
    );
  });
};

const deleteMessageForMe = async (messageId) => {
  if (!messageId) return;
  // Register FIRST so a re-sync that races the hard-delete still gets filtered.
  await registerDeletedForMe(messageId);
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`DELETE FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id`, { $id: messageId });
  });
};

const updateReactions = async (messageId, reactions) => {
  if (!messageId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE messages SET reactions = $r WHERE id = $id OR server_message_id = $id OR temp_id = $id`, { $id: messageId, $r: reactions ? JSON.stringify(reactions) : null });
  });
};

// Apply an edit to a stored row.
//  - Guarded (default): only when the incoming edit is newer than what is stored
//    (editVersion, then editedAt - see shouldApplyEdit). Returns true if applied.
//  - opts.force: local optimistic write / rollback, bypasses the guard.
//  - opts.isEdited (force only): false restores an un-edited row (edited_at NULL).
//  - opts.editVersion: the server's version, stored with the text.
const updateMessageEdit = async (messageId, newText, editedAt, opts = {}) => {
  if (!messageId || !newText) return false;
  try {
    return await runExclusive(async () => {
      const db = await getDB();
      const where = `id = $id OR server_message_id = $id OR temp_id = $id`;
      const ev = Number(opts.editVersion);
      const hasVer = opts.editVersion != null && Number.isFinite(ev);
      if (!opts.force) {
        const row = await db.getFirstAsync(
          `SELECT edit_version, edited_at, is_edited FROM messages WHERE ${where} LIMIT 1`,
          { $id: messageId },
        );
        if (!row) return false;
        if (row.is_edited && !shouldApplyEdit(
          { editVersion: row.edit_version, editedAt: row.edited_at },
          { editVersion: hasVer ? ev : null, editedAt: editedAt || null },
        )) return false;
      }
      const restoreUnedited = opts.force && opts.isEdited === false;
      await db.runAsync(
        `UPDATE messages SET text = $t, is_edited = $ie, edited_at = $e${hasVer ? ', edit_version = $v' : ''} WHERE ${where}`,
        {
          $id: messageId,
          $t: newText,
          $ie: restoreUnedited ? 0 : 1,
          $e: restoreUnedited ? null : (editedAt || new Date().toISOString()),
          ...(hasVer ? { $v: ev } : {}),
        },
      );
      return true;
    });
  } catch (err) { console.warn('[ChatDB] updateMessageEdit error:', err); return false; }
};

// View Once — merge a status patch into the row's payload.viewOnce (the
// metadata lives ONLY in the payload JSON; no media is ever stored locally).
// `patch` example: { myStatus: 'opened', openedAt, openedCount, mediaDeleted }.
const updateMessageViewOnce = async (messageId, patch = {}) => {
  if (!messageId || !patch || typeof patch !== 'object') return;
  try {
    await runExclusive(async () => {
      const db = await getDB();
      const row = await db.getFirstAsync(
        `SELECT id, payload FROM messages WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`,
        { $id: messageId }
      );
      if (!row) return;
      let pp = {};
      try { pp = row.payload ? JSON.parse(row.payload) : {}; } catch { pp = {}; }
      const prev = pp.viewOnce || {};
      // A view already consumed stays "opened" — expiry never downgrades it.
      const next = { ...prev, ...patch };
      if (prev.myStatus === 'opened' && patch.myStatus === 'expired') next.myStatus = 'opened';
      pp.isViewOnce = true;
      pp.viewOnce = next;
      await db.runAsync(`UPDATE messages SET payload = $p WHERE id = $rid`, { $p: JSON.stringify(pp), $rid: row.id });
    });
  } catch (err) { console.warn('[ChatDB] updateMessageViewOnce error:', err?.message); }
};

// Persist a healed (re-signed) media URL so the 403→resolve round-trip does
// not repeat on every mount. URL columns only — never touches payload, and
// callers must NEVER invoke this for view-once rows (no media re-reference).
const updateMessageMediaUrl = async (messageId, { mediaUrl = null, mediaThumbnailUrl = null } = {}) => {
  if (!messageId || (!mediaUrl && !mediaThumbnailUrl)) return;
  const u = []; const p = { $id: messageId };
  if (mediaUrl) { u.push('media_url = $mu'); p.$mu = String(mediaUrl); }
  if (mediaThumbnailUrl) { u.push('preview_url = $pu'); p.$pu = String(mediaThumbnailUrl); }
  try {
    await runExclusive(async () => {
      const db = await getDB();
      await db.runAsync(`UPDATE messages SET ${u.join(', ')} WHERE id = $id OR server_message_id = $id OR temp_id = $id`, p);
    });
  } catch (err) { console.warn('[ChatDB] updateMessageMediaUrl error:', err?.message); }
};

/**
 * Set (uri) or clear (null) the local file a message's media is stored at. Used when a render-time
 * check finds the stored path stale (re-based after an iOS container change) or the file gone —
 * the generic upsert keeps the OLD value (`COALESCE($local_uri, local_uri)`), so it cannot clear it.
 */
const setMessageLocalUri = async (messageId, uri = null) => {
  if (!messageId) return;
  try {
    await runExclusive(async () => {
      const db = await getDB();
      await db.runAsync(
        `UPDATE messages SET local_uri = $u WHERE id = $id OR server_message_id = $id OR temp_id = $id`,
        { $id: String(messageId), $u: uri || null }
      );
    });
  } catch (err) { console.warn('[ChatDB] setMessageLocalUri error:', err?.message); }
};

const clearChat = async (chatId, clearedAt = null) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    if (clearedAt) {
      await db.runAsync(`DELETE FROM messages WHERE chat_id = $c AND timestamp <= $t`, { $c: chatId, $t: clearedAt });
    } else {
      await db.runAsync(`DELETE FROM messages WHERE chat_id = $c`, { $c: chatId });
    }
    const effectiveClearedAt = clearedAt || Date.now();
    await db.runAsync(`INSERT OR REPLACE INTO chat_meta (chat_id, cleared_at, updated_at) VALUES ($c, $t, $n)`, { $c: chatId, $t: effectiveClearedAt, $n: Date.now() });
    // Write through, or the next open would read a stale 0 from the memo and
    // repaint the history the user just cleared.
    _clearedAtCache.set(String(chatId), effectiveClearedAt);
  });
};

// Phase 10 Step 1 — an admin brought this chat back (chat:restored, or the
// REST list says clearedAt:null while we still hold a local clear). Undo the
// local clear: cleared_at → 0 (chat_meta, chats and the memo), forget the
// "reached the first message" flag, and drop every server-backed row so the
// next fetch rebuilds the history from page 1 without a hole. Unsent rows
// (temp ids / pending / failed / uploading …) and the outbox are kept.
const UNSENT_STATUSES = ['pending', 'sending', 'queued', 'failed', 'uploading', 'processing', 'paused', 'scheduled', 'cancelled'];
const resetChatAfterRestore = async (chatId) => {
  if (!chatId) return;
  const key = String(chatId);
  await runExclusive(async () => {
    const db = await getDB();
    const unsent = UNSENT_STATUSES.map((s) => `'${s}'`).join(',');
    await db.runAsync(
      `DELETE FROM messages WHERE chat_id = $c AND (server_message_id IS NOT NULL
         OR NOT (id LIKE 'temp_%' OR IFNULL(status, '') IN (${unsent})))`,
      { $c: key },
    );
    await db.runAsync(`UPDATE chat_meta SET cleared_at = 0, updated_at = $n WHERE chat_id = $c`, { $c: key, $n: Date.now() });
    try { await db.runAsync(`UPDATE chats SET cleared_at = 0 WHERE chat_id = $c`, { $c: key }); } catch {}
    _clearedAtCache.set(key, 0);
  });
  await setHistoryFullyLoaded(key, false);
};

// Synchronous read of the memoized value. Returns `null` (NOT 0) when this chat
// has never been read — callers must treat null as "unknown, go async", because
// 0 is a legitimate value meaning "never cleared".
const getClearedAtSync = (chatId) => {
  if (!chatId) return 0;
  const v = _clearedAtCache.get(String(chatId));
  return v === undefined ? null : v;
};

const getClearedAt = async (chatId) => {
  if (!chatId) return 0;
  const key = String(chatId);
  const cached = _clearedAtCache.get(key);
  if (cached !== undefined) return cached;
  const r = await _readQuery((db) => db.getFirstAsync(`SELECT cleared_at FROM chat_meta WHERE chat_id = $c`, { $c: chatId }));
  const val = r?.cleared_at || 0;
  _clearedAtCache.set(key, val);
  return val;
};

const getMessageCount = async (chatId) => {
  if (!chatId) return 0;
  const r = await _readQuery((db) => db.getFirstAsync(`SELECT COUNT(*) as count FROM messages WHERE chat_id = $c`, { $c: chatId }));
  return r?.count || 0;
};

const updateGroupMessageTracking = async (messageId, { deliveredTo, readBy } = {}) => {
  if (!messageId) return;
  const u = []; const p = { $id: messageId };
  if (deliveredTo) { u.push('delivered_to = $dt'); p.$dt = JSON.stringify(deliveredTo); }
  if (readBy) { u.push('read_by = $rb'); p.$rb = JSON.stringify(readBy); }
  if (u.length === 0) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE messages SET ${u.join(', ')} WHERE id = $id OR server_message_id = $id OR temp_id = $id`, p);
  });
};

// T-A-04: persist ONE group receipt onto OUR OWN message rows from the global
// socket layer (no mounted thread needed). Forward-only on every axis:
//  - per-member maps (delivered_to / read_by) only gain keys, never lose or change;
//  - the row's tick moves only to the server's all-recipients aggregate status
//    ('delivered' | 'seen'), only upward, and only for rows WE sent (a room-wide
//    read broadcast must never touch a message somebody else sent).
// kind: 'delivered' | 'read'. Returns the number of rows touched.
const applyGroupReceipt = async ({ messageIds, myUserId, userId, kind, at, aggregateStatus } = {}) => {
  const ids = (Array.isArray(messageIds) ? messageIds : []).filter(Boolean).map(String).slice(0, 200);
  if (!ids.length || !myUserId) return 0;
  const aggTarget = aggregateStatus === 'read' || aggregateStatus === 'seen' ? 'seen'
    : (aggregateStatus === 'delivered' ? 'delivered' : null);
  const field = kind === 'read' ? 'read_by' : 'delivered_to';
  try {
    return await runExclusive(async () => {
      const db = await getDB();
      let touched = 0;
      for (const id of ids) {
        const row = await db.getFirstAsync(
          `SELECT id, sender_id, status, delivered_to, read_by FROM messages
            WHERE id = $id OR server_message_id = $id OR temp_id = $id LIMIT 1`,
          { $id: id }
        );
        if (!row || String(row.sender_id) !== String(myUserId)) continue;
        const sets = []; const params = { $rid: row.id };
        if (userId) {
          const cur = parseJSON(row[field]);
          const map = cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : {};
          if (!map[userId]) {
            map[userId] = at || new Date().toISOString();
            sets.push(`${field} = $map`); params.$map = JSON.stringify(map);
          }
        }
        if (aggTarget && !['failed', 'scheduled', 'processing', 'cancelled'].includes(row.status)
            && (STATUS_PRIORITY[aggTarget] || 0) > (STATUS_PRIORITY[row.status] || 0)) {
          sets.push('status = $st'); params.$st = aggTarget;
        }
        if (!sets.length) continue;
        await db.runAsync(`UPDATE messages SET ${sets.join(', ')} WHERE id = $rid`, params);
        touched += 1;
      }
      return touched;
    });
  } catch (err) {
    console.warn('[ChatDB] applyGroupReceipt error:', err?.message);
    return 0;
  }
};

const searchMessages = async (chatId, query, limit = 50) => {
  if (!chatId || !query) return [];
  const db = await getDB();
  const rows = await db.getAllAsync(`SELECT * FROM messages WHERE chat_id = $c AND text LIKE $q AND is_deleted = 0 ORDER BY timestamp DESC LIMIT $l`, { $c: chatId, $q: `%${query}%`, $l: limit });
  return rows.map(rowToMsg);
};

// Offline global search (chat list): text match across every chat, newest
// first. Read-only; callers filter clears / types / dates.
const searchAllMessages = async (query, limit = 200) => {
  if (!query) return [];
  const db = await getDB();
  const rows = await db.getAllAsync(`SELECT * FROM messages WHERE text LIKE $q AND is_deleted = 0 ORDER BY timestamp DESC LIMIT $l`, { $q: `%${query}%`, $l: limit });
  return rows.map(rowToMsg);
};

// Most recent self-set name a user SENT messages under (sender_name), skipping
// "@handle" redactions — the avatar letter's fallback when the profile API
// hides the name (peer turned on "hide contact"). See peerProfileNameStore.
const getLatestSenderName = async (senderId) => {
  if (!senderId) return null;
  const db = await getDB();
  const r = await db.getFirstAsync(
    `SELECT sender_name FROM messages WHERE sender_id = $s AND sender_name IS NOT NULL AND sender_name != '' AND sender_name NOT LIKE '@%' ORDER BY timestamp DESC LIMIT 1`,
    { $s: String(senderId) },
  );
  return r?.sender_name || null;
};

// Heal a call row saved without its details (older ingest paths dropped
// `callDetails`). Matches the local row by any of its ids; merges into the
// payload only when the row has no outcome yet. Returns true when patched.
const patchCallDetails = async (ids, callDetails) => {
  const fields = pickCallFields(null, callDetails);
  const keys = (ids || []).filter(Boolean).map(String);
  if (!fields || !keys.length) return false;
  const db = await getDB();
  const ph = keys.map((_, i) => `$k${i}`).join(',');
  const params = Object.fromEntries(keys.map((k, i) => [`$k${i}`, k]));
  const rows = await db.getAllAsync(
    `SELECT id, payload FROM messages WHERE type = 'call' AND (id IN (${ph}) OR server_message_id IN (${ph}) OR client_message_id IN (${ph}))`,
    params,
  );
  let patched = false;
  for (const r of rows) {
    let p = {};
    try { p = r.payload ? JSON.parse(r.payload) : {}; } catch { p = {}; }
    if (p?.outcome) continue;
    await db.runAsync(`UPDATE messages SET payload = $p WHERE id = $id`, {
      $p: JSON.stringify({ ...p, ...fields }), $id: r.id,
    });
    patched = true;
  }
  return patched;
};

// Step 37/38: a live share moved or stopped. Merge `patch` into the stored
// payload.location of a location row found by any of its ids (a stop stays
// sticky through mergeLocationField). Returns the patched rows { id, chatId, location }.
const patchMessageLocation = async (ids, patch) => {
  const keys = (ids || []).filter(Boolean).map(String);
  if (!keys.length || !patch || typeof patch !== 'object') return [];
  return runExclusive(async () => {
    const db = await getDB();
    const ph = keys.map((_, i) => `$k${i}`).join(',');
    const params = Object.fromEntries(keys.map((k, i) => [`$k${i}`, k]));
    const rows = await db.getAllAsync(
      `SELECT id, chat_id, payload FROM messages WHERE type = 'location' AND (id IN (${ph}) OR server_message_id IN (${ph}) OR temp_id IN (${ph}) OR client_message_id IN (${ph}))`,
      params,
    );
    const out = [];
    for (const r of rows) {
      let p = {};
      try { p = r.payload ? JSON.parse(r.payload) : {}; } catch { p = {}; }
      const base = p.location && typeof p.location === 'object' ? p.location : {};
      const location = mergeLocationField(base, { ...base, ...patch });
      await db.runAsync(`UPDATE messages SET payload = $p WHERE id = $id`, {
        $p: JSON.stringify({ ...p, location }), $id: r.id,
      });
      out.push({ id: r.id, chatId: r.chat_id, location });
    }
    return out;
  });
};

// Step 38: a chat's recent location rows (newest first), shaped for
// utils/locationMessage.readLocation — the live map and the catch-up check.
const getLocationRows = async (chatId, limit = 40) => {
  if (!chatId) return [];
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT id, server_message_id, temp_id, client_message_id, sender_id, sender_name, text, media_url, timestamp, payload
       FROM messages WHERE chat_id = $c AND type = 'location' AND COALESCE(is_deleted, 0) = 0
      ORDER BY timestamp DESC LIMIT $l`,
    { $c: String(chatId), $l: Number(limit) || 40 },
  );
  return rows.map((r) => {
    let p = {};
    try { p = r.payload ? JSON.parse(r.payload) : {}; } catch { p = {}; }
    return {
      id: r.id, serverMessageId: r.server_message_id || null, tempId: r.temp_id || null,
      clientMessageId: r.client_message_id || null, senderId: r.sender_id || null,
      senderName: r.sender_name || null, text: r.text || '', mediaUrl: r.media_url || '',
      timestamp: r.timestamp, location: p.location || null, mediaMeta: p.mediaMeta || null,
    };
  });
};

// Chats whose newest location rows hold a share that still looks live locally.
const getChatsWithLiveLocation = async (sinceMs) => {
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT DISTINCT chat_id FROM messages
      WHERE type = 'location' AND COALESCE(is_deleted, 0) = 0 AND timestamp >= $t
        AND payload LIKE '%"kind":"live"%' AND payload NOT LIKE '%"stoppedAt":"%'
      LIMIT 20`,
    { $t: Number(sinceMs) || 0 },
  );
  return rows.map((r) => r.chat_id).filter(Boolean);
};

// Persist the server's verdict on a media file (download/blob errorCode or a
// /resolve `unavailable`). Matched by mediaId (single-media rows only — an
// album tile failing must not mark the whole album) and/or message ids.
// Returns the affected rows as { id, chatId } so callers can refresh threads.
// The server REFUSED this send (terminal socket ack: MEDIA_REF_REQUIRED /
// MEDIA_ACCESS_DENIED / MEDIA_UNAVAILABLE). The media pipeline stamps its own
// client-minted msg_ id as server_message_id before the ack, so the T-A-12
// guard in updateMessageStatus reads that as "accepted" and refuses 'failed'.
// A refusal is the server's own word for this clientMessageId, so only a real
// server seq (the message truly stored) still wins.
// Chats this user messaged most in the recent window, most first — the
// "Frequently contacted" section of the share picker (WhatsApp). Counts only
// MY messages: being in a busy group I never write in isn't "contacting" it.
const getFrequentChatIds = async ({ senderId, sinceMs, limit = 5, minCount = 2 } = {}) => {
  if (!senderId) return [];
  try {
    const db = await getDB();
    const rows = await db.getAllAsync(
      `SELECT chat_id AS chatId, COUNT(*) AS n FROM messages
        WHERE sender_id = $me AND timestamp >= $since
          AND (is_deleted IS NULL OR is_deleted = 0) AND type != 'system'
        GROUP BY chat_id HAVING n >= $min ORDER BY n DESC LIMIT $lim`,
      { $me: String(senderId), $since: Number(sinceMs) || 0, $min: Number(minCount) || 1, $lim: Number(limit) || 5 }
    );
    return (rows || []).map((r) => String(r.chatId)).filter(Boolean);
  } catch (err) {
    console.warn('[ChatDB] getFrequentChatIds error:', err?.message);
    return [];
  }
};

const markSendRefused = async (clientId) => {
  if (!clientId) return false;
  const key = String(clientId);
  _statusBuffer.delete(key);
  return runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(
      `UPDATE messages SET status = 'failed'
        WHERE (id = $id OR temp_id = $id OR client_message_id = $id)
          AND (seq IS NULL OR seq = 0)
          AND (server_message_id IS NULL OR server_message_id = ''
               OR substr(server_message_id, 1, 4) = 'msg_'
               OR substr(server_message_id, 1, 5) = 'temp_')`,
      { $id: key }
    );
    return true;
  }).catch((err) => { console.warn('[ChatDB] markSendRefused error:', err?.message); return false; });
};

const setMediaAvailability = async ({ mediaId = null, messageIds = [], status, reason = null } = {}) => {
  if (status !== 'available' && status !== 'unavailable') return [];
  const ids = (messageIds || []).filter(Boolean).map(String);
  if (!mediaId && !ids.length) return [];
  const db = await getDB();
  const conds = [];
  const params = {};
  if (mediaId) {
    conds.push(`(media_id = $mid AND COALESCE(type, '') != 'album')`);
    params.$mid = String(mediaId);
  }
  if (ids.length) {
    const ph = ids.map((_, i) => `$k${i}`).join(',');
    ids.forEach((k, i) => { params[`$k${i}`] = k; });
    conds.push(`((id IN (${ph}) OR server_message_id IN (${ph}) OR client_message_id IN (${ph})) AND COALESCE(type, '') != 'album')`);
  }
  const where = conds.join(' OR ');
  let rows = [];
  try {
    rows = await db.getAllAsync(`SELECT id, chat_id FROM messages WHERE ${where}`, params);
    if (!rows.length) return [];
    await db.runAsync(
      `UPDATE messages SET media_status = $s, media_unavailable_reason = $r WHERE ${where}`,
      { ...params, $s: status, $r: status === 'unavailable' ? (normaliseUnavailableReason(reason) || null) : null },
    );
  } catch (e) {
    console.warn('[ChatDB] setMediaAvailability failed:', e?.message);
    return [];
  }
  return rows.map((r) => ({ id: r.id, chatId: r.chat_id }));
};

// message:media:attached — the server repaired an earlier empty media row with
// the real upload. Patch the media fields, mark it available, clear any
// unavailable reason. Matched by messageId, then clientMessageId.
const applyMediaAttached = async (evt) => {
  const messageId = evt?.messageId ? String(evt.messageId) : null;
  const clientId = evt?.clientMessageId ? String(evt.clientMessageId) : null;
  if (!messageId && !clientId) return null;
  const db = await getDB();
  const row = await db.getFirstAsync(
    `SELECT id, chat_id, payload FROM messages
      WHERE ($m IS NOT NULL AND (id = $m OR server_message_id = $m))
         OR ($c IS NOT NULL AND (id = $c OR client_message_id = $c OR temp_id = $c))
      LIMIT 1`,
    { $m: messageId, $c: clientId },
  );
  if (!row) return null;
  let p = {};
  try { p = row.payload ? JSON.parse(row.payload) : {}; } catch { p = {}; }
  const items = Array.isArray(evt.mediaItems) && evt.mediaItems.length ? evt.mediaItems : null;
  const nextPayload = {
    ...p,
    ...(evt.mediaMeta && typeof evt.mediaMeta === 'object' ? { mediaMeta: evt.mediaMeta } : {}),
    ...(items ? { mediaItems: items } : {}),
    ...(evt.mediaThumbnailUrl ? { mediaThumbnailUrl: evt.mediaThumbnailUrl } : {}),
  };
  await db.runAsync(
    `UPDATE messages SET
        media_id = COALESCE($mid, media_id),
        media_url = COALESCE($url, media_url),
        preview_url = COALESCE($thumb, preview_url),
        type = COALESCE($type, type),
        media_type = COALESCE($type, media_type),
        media_items = COALESCE($items, media_items),
        payload = $p,
        media_status = 'available',
        media_unavailable_reason = NULL
      WHERE id = $id`,
    {
      $mid: evt.mediaId ? String(evt.mediaId) : null,
      $url: evt.mediaUrl || null,
      $thumb: evt.mediaThumbnailUrl || null,
      $type: evt.messageType || null,
      $items: items ? JSON.stringify(items) : null,
      $p: JSON.stringify(nextPayload),
      $id: row.id,
    },
  );
  return { id: row.id, chatId: row.chat_id };
};

const getLatestMessage = async (chatId) => {
  if (!chatId) return null;
  const db = await getDB();
  const r = await db.getFirstAsync(`SELECT * FROM messages WHERE chat_id = $c ORDER BY timestamp DESC LIMIT 1`, { $c: chatId });
  return rowToMsg(r);
};

/**
 * Highest server-assigned `seq` known locally for a chat. Used by the
 * reconnect catchup path — the client sends this value, the server
 * returns every message with seq > this. Robust against soft-deletes:
 * a deleted-for-me message still has its seq, so the cursor never gets
 * "stuck" on a missing row the way lastMessageId-based sync did.
 */
const getLatestSeq = async (chatId) => {
  if (!chatId) return 0;
  const db = await getDB();
  const r = await db.getFirstAsync(
    `SELECT MAX(seq) as max_seq FROM messages WHERE chat_id = $c AND seq IS NOT NULL`,
    { $c: chatId }
  );
  return Number(r?.max_seq || 0);
};

/**
 * Missing seq range among a chat's most recent `window` locally stored seqs,
 * as [fromSeq, toSeq] (lowest..highest missing), or null when contiguous.
 * Delta sync asks "since MAX(seq)", so a hole BELOW the max is never filled by
 * it — used for a one-off range fetch. The server has holes of its own (seqs
 * never visible to this user), so a returned range may legitimately stay open.
 */
const getRecentSeqHole = async (chatId, window = 60) => {
  if (!chatId) return null;
  const db = await getDB();
  const rows = await db.getAllAsync(
    `SELECT DISTINCT seq FROM messages WHERE chat_id = $c AND seq IS NOT NULL AND seq > 0 ORDER BY seq DESC LIMIT $n`,
    { $c: chatId, $n: window }
  );
  const seqs = rows.map((r) => Number(r.seq)).filter((n) => Number.isFinite(n));
  let lo = null;
  let hi = null;
  for (let i = 0; i < seqs.length - 1; i += 1) {
    if (seqs[i] - seqs[i + 1] > 1) {
      if (hi == null) hi = seqs[i] - 1;
      lo = seqs[i + 1] + 1;
    }
  }
  return hi == null ? null : [lo, hi];
};

/**
 * Lowest server-assigned `seq` known locally for a chat — the OLDER-history
 * backfill cursor. The client asks the server for messages with seq < this.
 * Derived live (MIN(seq)) rather than stored, so it always reflects exactly
 * what is persisted: after each backfilled chunk lands the floor moves down on
 * its own, which makes a kill-mid-backfill resume automatic (no progress column
 * to keep in sync). Returns 0 when the chat has no seq'd messages locally, which
 * the caller sends as "no cursor" → the server returns the NEWEST page.
 */
const getOldestSeq = async (chatId) => {
  if (!chatId) return 0;
  const db = await getDB();
  const r = await db.getFirstAsync(
    `SELECT MIN(seq) as min_seq FROM messages WHERE chat_id = $c AND seq IS NOT NULL`,
    { $c: chatId }
  );
  return Number(r?.min_seq || 0);
};

// Per-chat "reached the first message — stop asking the server" flag. Stored in
// sync_meta (serialized KV) so no schema migration is needed. Set once the
// history endpoint reports hasMore=false; checked before every network backfill.
const _historyDoneKey = (chatId) => `hist_done:${chatId}`;
const isHistoryFullyLoaded = async (chatId) => {
  if (!chatId) return false;
  try { return (await getSyncMeta(_historyDoneKey(chatId))) === '1'; }
  catch { return false; }
};
const setHistoryFullyLoaded = async (chatId, done = true) => {
  if (!chatId) return;
  try { await setSyncMeta(_historyDoneKey(chatId), done ? '1' : '0'); }
  catch (e) { console.warn('[ChatDB] setHistoryFullyLoaded failed:', e?.message); }
};

// Every distinct chat_id this device has any local message for. Used by the
// reconnect catch-up to ask the server for missed messages PER chat: it reads
// from the persistent DB (available immediately on cold start) rather than the
// in-memory chat list, which loads asynchronously and is often empty/partial at
// the moment the socket first connects — the gap that left some missed messages
// unfetched on reopen.
const getAllChatIds = async () => {
  try {
    const db = await getDB();
    const rows = await db.getAllAsync(
      `SELECT DISTINCT chat_id FROM messages WHERE chat_id IS NOT NULL AND chat_id != ''`
    );
    return (rows || []).map((r) => r.chat_id).filter(Boolean);
  } catch (_) {
    return [];
  }
};

// chatId -> last activity (ms), newest message time known locally (messages
// table, with the chats-row preview time as a floor). Orders the catch-up so a
// user with >100 chats syncs the live ones first. Best-effort: {} on failure.
const getChatActivityMap = async () => {
  const out = {};
  try {
    const db = await getDB();
    const rows = await db.getAllAsync(
      `SELECT chat_id, MAX(timestamp) AS t FROM messages WHERE chat_id IS NOT NULL AND chat_id != '' GROUP BY chat_id`
    );
    for (const r of rows || []) out[r.chat_id] = Number(r.t) || 0;
    const chatRows = await db.getAllAsync(`SELECT chat_id, last_message_at FROM chats WHERE last_message_at IS NOT NULL`);
    for (const r of chatRows || []) {
      const raw = r.last_message_at;
      const t = /^\d+$/.test(String(raw)) ? Number(raw) : Date.parse(raw);
      if (Number.isFinite(t) && t > (out[r.chat_id] || 0)) out[r.chat_id] = t;
    }
  } catch (_) { /* ordering only */ }
  return out;
};

// Oldest local message time for a chat (0 = none) — lower bound for the
// mutation-cursor seed (a held message can't be mutated before it existed).
const getOldestMessageTimestamp = async (chatId) => {
  if (!chatId) return 0;
  try {
    const db = await getDB();
    const r = await db.getFirstAsync(
      `SELECT MIN(timestamp) AS t FROM messages WHERE chat_id = $c AND timestamp > 0 AND id NOT LIKE 'temp_%'`,
      { $c: chatId }
    );
    return Number(r?.t || 0);
  } catch (_) { return 0; }
};

const deduplicateChat = async (chatId) => {
  if (!chatId) return;
  // Serialize the 4 maintenance DELETEs through the global write mutex + a
  // transaction so they neither interleave with a concurrent send/sync batch
  // (→ "database is locked") nor leave the chat half-deduped if interrupted.
  // NOTE: no outer runExclusiveBatch here — _runCacheWrite acquires the write
  // mutex itself, once PER ATTEMPT, so it can release it between busy-retries.
  // Wrapping it again would re-enter the same promise chain and deadlock.
  return _runCacheWrite('deduplicateChat', async (db) => {
      // 1. Remove exact primary key duplicates (shouldn't happen but safety net)
      await db.runAsync(`DELETE FROM messages WHERE rowid NOT IN (SELECT MIN(rowid) FROM messages WHERE chat_id = $c GROUP BY id) AND chat_id = $c`, { $c: chatId });
      // 1b. One server message stored under BOTH of its ids — the UUID messageId
      //    and the Mongo _id (see utils/messageIdentity): same chat + sender +
      //    type + exact timestamp, exactly one ObjectId-keyed side. Runs before
      //    the content rule #4, which keeps MAX(rowid) and would otherwise keep
      //    whichever copy was written last (often the bare _id one). The
      //    canonical row first takes the copy's downloaded file / reactions.
      const twinOf = (outer) => `t.chat_id = ${outer}.chat_id AND t.sender_id = ${outer}.sender_id AND t.timestamp = ${outer}.timestamp AND t.type = ${outer}.type AND t.id != ${outer}.id AND t.id NOT LIKE 'temp_%'`;
      const hasReactions = (col) => `(${col} IS NOT NULL AND ${col} NOT IN ('null', '{}'))`;
      await db.runAsync(`
        UPDATE messages SET
          local_uri = COALESCE(local_uri, (SELECT t.local_uri FROM messages t WHERE ${twinOf('messages')} AND ${sqlIsObjectId('t.id')} AND t.local_uri IS NOT NULL LIMIT 1)),
          reactions = CASE WHEN ${hasReactions('reactions')} THEN reactions
            ELSE COALESCE((SELECT t.reactions FROM messages t WHERE ${twinOf('messages')} AND ${sqlIsObjectId('t.id')} AND ${hasReactions('t.reactions')} LIMIT 1), reactions) END
        WHERE chat_id = $c AND timestamp > 0 AND messages.id NOT LIKE 'temp_%' AND NOT ${sqlIsObjectId('messages.id')}
          AND EXISTS (SELECT 1 FROM messages t WHERE ${twinOf('messages')} AND ${sqlIsObjectId('t.id')}
            AND (t.local_uri IS NOT NULL OR ${hasReactions('t.reactions')}))
      `, { $c: chatId });
      await db.runAsync(`
        DELETE FROM messages WHERE chat_id = $c AND timestamp > 0 AND ${sqlIsObjectId('messages.id')}
          AND EXISTS (SELECT 1 FROM messages t WHERE ${twinOf('messages')} AND NOT ${sqlIsObjectId('t.id')})
      `, { $c: chatId });
      // 2. Remove temp rows that have a server-confirmed version (by temp_id link)
      await db.runAsync(`DELETE FROM messages WHERE chat_id = $c AND server_message_id IS NULL AND temp_id IS NOT NULL AND temp_id IN (SELECT temp_id FROM messages WHERE chat_id = $c AND server_message_id IS NOT NULL)`, { $c: chatId });
      // 3. Remove temp rows with a content-matching server row (30s window).
      //    TEXT ONLY: media rows are captionless (text='') or share a filename, so a
      //    content match would wrongly delete a DIFFERENT in-flight upload's bubble —
      //    the "sending media disappears on chat reopen" bug. Media is deduped
      //    reliably by the temp_id↔server_message_id link in #2 above, never by text.
      //    ONE-TO-ONE and never in flight: a temp row the outbox still owns
      //    (sending/queued/pending/failed) is left alone — the outbox resolves it
      //    by its exact key — and a server row already linked to a DIFFERENT send
      //    (client_message_id set) never absorbs this temp row. Previously any
      //    confirmed "ok" deleted a second "ok" that was still sending.
      await db.runAsync(`DELETE FROM messages WHERE chat_id = $c AND id LIKE 'temp_%' AND type = 'text'
        AND COALESCE(status, '') NOT IN ('sending', 'queued', 'pending', 'failed', 'uploading')
        AND EXISTS (SELECT 1 FROM messages s WHERE s.chat_id = $c AND s.id NOT LIKE 'temp_%' AND s.sender_id = messages.sender_id AND s.text = messages.text AND ABS(s.timestamp - messages.timestamp) < 30000
          AND (s.client_message_id IS NULL OR s.client_message_id = messages.id OR s.client_message_id = messages.temp_id))`, { $c: chatId });
      // 4. (REMOVED) "Same sender + same text within a 30s bucket → keep one."
      //    It ran on EVERY chat open and permanently deleted genuine repeats —
      //    two "ok"s 8s apart lost one from SQLite (verified on device); the
      //    server copy only came back if that page happened to be re-fetched.
      //    True duplicates are removed by exact keys: #1 (same id), #1b (the
      //    UUID/_id twin), #2 (temp_id link) and #5 (client_message_id bridge).
      //    Repeating short text is normal conversation — never collapse it.
      // 5. clientMessageId bridge: a stale local row (optimistic/acked under an
      //    old id) whose id/temp_id equals a CONFIRMED row's client_message_id
      //    is the SAME logical message — the server row wins. This is the exact
      //    pair the temp_id link in #2 can't see (both rows look "confirmed").
      await db.runAsync(`
        DELETE FROM messages WHERE chat_id = $c AND EXISTS (
          SELECT 1 FROM messages s
          WHERE s.chat_id = $c
            AND s.id != messages.id
            AND s.client_message_id IS NOT NULL
            AND s.id NOT LIKE 'temp_%'
            AND (messages.temp_id = s.client_message_id OR messages.id = s.client_message_id)
        )
      `, { $c: chatId });
      // 6. View-once repair for rows written BEFORE client_message_id was
      //    persisted (no join key survives for those): a view-once bubble is
      //    metadata-only, so same sender + same 15s window ⇒ same send. Keep
      //    the newest row (the refetched server copy). Scoped STRICTLY to
      //    isViewOnce payloads — normal media is never touched.
      // Only LEGACY rows (written before client_message_id was persisted) are
      // eligible for the heuristic collapse — every new row carries the real
      // idempotency key and dedupes exactly via #5, so two genuine view-once
      // sends in the same 15s window must both survive.
      await db.runAsync(`
        DELETE FROM messages WHERE chat_id = $c
          AND payload LIKE '%"isViewOnce":true%'
          AND client_message_id IS NULL
          AND rowid NOT IN (
            SELECT MAX(rowid) FROM messages
            WHERE chat_id = $c AND payload LIKE '%"isViewOnce":true%'
            GROUP BY sender_id, CAST(timestamp / 15000 AS INTEGER)
          )
      `, { $c: chatId });
  });
};

const bulkUpdateStatus = async (chatId, newStatus, opts = {}) => {
  if (!chatId || !newStatus) return;
  await runExclusive(async () => {
    const db = await getDB();
    if (opts.senderIdNot) {
      // Only advance from a strictly-lower standard status (priority > 0), so
      // protected statuses (scheduled/cancelled/processing, priority 0) survive.
      const cs = Object.entries(STATUS_PRIORITY).filter(([, p]) => p > 0 && p < (STATUS_PRIORITY[newStatus] || 0)).map(([s]) => `'${s}'`).join(',');
      if (!cs) return;
      await db.runAsync(`UPDATE messages SET status = $s WHERE chat_id = $c AND sender_id != $sid AND status IN (${cs})`, { $s: newStatus, $c: chatId, $sid: opts.senderIdNot });
    } else {
      await db.runAsync(`UPDATE messages SET status = $s WHERE chat_id = $c`, { $s: newStatus, $c: chatId });
    }
  });
};

const closeDB = async () => {
  _dbInitPromise = null;
  await _closeReadDB();
  if (_db) {
    await _drainThenClose(_db);
    _db = null;
  }
};

// Clean-close path. We open in WAL mode intentionally (PRAGMA journal_mode = WAL
// in _initDB) for concurrent read/write throughput, but a process kill mid-write
// can leave a partial WAL that bricks the next open (the cause-B corruption that
// the delete-and-recreate self-heal exists to recover from). Checkpointing the
// WAL back into the main DB and TRUNCATEing it on a graceful exit makes that far
// less likely. Call from an AppState 'background'/'inactive' handler and on
// logout/session-reset. Best-effort: never throws.
// SERIALIZED through the write chain: this used to run bare, so a background
// transition mid-write checkpointed/closed the connection UNDER an in-flight
// chained writer — the recurring "database is locked" on finalizeAsync during
// reconnect storms (writes queued behind the flood met the checkpoint head-on).
const closeCleanly = async () => {
  // Bypasses the write seal: this is a checkpoint + close, not account data,
  // and it is exactly what a logout needs to run while writes are sealed.
  await runExclusive(async () => {
    _dbInitPromise = null;
    // Close the reader first so the checkpoint/truncate on the primary isn't held
    // back by an open read connection on the same WAL.
    await _closeReadDB();
    if (!_db) return;
    try { await _db.execAsync('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
    await _drainThenClose(_db);
    _db = null;
  }, { bypassSeal: true }).catch(() => {});
};

// ─── CHATLIST (chats table) ──────────────────────────────

const _chatToRow = (chat) => {
  if (!chat) return null;
  const chatId = chat.chatId || chat._id;
  if (!chatId) return null;
  const isGroup = chat.chatType === 'group' || Boolean(chat.isGroup);
  // Tolerate STRING lastMessage (socket chat:list rows ship the preview text
  // flat) — reading `.text` off a string gave undefined and nulled the stored
  // preview. Number lastMessageAt (epoch ms) is normalized to ISO so the
  // last_message_at column stays sortable as one format.
  const lm = (chat.lastMessage && typeof chat.lastMessage === 'object')
    ? chat.lastMessage
    : (typeof chat.lastMessage === 'string' && chat.lastMessage
      ? { text: chat.lastMessage, type: chat.lastMessageType || 'text', senderId: chat.lastMessageSender || null }
      : {});
  const lmAtRaw = chat.lastMessageAt || lm.createdAt || null;
  const lmAt = (typeof lmAtRaw === 'number' && Number.isFinite(lmAtRaw) && lmAtRaw > 0)
    ? new Date(lmAtRaw).toISOString()
    : lmAtRaw;
  // Handle peerUser from flat API format (peerUserId + chatName + chatAvatar)
  const peerUserObj = isGroup ? null : (chat.peerUser || chat.otherUser || (chat.peerUserId ? { _id: chat.peerUserId, fullName: chat.chatName, profileImage: chat.chatAvatar } : null));
  const isBroadcastRow = chat.chatType === 'broadcast' || Boolean(chat.isBroadcast);
  const peerProfileKnown = Boolean(!isGroup && !isBroadcastRow && peerUserObj
    && Object.prototype.hasOwnProperty.call(peerUserObj, 'profileImage'));
  return {
    $chatId: String(chatId),
    $chatType: chat.chatType || (isGroup ? 'group' : 'private'),
    $isGroup: isGroup ? 1 : 0,
    $peerUser: isGroup ? null : JSON.stringify(peerUserObj),
    $groupData: isGroup ? JSON.stringify(chat.group || (chat.groupId ? { _id: chat.groupId, name: chat.chatName, avatar: chat.chatAvatar } : null)) : null,
    $groupId: chat.groupId || chat.group?._id || (isGroup ? chatId : null),
    $chatName: chat.chatName || chat.groupName || chat.group?.name || peerUserObj?.fullName || null,
    // 1-1: the peer's own photo is the truth when the row knows it — including
    // "no photo" (profileImage: null after the peer removed their DP). Falling
    // back to a stored chatAvatar kept the removed DP forever.
    $chatAvatar: peerProfileKnown
      ? (peerUserObj.profileImage || null)
      : (chat.chatAvatar || chat.groupAvatar || chat.group?.avatar || peerUserObj?.profileImage || null),
    // 1 = server branding is authoritative (broadcast channels): the fresh
    // name/avatar OVERWRITES what's stored instead of fill-if-missing. Without
    // this a row mis-seeded with a sender name (e.g. "admin") could never be
    // repaired by the branded API/socket rows, and an admin logo removal
    // (avatar → null) never cleared.
    $nameAuth: (chat.chatType === 'broadcast' || chat.isBroadcast) ? 1 : 0,
    // Same overwrite for a 1-1 avatar the row actually knows (see $chatAvatar).
    $avatarAuth: ((chat.chatType === 'broadcast' || chat.isBroadcast) || peerProfileKnown) ? 1 : 0,
    $lmText: lm.text || null,
    $lmType: lm.type || lm.messageType || 'text',
    $lmSenderId: lm.senderId || null,
    $lmSenderName: lm.senderName || null,
    $lmStatus: lm.status || null,
    $lmAt: lmAt,
    $lmId: lm.serverMessageId || lm.messageId || lm.id || null,
    $lmEdited: lm.isEdited ? 1 : 0,
    $lmDeleted: lm.isDeleted ? 1 : 0,
    // Group notice event, JSON — null for a normal message so it clears any
    // notice the row was previously showing.
    $lmSystemEvent: lm.systemEvent ? JSON.stringify(lm.systemEvent) : null,
    // 1 = the incoming chat object carries NO meaningful lastMessage (no
    // text, no id, no timestamp — e.g. a name-only hydrate row or a server
    // summary that hasn't caught up). The upsert then PRESERVES the stored
    // last_message_* columns instead of wiping them — the wipe is why rows
    // showed "No messages yet" with no timestamp after an app restart (and
    // broke last_message_at sorting).
    $lmKeep: (lm.text || lm.serverMessageId || lm.messageId || lm.id
      || chat.lastMessageAt || lm.createdAt) ? 0 : 1,
    $unread: Number(chat.unreadCount || 0),
    $pinned: chat.isPinned ? 1 : 0,
    $pinnedAt: chat.pinnedAt || null,
    $muted: chat.isMuted ? 1 : 0,
    $muteUntil: chat.muteUntil || null,
    $archived: (chat.isArchived || chat.archived) ? 1 : 0,
    $members: isGroup && Array.isArray(chat.members) ? JSON.stringify(chat.members) : null,
    $memberCount: chat.memberCount || chat.members?.length || 0,
    $createdAt: chat.createdAt || null,
    $updatedAt: Date.now(),
    $rawData: JSON.stringify(chat),
  };
};

const _rowToChat = (row) => {
  if (!row) return null;
  const peerUser = parseJSON(row.peer_user);
  const group = parseJSON(row.group_data);
  const members = parseJSON(row.members);
  const raw = parseJSON(row.raw_data) || {};
  const isGroup = Boolean(row.is_group);
  return {
    ...raw,
    chatId: row.chat_id,
    _id: row.chat_id,
    chatType: row.chat_type || 'private',
    isGroup,
    peerUser: isGroup ? null : (peerUser || null),
    otherUser: isGroup ? null : (peerUser || null),
    group: group || null,
    groupId: row.group_id || null,
    chatName: row.chat_name || null,
    chatAvatar: row.chat_avatar || null,
    groupName: row.chat_name || null,
    groupAvatar: row.chat_avatar || null,
    lastMessage: {
      text: row.last_message_text || '',
      type: row.last_message_type || 'text',
      senderId: row.last_message_sender_id || null,
      senderName: row.last_message_sender_name || null,
      status: row.last_message_status || null,
      createdAt: row.last_message_at || null,
      serverMessageId: row.last_message_id || null,
      messageId: row.last_message_id || null,
      isEdited: Boolean(row.last_message_is_edited),
      isDeleted: Boolean(row.last_message_is_deleted),
      // Group notice ("X added Y") — buildLastMessageDisplay renders the names
      // from this so the cold-start list matches the thread.
      systemEvent: parseJSON(row.last_message_system_event) || null,
    },
    lastMessageAt: row.last_message_at || null,
    unreadCount: Number(row.unread_count || 0),
    isPinned: Boolean(row.is_pinned),
    pinnedAt: row.pinned_at || null,
    isMuted: Boolean(row.is_muted),
    muteUntil: row.mute_until || null,
    isArchived: Boolean(row.is_archived),
    members: Array.isArray(members) ? members : [],
    memberCount: Number(row.member_count || 0),
    createdAt: row.created_at || null,
  };
};

const UPSERT_CHAT_SQL = `INSERT INTO chats (
  chat_id, chat_type, is_group, peer_user, group_data, group_id,
  chat_name, chat_avatar,
  last_message_text, last_message_type, last_message_sender_id, last_message_sender_name,
  last_message_status, last_message_at, last_message_id,
  last_message_is_edited, last_message_is_deleted, last_message_system_event,
  unread_count, is_pinned, pinned_at, is_muted, mute_until, is_archived,
  members, member_count, created_at, updated_at, raw_data
) VALUES (
  $chatId, $chatType, $isGroup, $peerUser, $groupData, $groupId,
  $chatName, $chatAvatar,
  $lmText, $lmType, $lmSenderId, $lmSenderName,
  $lmStatus, $lmAt, $lmId,
  $lmEdited, $lmDeleted, $lmSystemEvent,
  $unread, $pinned, $pinnedAt, $muted, $muteUntil, $archived,
  $members, $memberCount, $createdAt, $updatedAt, $rawData
) ON CONFLICT(chat_id) DO UPDATE SET
  chat_type = $chatType, is_group = $isGroup,
  peer_user = COALESCE($peerUser, peer_user),
  group_data = COALESCE($groupData, group_data),
  group_id = COALESCE($groupId, group_id),
  chat_name = CASE WHEN $nameAuth = 1 AND $chatName IS NOT NULL THEN $chatName ELSE COALESCE($chatName, chat_name) END,
  chat_avatar = CASE WHEN $avatarAuth = 1 THEN $chatAvatar ELSE COALESCE($chatAvatar, chat_avatar) END,
  last_message_text = CASE WHEN $lmKeep = 1 THEN last_message_text ELSE $lmText END,
  last_message_type = CASE WHEN $lmKeep = 1 THEN last_message_type ELSE $lmType END,
  last_message_sender_id = CASE WHEN $lmKeep = 1 THEN last_message_sender_id ELSE $lmSenderId END,
  last_message_sender_name = CASE WHEN $lmKeep = 1 THEN last_message_sender_name ELSE $lmSenderName END,
  last_message_status = CASE WHEN $lmKeep = 1 THEN last_message_status ELSE $lmStatus END,
  last_message_at = CASE WHEN $lmKeep = 1 THEN last_message_at ELSE $lmAt END,
  last_message_id = CASE WHEN $lmKeep = 1 THEN last_message_id ELSE $lmId END,
  last_message_is_edited = CASE WHEN $lmKeep = 1 THEN last_message_is_edited ELSE $lmEdited END,
  last_message_is_deleted = CASE WHEN $lmKeep = 1 THEN last_message_is_deleted ELSE $lmDeleted END,
  last_message_system_event = CASE WHEN $lmKeep = 1 THEN last_message_system_event ELSE $lmSystemEvent END,
  unread_count = $unread, is_pinned = $pinned, pinned_at = $pinnedAt,
  is_muted = $muted, mute_until = $muteUntil, is_archived = $archived,
  members = COALESCE($members, members),
  member_count = CASE WHEN $memberCount > 0 THEN $memberCount ELSE member_count END,
  updated_at = $updatedAt, raw_data = $rawData`;

const upsertChat = async (chat) => {
  const params = _chatToRow(chat);
  if (!params) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(UPSERT_CHAT_SQL, params);
  });
};

const upsertChats = async (chats) => {
  if (!Array.isArray(chats) || chats.length === 0) return;
  // Write in SMALL batches, releasing the write mutex between them. One
  // exclusive block over the whole list made a chat-list refresh hold the
  // writer for its full duration — a chat opened right then queued its
  // first-paint read behind it and showed the loader until the refresh drained.
  const BATCH = 10;
  for (let i = 0; i < chats.length; i += BATCH) {
    const slice = chats.slice(i, i + BATCH);
    // eslint-disable-next-line no-await-in-loop
    await runExclusive(async () => {
      const db = await getDB();
      for (const chat of slice) {
        const params = _chatToRow(chat);
        if (!params) continue;
        try { await db.runAsync(UPSERT_CHAT_SQL, params); } catch {}
      }
    });
    // Yield the JS tick too, so queued readers actually get to run.
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 0));
  }
};

const loadChatList = async (opts = {}) => {
  const db = await getDB();
  const { includeArchived = false } = opts;
  const sql = includeArchived
    ? `SELECT * FROM chats ORDER BY is_pinned DESC, last_message_at DESC`
    : `SELECT * FROM chats WHERE is_archived = 0 ORDER BY is_pinned DESC, last_message_at DESC`;
  const rows = await db.getAllAsync(sql);
  return rows.map(_rowToChat).filter(Boolean);
};

const loadArchivedChats = async () => {
  const db = await getDB();
  const rows = await db.getAllAsync(`SELECT * FROM chats WHERE is_archived = 1 ORDER BY last_message_at DESC`);
  return rows.map(_rowToChat).filter(Boolean);
};

const getChatById = async (chatId) => {
  if (!chatId) return null;
  const db = await getDB();
  const row = await db.getFirstAsync(`SELECT * FROM chats WHERE chat_id = $id OR group_id = $id LIMIT 1`, { $id: chatId });
  return _rowToChat(row);
};

// Identity of a 1:1 chat PEER by their userId, from the stored peer_user JSON.
// Used as a local fallback where a live roster only carries ids (e.g. the
// conference-call grid) — the chat row already knows the peer's name/number
// exactly as the chat list shows them.
// Backend `mobile` can be an OBJECT ({ code, number }) — stringify it here so
// callers can render it directly. Returning the raw object made the call UI
// show "[object Object]" as a participant name on incoming conference rings.
const toPhoneString = (m) => {
  if (!m) return null;
  if (typeof m === 'string') return m.trim() || null;
  if (typeof m === 'object') {
    const s = `${m.code || ''}${m.number || ''}`.trim();
    return s || null;
  }
  return null;
};

const getPeerIdentity = async (userId) => {
  if (!userId) return null;
  try {
    const db = await getDB();
    const row = await db.getFirstAsync(
      `SELECT peer_user, chat_name, chat_avatar FROM chats WHERE is_group = 0 AND peer_user LIKE $pat LIMIT 1`,
      { $pat: `%${String(userId)}%` }
    );
    if (!row) return null;
    const peer = parseJSON(row.peer_user) || {};
    if (String(peer._id || peer.id || '') !== String(userId)) return null;
    return {
      fullName: peer.fullName || row.chat_name || null,
      mobileNumber: toPhoneString(peer.mobileNumber) || toPhoneString(peer.mobile) || toPhoneString(peer.phoneNumber) || null,
      profileImage: peer.profileImage || row.chat_avatar || null,
    };
  } catch (_) {
    return null;
  }
};

// Anti-downgrade map for the chat-list status column. Mirrors STATUS_PRIORITY
// but rounded to the three states the chat list cares about.
const CHAT_STATUS_PRIORITY = { sent: 1, delivered: 2, seen: 3, read: 3 };

// T-A-03: do two ids name the SAME message? (server id / temp id / client id are
// all aliases of one messages row.) Exact string equality first; only then one
// indexed lookup. Mirrors the Redux alias-set logic (collectMessageIds).
const _idsAreAliases = async (db, chatId, a, b) => {
  if (!a || !b) return false;
  if (String(a) === String(b)) return true;
  try {
    const r = await db.getFirstAsync(
      `SELECT 1 AS ok FROM messages
        WHERE chat_id = $c
          AND (id = $a OR server_message_id = $a OR temp_id = $a OR client_message_id = $a)
          AND (id = $b OR server_message_id = $b OR temp_id = $b OR client_message_id = $b)
        LIMIT 1`,
      { $c: chatId, $a: String(a), $b: String(b) }
    );
    return Boolean(r);
  } catch { return false; }
};

const updateChatLastMessage = async (chatId, lm, opts = {}) => {
  if (!chatId || !lm) return;
  return runExclusive(async () => {
  const db = await getDB();
  const now = Date.now();

  // Ensure a row exists so realtime updates aren't no-ops for chats that haven't
  // been hydrated from the API yet (e.g. a brand-new conversation, or a group
  // the user deleted locally that just received a new message). For groups we
  // seed the correct chat_type + name/image/group_data so the restored row is
  // never a blank "private" placeholder. INSERT OR IGNORE only seeds when the
  // row is genuinely missing; existing rows are left untouched.
  const isGroup = Boolean(opts.isGroup);
  const isBroadcast = opts.chatType === 'broadcast' || Boolean(opts.isBroadcast);
  // Broadcast channels have no peer — never seed the admin sender as peer_user.
  const peerUserJson = !isGroup && !isBroadcast && opts.peerUser && opts.peerUser._id
    ? JSON.stringify(opts.peerUser)
    : null;
  await db.runAsync(
    `INSERT OR IGNORE INTO chats (chat_id, chat_type, is_group, group_id, chat_name, chat_avatar, peer_user, group_data, unread_count, created_at, updated_at)
     VALUES ($chatId, $chatType, $isGroup, $groupId, $chatName, $chatAvatar, $peerUser, $groupData, 0, $now, $now)`,
    {
      $chatId: chatId,
      $chatType: isBroadcast ? 'broadcast' : (isGroup ? 'group' : 'private'),
      $isGroup: isGroup ? 1 : 0,
      $groupId: isGroup ? (opts.groupId || chatId) : null,
      $chatName: opts.chatName || null,
      $chatAvatar: opts.chatAvatar || null,
      $peerUser: peerUserJson,
      $groupData: isGroup
        ? JSON.stringify(opts.group || { _id: opts.groupId || chatId, name: opts.chatName || null, avatar: opts.chatAvatar || null })
        : null,
      $now: now,
    }
  );

  // Backfill identity on rows that already exist but are nameless (seeded by an
  // earlier message before any chat:list:update landed). Fill-only — never
  // overwrite an existing name/avatar/peer_user with realtime-payload data,
  // which is weaker than the server-resolved chat list item.
  if (peerUserJson || opts.chatName || opts.chatAvatar) {
    await db.runAsync(
      `UPDATE chats SET
        peer_user = COALESCE(peer_user, $peerUser),
        chat_name = COALESCE(chat_name, $chatName),
        chat_avatar = COALESCE(chat_avatar, $chatAvatar),
        updated_at = $now
      WHERE chat_id = $chatId`,
      {
        $chatId: chatId,
        $peerUser: peerUserJson,
        $chatName: opts.chatName || null,
        $chatAvatar: opts.chatAvatar || null,
        $now: now,
      }
    );
  }

  // Anti-downgrade: don't let a stale 'sent' overwrite an existing 'delivered'/'read'
  // for the SAME message. Different message id always wins (it's a new last-message).
  const existing = await db.getFirstAsync(
    `SELECT last_message_id, last_message_status FROM chats WHERE chat_id = $cid LIMIT 1`,
    { $cid: chatId }
  );
  const incomingMsgId = lm.serverMessageId || lm.messageId || lm.id || null;
  const sameMessage = existing?.last_message_id && incomingMsgId
    && String(existing.last_message_id) === String(incomingMsgId);
  const incomingPri = CHAT_STATUS_PRIORITY[lm.status] || 0;
  const existingPri = CHAT_STATUS_PRIORITY[existing?.last_message_status] || 0;
  // Alias-aware (T-A-03): the stored id may be the temp id while the incoming
  // one is the server id (or vice versa) — still the same message.
  const sameMessageAny = sameMessage
    || (existing?.last_message_id && incomingMsgId && incomingPri < existingPri
        && await _idsAreAliases(db, chatId, existing.last_message_id, incomingMsgId));
  const keepExistingStatus = sameMessageAny && incomingPri < existingPri;
  const resolvedStatus = keepExistingStatus ? existing.last_message_status : (lm.status || null);

  await db.runAsync(
    `UPDATE chats SET
      last_message_text = $text, last_message_type = $type,
      last_message_sender_id = $senderId, last_message_sender_name = $senderName,
      last_message_status = $status, last_message_at = $at, last_message_id = $id,
      last_message_is_edited = $edited, last_message_is_deleted = $deleted,
      last_message_system_event = $systemEvent,
      updated_at = $now
    WHERE chat_id = $chatId`,
    {
      $chatId: chatId,
      $text: lm.text || null,
      $type: lm.type || 'text',
      $senderId: lm.senderId || null,
      $senderName: lm.senderName || null,
      $status: resolvedStatus,
      $at: lm.createdAt || lm.lastMessageAt || now,
      $id: incomingMsgId,
      $edited: lm.isEdited ? 1 : 0,
      $deleted: lm.isDeleted ? 1 : 0,
      // Written on EVERY last-message update (null included): a normal message
      // following a group notice must clear the notice's event, or the row would
      // keep rendering the old sentence over the new message's text.
      $systemEvent: lm.systemEvent ? JSON.stringify(lm.systemEvent) : null,
      $now: now,
    }
  );
  });
};

// Bump only the status column for a chat's last message — used by delivered/read
// socket acks. Anti-downgrade and tied to messageId so an ack for an older
// message can't overwrite the current last-message's status.
const updateChatLastMessageStatusById = async (chatId, messageId, newStatus) => {
  if (!chatId || !messageId || !newStatus) return false;
  return runExclusive(async () => {
    const db = await getDB();
    const row = await db.getFirstAsync(
      `SELECT last_message_id, last_message_status FROM chats WHERE chat_id = $cid LIMIT 1`,
      { $cid: chatId }
    );
    if (!row || !row.last_message_id) return false;
    if (!(await _idsAreAliases(db, chatId, row.last_message_id, messageId))) return false;
    const cur = CHAT_STATUS_PRIORITY[row.last_message_status] || 0;
    const nxt = CHAT_STATUS_PRIORITY[newStatus] || 0;
    if (nxt <= cur) return false;
    await db.runAsync(
      `UPDATE chats SET last_message_status = $s, updated_at = $n WHERE chat_id = $cid`,
      { $s: newStatus, $n: Date.now(), $cid: chatId }
    );
    return true;
  });
};

// T-A-02: the peer's read/delivered WATERMARK covers our last message -> lift the
// chat-row tick (forward-only). Alias-aware: the last message row is found through
// messages (id / server id / temp id / client id) and its seq decides. Returns
// { status, ids } when the row changed (ids = every alias, for the Redux dispatch),
// otherwise null.
const applyPeerWatermarkToChatRow = async (chatId, myUserId, readUpToSeq, deliveredUpToSeq) => {
  if (!chatId || !myUserId) return null;
  try {
    return await runExclusive(async () => {
      const db = await getDB();
      const row = await db.getFirstAsync(
        `SELECT last_message_id, last_message_sender_id, last_message_status, is_group FROM chats WHERE chat_id = $cid LIMIT 1`,
        { $cid: chatId }
      );
      if (!row || !row.last_message_id || row.is_group) return null;
      const lm = await db.getFirstAsync(
        `SELECT id, server_message_id, temp_id, client_message_id, seq, sender_id FROM messages
          WHERE chat_id = $cid
            AND (id = $l OR server_message_id = $l OR temp_id = $l OR client_message_id = $l)
          LIMIT 1`,
        { $cid: chatId, $l: String(row.last_message_id) }
      );
      if (!lm) return null;
      const mine = String(lm.sender_id || row.last_message_sender_id || '') === String(myUserId);
      const cur = row.last_message_status === 'read' ? 'seen' : row.last_message_status;
      const next = watermarkTickDecision({
        currentStatus: cur || 'sent',
        lastSeq: lm.seq,
        lastIsMine: mine,
        readUpToSeq, deliveredUpToSeq,
      });
      if (!next) return null;
      await db.runAsync(
        `UPDATE chats SET last_message_status = $s, updated_at = $n WHERE chat_id = $cid`,
        { $s: next, $n: Date.now(), $cid: chatId }
      );
      const ids = [lm.id, lm.server_message_id, lm.temp_id, lm.client_message_id, row.last_message_id]
        .filter(Boolean).map(String);
      return { status: next, ids: [...new Set(ids)] };
    });
  } catch (err) {
    console.warn('[ChatDB] applyPeerWatermarkToChatRow error:', err?.message);
    return null;
  }
};

// Rewrite the chat-list preview to a delete placeholder ONLY when the deleted
// message IS the chat's current last message. A delete of an older message must
// not touch the preview — the unguarded variant rewrote last_message_text,
// nulled last_message_id, and bumped last_message_at to "now" for EVERY
// delete-for-everyone, corrupting the list preview + ordering on next cold
// start. Keeps last_message_id and last_message_at intact (same message, same
// position — only the text/type/deleted flag change).
const markChatLastMessageDeleted = async (chatId, messageId, placeholderText) => {
  if (!chatId || !messageId) return false;
  return runExclusive(async () => {
    const db = await getDB();
    const row = await db.getFirstAsync(
      `SELECT last_message_id FROM chats WHERE chat_id = $cid LIMIT 1`,
      { $cid: chatId }
    );
    if (!row || !row.last_message_id || String(row.last_message_id) !== String(messageId)) {
      return false;
    }
    await db.runAsync(
      `UPDATE chats SET
        last_message_text = $text, last_message_type = 'system',
        last_message_is_deleted = 1, updated_at = $now
      WHERE chat_id = $cid`,
      { $text: placeholderText || 'This message was deleted', $now: Date.now(), $cid: chatId }
    );
    return true;
  });
};

// The chats row's stored last-message id (null when the row or id is missing).
const getChatLastMessageId = async (chatId) => {
  if (!chatId) return null;
  try {
    const db = await getDB();
    const row = await db.getFirstAsync(`SELECT last_message_id FROM chats WHERE chat_id = $cid LIMIT 1`, { $cid: chatId });
    return row?.last_message_id ? String(row.last_message_id) : null;
  } catch { return null; }
};

// Re-point an EXISTING chats row's preview at `msg` (or clear it when null)
// after its last message was removed (delete-for-me / message:hidden). Leaves
// last_message_at alone so the chat keeps its place in the list, and never
// seeds a row (updateChatLastMessage would INSERT a blank one).
// `onlyIfLastIdIn`: write only while the row still points at one of these ids
// (atomic guard: a newer server chat:list:update that already moved the
// preview must not be overwritten by this local recompute).
const setChatPreviewFromMessage = async (chatId, msg, onlyIfLastIdIn = null) => {
  if (!chatId) return;
  const guardIds = Array.isArray(onlyIfLastIdIn) ? onlyIfLastIdIn.map(String).filter(Boolean) : [];
  const guardSql = guardIds.length
    ? ` AND last_message_id IN (${guardIds.map((_, i) => `$g${i}`).join(', ')})`
    : '';
  const guardParams = Object.fromEntries(guardIds.map((g, i) => [`$g${i}`, g]));
  await runExclusive(async () => {
    const db = await getDB();
    const deleted = Boolean(msg?.isDeleted);
    await db.runAsync(
      `UPDATE chats SET
        last_message_text = $text, last_message_type = $type,
        last_message_sender_id = $senderId, last_message_status = $status,
        last_message_id = $id, last_message_is_edited = $edited,
        last_message_is_deleted = $deleted, last_message_system_event = NULL,
        updated_at = $now
      WHERE chat_id = $cid${guardSql}`,
      {
        ...guardParams,
        $cid: chatId,
        $text: msg ? ((deleted ? msg.placeholderText : msg.text) || '') : '',
        $type: msg?.type || 'text',
        $senderId: msg?.senderId || null,
        $status: msg?.status || null,
        $id: msg ? (msg.serverMessageId || msg.id || null) : null,
        $edited: msg?.isEdited ? 1 : 0,
        $deleted: deleted ? 1 : 0,
        $now: Date.now(),
      }
    );
  });
};

const updateChatUnread = async (chatId, count) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE chats SET unread_count = $c, updated_at = $n WHERE chat_id = $id`, { $c: count, $n: Date.now(), $id: chatId });
  });
};

// Sum of every chat's unread count — the single source for the app-icon badge
// (firebase/appBadge.js). Same numbers the in-app unread state mirrors.
const getTotalUnread = async () => {
  const db = await getDB();
  const r = await db.getFirstAsync(`SELECT COALESCE(SUM(unread_count), 0) AS total FROM chats WHERE unread_count > 0`);
  return Number(r?.total || 0);
};

const incrementChatUnread = async (chatId) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE chats SET unread_count = unread_count + 1, updated_at = $n WHERE chat_id = $id`, { $n: Date.now(), $id: chatId });
  });
};

const updateChatPin = async (chatId, isPinned, pinnedAt) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE chats SET is_pinned = $p, pinned_at = $at, updated_at = $n WHERE chat_id = $id`, { $p: isPinned ? 1 : 0, $at: pinnedAt || null, $n: Date.now(), $id: chatId });
  });
};

const updateChatMute = async (chatId, isMuted, muteUntil) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE chats SET is_muted = $m, mute_until = $u, updated_at = $n WHERE chat_id = $id`, { $m: isMuted ? 1 : 0, $u: muteUntil || null, $n: Date.now(), $id: chatId });
  });
};

const updateChatArchive = async (chatId, isArchived) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`UPDATE chats SET is_archived = $a, updated_at = $n WHERE chat_id = $id`, { $a: isArchived ? 1 : 0, $n: Date.now(), $id: chatId });
  });
};

// Targeted update of a group chat's name / avatar / description without
// touching last-message or unread fields. COALESCE keeps existing values when
// a field isn't part of this change. group_data JSON is merged so the chat
// header/list reflect realtime group:name/avatar/description:updated events
// and survive an app restart.
const updateChatGroupMeta = async (chatId, { name, avatar, description } = {}) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    const existing = await db.getFirstAsync(
      `SELECT group_data FROM chats WHERE chat_id = $id LIMIT 1`, { $id: chatId }
    );
    if (!existing) return; // only patch an existing row
    let group = {};
    try { group = existing.group_data ? (JSON.parse(existing.group_data) || {}) : {}; } catch { group = {}; }
    if (name != null) group.name = name;
    if (avatar != null) group.avatar = avatar;
    if (description != null) group.description = description;
    await db.runAsync(
      `UPDATE chats SET
         chat_name = COALESCE($name, chat_name),
         chat_avatar = COALESCE($avatar, chat_avatar),
         group_data = $group,
         updated_at = $n
       WHERE chat_id = $id`,
      {
        $name: name != null ? name : null,
        $avatar: avatar != null ? avatar : null,
        $group: JSON.stringify(group),
        $n: Date.now(),
        $id: chatId,
      }
    );
  });
};

// Admin toggled the verified badge on a user (realtime `profile:update`).
// Patch every 1-1 chat row whose peer matches: both the peer_user JSON and the
// raw_data JSON must flip, because _rowToChat spreads raw_data first — a stale
// top-level isVerified there would resurrect a removed badge after restart.
const updatePeerVerified = async (userId, isVerified) => {
  const uid = userId != null ? String(userId) : '';
  if (!uid) return;
  await runExclusive(async () => {
    const db = await getDB();
    const rows = await db.getAllAsync(
      `SELECT chat_id, peer_user, raw_data FROM chats WHERE is_group = 0`
    );
    for (const row of rows || []) {
      const peer = parseJSON(row.peer_user);
      const peerId = peer?._id || peer?.userId || peer?.id;
      if (!peerId || String(peerId) !== uid) continue;
      const raw = parseJSON(row.raw_data) || {};
      peer.isVerified = !!isVerified;
      raw.isVerified = !!isVerified;
      if (raw.peerUser) raw.peerUser = { ...raw.peerUser, isVerified: !!isVerified };
      if (raw.otherUser) raw.otherUser = { ...raw.otherUser, isVerified: !!isVerified };
      await db.runAsync(
        `UPDATE chats SET peer_user = $peer, raw_data = $raw, updated_at = $n WHERE chat_id = $id`,
        { $peer: JSON.stringify(peer), $raw: JSON.stringify(raw), $n: Date.now(), $id: row.chat_id }
      );
    }
  });
};

/**
 * Persist a peer's realtime profile patch into the cached 1:1 chat rows.
 *
 * `PATCH_PEER_PROFILE` alone only touches React state, so a `contact:updated`
 * that arrived while the app was running was lost on the next cold start — the
 * chat list read SQLite and got the PREVIOUS values back. That is what kept
 * showing "@handle" after the peer had already switched their privacy toggle
 * back OFF: the handle had been written into the cached row while it was ON,
 * and nothing ever rewrote it.
 *
 * Only keys explicitly present in `patch` are written, so a partial event never
 * blanks a field it said nothing about. `mobileNumber: ''` IS a meaningful
 * value (the peer hid it) and is written as such.
 */
const updatePeerProfile = async (userId, patch = {}) => {
  const uid = userId != null ? String(userId) : '';
  if (!uid) return;
  const has = (k) => Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined;
  if (!has('fullName') && !has('userName') && !has('hideContact')
      && !has('mobileNumber') && !has('profileImage') && !has('about')) return;

  await runExclusive(async () => {
    const db = await getDB();
    const rows = await db.getAllAsync(
      `SELECT chat_id, peer_user, raw_data, chat_name, chat_avatar FROM chats WHERE is_group = 0`
    );
    for (const row of rows || []) {
      const peer = parseJSON(row.peer_user);
      const peerId = peer?._id || peer?.userId || peer?.id;
      if (!peerId || String(peerId) !== uid) continue;

      const raw = parseJSON(row.raw_data) || {};
      if (has('fullName'))     peer.fullName = patch.fullName;
      if (has('userName'))     peer.userName = patch.userName;
      if (has('hideContact'))  peer.hideContact = !!patch.hideContact;
      if (has('profileImage')) peer.profileImage = patch.profileImage;
      if (has('about'))        peer.about = patch.about;
      if (has('mobileNumber')) {
        peer.mobileNumber = patch.mobileNumber;
        // The structured number must go too — a resolver reading `mobile`
        // would otherwise keep rendering a number the peer just hid.
        peer.mobile = patch.mobileNumber ? peer.mobile : null;
      }

      if (raw.peerUser)  raw.peerUser  = { ...raw.peerUser, ...peer };
      if (raw.otherUser) raw.otherUser = { ...raw.otherUser, ...peer };
      if (has('mobileNumber')) raw.mobileNumber = patch.mobileNumber;

      // chat_name is the denormalized list label. Refresh it only when we were
      // actually given a name, and never overwrite a name the user typed for a
      // group (this query is 1:1-only, so that cannot happen here).
      const nextName = has('fullName') && patch.fullName ? patch.fullName : null;
      const nextAvatar = has('profileImage') && patch.profileImage ? patch.profileImage : null;

      await db.runAsync(
        `UPDATE chats SET
           peer_user = $peer,
           raw_data = $raw,
           chat_name = COALESCE($name, chat_name),
           chat_avatar = COALESCE($avatar, chat_avatar),
           updated_at = $n
         WHERE chat_id = $id`,
        {
          $peer: JSON.stringify(peer),
          $raw: JSON.stringify(raw),
          $name: nextName,
          $avatar: nextAvatar,
          $n: Date.now(),
          $id: row.chat_id,
        }
      );
    }
  });
};

const deleteChatRow = async (chatId) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`DELETE FROM chats WHERE chat_id = $id`, { $id: chatId });
  });
  // A deleted chat forgets its media auto-download rule (Step 20).
  removeChatAutoDownloadRule(chatId).catch(() => {});
};

const getChatCount = async () => {
  const db = await getDB();
  const r = await db.getFirstAsync(`SELECT COUNT(*) as cnt FROM chats`);
  return r?.cnt || 0;
};

// ─── OUTBOX ─────────────────────────────────────────────
// Durable pending-send queue. A row is INSERTed when a message is composed,
// REMOVEd after the server acks. Survives app kills. The retry worker
// (src/services/OutboxWorker.js) drains it with exponential backoff.

// `notBefore` (epoch ms) lets the caller hold the row back from the drain
// worker for a grace window. The send path uses this so the socket fast-path
// can settle (and outboxRemove the row) before the worker REST-resends —
// keeping the online happy-path socket-only while still surviving an app kill.
// Sends already settled (acked by the server, or finally failed) — in memory.
// outboxEnqueue and outboxRemove both queue behind the SQLite write mutex, and
// under load the enqueue for a send could land AFTER the ack had already run
// its outboxRemove: the remove found nothing, the late insert created an orphan
// row, and the worker re-sent an already-delivered message 4s later (verified
// on device: the row appeared 3.4s after the emit, then the resend came back
// `duplicate: true`). Recording the settlement makes the order irrelevant.
const _settledSends = new Set();
const _markSendSettled = (clientMessageId) => {
  if (!clientMessageId) return;
  _settledSends.add(String(clientMessageId));
  if (_settledSends.size > 2000) _settledSends.delete(_settledSends.values().next().value);
};

const outboxEnqueue = async ({ clientMessageId, chatId, payload, notBefore = 0 }) => {
  if (!clientMessageId || !chatId) return;
  if (_settledSends.has(String(clientMessageId))) return; // acked before this insert landed
  await runExclusive(async () => {
    if (_settledSends.has(String(clientMessageId))) return;
    const db = await getDB();
    const now = Date.now();
    await db.runAsync(
      `INSERT OR REPLACE INTO outbox
         (client_message_id, chat_id, payload, attempts, next_retry_at, created_at, updated_at)
       VALUES ($c, $cid, $p, 0, $nb, $n, $n)`,
      { $c: clientMessageId, $cid: chatId, $p: JSON.stringify(payload), $nb: Number(notBefore) || 0, $n: now }
    );
  });
};

// `acked: false` for removals on a FINAL FAILURE — a failed send may be retried
// by the user with the same clientMessageId, so it must not be marked settled.
const outboxRemove = async (clientMessageId, { acked = true } = {}) => {
  if (!clientMessageId) return;
  if (acked) _markSendSettled(clientMessageId);
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(`DELETE FROM outbox WHERE client_message_id = $c`, { $c: clientMessageId });
  });
};

const outboxRecordFailure = async (clientMessageId, errMessage) => {
  if (!clientMessageId) return;
  // Read-modify-write under the mutex so a concurrent retry can't lose an attempt.
  return runExclusive(async () => {
    const db = await getDB();
    // Exponential backoff: 2s, 8s, 32s, 2m, 8m, 30m — capped.
    const row = await db.getFirstAsync(
      `SELECT attempts, max_attempts FROM outbox WHERE client_message_id = $c`,
      { $c: clientMessageId }
    );
    const attempts = (row?.attempts || 0) + 1;
    const max = row?.max_attempts || 6;
    const delays = [2_000, 8_000, 32_000, 120_000, 480_000, 1_800_000];
    const delay = delays[Math.min(attempts - 1, delays.length - 1)];
    await db.runAsync(
      `UPDATE outbox
         SET attempts = $a, last_error = $e, next_retry_at = $r, updated_at = $n
       WHERE client_message_id = $c`,
      {
        $a: attempts,
        $e: String(errMessage || '').slice(0, 500),
        $r: Date.now() + delay,
        $n: Date.now(),
        $c: clientMessageId,
      }
    );
    return { attempts, exhausted: attempts >= max };
  });
};

const outboxDrainDue = async (limit = 20) => {
  const db = await getDB();
  const allRows = await db.getAllAsync(
    `SELECT * FROM outbox WHERE next_retry_at <= $now ORDER BY created_at ASC LIMIT $l`,
    { $now: Date.now(), $l: limit }
  );
  // Never re-send a settled message; clear any orphan row left by the race above.
  const rows = allRows.filter((r) => {
    if (!_settledSends.has(String(r.client_message_id))) return true;
    runExclusive(async () => {
      const d = await getDB();
      await d.runAsync(`DELETE FROM outbox WHERE client_message_id = $c`, { $c: r.client_message_id });
    }).catch(() => {});
    return false;
  });
  return rows.map((r) => ({
    ...r,
    payload: r.payload ? safeParse(r.payload) : null,
  }));
};

const safeParse = (s) => { try { return JSON.parse(s); } catch { return null; } };

const outboxCount = async () => {
  const db = await getDB();
  const r = await db.getFirstAsync(`SELECT COUNT(*) as cnt FROM outbox`);
  return r?.cnt || 0;
};

// ─── READ / DELIVERED WATERMARKS (peer-side, drives our outgoing ticks) ───

const setPeerReadWatermark = async (chatId, readUpToSeq, deliveredUpToSeq) => {
  if (!chatId) return;
  await runExclusive(async () => {
    const db = await getDB();
    // Use MAX to never regress the watermark.
    await db.runAsync(
      `UPDATE chats
         SET read_up_to_seq      = MAX(COALESCE(read_up_to_seq, 0),      COALESCE($r, 0)),
             delivered_up_to_seq = MAX(COALESCE(delivered_up_to_seq, 0), COALESCE($d, 0)),
             updated_at = $n
       WHERE chat_id = $cid`,
      {
        $r:  typeof readUpToSeq === 'number'      ? readUpToSeq      : 0,
        $d:  typeof deliveredUpToSeq === 'number' ? deliveredUpToSeq : 0,
        $n:  Date.now(),
        $cid: chatId,
      }
    );
  });
};

const getPeerReadWatermark = async (chatId) => {
  if (!chatId) return { readUpToSeq: 0, deliveredUpToSeq: 0 };
  const db = await getDB();
  const r = await db.getFirstAsync(
    `SELECT read_up_to_seq, delivered_up_to_seq FROM chats WHERE chat_id = $c`,
    { $c: chatId }
  );
  return {
    readUpToSeq:      r?.read_up_to_seq      || 0,
    deliveredUpToSeq: r?.delivered_up_to_seq || 0,
  };
};

// ─── SYNC META ──────────────────────────────────────────

const getSyncMeta = async (key) => {
  if (!key) return null;
  const db = await getDB();
  const r = await db.getFirstAsync(`SELECT value FROM sync_meta WHERE key = $k`, { $k: key });
  return r?.value || null;
};

const setSyncMeta = async (key, value) => {
  if (!key) return;
  // Fires during the initial-sync batch storm — serialize so it can't race the
  // exclusive-transaction sync batches for the writer lock.
  await runExclusive(async () => {
    const db = await getDB();
    await db.runAsync(
      `INSERT INTO sync_meta (key, value, updated_at) VALUES ($k, $v, $n) ON CONFLICT(key) DO UPDATE SET value = $v, updated_at = $n`,
      { $k: key, $v: String(value), $n: Date.now() }
    );
  });
};

// Per-chat edit/delete delta cursor (A-04). Lives in sync_meta beside the
// messages it describes, so a same-account logout (AsyncStorage.clear) can't
// lose it while SQLite is kept, and clearSyncData wipes it with the data.
const _mutCursorKey = (chatId) => `mut_cursor:${chatId}`;
const getMutationCursor = async (chatId) => {
  if (!chatId) return 0;
  try {
    const n = Number(await getSyncMeta(_mutCursorKey(chatId)));
    if (Number.isFinite(n) && n > 0) return n;
    // Migrate-read the pre-sync_meta AsyncStorage cursor once.
    const legacyKey = `chat_mutation_cursor_${chatId}`;
    const legacy = Number(await AsyncStorage.getItem(legacyKey));
    if (Number.isFinite(legacy) && legacy > 0) {
      await setSyncMeta(_mutCursorKey(chatId), legacy);
      AsyncStorage.removeItem(legacyKey).catch(() => {});
      return legacy;
    }
    return 0;
  } catch (_) { return 0; }
};
const setMutationCursor = async (chatId, at) => {
  const n = Number(at);
  if (!chatId || !Number.isFinite(n) || n <= 0) return;
  try {
    const prev = await getMutationCursor(chatId);
    if (n <= prev) return; // monotonic
    await setSyncMeta(_mutCursorKey(chatId), n);
  } catch (_) {}
};

const isInitialSyncDone = async (userId) => {
  if (!userId) return false;
  const val = await getSyncMeta('INITIAL_SYNC_COMPLETE');
  return val === String(userId);
};

// ── Local-cache ownership ─────────────────────────────────────────────────
// The on-device SQLite cache belongs to exactly ONE user at a time. We tag it
// with the owner's userId so a session reset can tell a SAME-account re-login
// (keep the cache → instant local-first load, no full server refetch) apart
// from a DIFFERENT user taking over the device (must wipe → no cross-account
// data leak). Stored in sync_meta so it lives with the data it guards; it is
// re-stamped on every authentication and cleared with the rest of sync_meta on
// an actual wipe.
const DB_OWNER_KEY = 'DB_OWNER_USER_ID';

const getDBOwner = async () => {
  try { return await getSyncMeta(DB_OWNER_KEY); } catch { return null; }
};

const setDBOwner = async (userId) => {
  if (!userId) return;
  // Stamping the owner is what re-opens the cache for business: the DB now
  // belongs to this user, so their writes are allowed again.
  unsealWrites();
  try { await setSyncMeta(DB_OWNER_KEY, String(userId)); } catch {}
};

/**
 * Guarantee the on-device cache belongs to `userId` before anything reads it.
 *
 * The session-reset path already wipes on a different-user login, but this is
 * the backstop for every way that path can be missed (a crash mid-switch, a
 * login flow that forgets `nextUserId`, an install predating the owner tag).
 * Any read that renders account data should await it first: a mismatch wipes
 * the cache instead of showing the previous account's chats.
 *
 * @returns {Promise<boolean>} true when the cache was wiped.
 */
const ensureDBOwnedBy = async (userId) => {
  const uid = userId ? String(userId) : '';
  if (!uid) return false;
  let owner = null;
  try { owner = await getDBOwner(); } catch { return false; }
  if (owner && owner === uid) { unsealWrites(); return false; }
  if (owner && owner !== uid) {
    try { await clearSyncData(); } catch {}
    await setDBOwner(uid);
    return true;
  }
  // No tag at all (fresh install / pre-tag install): adopt the cache for this
  // user rather than throwing away data that is almost certainly theirs.
  await setDBOwner(uid);
  return false;
};

const clearSyncData = async () => {
  // Full wipe — run as one exclusive, atomic transaction on the batch path so it
  // neither interleaves with a concurrent send/sync batch nor leaves the cache
  // half-cleared if interrupted.
  // NOTE: no outer runExclusiveBatch here — _runCacheWrite acquires the write
  // mutex itself, once PER ATTEMPT, so it can release it between busy-retries.
  // Wrapping it again would re-enter the same promise chain and deadlock.
  return _runCacheWrite('clearSyncData', async (db) => {
    await db.runAsync(`DELETE FROM chats`);
    await db.runAsync(`DELETE FROM messages`);
    await db.runAsync(`DELETE FROM message_status`);
    await db.runAsync(`DELETE FROM reactions`);
    await db.runAsync(`DELETE FROM chat_meta`);
    await db.runAsync(`DELETE FROM message_replies`);
    await db.runAsync(`DELETE FROM sync_meta`);
    // The wipe itself is the one write allowed through the seal.
  }, { bypassSeal: true }).finally(async () => {
    // Drop the delete-for-me registry too — it is per-user and must not leak
    // across a different-user login / account deletion (the full-wipe callers).
    _deletedForMeSet = null;
    _deletedForMeLoad = null;
    try { await AsyncStorage.removeItem(DELETED_FOR_ME_KEY); } catch {}
  });
};

// ── Broadcast status cache (official application updates) ─────────────────────

/** Replace the cached broadcast set with the latest live list. */
// Snapshot is small (<=50) and fully authoritative — clear then insert as one
// exclusive, atomic transaction (`h` is the transaction handle).
// No outer runExclusiveBatch: _runCacheWrite takes the mutex per attempt.
const saveBroadcasts = async (broadcasts = []) =>
  _runCacheWrite('saveBroadcasts', async (h) => {
    const now = Date.now();
    await h.runAsync('DELETE FROM broadcasts;');
    for (const b of broadcasts) {
      if (!b || !b._id) continue;
      await h.runAsync(
        'INSERT OR REPLACE INTO broadcasts (id, data, published_at, expires_at, updated_at) VALUES (?, ?, ?, ?, ?);',
        [
          String(b._id),
          JSON.stringify(b),
          b.publishedAt ? new Date(b.publishedAt).getTime() : (b.createdAt ? new Date(b.createdAt).getTime() : now),
          b.expiresAt ? new Date(b.expiresAt).getTime() : 0,
          now,
        ],
      );
    }
  });

/** Load cached, non-expired broadcasts (newest first) for offline cold-render. */
const loadBroadcasts = async () => {
  try {
    const db = await getDB();
    const now = Date.now();
    const rows = await db.getAllAsync(
      'SELECT data FROM broadcasts WHERE expires_at = 0 OR expires_at > ? ORDER BY published_at DESC;',
      [now],
    );
    return (rows || []).map((r) => { try { return JSON.parse(r.data); } catch { return null; } }).filter(Boolean);
  } catch (e) {
    console.warn('[ChatDB] loadBroadcasts failed:', e?.message);
    return [];
  }
};

/** Remove a single broadcast from cache (expired / deleted). */
const removeBroadcast = async (statusId) => {
  try {
    await runExclusive(async () => {
      const db = await getDB();
      await db.runAsync('DELETE FROM broadcasts WHERE id = ?;', [String(statusId)]);
    });
  } catch (e) {
    console.warn('[ChatDB] removeBroadcast failed:', e?.message);
  }
};

// ── Contact status-feed cache (V10) ─────────────────────────────────────────
// Caches the grouped contact-status feed so the Chat List avatar rings render
// instantly on cold boot / offline, before /status/feed resolves. The full
// authoritative snapshot replaces the cache on every successful fetch.

/** Replace the cached contact status feed with the latest grouped list. */
// Authoritative snapshot — clear + insert as one exclusive, atomic transaction
// so concurrent receipt / message writes can't interleave and lock it
// (`h` is the transaction handle).
// No outer runExclusiveBatch: _runCacheWrite takes the mutex per attempt.
const saveStatusFeed = async (groups = []) =>
  _runCacheWrite('saveStatusFeed', async (h) => {
    const now = Date.now();
    await h.runAsync('DELETE FROM status_feed;');
    for (const g of groups) {
      const uid = String(g?.userId || g?._id || '');
      if (!uid || !(g.statuses && g.statuses.length)) continue;
      await h.runAsync(
        'INSERT OR REPLACE INTO status_feed (user_id, data, latest_at, has_unseen, updated_at) VALUES (?, ?, ?, ?, ?);',
        [
          uid,
          JSON.stringify(g),
          g.latestAt ? new Date(g.latestAt).getTime() : now,
          (g.hasUnseenStatus ?? (Number(g.unseenCount) > 0)) ? 1 : 0,
          now,
        ],
      );
    }
  });

/**
 * Patch one owner's row in the cached status feed after a `contact:updated`.
 *
 * The feed is a server-rendered snapshot: the label ("@handle" or the number)
 * is baked into `data` at fetch time. The server drops its own 60s feed cache
 * when a peer toggles privacy, so the NEXT fetch is correct — this keeps the
 * COLD render correct in the meantime, which is what the status list shows
 * before the network call returns.
 */
const updateStatusFeedIdentity = async (userId, patch = {}) => {
  const uid = userId != null ? String(userId) : '';
  if (!uid) return;
  await _runCacheWrite('updateStatusFeedIdentity', async (h) => {
    const row = await h.getFirstAsync('SELECT data FROM status_feed WHERE user_id = ? LIMIT 1;', [uid]);
    if (!row) return;
    let g = null;
    try { g = JSON.parse(row.data); } catch { return; }
    if (!g) return;

    const hides = Boolean(patch.hideContact);
    const handle = patch.userName ? `@${patch.userName}` : null;
    g.userName = patch.userName ?? g.userName ?? null;
    g.hideContact = hides;
    if (hides) {
      // Mirror the server's own feed shape: label becomes the handle and the
      // number is withheld entirely rather than left in the cache.
      g.name = handle || g.name;
      g.phone = null;
      g.mobile = null;
      g.isSavedContact = false;
    } else {
      if (patch.fullName) g.name = patch.fullName;
      if (patch.mobileNumber) g.phone = patch.mobileNumber;
    }
    if (patch.profileImage) g.avatar = patch.profileImage;

    await h.runAsync('UPDATE status_feed SET data = ?, updated_at = ? WHERE user_id = ?;',
      [JSON.stringify(g), Date.now(), uid]);
  });
};

/** Load the cached contact status feed (unseen-first, newest-first) for cold render. */
const loadStatusFeed = async () => {
  try {
    const db = await getDB();
    const rows = await db.getAllAsync(
      'SELECT data FROM status_feed ORDER BY has_unseen DESC, latest_at DESC;',
    );
    return (rows || []).map((r) => { try { return JSON.parse(r.data); } catch { return null; } }).filter(Boolean);
  } catch (e) {
    console.warn('[ChatDB] loadStatusFeed failed:', e?.message);
    return [];
  }
};

// ── Blocked contacts cache (V12) ─────────────────────────────────────────────
const saveBlockedContacts = async (contacts = []) => {
  // Authoritative snapshot — clear + insert as one exclusive, atomic transaction
  // so concurrent receipt / message writes can't interleave and lock it
  // (`h` is the transaction handle).
  // NOTE: no outer runExclusiveBatch here — _runCacheWrite acquires the write
  // mutex itself, once PER ATTEMPT, so it can release it between busy-retries.
  // Wrapping it again would re-enter the same promise chain and deadlock.
  return _runCacheWrite('saveBlockedContacts', async (h) => {
    await h.runAsync('DELETE FROM blocked_contacts;');
    for (const c of contacts) {
      const blockedAt = c.blockedAt ? new Date(c.blockedAt).getTime() : Date.now();
      await h.runAsync(
        'INSERT OR REPLACE INTO blocked_contacts (user_id, full_name, phone, profile_image, blocked_at) VALUES (?, ?, ?, ?, ?);',
        [String(c.userId), c.fullName || null, c.phone || null, c.profileImage || null, blockedAt],
      );
    }
  });
};

const loadBlockedContacts = async () => {
  try {
    const db = await getDB();
    const rows = await db.getAllAsync('SELECT * FROM blocked_contacts ORDER BY blocked_at DESC;');
    return (rows || []).map((r) => ({
      userId: r.user_id,
      fullName: r.full_name,
      phone: r.phone,
      profileImage: r.profile_image,
      blockedAt: r.blocked_at,
    }));
  } catch (e) {
    console.warn('[ChatDB] loadBlockedContacts failed:', e?.message);
    return [];
  }
};

// ─── PRESENCE CACHE (V13) ──────────────────────────────────────
// Last-known presence per user. Written on every presence:update so the UI can
// cold-render online/last-seen instantly and reconcile on reconnect.
const upsertPresenceCache = async (userId, { status, lastSeen } = {}) => {
  if (!userId) return;
  // Serialize through the global write mutex like every other writer — presence
  // updates arrive at high frequency and were racing batch writes, throwing
  // "database is locked" under WAL contention.
  try {
    await runExclusiveWithRetry(async () => {
      const db = await getDB();
      await db.runAsync(
        'INSERT OR REPLACE INTO presence_cache (user_id, status, last_seen, updated_at) VALUES (?, ?, ?, ?);',
        [String(userId), status || null, lastSeen ? Number(lastSeen) : null, Date.now()],
      );
    });
  } catch (e) {
    console.warn('[ChatDB] upsertPresenceCache failed:', e?.message);
  }
};

const getPresenceCache = async (userId) => {
  if (!userId) return null;
  try {
    const db = await getDB();
    const r = await db.getFirstAsync('SELECT * FROM presence_cache WHERE user_id = ?;', [String(userId)]);
    if (!r) return null;
    return { userId: r.user_id, status: r.status, lastSeen: r.last_seen, updatedAt: r.updated_at };
  } catch (e) {
    console.warn('[ChatDB] getPresenceCache failed:', e?.message);
    return null;
  }
};

const getPresenceCacheMany = async (userIds = []) => {
  const ids = (userIds || []).map(String).filter(Boolean);
  if (!ids.length) return {};
  try {
    const db = await getDB();
    const placeholders = ids.map(() => '?').join(',');
    const rows = await db.getAllAsync(
      `SELECT * FROM presence_cache WHERE user_id IN (${placeholders});`,
      ids,
    );
    return (rows || []).reduce((acc, r) => {
      acc[r.user_id] = { userId: r.user_id, status: r.status, lastSeen: r.last_seen, updatedAt: r.updated_at };
      return acc;
    }, {});
  } catch (e) {
    console.warn('[ChatDB] getPresenceCacheMany failed:', e?.message);
    return {};
  }
};

/**
 * Re-derive `sender_type` from the row's own participant ids.
 *
 * The column is a CACHE of "senderId === me", decided at write time. Rows
 * ingested before the authenticated id was known were stamped 'other', and
 * because every upsert writes it as COALESCE($sender_type, sender_type) that
 * wrong value is permanent — which pinned outgoing messages to the received
 * side on every reopen.
 *
 * Rendering no longer trusts the column (utils/messageDirection compares the
 * ids first), so this is a cleanup rather than the fix: it repairs rows on disk
 * for the readers that still consult the column directly, and it costs two
 * indexed UPDATEs that touch only rows that are actually wrong.
 */
const repairSenderTypes = async (userId) => {
  const me = userId == null ? null : String(userId);
  if (!me) return 0;
  try {
    const db = await getDB();
    const mine = await db.runAsync(
      `UPDATE messages SET sender_type = 'self'
        WHERE sender_id = ? AND (sender_type IS NULL OR sender_type != 'self');`,
      [me],
    );
    const theirs = await db.runAsync(
      `UPDATE messages SET sender_type = 'other'
        WHERE sender_id IS NOT NULL AND sender_id != ?
          AND (sender_type IS NULL OR sender_type != 'other');`,
      [me],
    );
    const fixed = (mine?.changes || 0) + (theirs?.changes || 0);
    if (fixed > 0) console.log(`[ChatDB] repairSenderTypes fixed ${fixed} row(s)`);
    return fixed;
  } catch (e) {
    console.warn('[ChatDB] repairSenderTypes failed:', e?.message);
    return 0;
  }
};

/**
 * Delete the client-invented "X joined" system rows.
 *
 * The chat screen used to inject one on every `group:member:joined` socket
 * broadcast — an event the server re-emits on reconnect and group sync — and
 * keyed each row `sys_joined_<uid>_<Date.now()>`, so every re-delivery landed
 * as a NEW row. Threads accumulated the same "X joined" line over and over.
 *
 * That injection is gone (see useChatLogic), but the rows it already wrote are
 * still on disk. Matching on the `sys_joined_` id prefix is deliberately
 * narrow: it can only ever hit rows this client generated itself. Genuine
 * membership lines come from the server under its own message ids and carry a
 * structured `systemEvent`, so nothing durable is touched.
 */
const purgeInjectedJoinedRows = async () => {
  try {
    const db = await getDB();
    const res = await db.runAsync(
      `DELETE FROM messages WHERE type = 'system' AND id LIKE 'sys_joined_%';`,
    );
    const n = res?.changes || 0;
    if (n > 0) console.log(`[ChatDB] purged ${n} injected "joined" system row(s)`);
    return n;
  } catch (e) {
    console.warn('[ChatDB] purgeInjectedJoinedRows failed:', e?.message);
    return 0;
  }
};

// Legacy aliases
const saveMessageSync = upsertMessage;
const saveMessages = upsertMessages;
const loadMessagesWithReplies = loadMessages; // loadMessages now includes reply data

export default {
  setMediaAvailability,
  markSendRefused,
  hasConfirmedSend,
  getFrequentChatIds,
  applyMediaAttached,
  getDB, upsertMessage, upsertMessages, acknowledgeMessage, updateMessageStatus, clearScheduleData, getPendingScheduledRows,
  loadMessages, loadMessagesWithReplies, getMessage, messageExists, findTempRowByContent, findPendingRowByMediaId, getLatestMessage, getLatestSenderName, patchCallDetails, patchMessageLocation, getLocationRows, getChatsWithLiveLocation, getLatestSeq, getRecentSeqHole, getOldestSeq, isHistoryFullyLoaded, setHistoryFullyLoaded, getAllChatIds, getChatActivityMap, getOldestMessageTimestamp, getMessageCount, searchMessages, searchAllMessages, getClearedAt, getClearedAtSync,
  markMessageDeleted, deleteMessageForMe, restoreDeletedMessage, clearChat, resetChatAfterRestore, deduplicateChat,
  registerDeletedForMe, isDeletedForMe, ensureDeletedForMeLoaded,
  updateReactions, updateMessageEdit, updateMessageViewOnce, updateMessageMediaUrl, setMessageLocalUri, updateGroupMessageTracking, applyGroupReceipt, bulkUpdateStatus,
  saveReplyData, getReplyData,
  repairSenderTypes, purgeInjectedJoinedRows,
  closeDB, closeCleanly, saveMessageSync, saveMessages,
  // Chatlist
  upsertChat, upsertChats, loadChatList, loadArchivedChats, getChatById, getPeerIdentity,
  updateChatLastMessage, updateChatLastMessageStatusById, applyPeerWatermarkToChatRow, peekEarlyReceipt, markChatLastMessageDeleted, getChatLastMessageId, setChatPreviewFromMessage, updateChatUnread, incrementChatUnread, getTotalUnread,
  updateChatLastMessageStatus, updateAllSentMessagesInChatToSeen,
  updateChatPin, updateChatMute, updateChatArchive, updateChatGroupMeta, updatePeerVerified, updatePeerProfile, updateStatusFeedIdentity, deleteChatRow, getChatCount,
  // Sync meta
  getSyncMeta, setSyncMeta, getMutationCursor, setMutationCursor, isInitialSyncDone, clearSyncData, getDBOwner, setDBOwner, ensureDBOwnedBy,
  sealWrites, unsealWrites, areWritesSealed,
  // Outbox + watermarks (V8)
  outboxEnqueue, outboxRemove, outboxRecordFailure, outboxDrainDue, outboxCount,
  setPeerReadWatermark, getPeerReadWatermark, applyPeerWatermarkToOwnMessages,
  // Broadcast status cache (V9)
  saveBroadcasts, loadBroadcasts, removeBroadcast,
  // Contact status-feed cache (V10)
  saveStatusFeed, loadStatusFeed,
  // Blocked contacts cache (V12)
  saveBlockedContacts, loadBlockedContacts,
  // Presence cache (V13)
  upsertPresenceCache, getPresenceCache, getPresenceCacheMany,
};