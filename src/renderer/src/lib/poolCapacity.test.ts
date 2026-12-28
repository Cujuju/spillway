import { describe, expect, it } from 'vitest';
import { FIVE_HOUR_MS, WEEK_MS } from '@shared/quotaValue';
import type { Credential, CredentialPlan, HistorySample } from '@shared/types';
import { NO_SESSION_VALUES, poolShares, preparePoolEvidence } from './poolCapacity';
import { valuesOf } from './sessionValues.fixture';
import { accountsFor, remainingOf } from './forecastState';
import { poolSummary, project } from './forecast';
import { pastSeries } from './poolHistory';
import { poolSegments } from './poolWindows';
import { mobileProviderQuotaPools } from '../../../main/mobileProviderQuotaPools';
import { readTray } from '@shared/trayValues';

const H = 3_600_000;
const NOW = Date.parse('2026-10-25T00:00:00Z');
const MAX_5X: CredentialPlan = { tier: 'default_claude_max_5x', label: 'Max 5x', multiplier: 5 };
const PRO: CredentialPlan = { tier: 'default_claude_ai', label: 'Pro', multiplier: 1 };
const account = (id: string, plan: CredentialPlan | null): Credential => ({
  id, name: id, authIndex: id, provider: 'claude', label: id, note: null, email: null, lastUsedAt: null, disabled: false, canRefresh: true,
  status: 'active', statusMessage: null, priority: 0, cooldownUntil: null, observedAt: null, nextPick: false, preferred: false,
  weight: 1, plan, resetCredits: null,
  windows: [
    { key: 'five_hour', label: '5-hour', usedPercent: 0, resetsAt: null, status: 'allowed', durationMs: 5 * H, scoped: false, resetCadence: 'on_use' },
    { key: 'seven_day', label: 'Weekly', usedPercent: 0, resetsAt: null, status: 'allowed', durationMs: 168 * H, scoped: false, resetCadence: 'fixed' },
  ],
});
const at = (t: number, used: HistorySample['used']): HistorySample => ({ at: new Date(t).toISOString(), used });

it('reports a weekly-only Codex primary window ahead of a durationless secondary slot', () => {
  const c = account('codex', null);
  c.provider = 'codex';
  Object.assign(c.windows[0]!, { key: 'secondary', durationMs: null });
  Object.assign(c.windows[1]!, { key: 'primary', usedPercent: 87 });
  const snapshot = { fetchedAt: '', strategy: '', credentials: [c] };
  expect(mobileProviderQuotaPools(snapshot, [], NO_SESSION_VALUES)).toEqual([
    { provider: 'codex', columns: [{ label: 'Week', pool: { remaining: 13, accounts: 1 } }] },
  ]);
});

describe('mobile Antigravity quota pools', () => {
  const base = account('ag', null);
  const limit = (key: string, durationMs: number | null, usedPercent: number, scoped = true) =>
    ({ ...base.windows[0]!, key, durationMs, usedPercent, scoped });
  const legacy = [limit('ag_gemini', null, 70), limit('ag_claude', null, 80)];
  const pools = (windows: Credential['windows']) => mobileProviderQuotaPools({
    fetchedAt: '', strategy: '', credentials: [{ ...base, provider: 'antigravity', windows }],
  }, [], NO_SESSION_VALUES);
  const column = (label: string, remaining: number) => ({ label, pool: { remaining, accounts: 1 } });

  it('reads each family and duration separately, preferring windows with a known duration', () => {
    expect(pools([...legacy,
      limit('ag_summary:gemini-5h', FIVE_HOUR_MS, 10, false), limit('ag_summary:gemini-weekly', WEEK_MS, 20, false),
      limit('ag_summary:3p-5h', FIVE_HOUR_MS, 30), limit('ag_summary:3p-weekly', WEEK_MS, 40),
    ])).toEqual([
      { provider: 'antigravity', id: 'antigravity:gemini', label: 'Gemini', columns: [column('5h', 90), column('Week', 80)] },
      { provider: 'antigravity', id: 'antigravity:thirdParty', label: 'Claude & GPT', columns: [column('5h', 70), column('Week', 60)] },
    ]);
  });

  it('ignores an exhausted model-specific weekly window in the Gemini pool', () => {
    const gemini = pools([
      limit('ag_summary:gemini-argon-weekly', WEEK_MS, 100, true),
      limit('ag_summary:gemini-5h', FIVE_HOUR_MS, 20, false),
      limit('ag_summary:gemini-weekly', WEEK_MS, 10, false),
    ]).find((pool) => pool.label === 'Gemini');
    expect(gemini?.columns).toEqual([column('5h', 80), column('Week', 90)]);
  });

  it('caps each family’s five-hour pool when its weekly window is exhausted', () => {
    expect(pools([
      limit('ag_summary:gemini-5h', FIVE_HOUR_MS, 10, false), limit('ag_summary:gemini-weekly', WEEK_MS, 100, false),
      limit('ag_summary:3p-5h', FIVE_HOUR_MS, 10, true), limit('ag_summary:3p-weekly', WEEK_MS, 100, true),
    ])).toEqual([
      { provider: 'antigravity', id: 'antigravity:gemini', label: 'Gemini', columns: [{ ...column('5h', 0), capped: true }, column('Week', 0)] },
      { provider: 'antigravity', id: 'antigravity:thirdParty', label: 'Claude & GPT', columns: [{ ...column('5h', 0), capped: true }, column('Week', 0)] },
    ]);
  });

  it('keeps the Claude & GPT pool open on the desktop when Gemini is spent, and still blocks Gemini', () => {
    const spent = { ...limit('ag_summary:gemini-weekly', WEEK_MS, 100, false), status: 'rejected' as const };
    const credentials = [{ ...base, provider: 'antigravity', windows: [
      limit('ag_summary:gemini-5h', FIVE_HOUR_MS, 10, false), spent,
      limit('ag_summary:3p-5h', FIVE_HOUR_MS, 20), limit('ag_summary:3p-weekly', WEEK_MS, 30),
    ] }];
    const remaining = (key: string) => remainingOf(accountsFor(credentials, key, poolShares([], credentials, key, NO_SESSION_VALUES)));
    expect(['ag_summary:3p-5h', 'ag_summary:3p-weekly', 'ag_summary:gemini-5h', 'ag_summary:gemini-weekly'].map(remaining)).toEqual([80, 70, 0, 0]);
  });

  it('sizes Claude & GPT accounts from their own window estimates, not Gemini ones', () => {
    const provider = 'antigravity';
    const key = 'ag_summary:3p-5h';
    const gemini = 'ag_summary:gemini-5h';
    const credential = (id: string, used: number) => ({ ...account(id, null), provider, windows: [limit(key, FIVE_HOUR_MS, used), limit(gemini, FIVE_HOUR_MS, 0)] });
    const snapshot = { fetchedAt: '', strategy: '', credentials: [credential('a', 25), credential('b', 75)] };
    // b's window holds three times a's dollars; its Gemini estimate would make them equal.
    const values = valuesOf([['a', key, 4], ['b', key, 12], ['b', gemini, 4]]);
    const pool = mobileProviderQuotaPools(snapshot, [], values).find((p) => p.label === 'Claude & GPT');
    expect(pool?.columns.find((c) => c.label === '5h')?.pool).toEqual({ remaining: (4 * 75 + 12 * 25) / 16, accounts: 2 });
  });

  it('maps legacy durationless keys to their respective buckets', () => {
    expect(pools(legacy)).toEqual([
      { provider: 'antigravity', id: 'antigravity:gemini', label: 'Gemini', columns: [column('5h', 30), { label: 'Week', pool: null }] },
      { provider: 'antigravity', id: 'antigravity:thirdParty', label: 'Claude & GPT', columns: [column('Week', 20)] },
    ]);
  });
});

describe('poolShares', () => {
  it('sizes the 5-hour pool by plan multiple', () => {
    const shares = poolShares([], [account('max', MAX_5X), account('pro', PRO)], 'five_hour', NO_SESSION_VALUES);
    expect(shares.get('max')!.share).toBeCloseTo(5 / 6);
    expect(shares.get('pro')!.share).toBeCloseTo(1 / 6);
    // 1% of the pool is 6/5% of the Max session window and 6% of the Pro one.
    expect(shares.get('pro')!.cost.five_hour).toBeCloseTo(6);
  });
  it('normalizes capacity across providers whose equivalent windows have different keys', () => {
    const claude = account('max', MAX_5X);
    const codex = { ...account('pro', PRO), provider: 'codex' };
    claude.windows[0]!.usedPercent = 20;
    codex.windows[0]!.key = 'primary';
    codex.windows[0]!.usedPercent = 50;
    const keyFor = (c: Credential) => c.windows[0]!.key;
    const creds = [claude, codex];
    const shares = poolShares([], creds, keyFor, NO_SESSION_VALUES);
    expect(remainingOf(creds.flatMap((c) => accountsFor([c], keyFor(c), shares)))).toBeCloseTo((5 * 80 + 50) / 6);
  });
  it('sizes weekly windows from each account\'s own 5-hour-to-weekly ratio', () => {
    // Pro: 50% of a session moved weekly 5% (10:1). Max 5x: 50% moved weekly 7.1% (7:1).
    const samples = [
      at(NOW - 2 * H, { max: { five_hour: 0, seven_day: 0 }, pro: { five_hour: 0, seven_day: 0 } }),
      at(NOW - H, { max: { five_hour: 50, seven_day: 50 / 7 }, pro: { five_hour: 50, seven_day: 5 } }),
    ];
    const shares = poolShares(samples, [account('max', MAX_5X), account('pro', PRO)], 'seven_day', NO_SESSION_VALUES);
    // Weekly sizes in Pro sessions: Max 5 x 7 = 35, Pro 1 x 10 = 10.
    expect(shares.get('max')!.share).toBeCloseTo(35 / 45);
    // On the weekly view a pool percent costs the session window ratio-times more.
    const pro = shares.get('pro')!;
    expect(pro.cost.five_hour! / pro.cost.seven_day!).toBeCloseTo(10);
  });
  it('borrows a measured ratio for an account without enough history', () => {
    const samples = [
      at(NOW - 2 * H, { pro: { five_hour: 0, seven_day: 0 } }),
      at(NOW - H, { pro: { five_hour: 50, seven_day: 5 } }),
    ];
    const shares = poolShares(samples, [account('max', MAX_5X), account('pro', PRO)], 'seven_day', NO_SESSION_VALUES);
    expect(shares.get('max')!.share).toBeCloseTo(50 / 60);
  });
  it('without any measured ratio, weights by plan and leaves the windows uncoupled', () => {
    const shares = poolShares([], [account('max', MAX_5X), account('pro', PRO)], 'seven_day', NO_SESSION_VALUES);
    expect(shares.get('max')!.share).toBeCloseTo(5 / 6);
    expect(shares.get('max')!.cost.five_hour).toBeUndefined();
  });
  it('treats an unknown plan as Pro-sized', () => {
    const shares = poolShares([], [account('a', null), account('b', null)], 'five_hour', NO_SESSION_VALUES);
    expect(shares.get('a')!.share).toBe(0.5);
  });
});

describe('usable pooled quota', () => {
  const samples = [
    at(NOW - 2 * H, { max: { five_hour: 0, seven_day: 0 }, pro: { five_hour: 0, seven_day: 0 } }),
    at(NOW - H, { max: { five_hour: 35, seven_day: 5 }, pro: { five_hour: 50, seven_day: 5 } }),
  ];
  const credentials = () => {
    const max = account('max', MAX_5X);
    const pro = account('pro', PRO);
    max.windows[0]!.usedPercent = 20;
    max.windows[1]!.usedPercent = 99;
    pro.windows[0]!.usedPercent = 40;
    pro.windows[1]!.usedPercent = 98;
    return [max, pro];
  };
  // Weekly quota allows 7% of Max's session and 20% of Pro's: (5 × 7 + 1 × 20) / 6.
  const remaining = (5 * 7 + 20) / 6;

  it('converts each account weekly remainder before adding fixed plan-weighted session contributions', () => {
    const creds = credentials();
    const shares = poolShares(samples, creds, 'five_hour', NO_SESSION_VALUES);
    expect(shares.get('max')!.share).toBeCloseTo(5 / 6);
    expect(shares.get('pro')!.share).toBeCloseTo(1 / 6);
    expect(poolSummary(creds, 'five_hour', shares).remaining).toBeCloseTo(remaining);
    const segments = poolSegments(creds, 'five_hour', shares);
    expect(segments[0]!.usedPercent).toBeCloseTo(93);
    expect(segments[1]!.usedPercent).toBeCloseTo(80);
    expect(segments.every((s) => !s.rejected)).toBe(true);
    const current = at(NOW, { max: { five_hour: 20, seven_day: 99 }, pro: { five_hour: 40, seven_day: 98 } });
    expect(pastSeries([current], creds, 'five_hour', 0, shares)[0]!.remaining).toBeCloseTo(remaining);
    const projection = project(creds, 'five_hour', 1, NOW, 1, 'round-robin', shares);
    expect(projection.points[0]!.remaining).toBeCloseTo(remaining);
    expect(projection.points.at(-1)!.remaining).toBeCloseTo(remaining - 1);
    const tray = readTray({ provider: 'claude', windowKey: 'five_hour', scope: 'pool' },
      { fetchedAt: '', strategy: '', credentials: creds },
      (cs, key) => poolSummary(cs, key, poolShares(samples, cs, key, NO_SESSION_VALUES)).remaining);
    expect(tray.usedPercent).toBeCloseTo(100 - remaining);
  });

  it('keeps the session remainder when it is smaller than the converted weekly remainder', () => {
    const creds = credentials();
    creds[0]!.windows[0]!.usedPercent = 98;
    creds[1]!.windows[0]!.usedPercent = 95;
    expect(poolSummary(creds, 'five_hour', poolShares(samples, creds, 'five_hour', NO_SESSION_VALUES)).remaining).toBeCloseTo((5 * 2 + 5) / 6);
  });

  it('keeps weekly quota independent of session windows that can refill', () => {
    const creds = credentials();
    for (const c of creds) c.windows[0]!.usedPercent = 100;
    // Weekly capacities are 35 and 10 Pro sessions; their remaining fractions are 1% and 2%.
    expect(poolSummary(creds, 'seven_day', poolShares(samples, creds, 'seven_day', NO_SESSION_VALUES)).remaining).toBeCloseTo((35 + 10 * 2) / 45);
  });

  it('retains session weighting without inventing a missing weekly conversion ratio', () => {
    const creds = credentials();
    const shares = poolShares([], creds, 'five_hour', NO_SESSION_VALUES);
    expect(poolSummary(creds, 'five_hour', shares).remaining).toBeCloseTo((5 * 80 + 60) / 6);
    for (const c of creds) c.windows[1]!.usedPercent = 100;
    expect(poolSummary(creds, 'five_hour', shares).remaining).toBe(0);
  });
});

describe('measured session sizes', () => {
  const TEAM: CredentialPlan = { tier: 'claude_team', label: 'Team', multiplier: null };

  it('reads each account session window value from the Plans estimates', () => {
    const evidence = preparePoolEvidence([], valuesOf([['a', 'five_hour', 20], ['a', 'seven_day', 300]]));
    expect(evidence.measuredSessionUsd(account('a', null), 'five_hour')).toBe(20);
    expect(evidence.measuredSessionUsd(account('b', null), 'five_hour')).toBeNull();
  });
  it('sizes a plan without a published multiple against a known plan in the pool', () => {
    // Pro holds $10 per window; Team holds $40, so it holds 4 Pro sessions.
    const values = valuesOf([['pro', 'five_hour', 10], ['team', 'five_hour', 40]]);
    const shares = poolShares([], [account('pro', PRO), account('team', TEAM)], 'five_hour', values);
    expect(shares.get('team')!.share).toBeCloseTo(4 / 5);
  });
  it('compares measured dollars directly in a pool with no known plan', () => {
    const values = valuesOf([['a', 'five_hour', 20], ['b', 'five_hour', 60]]);
    const shares = poolShares([], [account('a', null), account('b', null), account('c', null)], 'five_hour', values);
    // Unmeasured c takes the mean, $40.
    expect(shares.get('b')!.share).toBeCloseTo(60 / 120);
    expect(shares.get('c')!.share).toBeCloseTo(40 / 120);
  });
  it('sizes and caps a scoped Antigravity group only by its own windows', () => {
    const group = (id: string, used: number): Credential => ({ ...account(id, null), provider: 'antigravity', windows: [
      { ...account(id, null).windows[0]!, key: 'ag_summary:gemini-5h', usedPercent: 0 },
      { ...account(id, null).windows[1]!, key: 'ag_summary:gemini-weekly', usedPercent: 95 },
      { ...account(id, null).windows[0]!, key: 'ag_summary:3p-5h', usedPercent: used, scoped: true },
    ] });
    const creds = [group('a', 25), group('b', 75)];
    // Gemini weekly moved alongside the third-party window; it must not cap that pool.
    const samples = [
      at(NOW - H, { a: { 'ag_summary:3p-5h': 5, 'ag_summary:gemini-weekly': 90 } }),
      at(NOW, { a: { 'ag_summary:3p-5h': 25, 'ag_summary:gemini-weekly': 95 } }),
    ];
    const shares = poolShares(samples, creds, 'ag_summary:3p-5h', valuesOf([['a', 'ag_summary:3p-5h', 4], ['b', 'ag_summary:3p-5h', 12]]));
    expect(shares.get('b')!.share).toBeCloseTo(12 / 16);
    expect(Object.keys(shares.get('a')!.cost)).toEqual(['ag_summary:3p-5h']);
  });
  it('keeps the published multiple over a measurement', () => {
    const values = valuesOf([['max', 'five_hour', 200], ['pro', 'five_hour', 10]]);
    expect(poolShares([], [account('max', MAX_5X), account('pro', PRO)], 'five_hour', values).get('max')!.share).toBeCloseTo(5 / 6);
  });
  it('reuses evidence while normalizing session sizes for each window account set', () => {
    const samples = [
      at(NOW - H, { pro: { five_hour: 0, seven_day: 0 }, max: { five_hour: 0, seven_day: 0 }, team: { five_hour: 0, seven_day: 0 } }),
      at(NOW, { pro: { five_hour: 50, seven_day: 0 }, max: { five_hour: 50, seven_day: 0 }, team: { five_hour: 50, seven_day: 0 } }),
    ];
    const values = valuesOf([['pro', 'five_hour', 10], ['max', 'five_hour', 200], ['team', 'five_hour', 40]]);
    const credentials = [account('pro', PRO), account('max', MAX_5X), account('team', TEAM)];
    credentials[0]!.windows[1]!.usedPercent = null;
    const evidence = preparePoolEvidence(samples, values);

    const session = poolShares(samples, credentials, 'five_hour', values, evidence);
    const weekly = poolShares(samples, credentials, 'seven_day', values, evidence);
    expect(session).toEqual(poolShares(samples, credentials, 'five_hour', values));
    expect(weekly).toEqual(poolShares(samples, credentials, 'seven_day', values));
    expect(weekly.has('pro')).toBe(false);
    // Dollars per Pro session: $25 with Pro and Max, $40 once the weekly view drops Pro.
    expect(session.get('team')!.share).toBeCloseTo(1.6 / (6 + 1.6));
    expect(weekly.get('team')!.share).toBeCloseTo(1 / 6);
  });
});
