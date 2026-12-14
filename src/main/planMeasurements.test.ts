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

it('never exports raw email or guesses a match for duplicate provider logins', () => {
  expect(JSON.stringify(accounts)).not.toContain('example.org');
  expect(planAccounts([account, laptop].map(c => ({ ...c, email: 'one@example.org' })))).toEqual({});
});
