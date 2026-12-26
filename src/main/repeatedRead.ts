import { isDeepStrictEqual } from 'node:util';
import { priceTableSnapshot } from '@shared/modelPrices';
import { appTimeZone } from '@shared/timeFormat';
import type { Db } from './activityDb';
import { IDLE_RELEASE_MS } from './retainedRequests';

/**
 * One answer per local WAL report. Worker messages copy inputs and outputs.
 * data_version observes other connections only, so exclude the writer and TEMP history.
 */
export function repeatedRead<A extends unknown[], R>(
  connection: () => Db, read: (...args: A) => R, eligible?: (...args: A) => boolean,
  same: (db: Db, previous: A, current: A) => boolean = (_, previous, current) => isDeepStrictEqual(previous, current),
): (...args: A) => R {
  let held: { db: Db; version: number; prices: string; zone: string; args: A; result: R } | undefined;
  let release: NodeJS.Timeout | undefined;
  return (...args) => {
    const db = connection();
    if (!db.readonly || db.inTransaction || (eligible && !eligible(...args))) return read(...args);
    // Sample before reading. A commit during the read will invalidate this answer on the next call.
    const version = db.pragma('data_version', { simple: true }) as number;
    const prices = priceTableSnapshot(), zone = appTimeZone();
    if (!held || db !== held.db || version !== held.version || prices !== held.prices || zone !== held.zone || !same(db, held.args, args)) {
      held = { db, version, prices, zone, args, result: read(...args) };
    }
    if (release) release.refresh();
    else release = setTimeout(() => { held = undefined; release = undefined; }, IDLE_RELEASE_MS).unref();
    return held.result;
  };
}
