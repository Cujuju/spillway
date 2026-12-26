import { inScope, normalizeScope, type ActivityScope } from '@shared/activityScope';
import { buildRateLimitHealth, HEALTH_BASELINE_MS, HEALTH_WINDOW_MS, type HealthAttemptInput, type HealthBaselineInput, type RateLimitHealthReport } from '@shared/rateLimitHealth';
import type { Db } from './activityDb';
import { RetainedRequests, type RequestFacts } from './retainedRequests';
import { dayWindow } from './retainedTurns';

const ISO_SECONDS_LENGTH = 19;
const NANOSECOND_DIGITS = 9;
const NO_NANOSECONDS = '0'.repeat(NANOSECOND_DIGITS);

/** Go emits UTC RFC3339 with variable precision. Padding every time to nanoseconds compares them without rounding. */
const timestampKey = (at: string) => {
  const end = at.endsWith('Z') ? at.length - 1 : at.length;
  return `${at.slice(0, ISO_SECONDS_LENGTH)}.${(at.slice(ISO_SECONDS_LENGTH + 1, end) + NO_NANOSECONDS).slice(0, NANOSECOND_DIGITS)}`;
};
const keyAt = (ms: number) => timestampKey(new Date(ms).toISOString());
const positive = (value: unknown): number | null => typeof value === 'number' && value > 0 && Number.isFinite(value) ? value : null;
const cohortFields = (e: RequestFacts) => [e.reasoningEffort ?? null, e.tier ?? null, e.upstreamTransport ?? null];
const cohort = (e: RequestFacts) => JSON.stringify(cohortFields(e));
const model = (e: RequestFacts) => e.effectiveModel ?? e.model;

function attempt(e: RequestFacts): HealthAttemptInput {
  return {
    at: e.at, provider: e.provider, model: model(e), authIndex: e.authIndex ?? null, cohort: cohort(e),
    stream: e.stream === true, failed: typeof e.failed === 'boolean' ? e.failed : null, statusCode: e.statusCode ?? null, error: e.error ?? null,
    outputTokens: positive(e.outputTokens), latencyMs: positive(e.latencyMs), ttftMs: positive(e.ttftMs),
    outputTiming: e.outputTiming ?? null,
  };
}

export function queryRateLimitHealth(db: Db, rawScope: ActivityScope, nowMs = Date.now(), requests = new RetainedRequests()): RateLimitHealthReport {
  const recentFrom = nowMs - HEALTH_WINDOW_MS, baselineFrom = recentFrom - HEALTH_BASELINE_MS;
  const recentDays = dayWindow(recentFrom, nowMs), baselineDays = dayWindow(baselineFrom, recentFrom);
  const scope = normalizeScope(rawScope);
  const held = db.transaction(() => requests.read(db, baselineDays.from, recentDays.to))();
  const baselineKey = keyAt(baselineFrom), recentKey = keyAt(recentFrom), nowKey = keyAt(nowMs);
  const attempts: HealthAttemptInput[] = [];
  const groups = new Map<string, HealthBaselineInput>();
  // Stored days can overlap across time zones. The exact UTC timestamp decides which window owns each request.
  for (const { day, e } of held) {
    if (e.source === 'client-log' || !inScope(scope, e)) continue;
    const baselineStream = e.failed === false && e.stream === true;
    if (!baselineStream && day < recentDays.from) continue;
    const at = timestampKey(e.at);
    if (at >= recentKey) {
      if (day >= recentDays.from && at <= nowKey) attempts.push(attempt(e));
      continue;
    }
    if (!baselineStream || day > baselineDays.to || at < baselineKey) continue;
    const tokens = positive(e.outputTiming?.sampleTokens), ms = positive(e.outputTiming?.sampleMs), ttftMs = positive(e.ttftMs);
    const decoded = tokens !== null && ms !== null;
    if (!decoded && ttftMs === null) continue;
    const key = JSON.stringify([e.provider, model(e), e.authIndex ?? null, cohortFields(e)]);
    let group = groups.get(key);
    if (!group) {
      group = {
        provider: e.provider, model: model(e), authIndex: e.authIndex ?? null, cohort: cohort(e),
        decodeTokens: 0, decodeMs: 0, decodeCount: 0, ttftSumMs: 0, ttftCount: 0, oldestBaselineAt: `${at}Z`,
      };
      groups.set(key, group);
    } else if (`${at}Z` < group.oldestBaselineAt!) group.oldestBaselineAt = `${at}Z`;
    if (decoded) { group.decodeTokens += tokens; group.decodeMs += ms; group.decodeCount++; }
    if (ttftMs !== null) { group.ttftSumMs += ttftMs; group.ttftCount++; }
  }
  return buildRateLimitHealth(nowMs, attempts, [...groups.values()]);
}
