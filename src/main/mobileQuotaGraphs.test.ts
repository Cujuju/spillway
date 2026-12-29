import { describe, expect, it } from 'vitest';
import { emptyCounts } from '@shared/activityCounts';
import type { Credential, LimitWindow, WindowSummary } from '@shared/types';
import { missedReadingGapMs } from '@shared/usageWindows';
import { project } from '../renderer/src/lib/forecast';
import { account, FIVE_H, H, iso, MAX_5X, NOW, PRO, WEEK, win } from '../renderer/src/lib/forecast.fixture';
import { sustainedForecastRate } from '../renderer/src/lib/forecastRate';
import { NO_SESSION_VALUES, poolShares } from '../renderer/src/lib/poolCapacity';
import { valuesOf } from '../renderer/src/lib/sessionValues.fixture';
import { mobileProviderQuotaPools } from './mobileProviderQuotaPools';
import { accountKeyForCredential } from './earlyResetStore';
import { buildMobileQuotaGraphs } from './mobileQuotaGraphs';

const STRATEGY = 'soonest-reset';
const SESSION = 'five_hour';
const WEEKLY = 'seven_day';
const SCOPED = 'seven_day_fable';
const SHORT_HORIZON_HOURS = 4;
const MAX_HORIZON_MS = 2 * WEEK;
const LENGTH_5H = `length:${FIVE_H}`;
const LENGTH_WEEK = `length:${WEEK}`;

function input(credentials: Credential[]): Parameters<typeof buildMobileQuotaGraphs>[0] {
  return {
    snapshot: { credentials, fetchedAt: iso(NOW), strategy: STRATEGY },
    samples: [], summaries: [], observed: [], forecastBuckets: [], sessionValues: NO_SESSION_VALUES, strategy: STRATEGY,
    drainLookbackHours: 24, forecastHours: SHORT_HORIZON_HOURS, refreshIntervalSeconds: 60, now: NOW, showEmails: false,
  };
}

describe('buildMobileQuotaGraphs', () => {
  it('omits graphs without a snapshot or an active subscription', () => {
    const weekly = win(WEEKLY, 20, H, WEEK);
    expect(buildMobileQuotaGraphs({ ...input([]), snapshot: null })).toBeUndefined();
    expect(buildMobileQuotaGraphs(input([
      account('disabled', [weekly], { disabled: true }),
      account('api-key', [weekly], { apiKey: { masked: '…', success: 0, failed: 0 } }),
    ]))).toBeUndefined();
  });

  it('builds plan-weighted 5-hour, weekly and scoped pools under shared duration ids across providers', () => {
    const claude = (id: string, session: number, weekly: number, plan: Credential['plan'], extra: LimitWindow[] = []) => account(id, [
      win(SESSION, session, H, FIVE_H, { label: '5-hour' }),
      win(WEEKLY, weekly, 24 * H, WEEK, { label: 'Weekly' }),
      ...extra,
    ], { plan });
    const graphs = buildMobileQuotaGraphs(input([
      account('codex', [win('primary', 40, 24 * H, WEEK), win('secondary', 25, H, FIVE_H)], { provider: 'codex' }),
      claude('max', 20, 40, MAX_5X, [
        win(SCOPED, 18, 24 * H, WEEK, { scoped: true, label: 'Fable' }),
        win('unobserved', null, null, null, { scoped: true }),
      ]),
      claude('pro', 40, 10, PRO),
    ]))!;
    expect(graphs.durations).toEqual([
      { value: String(FIVE_H), label: '5-hour', durationMs: FIVE_H },
      { value: String(WEEK), label: 'Weekly', durationMs: WEEK },
    ]);
    expect(graphs.pools.map(({ provider, id, scoped, label, durationMs, past }) => ({ provider, id, scoped, label, durationMs, past }))).toEqual([
      { provider: 'claude', id: LENGTH_5H, scoped: false, label: '5-hour', durationMs: FIVE_H, past: [[NOW, 76.7]] },
      { provider: 'claude', id: LENGTH_WEEK, scoped: false, label: 'Weekly', durationMs: WEEK, past: [[NOW, 65]] },
      { provider: 'claude', id: `scoped:${SCOPED}`, scoped: true, label: 'Fable', durationMs: WEEK, past: [[NOW, 82]] },
      { provider: 'codex', id: LENGTH_5H, scoped: false, label: '5-hour', durationMs: FIVE_H, past: [[NOW, 75]] },
      { provider: 'codex', id: LENGTH_WEEK, scoped: false, label: 'Weekly', durationMs: WEEK, past: [[NOW, 60]] },
    ]);
    expect(graphs.pools[0]!.remaining).toBeCloseTo((5 * 80 + 60) / 6);
  });

  it('matches each Codex account by duration when its slot names disagree', () => {
    const data = input([
      account('weekly-only', [win('primary', 90, 24 * H, WEEK)], { provider: 'codex' }),
      account('dual', [win('primary', 20, H, FIVE_H), win('secondary', 50, 24 * H, WEEK)], { provider: 'codex' }),
    ]);
    data.samples = [
      {
        at: iso(NOW - 2 * H), used: { 'weekly-only': { primary: 84 }, dual: { primary: 14, secondary: 44 } },
        resets: { dual: { secondary: NOW - H } },
      },
      {
        at: iso(NOW - H), used: { 'weekly-only': { primary: 88 }, dual: { primary: 18, secondary: 48 } },
        resets: { dual: { secondary: NOW - H + WEEK } },
      },
    ];
    const { pools } = buildMobileQuotaGraphs(data)!;
    const columns = mobileProviderQuotaPools(data.snapshot, data.samples, data.sessionValues)[0]!.columns;
    expect(pools.map(({ id, remaining }) => [id, remaining])).toEqual([
      [LENGTH_5H, columns[0]!.pool!.remaining], [LENGTH_WEEK, columns[1]!.pool!.remaining],
    ]);
    expect(pools.map(({ past }) => past)).toEqual([
      [[NOW - 2 * H, 86], [NOW - H, 82], [NOW, 80]], [[NOW - 2 * H, 36], [NOW - H, 32], [NOW, 30]],
    ]);
    expect(pools.map(({ drain }) => drain)).toEqual([[[NOW - H, 4]], [[NOW - H, 26]]]);
    expect(pools.map(({ windowKeys }) => windowKeys)).toEqual([['primary'], ['primary', 'secondary']]);
    data.snapshot!.credentials[1]!.windows[1]!.usedPercent = 100;
    expect(buildMobileQuotaGraphs(data)!.pools[0]!.remaining).toBe(0);
  });

  it('applies only the same Antigravity family’s weekly cap to its 5-hour line', () => {
    const geminiWeek = 'ag_summary:gemini-weekly';
    const thirdParty = 'ag_summary:3p-5h';
    const data = (geminiUsed: number, thirdPartyUsed: number) => input([account('ag', [
      win('ag_summary:gemini-5h', 20, H, FIVE_H), win(geminiWeek, geminiUsed, 24 * H, WEEK),
      win(thirdParty, 30, H, FIVE_H, { scoped: true }),
      win('ag_summary:3p-weekly', thirdPartyUsed, 24 * H, WEEK, { scoped: true }),
    ], { provider: 'antigravity' })]);
    const remaining = (geminiUsed: number, thirdPartyUsed: number) =>
      buildMobileQuotaGraphs(data(geminiUsed, thirdPartyUsed))!.pools
        .filter(({ id }) => id === LENGTH_5H || id === `scoped:${thirdParty}`).map((line) => line.remaining);
    expect(remaining(100, 10)).toEqual([0, 70]);
    expect(remaining(10, 100)).toEqual([80, 0]);
  });

  it.each([[100, 20, 70], [0, 100, 0]])('isolates Argon 5-hour quota (Gemini weekly %i, Argon weekly %i, expected %i)', (geminiUsed, argonUsed, remaining) => {
    const argon = 'ag_summary:gemini-argon-5h';
    const data = input([account('ag', [
      win('ag_summary:gemini-weekly', geminiUsed, 24 * H, WEEK),
      win(argon, 30, H, FIVE_H, { scoped: true }),
      win('ag_summary:gemini-argon-weekly', argonUsed, 24 * H, WEEK, { scoped: true }),
    ], { provider: 'antigravity' })]);
    expect(buildMobileQuotaGraphs(data)!.pools.find(({ id }) => id === `scoped:${argon}`)?.remaining).toBe(remaining);
  });

  it('uses only family estimates and spend to weight Antigravity quota and forecast', () => {
    const provider = 'antigravity';
    const key = 'ag_summary:3p-5h';
    const data = input([25, 75].map((used) => account(String(used), [win(key, used, H, FIVE_H, { scoped: true })], { provider })));
    data.samples = [
      { at: iso(NOW - H), used: { 25: { [key]: 0 }, 75: { [key]: 50 } } },
      { at: iso(NOW), used: { 25: { [key]: 25 }, 75: { [key]: 75 } } },
    ];
    const spend = (authIndex: string, model: string, costUsd: number) => ({
      ...emptyCounts(), start: NOW - H, wholeDay: false, provider, authIndex, model, client: null, requests: 1, costUsd,
    });
    data.forecastBuckets = [spend('25', 'claude', 1), spend('75', 'claude', 1)];
    data.sessionValues = valuesOf([['25', key, 4], ['75', key, 4], ['75', 'ag_summary:gemini-5h', 40]]);
    const line = buildMobileQuotaGraphs(data)!.pools[0]!;
    expect(line).toMatchObject({ remaining: 50, windowKeys: [key] });
    data.forecastBuckets.push(spend('75', 'gemini', 9));
    expect(buildMobileQuotaGraphs(data)!.pools[0]).toEqual(line);
  });

  it('retains changing history points and compresses the interiors of plateaus', () => {
    const data = input([account('claude', [win(WEEKLY, 60, 24 * H, WEEK)])]);
    const sampleInterval = H / 12;
    const count = MAX_HORIZON_MS / sampleInterval;
    const recent = NOW - 5 * sampleInterval;
    const peak = NOW - 3 * sampleInterval;
    data.samples = Array.from({ length: count }, (_, i) => {
      const at = NOW - (count - i) * sampleInterval;
      return { at: iso(at), used: { claude: { [WEEKLY]: at === recent ? 45 : at === peak ? 30 : 60 } } };
    });
    const { past } = buildMobileQuotaGraphs(data)!.pools[0]!;
    expect(past.find(([t]) => t === recent)).toEqual([recent, 55]);
    expect(past).toEqual([
      [NOW - MAX_HORIZON_MS, 40], [recent - sampleInterval, 40], [recent, 55], [recent + sampleInterval, 40],
      [peak, 70], [peak + sampleInterval, 40], [NOW, 40],
    ]);
  });

  it('matches desktop projection in the short prefix and sends rounded history and drain through the full horizon', () => {
    const credentials = [account('internal', [win(WEEKLY, 38.555, 24 * H, WEEK)])];
    const data = input(credentials);
    data.samples = [
      { at: iso(NOW - 2 * H), used: { internal: { [WEEKLY]: 2.11 } } },
      { at: iso(NOW - H), used: { internal: { [WEEKLY]: 8.333 } } },
    ];
    const graphs = buildMobileQuotaGraphs(data)!;
    const line = graphs.pools[0]!;
    expect(graphs).toMatchObject({ now: NOW, forecastHours: SHORT_HORIZON_HOURS, drainLookbackHours: 24 });
    expect(line.past).toEqual([[NOW - 2 * H, 97.9], [NOW - H, 91.7], [NOW, 61.4]]);
    expect(line.drain).toEqual([[NOW - H, 6.2]]);
    expect(line.future[0]).toEqual(line.past.at(-1));
    expect(line.future.at(-1)?.[0]).toBe(NOW + MAX_HORIZON_MS);
    expect(buildMobileQuotaGraphs({ ...data, forecastHours: MAX_HORIZON_MS / H })!.pools[0]!.future).toEqual(line.future);

    const shares = poolShares(data.samples, credentials, WEEKLY, NO_SESSION_VALUES);
    const rate = sustainedForecastRate(data.samples, [], credentials, WEEKLY, shares, WEEKLY, null, NOW, data.drainLookbackHours)!;
    const short = project(credentials, WEEKLY, rate, NOW, SHORT_HORIZON_HOURS, STRATEGY, shares);
    const expected = new Map(short.points.map(({ t, remaining }) => [t, Math.round(remaining * 10) / 10]));
    const prefix = line.future.filter(([t]) => expected.has(t));
    expect(prefix.length).toBeGreaterThan(1);
    expect(prefix.at(-1)![1]).toBeLessThan(prefix[0]![1]);
    expect(prefix.every(([t, remaining]) => remaining === expected.get(t))).toBe(true);
  });

  it('uses internal ids for history and reset evidence and auth indices for the wire account', () => {
    const credential = account('internal-id', [
      win(SESSION, 45, H, FIVE_H),
      win(WEEKLY, 11.125, WEEK - H / 2, WEEK, { label: 'Week window@example.com' }),
      win(SCOPED, 70, H, WEEK, { scoped: true }),
      win('unobserved', null, null, null),
    ], { authIndex: 'phone-id', label: 'person@example.com', plan: { ...PRO, label: 'Pro plan@example.com' } });
    const data = input([credential]);
    const readAt = NOW - H / 2;
    const sampleAt = NOW - H;
    const resetAt = NOW + 2 * H;
    const from = resetAt - WEEK;
    const summary: WindowSummary = {
      credentialId: credential.id, key: WEEKLY, resetAt, endedAt: readAt,
      firstSampleAt: from, lastSampleAt: sampleAt, peak: 100, exhaustedAt: sampleAt,
    };
    data.snapshot!.fetchedAt = iso(readAt);
    data.samples = [{ at: iso(sampleAt), used: { [credential.id]: { [WEEKLY]: 100 } }, resets: { [credential.id]: { [WEEKLY]: resetAt } } }];
    data.summaries = [summary, { ...summary, credentialId: credential.authIndex }];
    data.observed = [{ credentialId: credential.id, key: WEEKLY, from: from - H, to: from - H / 2 }];
    const graphs = buildMobileQuotaGraphs(data)!;
    expect(graphs.maxGapMs).toBe(missedReadingGapMs(data.refreshIntervalSeconds * 1000));
    expect(graphs.accounts).toEqual([{
      id: 'phone-id', provider: 'claude', label: '•••@example.com', plan: 'Pro •••@example.com',
      windows: [
        {
          key: WEEKLY, label: 'Week •••@example.com', durationMs: WEEK, past: [[sampleAt, 0], [NOW, 88.9]],
          pastTimeline: [
            { kind: 'idle', from: readAt, to: NOW, trackedMs: 0 },
            { kind: 'window', from, to: readAt, peak: 100, exhaustedAt: sampleAt, endedAt: readAt, firstSampleAt: from, lastSampleAt: sampleAt },
            { kind: 'idle', from: from - H, to: from, trackedMs: H / 2 },
          ],
        },
        { key: SESSION, label: SESSION, durationMs: FIVE_H, past: [[sampleAt, 0], [NOW, 55]] },
      ],
    }]);
    expect(graphs.earlyResets).toEqual([{
      t: readAt, provider: 'claude', accountId: 'phone-id', accountKey: accountKeyForCredential(credential), windowKey: WEEKLY, label: 'Week •••@example.com',
      aheadByMs: resetAt - readAt, newResetAt: readAt + WEEK, previousUsedPercent: 100, newUsedPercent: 11.125,
    }]);
    const json = JSON.stringify(graphs);
    for (const privateText of [credential.id, 'person@example.com', 'plan@example.com', 'window@example.com']) {
      expect(json).not.toContain(privateText);
    }
    const shown = buildMobileQuotaGraphs({ ...data, showEmails: true })!;
    expect(shown.accounts[0]).toEqual({ ...graphs.accounts[0], label: 'person@example.com' });
    expect(shown.earlyResets).toEqual(graphs.earlyResets);
  });
});
