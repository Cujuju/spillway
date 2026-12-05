import { expect, it } from 'vitest';
import { normalizeOutputTiming, OUTPUT_TIMING_VERSION } from './outputTiming';
import { buildRateLimitHealth, classifyFailure, type HealthAttemptInput, type HealthBaselineInput } from './rateLimitHealth';

const now = Date.parse('2026-11-29T00:30:00.000Z');
const measured = (intervalTokens = 100, sampleMs = 1_000) => normalizeOutputTiming({
  version: OUTPUT_TIMING_VERSION, status: 'measured', firstOutputMs: 0, lastOutputMs: sampleMs,
  intervalTokens, intervalTokenBasis: 'cumulative_usage_delta',
});
const sample: HealthAttemptInput = {
  at: new Date(now).toISOString(), provider: 'claude', model: 'opus', authIndex: 'a',
  stream: true, failed: false, statusCode: null, error: null, outputTokens: 100, latencyMs: 2_000, ttftMs: 1_000,
  outputTiming: measured(),
};
const history = (authIndex: string, count: number, tokPerSec = 100): HealthBaselineInput => ({
  provider: 'claude', model: 'opus', authIndex, decodeTokens: count * tokPerSec, decodeMs: count * 1_000,
  decodeCount: count, ttftSumMs: count * 1_000, ttftCount: count,
});
const baseline = history('a', 10);
const attempts = (count: number, patch: Partial<HealthAttemptInput> = {}) => Array.from({ length: count }, () => ({ ...sample, ...patch }));
const row = (recent: HealthAttemptInput[], past = baseline) => buildRateLimitHealth(now, recent, [past]).models[0];

it('counts legacy streams toward coverage without using their estimated speed', () => {
  expect(row(attempts(3, { outputTiming: undefined, outputTokens: 20 }))).toMatchObject({
    status: 'ok', reasons: [], recentTokPerSec: null, baselineTokPerSec: null, tpsRatio: null,
    recentDecodeCount: 0, recentStreams: 3, recentEstimatedStreams: 3, recentUnmeasuredStreams: 0,
    accounts: [{ decodeCount: 0, tokPerSec: null, tpsRatio: null }],
  });
});

it.each([
  [{ outputTiming: measured(20) }, '1 account speed down 80% vs 7d baseline'],
  [{ ttftMs: 3_000, latencyMs: 4_000 }, '1 account first token 3.0× slower than 7d baseline'],
] as const)('detects an account slowdown hidden by a busier healthy peer (%j)', (patch, reason) => {
  const recent = [...attempts(3, patch), ...attempts(20, { authIndex: 'b' })];
  expect(buildRateLimitHealth(now, recent, [history('a', 5), history('b', 5)]).models[0])
    .toMatchObject({ status: 'slowdown', attribution: 'account', reasons: [reason] });
});

it('does not flag a traffic mix shift between steady accounts', () => {
  const past = [history('b', 5, 20), history('a', 15)];
  const recent = [...attempts(2), ...attempts(8, { authIndex: 'b', outputTiming: measured(20) })];
  expect(buildRateLimitHealth(now, recent, past).models[0])
    .toMatchObject({ status: 'ok', recentTokPerSec: 36, baselineTokPerSec: 36, tpsRatio: 1, attribution: null, accounts: [{ tpsRatio: 1 }, { tpsRatio: 1 }] });
});

it('requires peers in the same metric when decode slows and TTFT spikes', () => {
  const past = [history('a', 25), { ...history('b', 5), ttftSumMs: 5 * 4_000 }];
  const recent = [
    ...attempts(3, { outputTiming: measured(20) }),
    ...attempts(6, { authIndex: 'b', ttftMs: 4_000, latencyMs: 5_000, outputTiming: measured(0) }),
  ];
  expect(buildRateLimitHealth(now, recent, past).models[0]).toMatchObject({
    status: 'slowdown', tpsRatio: 0.2, ttftRatio: 1, attribution: 'unknown',
    accounts: [{ authIndex: 'a', meanTtftMs: 1_000, tpsRatio: 0.2 }, { authIndex: 'b', meanTtftMs: 4_000, decodeCount: 0 }],
  });
});

it('schedules the earliest baseline expiry for a model with recent activity', () => {
  const past = [
    { ...baseline, model: 'inactive', oldestBaselineAt: '2026-11-21T23:30:00.000Z' },
    { ...baseline, oldestBaselineAt: '2026-11-21T23:31:00.000Z' },
  ];
  const recent = attempts(1, { at: '2026-11-29T00:20:00.000Z' });
  expect(buildRateLimitHealth(now, recent, past)).toMatchObject({ nextExpiryAt: '2026-11-29T00:31:00.000Z' });
});

it.each([[1_000, 'account'], [3_000, 'fleet']] as const)('attributes a TTFT-only increase with peer at %s ms to %s', (peerTtft, attribution) => {
  const past = [history('a', 5), history('b', 5)];
  const recent = [...attempts(2, { ttftMs: 3_000, latencyMs: 4_000 }), ...attempts(2, { authIndex: 'b', ttftMs: peerTtft, latencyMs: peerTtft + 1_000 })];
  expect(buildRateLimitHealth(now, recent, past).models[0]).toMatchObject({ status: 'slowdown', tpsRatio: 1, attribution });
});

it.each([
  [true, 429, 'overloaded', 'rate-limit'], [true, 503, null, 'overload'], [true, 529, null, 'overload'],
  [true, 503, 'rate limit', 'overload'], [true, 529, 'rate limit', 'overload'],
  [true, null, 'Rate-limit reached', 'rate-limit'], [true, null, 'RESOURCE_EXHAUSTED', 'rate-limit'],
  [true, null, 'usage_limit_reached', 'rate-limit'], [true, null, 'overloaded_error', 'overload'],
  [true, null, 'server_is_overloaded', 'overload'], [true, null, 'service_unavailable', 'overload'],
  [true, 500, 'network timeout', 'other'], [false, 429, 'overloaded', null],
] as const)('classifies failed=%s status=%s error=%s as %s', (failed, status, error, kind) => {
  expect(classifyFailure(failed, status, error)).toBe(kind);
});

it('flags both timing signals at their inclusive thresholds', () => {
  const health = row(attempts(3, { outputTiming: measured(65), latencyMs: 3_000, ttftMs: 2_000 }));
  expect(health).toMatchObject({ status: 'slowdown', attribution: 'unknown', tpsRatio: 0.65, ttftRatio: 2 });
  expect(health?.reasons).toEqual(['Speed down 35% vs 7d baseline', 'First token 2.0× slower than 7d baseline']);
});

it.each([
  [1_000, 1_999, 'ok', null], [900, 1_800, 'ok', null], [1_000, 2_000, 'slowdown', 'unknown'],
] as const)('requires both the relative and absolute TTFT increase (%s → %s)', (past, recent, status, attribution) => {
  expect(row(attempts(3, { ttftMs: recent, latencyMs: recent + 1_000 }), { ...baseline, ttftSumMs: past * baseline.ttftCount }))
    .toMatchObject({ status, attribution });
});

it('requires enough eligible samples on each side for comparison', () => {
  const slow = { ttftMs: 3_000, latencyMs: 5_000, outputTiming: measured(100, 2_000) };
  expect(row([...attempts(2, slow), ...attempts(1, { ...slow, stream: false })]))
    .toMatchObject({ status: 'ok', recentDecodeCount: 2, recentTokPerSec: 50, tpsRatio: null, recentTtftMs: 3_000, ttftRatio: null });
  expect(row(attempts(3, slow), { ...baseline, decodeCount: 9, ttftCount: 9 }))
    .toMatchObject({ status: 'ok', baselineDecodeCount: 9, baselineTokPerSec: null, baselineTtftMs: null, tpsRatio: null, ttftRatio: null });
});

it.each([
  [2, 5, 40, 100, 'account'], [2, 5, 50, 65, 'fleet'], [1, 5, 20, 100, 'unknown'], [2, 4, 40, 100, 'unknown'],
] as const)('attributes a speed drop with %s recent and %s baseline peer samples at %s and %s t/s to %s', (count, pastCount, slow, fast, attribution) => {
  const recent = [...attempts(3, { outputTiming: measured(slow) }), ...attempts(count, { authIndex: 'b', outputTiming: measured(fast) })];
  expect(buildRateLimitHealth(now, recent, [baseline, history('b', pastCount)]).models[0])
    .toMatchObject({ status: 'slowdown', attribution });
});

it('preserves concurrent signals and sorts models and accounts by severity and activity', () => {
  const models = buildRateLimitHealth(now, [
    ...attempts(2, { provider: 'z', model: 'ok' }), ...attempts(1, { model: 'z' }), ...attempts(1, { model: 'a' }),
    ...attempts(1, { provider: 'z', model: 'a' }), ...attempts(3, { model: 'slow', outputTiming: measured(50) }),
    ...attempts(2, { model: 'over', failed: true, statusCode: 503 }),
    ...attempts(2, { authIndex: 'lim', failed: true, statusCode: 429 }),
    ...attempts(1, { authIndex: 'over', failed: true, statusCode: 529 }),
    ...attempts(3, { outputTiming: measured(20) }), ...attempts(2, { authIndex: 'b' }),
    ...attempts(5, { authIndex: null, failed: true, statusCode: 500 }),
  ], [baseline, history('b', 5), { ...baseline, model: 'slow' }]).models;
  expect(models.map((m) => [m.provider, m.model, m.status])).toEqual([
    ['claude', 'opus', 'rate-limited'], ['claude', 'over', 'overloaded'], ['claude', 'slow', 'slowdown'],
    ['z', 'ok', 'ok'], ['claude', 'a', 'ok'], ['claude', 'z', 'ok'], ['z', 'a', 'ok'],
  ]);
  expect(models[0]).toMatchObject({ failed: 8, rateLimited: 2, overloaded: 1, attribution: 'account',
    reasons: ['2 rate limits', '1 overload', 'Speed down 48% vs 7d baseline'] });
  expect(models[0]?.accounts.map((a) => a.authIndex)).toEqual(['lim', 'over', 'a', 'b', null]);
});
