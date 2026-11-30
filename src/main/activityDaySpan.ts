import type { DaySpan } from '@shared/activityCompare';

const DAY_MS = 24 * 60 * 60 * 1000;

export const localMidnight = (day: string) => { const [y, m, d] = day.split('-').map(Number); return new Date(y!, m! - 1, d!).getTime(); };
/** Local calendar days from `from` through `to`, both included; rounding absorbs DST's 23- and 25-hour days. */
const daysThrough = (from: string, to: string) => Math.round((localMidnight(to) - localMidnight(from)) / DAY_MS) + 1;

export function daySpan(from: string, to: string): DaySpan {
  return { from, to, days: daysThrough(from, to) };
}

export function clipDaySpan(from: string | null, range: DaySpan): DaySpan | null {
  if (from === null || from > range.to) return null;
  const start = from > range.from ? from : range.from;
  return daySpan(start, range.to);
}
