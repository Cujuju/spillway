import type { ArchivePolicy } from '@shared/archive';
import type { Db } from './activityDb';
import { readArchiveMeta, writeArchiveMeta } from './archiveMeta';
import { backfillArchiveOutcomes, readOutcomesBeforeDrop } from './archiveOutcomes';
import { budgetedBytes, expireThread } from './archivePieces';
import { connectionStatements } from './connectionStatements';

const MS_PER_DAY = 86_400_000;
/** Threads expired per archive prune step so large backlogs never stall the writer worker. */
export const ARCHIVE_PRUNE_THREAD_SLICE = 16;
/** Stored body bytes expired per step (at least one thread always expires so oversized threads make progress). */
export const ARCHIVE_PRUNE_BYTE_SLICE = 32 * 1024 * 1024;
/** Threads scanned per step so non-evictable backlogs cannot stall a single step. */
export const ARCHIVE_PRUNE_SCAN_SLICE = 256;
/** Archive entries scanned and trimmed per metadata-cap step. */
export const ARCHIVE_PRUNE_METADATA_SLICE = 200;

type Cursor = [string, string] | null | undefined;
type ThreadCandidate = { id: string; last_at: string; stored_bytes: number };
type MetadataCandidate = { id: string; trace_id: string; at: string; state: string; thread_id: string | null; stored_bytes: number; bytes: number; search_key: number | null };

export interface ArchivePruneState {
  now: number;
  outcomeBackfilled: boolean;
  expiryCursor: Cursor;
  budgetCursor: Cursor;
  settled: boolean;
  metadataCursor: Cursor;
}

export interface ArchivePruneOptions {
  policy: ArchivePolicy;
  maxMetadata: number;
  metadataTrimmedKey: string;
  pendingTimeoutMs: number;
  settlePending?: (before: string) => void;
}

export function createArchivePruneState(now: number): ArchivePruneState {
  return { now, outcomeBackfilled: false, expiryCursor: undefined, budgetCursor: undefined, settled: false, metadataCursor: undefined };
}

const statementsFor = connectionStatements({
  backfillBlocking: "SELECT 1 FROM clickhouse_export WHERE backfill_cursor IS NOT NULL AND json_extract(config,'$.includeBodies')=1 LIMIT 1",
  openThreads: "SELECT DISTINCT thread_id FROM archive_entries WHERE state='pending' AND thread_id IS NOT NULL",
  hasQueuedThread: 'SELECT 1 FROM clickhouse_outbox WHERE thread_id=? AND content IS NOT NULL LIMIT 1',
  hasQueuedTrace: 'SELECT 1 FROM clickhouse_outbox WHERE trace_id=? AND content IS NOT NULL LIMIT 1',
  newestThread: 'SELECT id FROM archive_threads ORDER BY last_at DESC,id DESC LIMIT 1',
  expiredFirst: 'SELECT id,last_at,stored_bytes FROM archive_threads WHERE last_at<? ORDER BY last_at,id LIMIT ?',
  expiredAfter: 'SELECT id,last_at,stored_bytes FROM archive_threads WHERE last_at<? AND (last_at,id)>(?,?) ORDER BY last_at,id LIMIT ?',
  budgetFirst: 'SELECT id,last_at,stored_bytes FROM archive_threads ORDER BY last_at,id LIMIT ?',
  budgetAfter: 'SELECT id,last_at,stored_bytes FROM archive_threads WHERE (last_at,id)>(?,?) ORDER BY last_at,id LIMIT ?',
  entryCount: 'SELECT count(*) AS n FROM archive_entries',
  metadataFirst: 'SELECT id,trace_id,at,state,thread_id,stored_bytes,bytes,search_key FROM archive_entries ORDER BY at,id LIMIT ?',
  metadataAfter: 'SELECT id,trace_id,at,state,thread_id,stored_bytes,bytes,search_key FROM archive_entries WHERE (at,id)>(?,?) ORDER BY at,id LIMIT ?',
  subtractThread: 'UPDATE archive_threads SET stored_bytes=stored_bytes-?,logical_bytes=logical_bytes-? WHERE id=?',
  deleteAttempts: 'DELETE FROM archive_attempts WHERE trace_id=?',
  deleteSearch: 'DELETE FROM archive_search WHERE rowid=?',
  deleteEntry: 'DELETE FROM archive_entries WHERE id=?',
  deleteWire: 'DELETE FROM archive_wire WHERE entry_id=?',
  deleteSearchKey: 'DELETE FROM archive_search_keys WHERE entry_id=?',
});

function openThreadSet(db: Db): Set<string> {
  const rows = statementsFor(db).openThreads.all() as { thread_id: string }[];
  return new Set(rows.map((r) => r.thread_id));
}

function isDone(state: ArchivePruneState): boolean {
  return state.expiryCursor === null && state.budgetCursor === null && state.settled && state.metadataCursor === null;
}

/** Runs one bounded prune step inside a transaction; returns whether more steps remain and whether rows were deleted. */
export function archivePruneStep(db: Db, state: ArchivePruneState, options: ArchivePruneOptions): { more: boolean; deleted: boolean } {
  const s = statementsFor(db);
  return db.transaction(() => {
    let deleted = false;
    let evictedThreads = 0;
    let evictedBytes = 0;
    const stepFull = () => evictedThreads >= ARCHIVE_PRUNE_THREAD_SLICE || evictedBytes >= ARCHIVE_PRUNE_BYTE_SLICE;

    if (!state.outcomeBackfilled) {
      backfillArchiveOutcomes(db);
      state.outcomeBackfilled = true;
    }

    const backfillBlocking = Boolean(s.backfillBlocking.get());
    if (backfillBlocking) {
      state.expiryCursor = null;
      state.budgetCursor = null;
      state.metadataCursor = null;
    }

    const openThreads = state.expiryCursor !== null || state.budgetCursor !== null ? openThreadSet(db) : new Set<string>();

    if (state.expiryCursor !== null) {
      const cutoff = new Date(state.now - options.policy.retentionDays * MS_PER_DAY).toISOString();
      const rows = (state.expiryCursor === undefined
        ? s.expiredFirst.all(cutoff, ARCHIVE_PRUNE_SCAN_SLICE)
        : s.expiredAfter.all(cutoff, state.expiryCursor[0], state.expiryCursor[1], ARCHIVE_PRUNE_SCAN_SLICE)) as ThreadCandidate[];
      for (const r of rows) {
        state.expiryCursor = [r.last_at, r.id];
        if (openThreads.has(r.id) || s.hasQueuedThread.get(r.id)) continue;
        readOutcomesBeforeDrop(db, 'thread_id=?', r.id);
        if (expireThread(db, r.id)) {
          deleted = true;
          evictedThreads++;
          evictedBytes += Math.max(0, r.stored_bytes);
          if (stepFull()) return { more: true, deleted };
        }
      }
      if (rows.length < ARCHIVE_PRUNE_SCAN_SLICE) state.expiryCursor = null;
      else return { more: true, deleted };
    }

    if (state.budgetCursor !== null) {
      let bytes = budgetedBytes(db);
      if (bytes <= options.policy.maxBytes) {
        state.budgetCursor = null;
      } else {
        const newestId = (s.newestThread.get() as { id: string } | undefined)?.id ?? null;
        const rows = (state.budgetCursor === undefined
          ? s.budgetFirst.all(ARCHIVE_PRUNE_SCAN_SLICE)
          : s.budgetAfter.all(state.budgetCursor[0], state.budgetCursor[1], ARCHIVE_PRUNE_SCAN_SLICE)) as ThreadCandidate[];
        for (const r of rows) {
          state.budgetCursor = [r.last_at, r.id];
          if (r.id === newestId || openThreads.has(r.id) || s.hasQueuedThread.get(r.id)) continue;
          readOutcomesBeforeDrop(db, 'thread_id=?', r.id);
          if (expireThread(db, r.id)) {
            deleted = true;
            bytes -= Math.max(0, r.stored_bytes);
            evictedThreads++;
            evictedBytes += Math.max(0, r.stored_bytes);
            if (bytes <= options.policy.maxBytes) { state.budgetCursor = null; break; }
            if (stepFull()) return { more: true, deleted };
          }
        }
        if (state.budgetCursor !== null && rows.length < ARCHIVE_PRUNE_SCAN_SLICE) state.budgetCursor = null;
        if (state.budgetCursor !== null) return { more: true, deleted };
      }
    }

    if (!state.settled) {
      options.settlePending?.(new Date(state.now - options.pendingTimeoutMs).toISOString());
      state.settled = true;
    }

    if (state.metadataCursor !== null) {
      const count = (s.entryCount.get() as { n: number }).n;
      if (count <= options.maxMetadata) {
        state.metadataCursor = null;
      } else {
        let excess = count - options.maxMetadata;
        const rows = (state.metadataCursor === undefined
          ? s.metadataFirst.all(ARCHIVE_PRUNE_METADATA_SLICE)
          : s.metadataAfter.all(state.metadataCursor[0], state.metadataCursor[1], ARCHIVE_PRUNE_METADATA_SLICE)) as MetadataCandidate[];
        let trimmed: string | null = null;
        let removed = 0;
        for (const r of rows) {
          state.metadataCursor = [r.at, r.id];
          if (r.state === 'pending' || r.bytes !== 0 || s.hasQueuedTrace.get(r.trace_id)) continue;
          readOutcomesBeforeDrop(db, 'id=?', r.id);
          if (r.thread_id) s.subtractThread.run(r.stored_bytes, r.bytes, r.thread_id);
          s.deleteAttempts.run(r.trace_id);
          if (r.search_key !== null) s.deleteSearch.run(r.search_key);
          s.deleteEntry.run(r.id);
          s.deleteWire.run(r.id);
          s.deleteSearchKey.run(r.id);
          if (trimmed === null || r.at > trimmed) trimmed = r.at;
          removed++;
          deleted = true;
          if (--excess <= 0) { state.metadataCursor = null; break; }
        }
        if (removed > 0) {
          const prior = readArchiveMeta<string | null>(db, options.metadataTrimmedKey, null);
          writeArchiveMeta(db, options.metadataTrimmedKey, prior !== null && (trimmed === null || prior > trimmed) ? prior : trimmed);
        }
        if (state.metadataCursor !== null && rows.length < ARCHIVE_PRUNE_METADATA_SLICE) state.metadataCursor = null;
      }
    }

    return { more: !isDone(state), deleted };
  }).immediate();
}

/** O(N) bounded byte-budget eviction for inline v1 capture ingest; caller schedules background prune when `more` is true. */
export function evictOverBudgetInline(db: Db, maxBytes: number, excludeThread: string): { deleted: boolean; more: boolean } {
  const s = statementsFor(db);
  if (s.backfillBlocking.get()) return { deleted: false, more: false };
  let bytes = budgetedBytes(db);
  if (bytes <= maxBytes) return { deleted: false, more: false };
  const openThreads = openThreadSet(db);
  const rows = s.budgetFirst.all(ARCHIVE_PRUNE_SCAN_SLICE) as ThreadCandidate[];
  let deleted = false;
  let evictedThreads = 0;
  let evictedBytes = 0;
  for (const r of rows) {
    if (r.id === excludeThread || openThreads.has(r.id) || s.hasQueuedThread.get(r.id)) continue;
    readOutcomesBeforeDrop(db, 'thread_id=?', r.id);
    if (expireThread(db, r.id)) {
      deleted = true;
      bytes -= Math.max(0, r.stored_bytes);
      evictedThreads++;
      evictedBytes += Math.max(0, r.stored_bytes);
      if (bytes <= maxBytes) return { deleted, more: false };
      if (evictedThreads >= ARCHIVE_PRUNE_THREAD_SLICE || evictedBytes >= ARCHIVE_PRUNE_BYTE_SLICE) return { deleted, more: true };
    }
  }
  return { deleted, more: bytes > maxBytes && rows.length === ARCHIVE_PRUNE_SCAN_SLICE };
}
