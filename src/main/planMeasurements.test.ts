import { expect, it } from 'vitest';
import { WEEK_MS } from '@shared/quotaValue';
import { BASE, MIN, claudeCred, db, insertReq, sample } from './quotaValue.fixture';
import { estimateQuotaWindows } from './quotaValue';
import { planAccounts } from './planAccounts';
import { planMeasurements, type PlanHistory, type PlanRequest } from './planMeasurements';

const account = claudeCred('desktop', 'local', 'Pro');
const laptop = claudeCred('laptop', 'remote', 'Pro');
const accounts = planAccounts([{ ...account, email: 'one@example.org' }]);
const reset = BASE + WEEK_MS;
const model = 'claude-opus-5-5';
const at = (min: number) => BASE + min * MIN;
const reading = (min: number, used: number, end = reset, id = account.id) => sample(min,
  { [id]: { seven_day: used } }, { [id]: { seven_day: end } }, { [id]: { seven_day: at(min) } });
const local = (min: number, costUsd: number) => insertReq(min, {
  costUsd, provider: account.provider, authIndex: account.authIndex, model, effectiveModel: model,
});
const request = (min: number, costUsd: number): PlanRequest => ({
  sourceId: 'other', source: 'proxy', requestId: String(min), provider: account.provider, model, authIndex: laptop.authIndex,
  at: new Date(at(min)).toISOString(), latencyMs: 0, costUsd, inputTokens: 0, outputTokens: 0, cachedTokens: 0,
  cacheWriteTokens: 0, cacheWrite1hTokens: null, cacheWriteLongTokens: null, tier: null,
});
const remote = (min: number, used: number) => ({
  sourceId: 'other',
  sample: { ...reading(min, used, reset, laptop.id), accounts: planAccounts([{ ...laptop, email: ' ONE@example.org ' }]) },
});
const context = (samples: ReturnType<typeof reading>[]) => ({ samples, credentials: [account] });
function measure(samples: ReturnType<typeof reading>[], history?: Partial<PlanHistory>) {
  return db.transaction(() => planMeasurements(db, context(samples), accounts, history ? {
    state: 'ok', localSource: 'here', from: BASE, requests: [], samples: [], ...history,
  } : { state: 'off' }))();
}

it('pools spend per quota point without letting one expensive interval raise the entire estimate', () => {
  local(1, 10);
  local(6, 10);
  const samples = [reading(0, 0), reading(5, 2), reading(10, 20)];
  expect(estimateQuotaWindows(db, context(samples))[0]!.estimate.usdPerFull).toBeGreaterThan(100);
  expect(measure(samples).summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 20, observedPercent: 20, intervals: 2 });
});

it('excludes early rollovers and same-deadline credits but uses clean intervals on either side', () => {
  local(1, 5);
  local(6, 500);
  local(11, 10);
  local(16, 500);
  local(21, 15);
  const next = reset + WEEK_MS;
  const readings = [reading(0, 80), reading(5, 85), reading(10, 0), reading(15, 10), reading(20, 1, next), reading(25, 16, next)];
  expect(measure(readings).summaries[0]!.estimate).toMatchObject({ observedPercent: 30, observedUsd: 30, usdPerFull: 100 });
});

it('joins priced requests across machines once and measures shared quota only once', () => {
  local(1, 4);
  const other = request(2, 6);
  const result = measure([reading(0, 0), reading(5, 10)], {
    samples: [remote(0, 0), remote(5, 10)], requests: [other, { ...other, sourceId: 'copy', authIndex: account.authIndex }],
  });
  expect(result.source).toBe('ok');
  expect(result.summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 10, observedPercent: 10 });
  expect(result.remoteSpend).toMatchObject([{ authIndex: 'local', costUsd: 6 }]);
  expect(measure([reading(0, 0), reading(5, 10)]).summaries[0]!.estimate.observedUsd).toBe(4);
});

it('can measure while the local device was offline and flags unlinked accounts', () => {
  const result = measure([], {
    samples: [remote(0, 0), remote(5, 10)], requests: [request(1, 10), { ...request(2, 20), authIndex: 'other' }],
  });
  expect(result.source).toBe('partial');
  expect(result.summaries[0]!.estimate.usdPerFull).toBe(100);
  expect(result.remoteSpend).toMatchObject([{ authIndex: 'local', costUsd: 10 }]);
});

it('ignores idle Claude polls with two different stale observation times', () => {
  const coupled = (min: number, used: number, id = account.id, weekly = min, fable = min) => sample(min,
    { [id]: { seven_day: used, seven_day_fable: 10 } }, { [id]: { seven_day: reset, seven_day_fable: reset } },
    { [id]: { seven_day: at(weekly), seven_day_fable: at(fable) } });
  local(1, 125);
  local(11, 10);
  const stale = remote(10, 10);
  Object.assign(stale.sample, coupled(10, 10, laptop.id, -5, -10));
  const result = measure([coupled(0, 10), coupled(5, 35), coupled(15, 37)], { samples: [stale] });
  expect(result.summaries[0]!.estimate).toMatchObject({ observedPercent: 27, observedUsd: 135, usdPerFull: 500 });
});

it('keeps the first post-reset interval when a stale poll reports the old reset', () => {
  const boundary = at(10), next = boundary + WEEK_MS;
  const rolled = { ...reading(11, 0, next), observed: { desktop: { seven_day: at(9) } } };
  const stale = remote(12, 80);
  Object.assign(stale.sample, reading(12, 80, boundary + 3000, laptop.id), { observed: { laptop: { seven_day: at(8) } } });
  local(9, 20);
  local(13, 5);
  const result = measure([reading(0, 80, boundary), rolled, reading(15, 5, next)], { samples: [stale] });
  expect(result.summaries[0]?.estimate).toMatchObject({ observedPercent: 5, observedUsd: 5 });
});

it('skips a partial interval that began before the precise ClickHouse cutoff', () => {
  local(6, 15);
  local(12, 5);
  const cached = { ...reading(7, 20), observed: { desktop: { seven_day: at(0) } } };
  const result = measure([cached, reading(10, 30), reading(15, 35)], { from: at(5) });
  expect(result.summaries[0]!.estimate).toMatchObject({ observedPercent: 5, observedUsd: 5 });
});

it.each([null, 'remote', 'local'])('counts a client log with local attribution %s once for the active account', (authIndex) => {
  const event = { ...request(1, 10), source: 'client-log' as const };
  insertReq(1, { source: event.source, provider: account.provider, model, effectiveModel: model, requestId: event.requestId, authIndex, costUsd: 10 });
  db.prepare('INSERT INTO usage_identities (key, event, row_id, source) VALUES (?, ?, ?, ?)')
    .run('client-log:1', JSON.stringify({ authIndex }), 1, event.source);
  const result = measure([reading(0, 0), reading(5, 10)], { samples: [remote(0, 0)], requests: [event] });
  expect(result.summaries[0]?.estimate.observedUsd).toBe(10);
  expect(result.remoteSpend).toHaveLength(authIndex === account.authIndex ? 0 : 1);
});

it('ignores other known logins and API keys when reporting coverage', () => {
  const unrelated = remote(5, 10);
  unrelated.sample.accounts = planAccounts([
    { ...laptop, email: 'different@example.org' },
    { ...laptop, id: 'service', authIndex: 'service', email: null, apiKey: { masked: '***', success: 0, failed: 0 } },
  ]);
  const result = measure([], { samples: [unrelated], requests: [request(1, 10), { ...request(2, 10), authIndex: 'service' }] });
  expect(result).toMatchObject({ source: 'ok', remoteSpend: [], summaries: [] });
});

it('never exports raw email or guesses a match for duplicate provider logins', () => {
  expect(JSON.stringify(accounts)).not.toContain('example.org');
  expect(planAccounts([account, laptop].map(c => ({ ...c, email: 'one@example.org' })))).toEqual({});
});

it('links remote samples and requests through separate accountLinks maps', () => {
  const result = measure([], {
    accountLinks: [{ sourceId: 'other', accounts: planAccounts([{ ...laptop, email: 'one@example.org' }]) }],
    samples: [{ sourceId: 'other', sample: reading(0, 0, reset, laptop.id) }, { sourceId: 'other', sample: reading(5, 10, reset, laptop.id) }],
    requests: [request(1, 10)],
  });
  expect(result.source).toBe('ok');
  expect(result.summaries[0]!.estimate).toMatchObject({ usdPerFull: 100, observedUsd: 10, observedPercent: 10 });
  expect(result.remoteSpend).toMatchObject([{ authIndex: 'local', costUsd: 10 }]);
});
