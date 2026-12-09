import { setImmediate } from 'node:timers/promises';
import type { Db } from './activityDb';

/** Pages per vacuum step: 256-page steps with 500-row CDC deletes measured 379 ms p95 on a synthetic 1M-row table (#504). */
export const VACUUM_SLICE_PAGES = 256;

const freePages = (db: Db) => Number(db.pragma('freelist_count', { simple: true }));

/** Reclaims at most VACUUM_SLICE_PAGES free pages; true while free pages remain and the step made progress. */
export function vacuumStep(db: Db): boolean {
  const before = freePages(db);
  if (before === 0) return false;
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
