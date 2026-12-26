import { addCounts, addEvent, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import type { ActivityBucket, ActivityCounts, ActivityDayTotal, ActivityEvent } from '@shared/types';
import type { Db } from './activityDb';

/** Legacy keys omit the client segment when no client was recorded. */
type Dimensions = Pick<ActivityDayTotal, 'provider' | 'authIndex' | 'model' | 'client' | 'source' | 'effectiveModel' | 'reasoningEffort'>;
const effortKey = (t: Dimensions): string => t.effectiveModel || t.reasoningEffort ? `|metadata:${JSON.stringify([t.effectiveModel ?? null, t.reasoningEffort ?? null])}` : '';
export const totalKey = (t: Dimensions & { day: string }) =>
  `${t.day}|${t.provider}|${t.authIndex ?? ''}|${t.model}${t.client == null ? '' : `|${t.client}`}${t.source === 'client-log' ? '|client-log' : ''}${effortKey(t)}`;

/** Missing start identifies a legacy daily baseline, never an hourly row. */
export type ActivityTotal = ActivityDayTotal & { start?: number };

export function storedTotalKey(t: Dimensions & { day: string; start?: number }): string {
  return t.start === undefined ? totalKey(t) : JSON.stringify([t.start, t.provider, t.authIndex, t.model, t.client, t.source ?? 'proxy']) + effortKey(t);
}

export function addToTotals(totals: Map<string, ActivityTotal>, e: ActivityEvent): ActivityTotal {
  const base = { day: localDay(Date.parse(e.at)), start: localHourStart(Date.parse(e.at)), provider: e.provider,
    authIndex: e.authIndex, model: e.model, client: e.client ?? null, source: e.source ?? 'proxy',
    ...(e.effectiveModel ? { effectiveModel: e.effectiveModel } : {}), ...(e.reasoningEffort ? { reasoningEffort: e.reasoningEffort } : {}) };
  const key = storedTotalKey(base);
  const row = totals.get(key) ?? { ...base, ...emptyCounts() };
  addEvent(row, e);
  totals.set(key, row);
  return row;
}

export function normalizeTotal(t: ActivityTotal): ActivityTotal {
  return { ...emptyCounts(), ...t, client: t.client ?? null, source: t.source ?? 'proxy' };
}

export interface TotalRow { key: string; total: ActivityTotal }
const parseRows = (rows: unknown[]): TotalRow[] =>
  (rows as { key: string; total: string }[]).map((r) => ({ key: r.key, total: normalizeTotal(JSON.parse(r.total) as ActivityTotal) }));

export function readTotalRows(db: Db, day?: string): TotalRow[] {
  return parseRows(db.prepare(`SELECT key, total FROM activity_totals${day === undefined ? "" : " WHERE json_extract(total, '$.day') = ?"}`).all(...(day === undefined ? [] : [day])));
}

export function readTotalRowsByKey(db: Db, keys: readonly string[]): TotalRow[] {
  return parseRows(db.prepare('SELECT key, total FROM activity_totals WHERE key IN (SELECT value FROM json_each(?))').all(JSON.stringify(keys)));
}

/** `keyed` when every row is stored under its own total's key; a legacy row may not be. */
export function mergeTotals(rows: readonly TotalRow[]): { totals: Map<string, ActivityTotal>; keyed: boolean } {
  const totals = new Map<string, ActivityTotal>();
  let keyed = true;
  for (const { key: stored, total } of rows) {
    const key = storedTotalKey(total);
    if (key !== stored) keyed = false;
    const previous = totals.get(key);
    if (previous) {
      addCounts(previous, total);
      // A shared proxy can replace the entire contribution of a local transcript.
      if (previous.requests <= 0) totals.delete(key);
    } else totals.set(key, total);
  }
  return { totals, keyed };
}

export const readTotals = (db: Db): Map<string, ActivityTotal> => mergeTotals(readTotalRows(db)).totals;

const countFields = Object.keys(emptyCounts()) as (keyof ActivityCounts)[];

/** Daily consumers sum disjoint legacy baselines and newly recorded hours. */
export function dailyTotals(totals: Iterable<ActivityTotal>): ActivityDayTotal[] {
  const days = new Map<string, ActivityDayTotal>();
  for (const t of totals) {
    const key = totalKey(t);
    const row = days.get(key);
    if (row) {
      addCounts(row, t);
      continue;
    }
    // Keep the first contribution and fill only the counters absent from legacy totals.
    const { start: _, ...day } = t;
    for (const field of countFields) day[field] ??= 0;
    days.set(key, day);
  }
  return [...days.values()];
}

export function toBucket({ day, start, ...t }: ActivityTotal): ActivityBucket {
  const [y, m, d] = day.split('-').map(Number);
  return { ...t, start: start ?? new Date(y!, m! - 1, d!).getTime(), wholeDay: start === undefined };
}
