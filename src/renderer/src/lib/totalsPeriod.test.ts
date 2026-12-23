import { describe, expect, it } from 'vitest';
import { emptyCounts } from '@shared/activityCounts';
import { EVERY_REQUEST } from '@shared/activityScope';
import { periodKey, periodLabel, periodTotals } from './totalsPeriod';

describe('periodKey', () => {
  it('keeps days and truncates months and years', () => {
    expect(periodKey('2026-11-06', 'day')).toBe('2026-11-06');
    expect(periodKey('2026-11-06', 'month')).toBe('2026-11');
    expect(periodKey('2026-11-06', 'year')).toBe('2026');
  });

  it('maps every day of a week to its Monday', () => {
    for (const day of ['2026-11-02', '2026-11-04', '2026-11-08']) expect(periodKey(day, 'week')).toBe('2026-11-02');
    expect(periodKey('2026-11-09', 'week')).toBe('2026-11-09');
  });

  it('crosses month and year boundaries for weeks', () => {
    expect(periodKey('2026-01-01', 'week')).toBe('2025-12-29');
    expect(periodKey('2026-03-01', 'week')).toBe('2026-02-23');
  });
});

describe('periodLabel', () => {
  it('names weeks by their Monday and years by number', () => {
    expect(periodLabel('2026-11-02', 'week')).toMatch(/^Week of /);
    expect(periodLabel('2026', 'year')).toBe('2026');
  });
});

describe('periodTotals', () => {
  const row = { ...emptyCounts(), day: '2026-11-04', provider: 'claude', authIndex: 'a', model: 'm', client: 'cli', requests: 1 };
  const next = { ...row, day: '2026-11-05', client: 'desktop', requests: 2 };

  it('retains unchanged periods across snapshots and replaces corrected counts even when request counts match', () => {
    const before = periodTotals([row, next], EVERY_REQUEST, 'day');
    const after = periodTotals([{ ...next, failed: 1 }, { ...row }], EVERY_REQUEST, 'day', before);
    expect(after[1]).toBe(before[1]);
    expect(after[0]).not.toBe(before[0]);
    expect(after[0]?.total.failed).toBe(1);
    expect(after[0]?.rows[0]?.summary.failed).toBe(1);
    expect(periodTotals([], EVERY_REQUEST, 'day', after)).toEqual([]);
  });

  it('merges clients within a week and updates the same Monday key on period and filter changes', () => {
    const monday = { ...row, day: '2026-11-02' };
    const daily = periodTotals([monday, next], EVERY_REQUEST, 'day');
    const weekly = periodTotals([monday, next], EVERY_REQUEST, 'week', daily);
    expect(weekly).toMatchObject([{ key: monday.day, total: { requests: 3 }, rows: [{ summary: { requests: 3 } }] }]);
    const filtered = periodTotals([monday, next], { ...EVERY_REQUEST, clients: ['cli'] }, 'week', weekly);
    expect(filtered[0]?.total.requests).toBe(1);
  });
});
