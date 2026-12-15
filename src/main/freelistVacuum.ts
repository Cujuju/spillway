import { setImmediate } from 'node:timers/promises';
import type { Db } from './activityDb';

/** Pages per vacuum step: 256-page steps with 500-row CDC deletes measured 379 ms p95 on a synthetic 1M-row table (#504). */
export const VACUUM_SLICE_PAGES = 256;

/**
 * incremental_vacuum scans the freelist trunk chain (~1022 free pages per 4 KiB trunk) per relocated page.
 * ~256 cached trunks measured 47–73 ms/step (#628). New writes reuse larger freelists (#632).
 */
export const MAX_VACUUM_FREELIST_PAGES = 262_144;

const freePages = (db: Db) => Number(db.pragma('freelist_count', { simple: true }));
const warned = new WeakSet<Db>();

/** Skips freelists above MAX_VACUUM_FREELIST_PAGES. Reclaims up to VACUUM_SLICE_PAGES, returning true only if progress leaves free pages. */
export function vacuumStep(db: Db): boolean {
  const before = freePages(db);
  if (before === 0) return false;
  if (before > MAX_VACUUM_FREELIST_PAGES) {
    if (!warned.has(db)) {
      warned.add(db);
      console.warn(`[activity] freelist of ${before} pages exceeds the incremental vacuum limit; new writes reuse them (#632)`);
    }
    return false;
  }
  db.pragma(`incremental_vacuum(${VACUUM_SLICE_PAGES})`);
  const after = freePages(db);
  return after > 0 && after < before;
}

const running = new WeakMap<Db, Promise<void>>();

/**
 * Reclaims free pages in bounded steps after the current call, yielding to queued calls (#507).
 * One run per connection; stops when empty, a step stalls, or the connection closes.
 */
export function requestVacuum(db: Db): Promise<void> {
  let run = running.get(db);
  if (run) return run;
  run = (async () => {
    try {
      do await setImmediate();
      while (db.open && vacuumStep(db));
    } catch (error) {
      console.error('[activity] vacuum step failed; the next request retries:', error);
    } finally {
      running.delete(db);
    }
  })();
  running.set(db, run);
  return run;
}
