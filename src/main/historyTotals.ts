import { addCounts, addEvent, emptyCounts, localDay } from '@shared/activityCounts';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';
import { addToTotals, normalizeTotal, storedTotalKey, type ActivityTotal } from './activityTotals';

export type Account = (origin: string, provider: string, auth: string | null) => string | null;
export const countKeys = Object.keys(emptyCounts()) as (keyof ActivityCounts)[];
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface Interval {
  from: number;
  to: number;
  raw: ActivityTotal;
  local: boolean;
  all: ActivityCounts;
  unique: ActivityCounts;
}
const dimensions = (origin: string, t: ActivityEvent | ActivityTotal) =>
  JSON.stringify([origin, t.provider, t.authIndex, t.model, t.client, t.source ?? 'proxy', t.effectiveModel, t.reasoningEffort]);

/** Match in the originating machine's clock and account namespace before folding equivalent accounts. */
export function historyTotals(db: Db, local: string, account: Account) {
  const totals = new Map<string, ActivityTotal>();
  const windows = new Map<string, Interval[]>();
  const hasTotal = db.prepare('SELECT 1 FROM main.activity_totals WHERE key=?');
  const rows = db.prepare("SELECT origin,ms,record FROM facts WHERE kind='total' ORDER BY ms");
  for (const { origin, ms, record } of rows.iterate() as Iterable<{ origin: string; ms: number; record: string }>) {
    const { key, total } = JSON.parse(record);
    if (typeof total?.day !== 'string' || !Number.isFinite(Date.parse(total.day)) || typeof total.provider !== 'string'
      || typeof total.model !== 'string' || !Number.isSafeInteger(total.requests) || total.requests < 0
      || (total.start !== undefined && !Number.isSafeInteger(total.start))) throw new Error('Invalid history total');
    const raw = normalizeTotal(total);
    const dimension = dimensions(origin, raw);
    const intervals = windows.get(dimension) ?? [];
    const from = raw.start ?? ms;
    intervals.push({ from, to: from + (raw.start === undefined ? DAY_MS : HOUR_MS), raw,
      local: origin === local && !!hasTotal.get(key), all: emptyCounts(), unique: emptyCounts() });
    windows.set(dimension, intervals);
    raw.authIndex = account(origin, raw.provider, raw.authIndex);
    if (raw.start !== undefined) raw.day = localDay(raw.start);
  }
  for (const intervals of windows.values()) intervals.sort((a, b) => a.from - b.from || Number(a.raw.start !== undefined) - Number(b.raw.start !== undefined));

  function contribution(origin: string, e: ActivityEvent) {
    const intervals = windows.get(dimensions(origin, e));
    if (!intervals) return;
    const time = Date.parse(e.at);
    let lo = 0, hi = intervals.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (intervals[mid]!.from <= time) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo - 1; i >= 0 && intervals[i]!.from > time - DAY_MS; i--) {
      const interval = intervals[i]!;
      if (interval.to > time) { addEvent(interval.all, e); return interval; }
    }
    return;
  }
  function include(interval: Interval | undefined, e: ActivityEvent) {
    if (interval) addEvent(interval.unique, e);
    else addToTotals(totals, e);
  }
  function add(t: ActivityTotal) {
    const key = storedTotalKey(t), prev = totals.get(key);
    if (prev) addCounts(prev, t);
    else totals.set(key, t);
  }
  function finish(adjustments: ActivityTotal[]) {
    for (const intervals of windows.values()) for (const { raw, local: held, all, unique } of intervals) {
      if (held) continue;
      // Retain aggregate-only usage. Remove just the part already counted on another machine.
      if (all.requests > raw.requests) Object.assign(raw, unique);
      else if (all.requests !== unique.requests) {
        for (const k of countKeys) raw[k] = Math.max(0, raw[k] - all[k] + unique[k]);
      }
      if (raw.requests > 0) add(raw);
    }
    for (const delta of adjustments) add(delta);
    const write = db.prepare('INSERT INTO extra_totals VALUES(?,?)');
    for (const [key, t] of totals) write.run(key, JSON.stringify(t));
    return [...totals.values()];
  }
  return { contribution, include, finish };
}
