import { addCounts, emptyCounts } from '@shared/activityCounts';
import { inScope, type ActivityScope } from '@shared/activityScope';
import type { ActivityDayTotal } from '@shared/types';
import { summarize, type Summary } from './activityStats';
import { dayLabel } from './format';
import { dateTimeFormat, formatDate } from '@shared/timeFormat';

/** Daily totals roll up into weeks, months or years; keys sort newest first as strings. */
export const TOTALS_PERIODS = [
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'year', label: 'Year' },
] as const;
export type TotalsPeriod = (typeof TOTALS_PERIODS)[number]['value'];

const DAYS_PER_WEEK = 7;
/** Weeks start on Monday (ISO 8601). */
const MONDAY = 1;

const pad = (n: number) => String(n).padStart(2, '0');
const localDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!);
};

/** The bucket a local YYYY-MM-DD day falls in: its week's Monday, YYYY-MM, or YYYY. */
export function periodKey(day: string, period: TotalsPeriod): string {
  if (period === 'day') return day;
  if (period === 'month') return day.slice(0, 7);
  if (period === 'year') return day.slice(0, 4);
  const date = parseDay(day);
  date.setDate(date.getDate() - ((date.getDay() - MONDAY + DAYS_PER_WEEK) % DAYS_PER_WEEK));
  return localDay(date);
}

/** "Sat, Oct 25", "Week of Oct 20", "October 2026", "2026". */
export function periodLabel(key: string, period: TotalsPeriod): string {
  if (period === 'year') return key;
  if (period === 'month') return formatDate(dateTimeFormat({ month: 'long', year: 'numeric' }), parseDay(`${key}-01`));
  if (period === 'week') return `Week of ${formatDate(dateTimeFormat({ month: 'short', day: 'numeric' }), parseDay(key))}`;
  return dayLabel(key);
}

/** Sums rows of one account and model; totals are also kept per client, which this view doesn't split by. */
function byAccountModel(rows: ActivityDayTotal[]) {
  const merged = new Map<string, ActivityDayTotal>();
  for (const r of rows) {
    const key = JSON.stringify([r.provider, r.authIndex, r.model, r.effectiveModel, r.reasoningEffort]);
    const row = merged.get(key) ?? { ...r, ...emptyCounts(), client: null };
    addCounts(row, r);
    merged.set(key, row);
  }
  return [...merged.values()].sort((x, y) => y.requests - x.requests).map((row) => ({ ...row, summary: summarize([row]) }));
}

interface PeriodTotal {
  key: string;
  signature: string;
  total: Summary;
  rows: ReturnType<typeof byAccountModel>;
}

/** Keep unchanged periods mounted across IPC snapshots. Include every scoped input field so corrections also invalidate a period. */
export function periodTotals(totals: ActivityDayTotal[], scope: ActivityScope, period: TotalsPeriod, previous: PeriodTotal[] = []): PeriodTotal[] {
  const groups = new Map<string, ActivityDayTotal[]>();
  for (const t of totals) {
    if (!inScope(scope, t)) continue;
    const key = periodKey(t.day, period);
    const rows = groups.get(key);
    if (rows) rows.push(t);
    else groups.set(key, [t]);
  }
  const prior = new Map(previous.map((group) => [group.key, group]));
  return [...groups].sort(([a], [b]) => b.localeCompare(a)).map(([key, rows]) => {
    const signature = JSON.stringify(rows);
    const old = prior.get(key);
    if (old?.signature === signature) return old;
    return { key, signature, total: summarize(rows), rows: byAccountModel(rows) };
  });
}
