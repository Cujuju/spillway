import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DEFAULT_ARCHIVE_POLICY } from '@shared/archive';
import { openActivityDb, type Db } from './activityDb';
import { ActivityLog } from './activityStore';
import {
  ARCHIVE_PRUNE_BYTE_SLICE,
  ARCHIVE_PRUNE_METADATA_SLICE,
  ARCHIVE_PRUNE_SCAN_SLICE,
  ARCHIVE_PRUNE_THREAD_SLICE,
} from './archivePrune';
import { ArchiveStore, MAX_METADATA } from './archiveStore';
import { ClickHouseStore } from './clickhouseStore';
import { requestVacuum, VACUUM_SLICE_PAGES } from './freelistVacuum';

const dirs: string[] = [];
const dbs: Db[] = [];
const logs: ActivityLog[] = [];

afterEach(async () => {
  for (const log of logs.splice(0)) { await log.archiveExportDispose(); log.close(); }
  for (const db of dbs.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createDb() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-archive-prune-'));
  dirs.push(dir);
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  const db = openActivityDb(file, key);
  dbs.push(db);
  return { dir, file, key, db };
}

function seedThread(db: Db, index: number, options: { at: string; storedBytes?: number; pieceBytes?: Buffer; queued?: boolean }): string {
  const id = `thread-${String(index).padStart(5, '0')}`;
  const traceId = `trace-id-${String(index).padStart(5, '0')}`;
  const entryId = `trace:${traceId}`;
  const bytes = options.storedBytes ?? options.pieceBytes?.length ?? 1024;
  db.prepare('INSERT INTO archive_threads(id,first_at,last_at,stored_bytes,logical_bytes) VALUES(?,?,?,?,?)').run(id, options.at, options.at, bytes, bytes);
  db.prepare("INSERT INTO archive_entries(id,trace_id,at,state,reason,bytes,stored_bytes,detail,thread_id) VALUES(?,?,?,'complete','',?,?,'{}',?)").run(entryId, traceId, options.at, bytes, bytes, id);
  if (options.pieceBytes) db.prepare('INSERT INTO archive_pieces(thread_id,bytes) VALUES(?,?)').run(id, options.pieceBytes);
  if (options.queued) {
    db.prepare("INSERT INTO clickhouse_outbox(kind,trace_id,at,thread_id,capture_state,record,content,bytes) VALUES('capture',?,?,?,'complete','{}','{\"wire\":2}',16)").run(traceId, options.at, id);
  }
  return id;
}

const threadCount = (db: Db) => (db.prepare('SELECT count(*) AS n FROM archive_threads').get() as { n: number }).n;
const freePages = (db: Db) => Number(db.pragma('freelist_count', { simple: true }));

it('does not prune on ArchiveStore construction or during exportReset and ClickHouse status', () => {
  const { dir, file, key, db } = createDb();
  const expiredAt = new Date(Date.now() - 30 * 86_400_000).toISOString();
  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO archive_meta VALUES('policy',?)").run(JSON.stringify({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }));
    for (let i = 0; i < 5; i++) seedThread(db, i, { at: expiredAt });
  })();

  const store = new ArchiveStore(db);
  expect(threadCount(db)).toBe(5);
  expect(store.status().bodies).toBe(5);
  db.close();

  const log = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  logs.push(log);
  log.archiveExportReset();
  expect(log.clickhouseStatus().queued).toBe(0);
  expect(log.clickhouseExportsTitles()).toBe(false);
  expect(log.archiveStorage().bodies).toBe(5);
});

it('expires retention backlogs in bounded yielding slices and reclaims freed pages', async () => {
  const { db } = createDb();
  const total = ARCHIVE_PRUNE_THREAD_SLICE * 3 + 4;
  const expiredAt = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const pageSize = Number(db.pragma('page_size', { simple: true }));
  const blob = Buffer.alloc(pageSize * Math.ceil((VACUUM_SLICE_PAGES * 2) / total), 7);
  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO archive_meta VALUES('policy',?)").run(JSON.stringify({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, retentionDays: 7 }));
    for (let i = 0; i < total; i++) seedThread(db, i, { at: expiredAt, pieceBytes: blob });
  })();

  const store = new ArchiveStore(db);
  expect(store.pruneStep(Date.now(), true)).toBe(true);
  expect(threadCount(db)).toBe(total - ARCHIVE_PRUNE_THREAD_SLICE);

  const observed: number[] = [];
  let done = false;
  const sample = () => { if (done) return; observed.push(threadCount(db)); setImmediate(sample); };
  setImmediate(sample);
  await store.requestPrune();
  done = true;

  expect(threadCount(db)).toBe(0);
  expect(observed.filter((n) => n > 0).length).toBeGreaterThanOrEqual(2);
  await requestVacuum(db);
  expect(freePages(db)).toBe(0);
});

it('bounds byte-budget eviction by both thread count and byte slice while keeping the newest thread', async () => {
  const { db } = createDb();
  const now = Date.now();
  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO archive_meta VALUES('policy',?)").run(JSON.stringify({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, maxBytes: 1024 * 1024 }));
    for (let i = 0; i < 4; i++) {
      seedThread(db, i, { at: new Date(now - (10 - i) * 1000).toISOString(), storedBytes: ARCHIVE_PRUNE_BYTE_SLICE });
    }
  })();

  const store = new ArchiveStore(db);
  // Each thread hits ARCHIVE_PRUNE_BYTE_SLICE, so one step evicts a single thread and yields.
  expect(store.pruneStep(now, true)).toBe(true);
  expect(threadCount(db)).toBe(3);

  await store.requestPrune(now);
  // The newest thread is retained even when it exceeds maxBytes on its own.
  expect(threadCount(db)).toBe(1);
  expect(db.prepare('SELECT id FROM archive_threads').get()).toEqual({ id: 'thread-00003' });
});

it('advances past a long non-evictable prefix in bounded scan slices and evicts eligible threads behind it', async () => {
  const { db } = createDb();
  const now = Date.now();
  const blocked = ARCHIVE_PRUNE_SCAN_SLICE + 10;
  const evictable = 5;
  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO archive_meta VALUES('policy',?)").run(JSON.stringify({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true, maxBytes: 1024 * 1024 }));
    for (let i = 0; i < blocked; i++) {
      seedThread(db, i, { at: new Date(now - 20 * 86_400_000 + i * 1000).toISOString(), storedBytes: 200_000, queued: true });
    }
    for (let i = 0; i < evictable; i++) {
      seedThread(db, blocked + i, { at: new Date(now - 10 * 86_400_000 + i * 1000).toISOString(), storedBytes: 200_000 });
    }
  })();

  const store = new ArchiveStore(db);
  // Step 1 scans ARCHIVE_PRUNE_SCAN_SLICE blocked rows, evicts 0, and yields with cursor advanced.
  expect(store.pruneStep(now, true)).toBe(true);
  expect(threadCount(db)).toBe(blocked + evictable);

  // Remaining steps resume past the scanned prefix, expire the evictable threads, and keep queued ones.
  await store.requestPrune(now);
  expect(threadCount(db)).toBe(blocked);
});

it('short-circuits eviction and metadata trimming when ClickHouse body backfill is active', () => {
  const { db } = createDb();
  const expiredAt = new Date(Date.now() - 30 * 86_400_000).toISOString();
  db.transaction(() => {
    db.prepare("INSERT OR REPLACE INTO archive_meta VALUES('policy',?)").run(JSON.stringify({ ...DEFAULT_ARCHIVE_POLICY, captureBodies: true }));
    db.prepare("UPDATE clickhouse_export SET backfill_cursor='[\"\",\"\"]', config=json_set(config,'$.includeBodies',json('true'))").run();
    for (let i = 0; i < 5; i++) seedThread(db, i, { at: expiredAt });
  })();

  const store = new ArchiveStore(db);
  expect(store.pruneStep(Date.now(), true)).toBe(false);
  expect(threadCount(db)).toBe(5);
});

it('trims excess body-less metadata across bounded slices and advances trimmedThrough', async () => {
  const { db } = createDb();
  const excess = ARCHIVE_PRUNE_METADATA_SLICE + 40;
  const total = MAX_METADATA + excess;
  const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
  db.transaction(() => {
    const insert = db.prepare("INSERT INTO archive_entries(id,trace_id,at,state,reason) VALUES(?,?,?,'missing','metadata-only')");
    for (let i = 0; i < total; i++) {
      const id = String(i).padStart(6, '0');
      insert.run(`trace:meta-${id}`, `meta-${id}`, new Date(baseMs + i * 1000).toISOString());
    }
  })();

  const store = new ArchiveStore(db);
  expect(store.pruneStep(Date.now(), true)).toBe(true);
  expect(store.status().entries).toBe(total - ARCHIVE_PRUNE_METADATA_SLICE);

  await store.requestPrune();
  expect(store.status().entries).toBe(MAX_METADATA);
  expect(store.captureWindow().trimmedThrough).toBe(new Date(baseMs + (excess - 1) * 1000).toISOString());
});

it('reclaims freed pages after archive and ClickHouse queue clears', async () => {
  const { db } = createDb();
  const pageSize = Number(db.pragma('page_size', { simple: true }));
  const blob = Buffer.alloc(pageSize * 8, 9);
  db.transaction(() => {
    for (let i = 0; i < 40; i++) {
      seedThread(db, i, { at: new Date().toISOString(), pieceBytes: blob });
      db.prepare("INSERT INTO clickhouse_cdc_chunks(hash,size,first_at,bytes,sent) VALUES(?,?,?, ?,0)")
        .run(Buffer.from(`chunk-hash-${String(i).padStart(20, '0')}`), blob.length, new Date().toISOString(), blob);
    }
  })();

  const store = new ArchiveStore(db);
  const ch = new ClickHouseStore(db, () => store);
  ch.clear();
  store.clear();
  await requestVacuum(db);
  expect(freePages(db)).toBe(0);
});
