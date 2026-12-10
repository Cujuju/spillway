import { setImmediate } from 'node:timers/promises';
import type { Db } from './activityDb';
import { connectionStatements } from './connectionStatements';
import { requestVacuum } from './freelistVacuum';

/** Rows per delete step: on #542's 120k-row bench fixture, 500-row steps measured 12 ms median, 68 ms max (2,000: 69 ms median) (#552). */
export const PRUNE_SLICE_ROWS = 500;

/** Requests before this local day are expired and awaiting deletion; absent when no prune is pending. */
export const PRUNING_BEFORE_KEY = 'requests-pruning-before';

/** True for a request day that readers still serve: on or after a pending prune's cutoff. */
export const retainedDaySql = (column = 'day') => `${column} >= coalesce((SELECT value FROM meta WHERE key = '${PRUNING_BEFORE_KEY}'), '')`;

const readsFor = connectionStatements({
  pending: `SELECT value FROM meta WHERE key = '${PRUNING_BEFORE_KEY}'`,
  oldest: `SELECT min(day) AS day FROM requests WHERE ${retainedDaySql()}`,
});
const writesFor = connectionStatements({
  setPending: `INSERT OR REPLACE INTO meta (key, value) VALUES ('${PRUNING_BEFORE_KEY}', ?)`,
  clearPending: `DELETE FROM meta WHERE key = '${PRUNING_BEFORE_KEY}'`,
  anyBefore: 'SELECT 1 FROM requests INDEXED BY requests_by_day WHERE day < ? LIMIT 1',
  // Oldest days first: what remains is always a (day, id) suffix, the shape a mid-day cutoff would leave.
  deleteSlice: 'DELETE FROM requests WHERE id IN (SELECT id FROM requests INDEXED BY requests_by_day WHERE day < ? ORDER BY day, id LIMIT ?)',
});

/** A pending prune's cutoff, or null. */
export function pruningBefore(db: Db): string | null {
  return (readsFor(db).pending.get() as { value: string } | undefined)?.value ?? null;
}

/** Oldest local day whose requests are all retained, or null when none are. A pending prune's partly deleted days never count. */
export function oldestRetainedDay(db: Db): string | null {
  return (readsFor(db).oldest.get() as { day: string | null }).day;
}

/**
 * Hides requests before `cutoff` until `requestPrune` deletes them; joins the caller's transaction. True while any remain.
 * A pending cutoff never moves back; the old single delete would have removed them.
 */
export function markExpired(db: Db, cutoff: string): boolean {
  return db.transaction(() => {
    const s = writesFor(db);
    const pending = pruningBefore(db);
    const before = pending !== null && pending > cutoff ? pending : cutoff;
    if (!s.anyBefore.get(before)) {
      if (pending !== null) s.clearPending.run();
      return false;
    }
    if (before !== pending) s.setPending.run(before);
    return true;
  }).immediate();
}

/** Deletes at most PRUNE_SLICE_ROWS expired requests; true while more remain. Clears the mark once none do. */
export function pruneStep(db: Db): boolean {
  return db.transaction(() => {
    const s = writesFor(db);
    const before = pruningBefore(db);
    if (before === null) return false;
    if (s.deleteSlice.run(before, PRUNE_SLICE_ROWS).changes < PRUNE_SLICE_ROWS) {
      s.clearPending.run();
      return false;
    }
    return true;
  }).immediate();
}

const running = new WeakMap<Db, Promise<void>>();

/**
 * Deletes marked requests in steps that yield to queued calls (#552), then reclaims pages. One run per connection.
 * Stops when none remain or the connection closes; the mark persists.
 */
export function requestPrune(db: Db): Promise<void> {
  let run = running.get(db);
  if (run) return run;
  run = (async () => {
    try {
      do await setImmediate();
      while (db.open && pruneStep(db));
    } catch (error) {
      console.error('[activity] prune step failed; the next prune retries:', error);
    } finally {
      // Released before the vacuum, so a mark set from here on starts a new run.
      running.delete(db);
    }
    if (db.open) await requestVacuum(db);
  })();
  running.set(db, run);
  return run;
}
