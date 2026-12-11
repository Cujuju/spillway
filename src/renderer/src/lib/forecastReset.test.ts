import { describe, expect, it } from 'vitest';
import type { LimitWindow } from '@shared/types';
import { project } from './forecast';
import { NO_SESSION_VALUES, poolShares } from './poolCapacity';
import { H, STEP, FIVE_H, WEEK, NOW, iso, win, account, weekly, run, at } from './forecast.fixture';

describe('project: reset cadence', () => {
  // "a" refills at 2h, then idles while higher-tier "b" takes the drain until it fills at 10h.
  const after = (cadence: LimitWindow['resetCadence']) => run([
    account('a', [win('seven_day', 50, 2 * H, WEEK, { resetCadence: cadence })]),
    account('b', [win('seven_day', 90, null, WEEK)], { priority: 1 }),
  ], 'seven_day', 0.5, 'soonest-reset', 8);
  const refilled = 0.5 * (100 - 0.25);
  it('a fixed-cadence window resets one period after its last reset, used or not', () => {
    expect(at(after('fixed'), NOW + 2 * H + WEEK)).toBe(50);
  });
  it('an on-use window starts its next period with its first use after the reset', () => {
    const p = after('on_use');
    expect(at(p, NOW + 2 * H + WEEK)).toBe(0);
    expect(at(p, NOW + 10 * H + WEEK)).toBe(50);
    expect(at(p, NOW + 10 * H + STEP + WEEK)).toBeCloseTo(refilled);
  });
  it('an unused window with no reset starts on its first use', () => {
    const p = run([account('a', [win('five_hour', 0, null, FIVE_H)])], 'five_hour', 10, 'soonest-reset');
    expect(p.nextReset?.at).toBe(NOW + FIVE_H);
  });
});

describe('project: edges', () => {
  it('drains to exactly zero', () => {
    const p = run([weekly('a', 90, null)], 'seven_day', 10, 'soonest-reset');
    expect(p.points.find((x) => x.remaining <= 0)?.t).toBe(NOW + H);
  });
  it('stays flat without drain', () => {
    const p = run([weekly('a', 30, null)], 'seven_day', 0, 'soonest-reset');
    expect(new Set(p.points.map((x) => x.remaining))).toEqual(new Set([70]));
  });
});

describe('project: account forecasts and stuck', () => {
  // With one account, ordered strategies share one pick path and rotating ones share the split path.
  const ONE_ACCOUNT_PATHS = ['fill-first', 'round-robin'];
  it.each(ONE_ACCOUNT_PATHS)('one account agrees with stuck under %s', (strategy) => {
    const p = run([account('a', [win('five_hour', 60, 4 * H, FIVE_H)])], 'five_hour', 40, strategy);
    expect(p.accounts.get('a')).toEqual({ runsOutAt: NOW + H, endsAtPercent: 100 });
    expect(p.stuck?.blockers[0]?.until).toBe(p.stuck?.until);
    expect(p.stuck).toEqual({ at: NOW + H, until: NOW + 4 * H, blockers: [{ credentialId: 'a', windowKey: 'five_hour', until: NOW + 4 * H }] });
  });
  it.each(ONE_ACCOUNT_PATHS)('keeps exhaustion before an intra-step reset under %s', (strategy) => {
    const p = run([account('a', [win('five_hour', 99, H / 6, FIVE_H)])], 'five_hour', 12, strategy);
    expect(p.accounts.get('a')).toEqual({ runsOutAt: NOW + H / 12, endsAtPercent: 100 });
    expect(p.stuck).toEqual({ at: NOW + H / 12, until: NOW + H / 6, blockers: [{ credentialId: 'a', windowKey: 'five_hour', until: NOW + H / 6 }] });
    expect(p.points[1]).toEqual({ t: NOW + STEP, remaining: 99 });
  });
  it.each(ONE_ACCOUNT_PATHS)('keeps forecast scope independent of chart hours under %s', (strategy) => {
    const creds = [account('a', [win('seven_day', 0, H, WEEK), win('five_hour', 0, null, FIVE_H, { resetCadence: 'on_use' })])];
    const shares = new Map([['a', { share: 1, cost: { seven_day: 1, five_hour: 1 } }]]);
    const short = project(creds, 'seven_day', 40, NOW, 1, strategy, shares);
    const long = project(creds, 'seven_day', 40, NOW, 168, strategy, shares);
    expect(short.accounts).toEqual(long.accounts);
    expect(short.stuck).toEqual(long.stuck);
    expect(short.accounts.get('a')).toEqual({ runsOutAt: null, endsAtPercent: 40 });
    expect(short.stuck).toBeNull();
    expect(short.points).toHaveLength(5);
    expect(long.points).toHaveLength(673);
  });
  it.each(['fill-first', 'soonest-reset', 'round-robin', 'weighted-round-robin'])('routes multiple accounts before an intra-step reset under %s', (strategy) => {
    const creds = [account('a', [win('five_hour', 99, H / 5, FIVE_H)]), account('b', [win('five_hour', 99, H / 3, FIVE_H)], { weight: 3 })];
    const p = run(creds, 'five_hour', 6, strategy);
    expect(Math.max(...[...p.accounts.values()].map((a) => a.runsOutAt!))).toBe(NOW + H / 6);
    expect([...p.accounts.values()].map((a) => a.endsAtPercent)).toEqual([100, 100]);
    expect(p.stuck).toEqual({ at: NOW + H / 6, until: NOW + H / 5, blockers: [
      { credentialId: 'a', windowKey: 'five_hour', until: NOW + H / 5 },
      { credentialId: 'b', windowKey: 'five_hour', until: NOW + H / 3 },
    ] });
  });
  // Equal default weights make weighted round-robin take the round-robin split.
  it.each(['fill-first', 'soonest-reset', 'round-robin'])('keeps multiple account scopes independent of chart hours under %s', (strategy) => {
    const creds = ['a', 'b'].map((id, i) => account(id, [win('seven_day', 0, (i + 1) * H, WEEK), win('five_hour', 0, null, FIVE_H, { resetCadence: 'on_use' })]));
    const shares = new Map(creds.map((c) => [c.id, { share: 0.5, cost: { seven_day: 2, five_hour: 2 } }]));
    const short = project(creds, 'seven_day', 40, NOW, 1, strategy, shares);
    const long = project(creds, 'seven_day', 40, NOW, 168, strategy, shares);
    expect(short.accounts).toEqual(long.accounts);
    expect(short.stuck).toEqual(long.stuck);
    expect(short.stuck).toBeNull();
  });
  it('only spends after an intra-step cooldown expires', () => {
    const p = run([account('a', [win('five_hour', 0, H, FIVE_H)], { cooldownUntil: iso(NOW + 7 * 60_000) })], 'five_hour', 60, 'fill-first');
    expect(p.accounts.get('a')).toEqual({ runsOutAt: null, endsAtPercent: 53 });
    expect(p.points[1]).toEqual({ t: NOW + STEP, remaining: 92 });
    expect(p.stuck).toEqual({ at: NOW, until: NOW + 7 * 60_000, blockers: [{ credentialId: 'a', windowKey: null, until: NOW + 7 * 60_000 }] });
  });
  it('does not report an empty pool as stuck', () => {
    expect(run([], 'five_hour', 0, 'fill-first').stuck).toBeNull();
  });
  it('reports an already exhausted pool without recent drain', () => {
    const p = run([account('a', [win('five_hour', 100, H, FIVE_H)])], 'five_hour', 0, 'fill-first');
    expect(p.accounts.get('a')?.runsOutAt).toBe(NOW);
    expect(p.stuck).toEqual({ at: NOW, until: NOW + H, blockers: [{ credentialId: 'a', windowKey: 'five_hour', until: NOW + H }] });
  });
  it.each([
    ['only a weekly window', [win('seven_day', 0, WEEK, WEEK)]],
    ['an API-key credential without limits', []],
    ['unknown window usage', [win('five_hour', null, H, FIVE_H)]],
  ] as const)('does not report stuck when an enabled credential has %s', (_label, windows) => {
    const p = run([account('a', [win('five_hour', 100, H, FIVE_H)]), account('b', [...windows])], 'five_hour', 0, 'fill-first');
    expect(p.accounts.has('b')).toBe(false);
    expect(p.accounts.get('a')?.runsOutAt).toBe(NOW);
    expect(p.stuck).toBeNull();
  });
  it('does not report stuck when an enabled credential has no share', () => {
    const creds = ['a', 'b'].map((id) => account(id, [win('five_hour', 100, H, FIVE_H)]));
    const p = project(creds, 'five_hour', 0, NOW, 24, 'fill-first', new Map([['a', { share: 1, cost: { five_hour: 1 } }]]));
    expect(p.accounts.has('b')).toBe(false);
    expect(p.stuck).toBeNull();
  });
  it('reports stuck despite an unprojected disabled credential', () => {
    const p = run([account('a', [win('five_hour', 100, H, FIVE_H)]), account('b', [], { disabled: true })], 'five_hour', 0, 'fill-first');
    expect(p.accounts.has('b')).toBe(false);
    expect(p.stuck).toEqual({ at: NOW, until: NOW + H, blockers: [{ credentialId: 'a', windowKey: 'five_hour', until: NOW + H }] });
  });
  it('fill-first fills one account before the pool becomes stuck', () => {
    const p = run([account('a', [win('five_hour', 80, 4 * H, FIVE_H)]), account('b', [win('five_hour', 0, 4 * H, FIVE_H)])], 'five_hour', 10, 'fill-first');
    expect(p.accounts.get('a')?.runsOutAt).toBe(NOW + H);
    expect(p.stuck).toBeNull();
  });
  it('covers account resets beyond the chart, freezing forecasts at the first reset', () => {
    const creds = [account('a', [win('five_hour', 10, 4 * H, FIVE_H)])];
    const p = project(creds, 'five_hour', 10, NOW, 1, 'fill-first', poolShares([], creds, 'five_hour', NO_SESSION_VALUES));
    expect(p.points).toHaveLength(5);
    expect(p.accounts.get('a')).toEqual({ runsOutAt: null, endsAtPercent: 50 });
    expect(p.nextReset).toBeNull();
  });
  it('finds recovery at the weekly reset across a 5-hour model, outside the chart', () => {
    const creds = [account('a', [win('five_hour', 0, 4 * H, FIVE_H), win('seven_day', 99, 96 * H + 7 * 60_000, WEEK)])];
    const shares = new Map([['a', { share: 1, cost: { five_hour: 1, seven_day: 1 } }]]);
    const p = project(creds, 'five_hour', 4, NOW, 1, 'fill-first', shares);
    expect(p.stuck).toEqual({ at: NOW + STEP, until: NOW + 96 * H + 7 * 60_000, blockers: [{ credentialId: 'a', windowKey: 'seven_day', until: NOW + 96 * H + 7 * 60_000 }] });
    expect(p.accounts.get('a')).toEqual({ runsOutAt: null, endsAtPercent: 1 });
    expect(p.points).toHaveLength(5);
  });
  it.each(['fill-first', 'soonest-reset', 'round-robin', 'weighted-round-robin'])('two accounts route through exhaustion under %s', (strategy) => {
    const creds = [account('a', [win('five_hour', 80, 4 * H, FIVE_H)]), account('b', [win('five_hour', 0, 4 * H, FIVE_H)], { weight: 3 })];
    const p = run(creds, 'five_hour', 40, strategy);
    expect(p.stuck?.at).toBe(NOW + 1.5 * H);
    expect(p.accounts.get('a')?.runsOutAt).not.toBeNull();
    expect(p.accounts.get('b')?.runsOutAt).toBe(p.stuck?.at);
  });
  it('waits until all caps and cooldown permit use, rather than reporting the first reset', () => {
    const creds = [account('a', [win('five_hour', 100, H, FIVE_H), win('seven_day', 100, 2 * H, WEEK)], { cooldownUntil: iso(NOW + 3 * H + 7 * 60_000) })];
    const shares = new Map([['a', { share: 1, cost: { five_hour: 1, seven_day: 1 } }]]);
    const p = project(creds, 'five_hour', 1, NOW, 1, 'fill-first', shares);
    expect(p.stuck).toEqual({ at: NOW, until: NOW + 3 * H + 7 * 60_000, blockers: [{ credentialId: 'a', windowKey: null, until: NOW + 3 * H + 7 * 60_000 }] });
  });
  it('leaves recovery unknown when no account can regain room', () => {
    const p = run([account('a', [win('five_hour', 100, null, FIVE_H)])], 'five_hour', 1, 'fill-first');
    expect(p.accounts.get('a')?.runsOutAt).toBe(NOW);
    expect(p.stuck).toEqual({ at: NOW, until: null, blockers: [{ credentialId: 'a', windowKey: 'five_hour', until: null }] });
  });
  it('traces weekly exhaustion followed by another account filling a later 5-hour window', () => {
    const creds = [
      account('a', [win('seven_day', 80, 20 * H, WEEK), win('five_hour', 0, H, FIVE_H, { resetCadence: 'on_use' })]),
      account('b', [win('seven_day', 0, 24 * H, WEEK), win('five_hour', 0, H, FIVE_H, { resetCadence: 'on_use' })]),
    ];
    const shares = new Map([
      ['a', { share: 0.5, cost: { seven_day: 2, five_hour: 1 } }],
      ['b', { share: 0.5, cost: { seven_day: 2, five_hour: 10 } }],
    ]);
    const p = project(creds, 'seven_day', 5, NOW, 24, 'fill-first', shares);
    expect(p.accounts.get('a')?.runsOutAt).toBe(NOW + 2 * H);
    expect(p.accounts.get('b')?.runsOutAt).toBeNull();
    expect(p.stuck).toEqual({ at: NOW + 4 * H, until: NOW + 7 * H, blockers: [
      { credentialId: 'a', windowKey: 'seven_day', until: NOW + 20 * H },
      { credentialId: 'b', windowKey: 'five_hour', until: NOW + 7 * H },
    ] });
  });
  it('records a cooldown still benching an account when another account exhausts', () => {
    const creds = [
      account('b', [win('five_hour', 0, 4 * H, FIVE_H)], { cooldownUntil: iso(NOW + 2 * H) }),
      account('a', [win('five_hour', 80, 4 * H, FIVE_H)]),
    ];
    expect(run(creds, 'five_hour', 10, 'fill-first').stuck).toEqual({ at: NOW + H, until: NOW + 2 * H, blockers: [
      { credentialId: 'b', windowKey: null, until: NOW + 2 * H },
      { credentialId: 'a', windowKey: 'five_hour', until: NOW + 4 * H },
    ] });
  });
  it('uses the last lifting full window at now, including an unknown reset', () => {
    const creds = [account('a', [win('five_hour', 100, H, FIVE_H), win('seven_day', 100, 2 * H, WEEK)])];
    const shares = new Map([['a', { share: 1, cost: { five_hour: 1, seven_day: 1 } }]]);
    const p = project(creds, 'five_hour', 0, NOW, 1, 'fill-first', shares);
    expect(p.stuck).toEqual({ at: NOW, until: NOW + 2 * H, blockers: [
      { credentialId: 'a', windowKey: 'seven_day', until: NOW + 2 * H },
    ] });
    expect(p.stuck?.blockers[0]?.until).toBe(p.stuck?.until);
    creds[0]!.windows[1]!.resetsAt = null;
    expect(project(creds, 'five_hour', 0, NOW, 1, 'fill-first', shares).stuck).toEqual({ at: NOW, until: null, blockers: [
      { credentialId: 'a', windowKey: 'seven_day', until: null },
    ] });
  });
  it('omits weight-zero non-preferred accounts from weighted blockers', () => {
    const creds = [
      account('b', [win('five_hour', 0, H, FIVE_H)], { weight: 0 }),
      account('a', [win('five_hour', 100, 2 * H, FIVE_H)], { weight: 0, preferred: true }),
    ];
    expect(run(creds, 'five_hour', 0, 'weighted-round-robin').stuck).toEqual({ at: NOW, until: NOW + 2 * H, blockers: [
      { credentialId: 'a', windowKey: 'five_hour', until: NOW + 2 * H },
    ] });
  });
  it('does not mistake rounding residue for a stuck pool', () => {
    const creds = ['a', 'b', 'c'].map((id, i) => account(id, [win('five_hour', 0, 4 * H, FIVE_H)], { weight: i + 1 }));
    expect(run(creds, 'five_hour', 0.7, 'weighted-round-robin').stuck).toBeNull();
  });

});
