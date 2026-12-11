import { describe, expect, it } from 'vitest';
import { MIN_PROJECTION_MS, isSubscriptionLogin, monthToDateByAuth, planValueReport, type PlanAccountInput } from './planValue';
import type { QuotaWindowSummary } from './quotaValue';

const juneStart = new Date(2026, 5, 1).getTime();
const julyStart = new Date(2026, 6, 1).getTime();
const projectionStart = juneStart + MIN_PROJECTION_MS;
const projectionScale = (julyStart - juneStart) / MIN_PROJECTION_MS;

const account = (id: string, options: Partial<PlanAccountInput> = {}): PlanAccountInput => ({
  id, authIndex: `auth-${id}`, provider: 'claude', label: id,
  plan: { tier: 'default_claude_max_5x', label: 'Max 5x', multiplier: 5 },
  ...options,
});

describe('isSubscriptionLogin', () => {
  const quotaWindow = {
    key: 'weekly', label: 'Weekly', usedPercent: null, resetsAt: null,
    status: null, durationMs: null, scoped: false, resetCadence: null,
  };
  const plan = account('max').plan;
  it.each([
    ['Vertex service account', { provider: 'vertex', plan: null, windows: [] }, false],
    ['Antigravity login before its first quota lookup', { provider: 'antigravity', plan: null, windows: [] }, true],
    ['unlisted provider login with a quota window', { provider: 'kimi', plan: null, windows: [quotaWindow] }, true],
    ['unlisted provider login with a plan', { provider: 'kimi', plan, windows: [] }, true],
    ['API key with a plan and quota window', { apiKey: { masked: '***', success: 0, failed: 0 }, provider: 'claude', plan, windows: [quotaWindow] }, false],
  ])('classifies %s', (_label, credential, expected) => {
    expect(isSubscriptionLogin(credential)).toBe(expected);
  });
});

function summary(
  credential: PlanAccountInput, bucket: QuotaWindowSummary['bucket'], usdPerFull: number, scoped = false,
): QuotaWindowSummary {
  return {
    credentialId: credential.id, authIndex: credential.authIndex, provider: credential.provider,
    planLabel: credential.plan?.label ?? null, windowKey: `${bucket}${scoped ? '-scoped' : ''}`, bucket, scoped,
    estimate: {
      usdPerFull, medianUsdPerFull: usdPerFull, iqr: [usdPerFull, usdPerFull], intervals: 1,
      observedPercent: 100, observedUsd: usdPerFull, unmatchedIntervals: 0,
    },
  };
}

describe('planValueReport', () => {
  it('values one account from its unscoped windows and projects after a full day', () => {
    const max = account('max');
    const fiveHour = summary(max, 'fiveHour', 14);
    const weekly = summary(max, 'weekly', 70);
    const daily = [
      { day: '2026-05-31', authIndex: max.authIndex, costUsd: 100 },
      { day: '2026-06-01', authIndex: max.authIndex, costUsd: 4 },
      { day: '2026-06-01', authIndex: max.authIndex, costUsd: 6 },
      { day: '2026-06-01', authIndex: null, costUsd: 100 },
      { day: '2026-06-03', authIndex: max.authIndex, costUsd: 100 },
    ];
    const report = (now: number) => planValueReport({
      accounts: [max], summaries: [summary(max, 'fiveHour', 100, true), fiveHour, summary(max, 'fiveHour', 200), weekly],
      spendByAuth: monthToDateByAuth(daily, now), overrides: {}, now,
    });

    const early = report(projectionStart - 1);
    expect(early.month).toEqual({ from: juneStart, to: julyStart });
    expect(early.groups[0]!.rows[0]).toEqual({
      credentialId: max.id, authIndex: max.authIndex, provider: 'claude', label: 'max', planLabel: 'Max 5x',
      fiveHour: fiveHour.estimate, weekly: weekly.estimate, sessionsPerWeek: 5,
      monthlyCapacityUsd: 70 * 30 / 7, price: { usdPerMonth: 100, source: 'bundled' }, valueMultiple: 3,
      monthToDateUsd: 10, projectedMonthUsd: null, projectedShare: null,
    });

    const projected = report(projectionStart).groups[0]!.rows[0]!;
    expect(projected.projectedMonthUsd).toBeCloseTo(10 * projectionScale);
    expect(projected.projectedShare).toBeCloseTo(10 * projectionScale / 300);
  });

  it('withholds session and projection ratios when a priced account lacks quota estimates', () => {
    const measured = account('measured');
    const unmeasured = account('unmeasured');
    const report = planValueReport({
      accounts: [measured, unmeasured],
      summaries: [summary(measured, 'fiveHour', 14), summary(measured, 'weekly', 70)],
      spendByAuth: new Map([[measured.authIndex, 10], [unmeasured.authIndex, 20]]),
      overrides: {}, now: projectionStart,
    });

    const expected = {
      fiveHourUsd: 14, weeklyUsd: 70, monthlyCapacityUsd: 300, priceUsd: 200,
      projectedMonthUsd: 30 * projectionScale,
      sessionsPerWeek: null, valueMultiple: 3, valued: 1, projectedShare: null,
    };
    expect(report.groups[0]!.total).toMatchObject(expected);
    expect(report.total).toMatchObject(expected);
  });

  it('shows a scoped weekly estimate without deriving monthly capacity', () => {
    const ag = account('ag', { provider: 'antigravity', plan: null });
    const weekly = { ...summary(ag, 'weekly', 70, true), windowKey: 'ag_summary:3p-weekly' };
    const report = planValueReport({
      accounts: [ag], summaries: [weekly], spendByAuth: new Map(), overrides: {}, now: projectionStart,
    });

    const row = report.groups[0]!.rows[0]!;
    expect(row.weekly).toEqual(weekly.estimate);
    expect(row.monthlyCapacityUsd).toBeNull();
  });

  it('values the accounts with monthly capacity in a partially measured group', () => {
    const measured = account('measured');
    const scoped = account('scoped');
    const report = planValueReport({
      accounts: [measured, scoped], summaries: [summary(measured, 'weekly', 70), summary(scoped, 'weekly', 70, true)],
      spendByAuth: new Map(), overrides: {}, now: projectionStart,
    });
    expect(report.groups[0]!.total).toMatchObject({ valueMultiple: 3, valued: 1, accounts: 2 });
  });

  it('counts the price and spend of a paid account with routing disabled', () => {
    const disabled = { ...account('disabled'), disabled: true };
    const report = planValueReport({
      accounts: [disabled], summaries: [], spendByAuth: new Map([[disabled.authIndex, 12]]),
      overrides: {}, now: projectionStart,
    });

    expect(report.total).toMatchObject({ accounts: 1, priceUsd: 100, monthToDateUsd: 12 });
  });

  it('includes the price and spend of a subscription with no plan or quota estimates', () => {
    const ag = account('ag', { provider: 'antigravity', plan: null });
    const report = planValueReport({
      accounts: [ag], summaries: [], spendByAuth: new Map([[ag.authIndex, 12]]),
      overrides: { [ag.id]: 19.99 }, now: projectionStart,
    });

    expect(report.groups).toMatchObject([{
      rows: [{ credentialId: ag.id, price: { usdPerMonth: 19.99, source: 'override' }, monthToDateUsd: 12 }],
      total: { accounts: 1, priceUsd: 19.99, monthToDateUsd: 12 },
    }]);
  });

  it('sums known values across groups with incomplete observations', () => {
    const a = account('a');
    const b = account('b');
    const planOnly = account('plan-only');
    const unknown = account('unknown', { provider: 'codex', plan: null });
    const report = planValueReport({
      accounts: [unknown, planOnly, a, b],
      summaries: [summary(a, 'fiveHour', 10), summary(a, 'weekly', 70), summary(b, 'fiveHour', 70),
        summary(b, 'weekly', 140), summary(unknown, 'weekly', 70, true)],
      spendByAuth: new Map([[a.authIndex, 10], [b.authIndex, 20], [planOnly.authIndex, 30], [unknown.authIndex, 5]]),
      overrides: { [a.id]: 50, [b.id]: 0 }, now: projectionStart,
    });

    expect(report.groups.map(({ provider, planLabel }) => [provider, planLabel])).toEqual([
      ['claude', 'Max 5x'], ['codex', null],
    ]);
    const claude = report.groups[0]!;
    expect(claude.rows.map((row) => row.credentialId)).toEqual([b.id, a.id, planOnly.id]);
    expect(claude.rows[0]!.valueMultiple).toBeNull();
    expect(claude.total).toEqual({
      accounts: 3, fiveHourUsd: 80, weeklyUsd: 210, sessionsPerWeek: null, monthlyCapacityUsd: 900,
      priceUsd: 150, valueMultiple: 6, valued: 1, monthToDateUsd: 60, projectedMonthUsd: 60 * projectionScale,
      projectedShare: null, unpriced: 0,
    });
    expect(report.total).toEqual({
      accounts: 4, fiveHourUsd: 80, weeklyUsd: 280, sessionsPerWeek: null, monthlyCapacityUsd: 900,
      priceUsd: 150, valueMultiple: 6, valued: 1, monthToDateUsd: 65, projectedMonthUsd: 65 * projectionScale,
      projectedShare: null, unpriced: 1,
    });
  });
});
