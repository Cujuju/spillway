import { describe, expect, it } from 'vitest';
import type { Credential } from '@shared/types';
import { readTray } from '@shared/trayValues';
import { rollPastResets } from '@shared/usageWindows';
import { poolSummary, poolWindowKey, project } from './forecast';
import { poolShares, type AccountShare } from './poolCapacity';
import { H, STEP, FIVE_H, WEEK, NOW, MAX_5X, PRO, iso, win, account, weekly, run, at } from './forecast.fixture';

describe('poolWindowKey', () => {
  it('picks the longest account-wide window', () => {
    expect(poolWindowKey([weekly('a', 10, H)])).toBe('seven_day');
  });
  it('prefers account-wide over a scoped window of the same length', () => {
    const c = account('a', [win('seven_day_fable', 5, H, WEEK, { scoped: true }), win('seven_day', 5, H, WEEK)]);
    expect(poolWindowKey([c])).toBe('seven_day');
  });
});

describe('poolSummary', () => {
  it('is the percent of the pool left, over enabled accounts', () => {
    const creds = [weekly('a', 40, H), weekly('b', 10, H), weekly('c', 0, H, { disabled: true })];
    expect(poolSummary(creds, 'seven_day', poolShares([], creds, 'seven_day', []))).toEqual({ remaining: 75, accounts: 2 });
  });
  it('counts a Max 5x account five times a Pro one', () => {
    const creds = [weekly('max', 0, H, { plan: MAX_5X }), weekly('pro', 0, H, { plan: PRO })];
    // 5-hour windows at 10% used: (5 x 90 + 1 x 90) / 6.
    expect(poolSummary(creds, 'five_hour', poolShares([], creds, 'five_hour', [])).remaining).toBeCloseTo(90);
    creds[1]!.windows[0]!.usedPercent = 100;
    expect(poolSummary(creds, 'five_hour', poolShares([], creds, 'five_hour', [])).remaining).toBeCloseTo(75);
  });
  it('is what a pool tray icon shows, weighted by plan', () => {
    const creds = [weekly('max', 0, H, { plan: MAX_5X }), weekly('pro', 0, H, { plan: PRO })];
    creds[1]!.windows[0]!.usedPercent = 100;
    const remaining = (cs: Credential[], key: string) => poolSummary(cs, key, poolShares([], cs, key, [])).remaining;
    const spec = { provider: 'claude', windowKey: 'five_hour', scope: 'pool' as const };
    const snapshot = { fetchedAt: '', strategy: 'soonest-reset', credentials: creds };
    // Plain average would read 55% used; by plan it is 100 - 75.
    expect(readTray(spec, snapshot, remaining).usedPercent).toBeCloseTo(25);
  });
  it.each([
    ['claude', 'five_hour', 'seven_day'],
    ['codex', 'primary', 'secondary'],
  ])('counts complementary exhausted windows as zero usable session quota for %s', (provider, session, week) => {
    const creds = [
      account('max', [win(session, 100, H, FIVE_H), win(week, 50, WEEK, WEEK)], { provider, plan: MAX_5X }),
      account('pro', [win(session, 0, null, FIVE_H), win(week, 100, 2 * H, WEEK)], { provider, plan: PRO }),
    ];
    const remaining = (cs: Credential[], key: string) => poolSummary(cs, key, poolShares([], cs, key, [])).remaining;
    expect(poolSummary(creds, session, poolShares([], creds, session, []))).toEqual({ remaining: 0, accounts: 2 });
    expect(readTray({ provider, windowKey: session, scope: 'pool' }, { fetchedAt: '', strategy: '', credentials: creds }, remaining).usedPercent).toBe(100);
    expect(remaining(creds, week)).toBeCloseTo(50 * 5 / 6);
    expect(creds[1]!.windows[0]!.usedPercent).toBe(0);
  });
  it('keeps blocked accounts in the plan-weighted denominator until their weekly reset', () => {
    const creds = [
      account('max', [win('five_hour', 0, null, FIVE_H), win('seven_day', 100, H, WEEK)], { plan: MAX_5X }),
      account('pro', [win('five_hour', 0, null, FIVE_H), win('seven_day', 0, WEEK, WEEK)], { plan: PRO }),
    ];
    expect(poolSummary(creds, 'five_hour', poolShares([], creds, 'five_hour', [])).remaining).toBeCloseTo(100 / 6);
    const rolled = rollPastResets({ fetchedAt: '', strategy: '', credentials: creds }, NOW + H).credentials;
    expect(poolSummary(rolled, 'five_hour', poolShares([], rolled, 'five_hour', [])).remaining).toBeCloseTo(100);
  });
  it('does not block the session for scoped or unknown weekly usage', () => {
    const creds = [account('a', [
      win('five_hour', 20, H, FIVE_H), win('seven_day', null, WEEK, WEEK),
      win('seven_day_fable', 100, WEEK, WEEK, { scoped: true, status: 'rejected' }),
    ])];
    expect(poolSummary(creds, 'five_hour', poolShares([], creds, 'five_hour', [])).remaining).toBe(80);
  });
});

describe('project: routing', () => {
  it('soonest-reset drains the account whose weekly window resets first, even on the 5-hour view', () => {
    const early = account('early', [win('five_hour', 0, 4 * H, FIVE_H), win('seven_day', 0, 24 * H, WEEK)]);
    const late = account('late', [win('five_hour', 0, H, FIVE_H), win('seven_day', 0, 96 * H, WEEK)]);
    const p = run([late, early], 'five_hour', 10, 'soonest-reset');
    // All drain goes to "early": 2.5% of the pool (5% of its window) a step until its 4h reset.
    expect(p.points[4]!.remaining).toBeCloseTo(90);
    expect(p.nextReset).toEqual({ at: NOW + 4 * H, restores: 40 });
  });
  it('reports the reset at its own time, not the step after it', () => {
    const p = run([weekly('soon', 50, 2 * H + 7 * 60_000), weekly('late', 0, 100 * H)], 'seven_day', 0, 'soonest-reset');
    expect(p.nextReset).toEqual({ at: NOW + 2 * H + 7 * 60_000, restores: 25 });
  });
  it('every strategy uses the highest priority tier first', () => {
    const accounts = [weekly('a', 0, 2 * H), weekly('b', 0, 50 * H, { priority: 1 })];
    // "a" resets first but sits in the lower tier, so it stays unused.
    expect(run(accounts, 'seven_day', 5, 'soonest-reset').nextReset).toBeNull();
    expect(run(accounts, 'seven_day', 5, 'round-robin').nextReset).toBeNull();
  });
  it('fill-first drains the first account by ID in the top tier', () => {
    const p = run([weekly('b', 0, 50 * H), weekly('a', 0, 2 * H)], 'seven_day', 20, 'fill-first');
    // "a" takes every step before its 2h reset: 8 steps of 10% of its window.
    expect(p.nextReset).toEqual({ at: NOW + 2 * H, restores: 40 });
  });
  it('round-robin splits drain evenly and passes a full account\'s share on', () => {
    const p = run([weekly('a', 95, null), weekly('b', 0, null), weekly('c', 0, null)], 'seven_day', 8, 'round-robin');
    // "a" fills after 5% of its window; b and c take the rest, so the pool still drops 8 in an hour.
    expect(p.points[4]!.remaining).toBeCloseTo(205 / 3 - 8);
  });
  it('round-robin sends equal use to each plan, so a Pro window fills five times faster than Max 5x', () => {
    const creds = [
      account('max', [win('five_hour', 0, 50 * H, FIVE_H)], { plan: MAX_5X }),
      account('pro', [win('five_hour', 0, 2 * H, FIVE_H)], { plan: PRO }),
    ];
    // 1.5% of the pool a step, half each: Pro's half is 4.5% of its window (6 x 0.75).
    expect(run(creds, 'five_hour', 6, 'round-robin').nextReset).toEqual({ at: NOW + 2 * H, restores: (8 * 4.5) / 6 });
  });
  it('weighted round robin splits by weight and skips weight 0; plain round robin ignores weights', () => {
    const accounts = [weekly('a', 0, 2 * H, { weight: 3 }), weekly('b', 0, 100 * H), weekly('c', 0, H, { weight: 0 })];
    // 1.5% of the pool a step: "a" gets 3/4 for the 8 steps before its 2h reset.
    expect(run(accounts, 'seven_day', 6, 'weighted-round-robin').nextReset?.restores).toBeCloseTo(8 * 1.125);
    // Even thirds; "c" resets first, after 4 steps.
    expect(run(accounts, 'seven_day', 6, 'round-robin').nextReset?.restores).toBeCloseTo(2);
  });
  it('the preferred account takes drain ahead of the strategy', () => {
    expect(run([weekly('a', 0, 2 * H), weekly('b', 0, 50 * H, { preferred: true })], 'seven_day', 5, 'soonest-reset').nextReset).toBeNull();
  });
  it('a benched account takes no drain until its cooldown ends', () => {
    const accounts = [weekly('a', 0, 2 * H, { cooldownUntil: iso(NOW + 3 * H) }), weekly('b', 0, 50 * H)];
    expect(run(accounts, 'seven_day', 5, 'soonest-reset').nextReset).toBeNull();
  });
});

describe('project: coupled windows', () => {
  const half = (cost: Record<string, number>): AccountShare => ({ share: 0.5, cost });
  it('a full 5-hour window stops an account taking weekly drain', () => {
    const capped = account('capped', [win('five_hour', 95, 4 * H, FIVE_H), win('seven_day', 0, 2 * H, WEEK)]);
    const spare = account('spare', [win('five_hour', 0, null, FIVE_H), win('seven_day', 0, 96 * H, WEEK)]);
    // 1% of the pool is 2% of an account's week and 10% of its session window.
    const shares = new Map([['capped', half({ seven_day: 2, five_hour: 10 })], ['spare', half({ seven_day: 2, five_hour: 10 })]]);
    const p = project([capped, spare], 'seven_day', 2, NOW, 24, 'soonest-reset', shares);
    // "capped" has room for one 0.5% step (5% of its session window).
    expect(p.nextReset).toEqual({ at: NOW + 2 * H, restores: 0.5 });
    expect(at(p, NOW + H)).toBeCloseTo(98);
  });
  it('a full weekly window stops an account taking 5-hour drain', () => {
    const capped = account('capped', [win('five_hour', 0, null, FIVE_H), win('seven_day', 99, 96 * H, WEEK)]);
    const spare = account('spare', [win('five_hour', 0, null, FIVE_H), win('seven_day', 0, 120 * H, WEEK)]);
    const shares = new Map([['capped', half({ five_hour: 2, seven_day: 0.4 })], ['spare', half({ five_hour: 2, seven_day: 0.4 })]]);
    const p = project([capped, spare], 'five_hour', 10, NOW, 24, 'soonest-reset', shares);
    // The capped account's session reset restores nothing while its week remains exhausted.
    expect(at(p, NOW + FIVE_H)).toBeCloseTo(2.5);
    expect(p.nextReset).toEqual({ at: NOW + FIVE_H + STEP, restores: 50 });
  });
  it('an exhausted window blocks routing without a measured ratio', () => {
    const capped = account('capped', [win('five_hour', 100, 4 * H, FIVE_H), win('seven_day', 0, 2 * H, WEEK)]);
    const p = run([capped], 'seven_day', 4, 'soonest-reset');
    expect(p.accounts.get('capped')?.endsAtPercent).toBe(0);
    expect(p.stuck).toEqual({ at: NOW, until: NOW + 4 * H, blockers: [{ credentialId: 'capped', windowKey: 'five_hour', until: NOW + 4 * H }] });
  });
  it.each([100, null])('a rejected weekly window blocks with usage %s and no measured ratio', (used) => {
    const creds = [account('a', [win('five_hour', 0, H, FIVE_H), win('seven_day', used, 2 * H, WEEK, { status: 'rejected' })])];
    const p = run(creds, 'five_hour', 0, 'soonest-reset');
    expect(at(p, NOW)).toBe(0);
    expect(at(p, NOW + H)).toBe(0);
    expect(at(p, NOW + 2 * H)).toBe(100);
    expect(p.nextReset).toEqual({ at: NOW + 2 * H, restores: 100 });
    expect(p.stuck).toEqual({ at: NOW, until: NOW + 2 * H, blockers: [{ credentialId: 'a', windowKey: 'seven_day', until: NOW + 2 * H }] });
  });
  it('keeps an empty weekly window blocked when its reset is unknown', () => {
    const creds = [account('a', [win('five_hour', 0, H, FIVE_H), win('seven_day', 100, null, WEEK)])];
    const p = run(creds, 'five_hour', 4, 'soonest-reset');
    expect(new Set(p.points.map((x) => x.remaining))).toEqual(new Set([0]));
    expect(p.nextReset).toBeNull();
    expect(p.stuck?.until).toBeNull();
  });
});
