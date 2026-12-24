import { RHYTHM_LOOKBACK_DAYS, type ActivityBucket, type ActivityBucketSnapshot, type ActivityDayTotal } from '@shared/types';
import type { Db } from './activityDb';
import { ChangeCursor } from './activityChanges';
import { dailyTotals, mergeTotals, readTotalRows, readTotalRowsByKey, toBucket, type ActivityTotal } from './activityTotals';
import { lastDays, oldestKeptDay } from './activityTransfer';
import { connectionStatements } from './connectionStatements';
import { oldestRetainedDay, pruningBefore } from './requestPrune';

const statementsFor = connectionStatements({
  readWatermark: "SELECT CAST(value AS INTEGER) AS v FROM meta WHERE key = 'bucket-watermark'",
  saveWatermark: "INSERT OR REPLACE INTO meta (key, value) VALUES ('bucket-watermark', ?)",
});

export class ActivityTotalsCache {
  private totalsVersion: number | undefined;
  /** Mirror of `activity_totals`; null until first read. */
  private totals: Map<string, ActivityTotal> | null = null;

  private readonly cursor = new ChangeCursor<string>('totals');
  /** A legacy row stored under another key can add to any total, so one changed key can't say which to read again. */
  private keyed = false;

  constructor(private readonly openDb: () => Db) {}
  private get db(): Db { return this.openDb(); }
  invalidate(): void { this.totals = null; }
  clear(): void { this.totals = new Map(); }

  totalsList(): ActivityDayTotal[] {
    return dailyTotals(this.load().values());
  }

  /** First local day held by each Activity store. */
  activityOlderBoundaries(retentionDays: number): { totals: string | null; requests: string } {
    let totals: string | null = null;
    for (const total of this.load().values()) {
      if (totals === null || total.day < totals) totals = total.day;
    }
    // A day past retention stays stored until the next prune, so the oldest stored day bounds remote reads too.
    const kept = oldestKeptDay(Date.now(), retentionDays);
    const stored = oldestRetainedDay(this.db);
    const local = stored !== null && stored < kept ? stored : kept;
    // A pending prune keeps its cutoff after retention rises; the days it still hides stay remote.
    const pending = pruningBefore(this.db);
    return { totals, requests: pending !== null && pending > local ? pending : local };
  }

  /** Totals for the latest `days` local days; null returns all. */
  buckets(days: number | null): ActivityBucket[] {
    const all = [...this.load().values()];
    if (days === null) return all.map(toBucket);
    const wanted = new Set(lastDays(Date.now(), days));
    return all.filter((t) => wanted.has(t.day)).map(toBucket);
  }

  /** Both ranges use one clock and share bucket objects from the same totals. */
  bucketSnapshot(days: number | null, includeHeld = true): ActivityBucketSnapshot {
    return this.db.transaction(() => {
      const watermark = this.bucketWatermark();
      const now = Date.now();
      const heldDays = !includeHeld || days === null ? null : new Set(lastDays(now, days));
      const forecastDays = new Set(lastDays(now, RHYTHM_LOOKBACK_DAYS));
      const held: ActivityBucket[] = [];
      const forecast: ActivityBucket[] = [];
      for (const total of this.load().values()) {
        const inHeld = includeHeld && (heldDays === null || heldDays.has(total.day));
        const inForecast = forecastDays.has(total.day);
        if (!inHeld && !inForecast) continue;
        const bucket = toBucket(total);
        if (inHeld) held.push(bucket);
        if (inForecast) forecast.push(bucket);
      }
      return { held, forecast, watermark };
    })();
  }

  private bucketWatermark(): number {
    return (statementsFor(this.db).readWatermark.get() as { v: number } | undefined)?.v ?? 0;
  }

  /** Monotonic totals mutation sequence; decoupled from `requests.id` so pruning never reuses watermarks. */
  bumpBucketWatermark(mutations = 1): number {
    const next = this.bucketWatermark() + mutations;
    statementsFor(this.db).saveWatermark.run(String(next));
    return next;
  }

  load(): Map<string, ActivityTotal> {
    if (this.totals && this.totalsVersion === this.dataVersion()) return this.totals;
    // One snapshot, so a commit between the reads can't mix old and new totals.
    try { return this.db.transaction(() => this.reload())(); }
    // The cursor may have passed changes that never reached the mirror.
    catch (error) { this.totals = null; throw error; }
  }

  private dataVersion(): number { return this.db.pragma('data_version', { simple: true }) as number; }

  private reload(): Map<string, ActivityTotal> {
    const version = this.dataVersion();
    if (this.totals && !this.refresh(this.totals)) this.totals = null;
    this.totalsVersion = version;
    if (this.totals) return this.totals;
    this.cursor.reset(this.db);
    ({ totals: this.totals, keyed: this.keyed } = mergeTotals(readTotalRows(this.db)));
    return this.totals;
  }

  /** Reads again only the totals another connection changed; false when only a full read will do. */
  private refresh(totals: Map<string, ActivityTotal>): boolean {
    const changed = this.keyed ? this.cursor.take(this.db) : null;
    if (!changed) return false;
    if (!changed.length) return true;
    const { totals: fresh, keyed } = mergeTotals(readTotalRowsByKey(this.db, changed));
    if (!keyed) return false;
    for (const key of changed) {
      const total = fresh.get(key);
      if (total) totals.set(key, total); else totals.delete(key);
    }
    return true;
  }
}
