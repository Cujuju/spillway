import { relabelIdentities, repairMatchedIdentities, type IdentityRow } from './usageLedger';
import { splitAntigravityModelEffort } from './clientLogParser';
import { clientLogKey, isClientLogFile } from './clientLogPaths';
import { START_ANCHOR } from './clientLogArchive';
import { migrateAntigravityCheckpointSessions } from './activityRelink';
import { installArchiveSchema } from './archiveStore';
import { installClickHouseSchema } from './clickhouseStore';
import { installClickHouseRecords } from './clickhouseRecords';
import { TRACE_SCHEMA } from './traceStore';
import { EVAL_SCHEMA } from './evalCaseStore';
import Database from 'better-sqlite3-multiple-ciphers';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { localNoon, withCountsFilled } from '@shared/activityCounts';
import { NO_ACCOUNT_KEY, NO_CLIENT_KEY } from '@shared/activityScope';
import type { ActivityDayTotal, ActivityEvent } from '@shared/types';
import { ACTIVITY_CHANGES_SCHEMA } from './activityChanges';
import { backfillRetainedDecodeTotals, rebuildRetainedTotals } from './activityMigration';
import { invalidateActivityPrices } from './activityReprice';
import { totalKey } from './activityTotals';
export { totalKey } from './activityTotals';

export type Db = Database.Database;
/** SQLite's FULL mode synchronizes WAL commits before source journals can release acknowledged bytes. */
export function durableTransaction<T>(db: Db, work: () => T): T {
  const FULL = 2;
  const previous = Number(db.pragma('synchronous', { simple: true }));
  if (db.inTransaction) {
    if (previous !== FULL) throw new Error('Capture requires a durable outer transaction');
    return db.transaction(work)();
  }
  if (previous !== FULL) db.pragma('synchronous = FULL');
  try { return db.transaction(work).immediate(); }
  finally { if (previous !== FULL) db.pragma(`synchronous = ${previous}`); }
}

/** SQLite3 Multiple Ciphers' ChaCha20-Poly1305 scheme, named so a change of library default can't strand the file. */
const CIPHER = 'chacha20';
/** 32 random bytes as hex (settingsStore.ts); checked because it is spliced into a pragma. */
const HEX_KEY = /^[0-9a-f]{64}$/;
/** Errors meaning the file can't be read with this key; anything else (permissions, locks) is rethrown. */
const UNREADABLE_CODES = new Set(['SQLITE_NOTADB', 'SQLITE_CORRUPT']);
/** WAL mode keeps two companion files beside the database. */
const COMPANION_SUFFIXES = ['', '-wal', '-shm'];
export const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const LEGACY_DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const LEGACY_TOTALS_FILE = 'daily-totals.json';
const LEGACY_IMPORTED = 'legacy-files-imported';
/** Set once whole-day baselines with retained requests have become hourly totals. */
const RETAINED_HOURS_REBUILT = 'retained-hours-rebuilt';
const DECODE_TOTALS_BACKFILLED = 'decode-totals-backfilled-v1';
const COMPACT_IDENTITIES = 'compact-usage-identities';
const DRIFT_METADATA_BACKFILL = 'client-log-drift-metadata-backfilled';
const TURN_METADATA_BACKFILL = 'client-log-turn-parent-backfilled-v1';
const ANTIGRAVITY_EFFORT_NORMALIZED = 'antigravity-effort-normalized-v1';
/** Antigravity transcripts re-read once from the start, so existing rows gain agy's conversation-database fields in place (v2: #533). */
const ANTIGRAVITY_CONVERSATION_BACKFILL = 'antigravity-conversation-db-backfill-v2';
/** Every client log re-read once, so stored Claude Code and Codex requests gain their project and Antigravity worktrees become theirs. */
const PROJECT_BACKFILL = 'client-log-project-backfilled-v1';
const ANTIGRAVITY_CHECKPOINT_SESSIONS = 'antigravity-checkpoint-agent-sessions-v1';
/** Aggregated timing is proxy-only (aggregatesTiming); clears the client-log timing totals and identities gained before that. */
const CLIENT_LOG_TIMING_CLEARED = 'client-log-timing-cleared-v1';
const REQUEST_SOURCE_BACKFILLED = 'request-source-backfilled-v1';
const ZERO_TIMING = "'$.latencyCount', 0, '$.latencySumMs', 0, '$.ttftCount', 0, '$.ttftSumMs', 0";
const INCREMENTAL_VACUUM = 'incremental-vacuum-enabled';

/** A conversation's requests on one model (the proxy binds each model separately); queries must use this exact text to use its index. */
export const CONVERSATION_KEY_SQL = `json_extract(event, '$.sessionId'), json_extract(event, '$.model')`;
/** The session a subagent, compaction or fork request came from; queries must use this exact text to use its index. */
export const PARENT_SESSION_SQL = `json_extract(event, '$.parentSessionId')`;
/** Every identity by its request row. Requests read in row order then reach their identities in order, not by scattered key lookups. */
export const IDENTITY_BY_ROW_INDEX = 'usage_identity_by_row';
/** A request's account key (accountKey in activityScope.ts); queries must use this exact text to use its index. */
export const ACCOUNT_KEY_SQL = `coalesce(json_extract(event, '$.authIndex'), '${NO_ACCOUNT_KEY}')`;
/** A request's client key (clientKey in activityScope.ts); queries must use this exact text to use its index. */
export const CLIENT_KEY_SQL = `coalesce(json_extract(event, '$.client'), '${NO_CLIENT_KEY}')`;
/** A request's source key ('proxy' or 'client-log'); queries must use this exact text to use its index. */
export const SOURCE_KEY_SQL = `coalesce(json_extract(event, '$.source'), 'proxy')`;
/** Proxy requests in id order, so an all-days proxy page reads its newest rows instead of sorting every retained proxy row. */
export const PROXY_PAGE_INDEX = 'requests_proxy_page';

/** Rows are ordered by id, the order Spillway recorded them, which also pages the list. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS account_links (key TEXT PRIMARY KEY, provider TEXT NOT NULL, auth_index TEXT NOT NULL, credential_id TEXT, account_key TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS request_settings (hash TEXT PRIMARY KEY, settings TEXT NOT NULL, first_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS thinking_context_cases (
  id TEXT NOT NULL, revision INTEGER NOT NULL, operation TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL, snapshot TEXT NOT NULL,
  PRIMARY KEY (id, revision)
);
CREATE TABLE IF NOT EXISTS thinking_test_runs (id TEXT PRIMARY KEY, setting_key TEXT NOT NULL, test TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS canary_results (id TEXT PRIMARY KEY, day TEXT NOT NULL, result TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS canary_by_day ON canary_results(day);
CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY, day TEXT NOT NULL, failed INTEGER NOT NULL, event TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS requests_by_day ON requests (day, id);
CREATE INDEX IF NOT EXISTS requests_day_summary ON requests (day, id, failed);
CREATE INDEX IF NOT EXISTS requests_by_source ON requests (${SOURCE_KEY_SQL}, day, id, failed);
CREATE INDEX IF NOT EXISTS requests_failed ON requests (id) WHERE failed = 1;
CREATE INDEX IF NOT EXISTS ${PROXY_PAGE_INDEX} ON requests (id, day, failed) WHERE ${SOURCE_KEY_SQL} = 'proxy';
CREATE INDEX IF NOT EXISTS requests_by_account ON requests (${ACCOUNT_KEY_SQL}, day, id);
CREATE INDEX IF NOT EXISTS requests_by_client ON requests (${CLIENT_KEY_SQL}, day, id);
CREATE INDEX IF NOT EXISTS requests_by_conversation ON requests (${CONVERSATION_KEY_SQL}, id);
CREATE INDEX IF NOT EXISTS requests_by_parent ON requests (${PARENT_SESSION_SQL}) WHERE ${PARENT_SESSION_SQL} IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_by_trace ON requests (json_extract(event, '$.traceId'), id);
CREATE TABLE IF NOT EXISTS activity_totals (key TEXT PRIMARY KEY, total TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS client_log_checkpoints (path TEXT PRIMARY KEY, state TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage_identities (key TEXT PRIMARY KEY, event TEXT NOT NULL, row_id INTEGER NOT NULL, matched INTEGER NOT NULL DEFAULT 0, fallback_key TEXT, upstream_id TEXT, source TEXT);
CREATE INDEX IF NOT EXISTS usage_identity_session ON usage_identities (fallback_key, source, matched);
CREATE INDEX IF NOT EXISTS usage_identity_row ON usage_identities (row_id) WHERE matched = 1;
CREATE INDEX IF NOT EXISTS ${IDENTITY_BY_ROW_INDEX} ON usage_identities (row_id);
CREATE INDEX IF NOT EXISTS usage_identity_upstream ON usage_identities (upstream_id, source, matched);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// Allow a concurrent day transaction to finish before failing a writer.
export const ACTIVITY_BUSY_TIMEOUT_MS = 30_000;
/** WAL bytes kept at a reset (default: all a large prune grew). About four 1,000-page auto-checkpoint WALs, so routine checkpoints never shrink and regrow it. */
export const WAL_SIZE_LIMIT_BYTES = 16 * 1024 * 1024;
export function openKeyed(file: string, hexKey: string, options?: { readonly?: boolean }): Db {
  if (!HEX_KEY.test(hexKey)) throw new Error('Activity database key is malformed');
  const db = options?.readonly ? new Database(file, { readonly: true, fileMustExist: true }) : new Database(file);
  try {
    db.pragma(`busy_timeout = ${ACTIVITY_BUSY_TIMEOUT_MS}`);
    db.pragma(`journal_size_limit = ${WAL_SIZE_LIMIT_BYTES}`);
    // SQLite3 Multiple Ciphers leaves temp/transient DB files unencrypted; keep bounded temp B-trees and logs in RAM (#605).
    db.pragma('temp_store = MEMORY');
    db.pragma(`cipher='${CIPHER}'`);
    db.pragma(`hexkey='${hexKey}'`);
    // The first read fails with SQLITE_NOTADB when the key doesn't match.
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Opens the encrypted log. A file this key can't read (lost secrets, corruption) is set aside and a new one started. */
export function openActivityDb(file: string, hexKey: string): Db {
  if (!HEX_KEY.test(hexKey)) throw new Error('Activity database key is malformed');
  let db: Db;
  try {
    db = openKeyed(file, hexKey);
  } catch (err) {
    if (!UNREADABLE_CODES.has((err as { code?: string }).code ?? '')) throw err;
    const aside = `${file}.unreadable-${Date.now()}`;
    console.error(`[activity] ${file} unreadable, moved to ${aside}:`, err);
    for (const suffix of COMPANION_SUFFIXES) if (existsSync(file + suffix)) renameSync(file + suffix, aside + suffix);
    db = openKeyed(file, hexKey);
  }
  try {
    db.pragma('journal_mode = WAL');
    // Capture ingestion and explicit deletion use durableTransaction before acknowledging external journals.
    db.pragma('synchronous = NORMAL');
    db.transaction(() => {
      db.exec(SCHEMA);
      installArchiveSchema(db);
      for (const row of db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'clickhouse_*'").all() as { name: string }[]) db.exec(`DROP TRIGGER "${row.name.replaceAll('"', '""')}"`);
      if (!db.prepare("SELECT 1 FROM archive_meta WHERE key='clickhouseV1'").get()) {
        db.exec("DROP TABLE IF EXISTS clickhouse_export; DROP TABLE IF EXISTS clickhouse_outbox; DELETE FROM archive_meta WHERE key='clickhouseDefaults'; INSERT INTO archive_meta VALUES('clickhouseV1','true')");
      }
      installClickHouseSchema(db);
      db.exec(TRACE_SCHEMA);
      db.exec(EVAL_SCHEMA);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thinking_tests'").get()) {
        const legacyTestId = "coalesce(json_extract(test,'$.id'),setting_key)";
        db.exec(`INSERT OR IGNORE INTO thinking_test_runs(id,setting_key,test)
          SELECT ${legacyTestId},setting_key,test FROM thinking_tests`);
        if (db.prepare("SELECT 1 FROM pragma_table_info('clickhouse_outbox') WHERE name='record_key'").get()) {
          db.exec(`UPDATE clickhouse_outbox SET record_key=${legacyTestId} FROM thinking_tests
            WHERE kind='thinking-test' AND record_key=setting_key`);
        }
        db.exec('DROP TABLE thinking_tests');
      }
      installClickHouseRecords(db);
      if (!db.prepare("SELECT 1 FROM meta WHERE key = 'checkpoint-paths-normalized'").get()) {
        const rows = db.prepare('SELECT path, state FROM client_log_checkpoints ORDER BY json_extract(state, \'$.mtime\'), json_extract(state, \'$.offset\'), path').all() as { path: string; state: string }[];
        db.exec('DELETE FROM client_log_checkpoints');
        const insert = db.prepare('INSERT OR REPLACE INTO client_log_checkpoints VALUES (?, ?)');
        for (const row of rows) insert.run(clientLogKey(row.path), row.state);
        db.prepare("INSERT INTO meta VALUES ('checkpoint-paths-normalized', '1')").run();
      }
      const columns = db.prepare('PRAGMA table_info(usage_identities)').all() as { name: string }[];
      if (!columns.some((c) => c.name === 'at')) {
        db.exec(`ALTER TABLE usage_identities ADD COLUMN at TEXT;
          ALTER TABLE usage_identities ADD COLUMN provider TEXT;
          ALTER TABLE usage_identities ADD COLUMN client TEXT;
          UPDATE usage_identities SET at = json_extract(event, '$.at'), provider = json_extract(event, '$.provider'), client = json_extract(event, '$.client');`);
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(DRIFT_METADATA_BACKFILL)) {
        repairMatchedIdentities(db);
        db.exec('DELETE FROM client_log_checkpoints');
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(DRIFT_METADATA_BACKFILL, '1');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(TURN_METADATA_BACKFILL)) {
        repairMatchedIdentities(db);
        db.exec('DELETE FROM client_log_checkpoints');
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(TURN_METADATA_BACKFILL, '1');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(ANTIGRAVITY_EFFORT_NORMALIZED)) {
        let normalized = false;
        const updateReq = db.prepare('UPDATE requests SET event = ? WHERE id = ?');
        for (const row of db.prepare("SELECT id, event FROM requests WHERE json_extract(event, '$.provider') = 'antigravity' AND json_extract(event, '$.reasoningEffort') IS NULL").all() as { id: number; event: string }[]) {
          const e = JSON.parse(row.event) as Record<string, unknown>;
          if (typeof e.model !== 'string') continue;
          const split = splitAntigravityModelEffort(e.model);
          if (!split.effort) continue;
          updateReq.run(JSON.stringify({ ...e, model: split.model, reasoningEffort: split.effort }), row.id);
          normalized = true;
        }
        const identityRows = db.prepare("SELECT * FROM usage_identities WHERE provider = 'antigravity' AND json_extract(event, '$.reasoningEffort') IS NULL").all() as IdentityRow[];
        if (relabelIdentities(db, identityRows, (_row, e) => {
          if (typeof e.model !== 'string') return null;
          const split = splitAntigravityModelEffort(e.model);
          return split.effort ? { model: split.model, reasoningEffort: split.effort } : null;
        }, true)) normalized = true;
        if (normalized) invalidateActivityPrices(db);
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(ANTIGRAVITY_EFFORT_NORMALIZED, '1');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(ANTIGRAVITY_CONVERSATION_BACKFILL)) {
        const forget = db.prepare('DELETE FROM client_log_checkpoints WHERE path = ?');
        for (const { path: file } of db.prepare('SELECT path FROM client_log_checkpoints').all() as { path: string }[]) {
          if (isClientLogFile(file, 'antigravity')) forget.run(file);
        }
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(ANTIGRAVITY_CONVERSATION_BACKFILL, '1');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(PROJECT_BACKFILL)) {
        // Not deleted: `refill` keeps history cleared since the first read from coming back.
        db.prepare(`UPDATE client_log_checkpoints SET state = json_set(json_remove(state, '$.complete', '$.recheck', '$.conversation'),
          '$.offset', 0, '$.context', json('{}'), '$.anchor', ?, '$.refill',
          json_object('offset', json_extract(state, '$.offset'), 'anchor', json_extract(state, '$.anchor'), 'conversation', json_extract(state, '$.conversation')))`).run(START_ANCHOR);
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(PROJECT_BACKFILL, '1');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(ANTIGRAVITY_CHECKPOINT_SESSIONS)) {
        migrateAntigravityCheckpointSessions(db);
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(ANTIGRAVITY_CHECKPOINT_SESSIONS, '1');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(CLIENT_LOG_TIMING_CLEARED)) {
        db.exec(`UPDATE activity_totals SET total = json_set(total, ${ZERO_TIMING}) WHERE json_extract(total, '$.source') = 'client-log';
          UPDATE usage_identities SET event = json_set(event, ${ZERO_TIMING}) WHERE source = 'client-log';`);
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(CLIENT_LOG_TIMING_CLEARED, '1');
      }
      // Group-first avoids sorting every identity; time-first also supports bounded range scans.
      db.exec(`CREATE INDEX IF NOT EXISTS usage_coverage ON usage_identities (source, at, provider, client, matched);
        CREATE INDEX IF NOT EXISTS usage_coverage_groups ON usage_identities (source, provider, client, at, matched);`);
      if (!db.prepare("SELECT 1 FROM meta WHERE key = 'first-matchable-proxy'").get()) db.exec(`INSERT OR IGNORE INTO meta SELECT 'first-matchable-proxy', min(at) FROM usage_identities
        WHERE source = 'proxy' AND (upstream_id IS NOT NULL OR json_extract(event, '$.sessionId') IS NOT NULL) HAVING min(at) IS NOT NULL;`);
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(REQUEST_SOURCE_BACKFILLED)) {
        db.exec(`UPDATE requests SET event = json_set(event, '$.source', 'proxy', '$.upstreamId', null) WHERE json_extract(event, '$.source') IS NULL;`);
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(REQUEST_SOURCE_BACKFILLED, '1');
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'day_totals'").get()) {
        db.exec('INSERT OR IGNORE INTO activity_totals SELECT * FROM day_totals; DROP TABLE day_totals;');
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(RETAINED_HOURS_REBUILT)) {
        rebuildRetainedTotals(db);
        db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(RETAINED_HOURS_REBUILT, new Date().toISOString());
      }
      if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(DECODE_TOTALS_BACKFILLED)) {
        backfillRetainedDecodeTotals(db);
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(DECODE_TOTALS_BACKFILLED, '1');
      }
      // After the migrations, whose rewrites no reader has seen the start of.
      db.exec(ACTIVITY_CHANGES_SCHEMA);
    })();
    if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(COMPACT_IDENTITIES)) {
      db.transaction(() => {
        db.exec("UPDATE usage_identities SET event = json_remove(event, '$.source', '$.upstreamId', '$.at', '$.provider', '$.client')");
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(COMPACT_IDENTITIES, '1');
      })();
    }
    if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(INCREMENTAL_VACUUM)) {
      // One-time VACUUM copies the entire database; keep that transient copy off RAM on multi-GB logs.
      db.pragma('temp_store = FILE');
      try {
        db.pragma('auto_vacuum = INCREMENTAL');
        db.exec('VACUUM');
        db.prepare('INSERT INTO meta VALUES (?, ?)').run(INCREMENTAL_VACUUM, '1');
      } catch (err) {
        console.error('[activity] vacuum maintenance failed; retrying next launch:', err);
      } finally {
        db.pragma('temp_store = MEMORY');
      }
    }
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function readLegacyDay(file: string): ActivityEvent[] {
  return readFileSync(file, 'utf8').split('\n').flatMap((line) => {
    if (!line) return [];
    try {
      const e = JSON.parse(line) as ActivityEvent;
      // Requests saved before cache writes were recorded have none.
      return typeof e?.at === 'string' && typeof e.requestId === 'string' ? [{ ...e, client: e.client ?? null, source: e.source ?? 'proxy', upstreamId: e.upstreamId ?? null, cacheWriteTokens: e.cacheWriteTokens ?? 0 }] : [];
    } catch {
      return [];
    }
  });
}

function readLegacyTotals(file: string): ActivityDayTotal[] {
  if (!existsSync(file)) return [];
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(raw) ? raw.filter((r): r is ActivityDayTotal => typeof r?.day === 'string' && typeof r?.requests === 'number').map((r) => withCountsFilled(r, localNoon(r.day))) : [];
  } catch (err) {
    console.error('[activity] legacy totals unreadable, skipped:', err);
    return [];
  }
}

/**
 * Imports the per-day JSONL files and totals once, then deletes them. The flag commits with the rows,
 * so a failed delete never imports twice; later files are deleted unread.
 */
export function importLegacyFiles(db: Db, dir: string): void {
  if (!existsSync(dir)) return;
  if (!db.prepare('SELECT 1 FROM meta WHERE key = ?').get(LEGACY_IMPORTED)) {
    const insertRequest = db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, ?, ?)');
    const insertTotal = db.prepare('INSERT OR REPLACE INTO activity_totals (key, total) VALUES (?, ?)');
    db.transaction(() => {
      const days = readdirSync(dir).flatMap((f) => LEGACY_DAY_FILE.exec(f)?.[1] ?? []).sort();
      for (const day of days) {
        for (const e of readLegacyDay(path.join(dir, `${day}.jsonl`))) insertRequest.run(day, e.failed ? 1 : 0, JSON.stringify(e));
      }
      for (const t of readLegacyTotals(path.join(dir, LEGACY_TOTALS_FILE))) insertTotal.run(totalKey(t), JSON.stringify(t));
      rebuildRetainedTotals(db);
      invalidateActivityPrices(db);
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(LEGACY_IMPORTED, new Date().toISOString());
    })();
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.error('[activity] imported legacy files not deleted; retrying next launch:', err);
  }
}
