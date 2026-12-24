import { decodeSample, pooledTokPerSec } from './decodeSpeed';
import type { OutputTiming } from './outputTiming';

const DAY_MS = 24 * 60 * 60 * 1000;
export const HEALTH_WINDOW_MINUTES = 60;
export const HEALTH_WINDOW_MS = HEALTH_WINDOW_MINUTES * 60 * 1000;
export const HEALTH_BASELINE_DAYS = 7;
export const HEALTH_BASELINE_MS = HEALTH_BASELINE_DAYS * DAY_MS;
export const HEALTH_MIN_RECENT_DECODE_SAMPLES = 3;
export const HEALTH_MIN_BASELINE_DECODE_SAMPLES = 10;
export const HEALTH_MIN_RECENT_TTFT_SAMPLES = 3;
export const HEALTH_MIN_BASELINE_TTFT_SAMPLES = 10;
export const HEALTH_SLOW_TPS_RATIO = 0.65;
export const HEALTH_HIGH_TTFT_RATIO = 2.0;
export const HEALTH_MIN_TTFT_INCREASE_MS = 1000;
export const HEALTH_MIN_PEER_ACCOUNT_SAMPLES = 2;
const HEALTH_MIN_COHORT_BASELINE_SAMPLES = 5;
export const HTTP_TOO_MANY_REQUESTS = 429;
export const HTTP_SERVICE_UNAVAILABLE = 503;
export const HTTP_OVERLOADED = 529;

export type FailureKind = 'rate-limit' | 'overload' | 'other' | null;
export type HealthStatus = 'ok' | 'rate-limited' | 'overloaded' | 'slowdown';
export type SlowdownAttribution = 'account' | 'fleet' | 'unknown';

export interface AccountHealthRow {
  authIndex: string | null;
  attempts: number;
  rateLimited: number;
  overloaded: number;
  failed: number;
  decodeCount: number;
  tokPerSec: number | null;
  ttftCount: number;
  meanTtftMs: number | null;
  tpsRatio: number | null;
}

export interface ModelHealthRow {
  provider: string;
  model: string;
  status: HealthStatus;
  reasons: string[];
  attribution: SlowdownAttribution | null;
  recentAttempts: number;
  rateLimited: number;
  overloaded: number;
  failed: number;
  recentTokPerSec: number | null;
  baselineTokPerSec: number | null;
  tpsRatio: number | null;
  recentTtftMs: number | null;
  baselineTtftMs: number | null;
  ttftRatio: number | null;
  recentStreams: number;
  recentEstimatedStreams: number;
  recentUnmeasuredStreams: number;
  recentDecodeCount: number;
  baselineDecodeCount: number;
  lastEventAt: string;
  accounts: AccountHealthRow[];
}

export interface RateLimitHealthReport {
  computedAt: string;
  nextExpiryAt: string | null;
  windowMinutes: number;
  baselineDays: number;
  models: ModelHealthRow[];
}

export interface HealthAttemptInput {
  at: string;
  provider: string;
  model: string;
  authIndex: string | null;
  cohort?: string | null;
  stream: boolean;
  failed: boolean | null;
  statusCode: number | null;
  error: string | null;
  outputTokens: number | null;
  latencyMs: number | null;
  ttftMs: number | null;
  outputTiming?: OutputTiming | null;
}

export interface HealthBaselineInput {
  provider: string;
  model: string;
  authIndex: string | null;
  cohort?: string | null;
  decodeTokens: number;
  decodeMs: number;
  decodeCount: number;
  ttftSumMs: number;
  ttftCount: number;
  oldestBaselineAt?: string | null;
}

export function classifyFailure(failed: boolean, statusCode: number | null, error: string | null): FailureKind {
  if (!failed) return null;
  if (statusCode === HTTP_TOO_MANY_REQUESTS) return 'rate-limit';
  if (statusCode === HTTP_SERVICE_UNAVAILABLE || statusCode === HTTP_OVERLOADED) return 'overload';
  if (error && /\b(rate[_\s-]?limit|resource[_\s-]?exhausted|usage_limit_reached)\b/i.test(error)) return 'rate-limit';
  if (error && /\b(overloaded|overloaded_error|server_is_overloaded|service_unavailable)\b/i.test(error)) return 'overload';
  return 'other';
}

const emptyTimings = () => ({ decodeCount: 0, decodeTokens: 0, decodeMs: 0, ttftCount: 0, ttftSumMs: 0 });
type TimingTotals = ReturnType<typeof emptyTimings>;
const emptyTotals = () => ({ attempts: 0, rateLimited: 0, overloaded: 0, failed: 0, ...emptyTimings() });
type Totals = ReturnType<typeof emptyTotals>;
const emptyComparison = () => ({ recent: emptyTimings(), expectedTokens: 0, expectedTtftSumMs: 0, baselineDecodeCount: 0, baselineTtftCount: 0 });
type TimingComparison = ReturnType<typeof emptyComparison>;
type AccountTotals = Totals & { comparison: TimingComparison };
interface HealthGroup {
  provider: string;
  model: string;
  lastEventAt: string;
  totals: Totals;
  coverage: Pick<ModelHealthRow, 'recentStreams' | 'recentEstimatedStreams' | 'recentUnmeasuredStreams'>;
  accounts: Map<string | null, AccountTotals>;
  recentCohorts: Map<string, TimingTotals>;
  comparison: TimingComparison;
}

const keyFor = ({ provider, model }: { provider: string; model: string }) => JSON.stringify([provider, model]);
const cohortKey = ({ authIndex, cohort }: Pick<HealthBaselineInput, 'authIndex' | 'cohort'>) => JSON.stringify([authIndex, cohort ?? null]);
// Removing Z allows UTC timestamps with different fractional precision to sort in time order.
const utcKey = (at: string) => at.slice(0, -1);
const ratio = (current: number | null, baseline: number | null) => current !== null && baseline !== null ? current / baseline : null;
const throughput = (totals: TimingTotals) => pooledTokPerSec(totals.decodeTokens, totals.decodeMs, totals.decodeCount);
const meanTtft = (totals: TimingTotals) => totals.ttftCount ? totals.ttftSumMs / totals.ttftCount : null;
const ttftIncreased = (current: number | null, baseline: number | null) => current !== null && baseline !== null
  && current / baseline >= HEALTH_HIGH_TTFT_RATIO && current - baseline >= HEALTH_MIN_TTFT_INCREASE_MS;
const statusOrder: readonly HealthStatus[] = ['rate-limited', 'overloaded', 'slowdown', 'ok'];

function addComparison(match: TimingComparison, recent: TimingTotals, baseline: TimingTotals): void {
  // Apply each cohort's historical rate to its current exposure so a traffic mix shift does not trigger a slowdown.
  if (recent.decodeCount && baseline.decodeCount >= HEALTH_MIN_COHORT_BASELINE_SAMPLES && baseline.decodeMs > 0) {
    match.recent.decodeCount += recent.decodeCount;
    match.recent.decodeTokens += recent.decodeTokens;
    match.recent.decodeMs += recent.decodeMs;
    match.expectedTokens += baseline.decodeTokens / baseline.decodeMs * recent.decodeMs;
    match.baselineDecodeCount += baseline.decodeCount;
  }
  if (recent.ttftCount && baseline.ttftCount >= HEALTH_MIN_COHORT_BASELINE_SAMPLES) {
    match.recent.ttftCount += recent.ttftCount;
    match.recent.ttftSumMs += recent.ttftSumMs;
    match.expectedTtftSumMs += baseline.ttftSumMs / baseline.ttftCount * recent.ttftCount;
    match.baselineTtftCount += baseline.ttftCount;
  }
}

function slowdownAttribution(eligible: number, degraded: number): SlowdownAttribution {
  const minimumPeerAccounts = 2;
  if (eligible < minimumPeerAccounts || degraded === 0) return 'unknown';
  return degraded === eligible ? 'fleet' : 'account';
}

/** `baselinesHeldUntil`: when the caller next rereads `baselines`; no sample leaves them sooner. */
export function buildRateLimitHealth(nowMs: number, recent: readonly HealthAttemptInput[], baselines: readonly HealthBaselineInput[], baselinesHeldUntil = 0): RateLimitHealthReport {
  let oldestEventAt: string | null = null;
  let baselineExpiryMs = Infinity;
  const groups = new Map<string, HealthGroup>();
  for (const attempt of recent) {
    const { provider, model, authIndex, at, stream, failed, statusCode, error, ttftMs } = attempt;
    if (oldestEventAt === null || utcKey(at) < utcKey(oldestEventAt)) oldestEventAt = at;
    const key = keyFor(attempt);
    let group = groups.get(key);
    if (!group) {
      group = { provider, model, lastEventAt: at, totals: emptyTotals(), accounts: new Map(), recentCohorts: new Map(), comparison: emptyComparison(),
        coverage: { recentStreams: 0, recentEstimatedStreams: 0, recentUnmeasuredStreams: 0 } };
      groups.set(key, group);
    }
    if (utcKey(at) > utcKey(group.lastEventAt)) group.lastEventAt = at;
    let account = group.accounts.get(authIndex);
    if (!account) {
      account = { ...emptyTotals(), comparison: emptyComparison() };
      group.accounts.set(authIndex, account);
    }
    const failure = classifyFailure(failed === true, statusCode, error);
    const sample = decodeSample(attempt);
    const decode = sample?.basis === 'measured' ? sample : null;
    const successfulStream = stream && failed === false;
    const timings = successfulStream && ttftMs !== null && Number.isFinite(ttftMs) && ttftMs > 0;
    if (successfulStream) {
      group.coverage.recentStreams++;
      if (attempt.outputTiming == null) group.coverage.recentEstimatedStreams++;
      else if (!decode) group.coverage.recentUnmeasuredStreams++;
    }
    for (const totals of [group.totals, account]) {
      totals.attempts++;
      if (failed) totals.failed++;
      if (failure === 'rate-limit') totals.rateLimited++;
      if (failure === 'overload') totals.overloaded++;
    }
    if (timings || decode) {
      const key = cohortKey(attempt);
      const cohort = group.recentCohorts.get(key) ?? emptyTimings();
      group.recentCohorts.set(key, cohort);
      for (const totals of [group.totals, account, cohort]) {
        if (timings) { totals.ttftCount++; totals.ttftSumMs += ttftMs; }
        if (decode) { totals.decodeCount++; totals.decodeTokens += decode.tokens; totals.decodeMs += decode.ms; }
      }
    }
  }
  for (const b of baselines) {
    const group = groups.get(keyFor(b));
    if (!group || b.authIndex === null) continue;
    if (b.oldestBaselineAt) {
      const expiryMs = Date.parse(b.oldestBaselineAt) + HEALTH_BASELINE_MS + HEALTH_WINDOW_MS;
      if (Number.isFinite(expiryMs)) baselineExpiryMs = Math.min(baselineExpiryMs, expiryMs);
    }
    const recent = group.recentCohorts.get(cohortKey(b));
    const account = group.accounts.get(b.authIndex);
    if (!recent || !account) continue;
    addComparison(group.comparison, recent, b);
    addComparison(account.comparison, recent, b);
  }

  const models: ModelHealthRow[] = [...groups.values()].map((group) => {
    const { provider, model, lastEventAt, totals, comparison } = group;
    const { recent, baselineDecodeCount, baselineTtftCount, expectedTokens, expectedTtftSumMs } = comparison;
    const baselineTokPerSec = baselineDecodeCount >= HEALTH_MIN_BASELINE_DECODE_SAMPLES ? pooledTokPerSec(expectedTokens, recent.decodeMs) : null;
    const baselineTtftMs = baselineTtftCount >= HEALTH_MIN_BASELINE_TTFT_SAMPLES ? expectedTtftSumMs / recent.ttftCount : null;
    const { attempts: recentAttempts, rateLimited, overloaded, failed } = totals;
    const speedSamples = baselineTokPerSec === null ? totals : recent;
    const recentTokPerSec = throughput(speedSamples);
    const recentTtftMs = meanTtft(baselineTtftMs === null ? totals : recent);
    const tpsRatio = recent.decodeCount >= HEALTH_MIN_RECENT_DECODE_SAMPLES ? ratio(recentTokPerSec, baselineTokPerSec) : null;
    const ttftRatio = recent.ttftCount >= HEALTH_MIN_RECENT_TTFT_SAMPLES ? ratio(recentTtftMs, baselineTtftMs) : null;
    const pooledSpeedDrop = tpsRatio !== null && tpsRatio <= HEALTH_SLOW_TPS_RATIO;
    const pooledTtftSpike = ttftRatio !== null && ttftIncreased(recentTtftMs, baselineTtftMs);

    const speed = { eligible: 0, degraded: 0, slowAccounts: 0, worstRatio: Infinity };
    const ttft = { eligible: 0, degraded: 0, slowAccounts: 0, worstRatio: 0 };
    const accounts = [...group.accounts].map(([authIndex, a]): AccountHealthRow => {
      const { attempts, rateLimited, overloaded, failed, decodeCount, ttftCount } = a;
      const tokPerSec = throughput(a);
      const meanTtftMs = meanTtft(a);
      const match = a.comparison;
      const tpsRatio = match.expectedTokens > 0 ? match.recent.decodeTokens / match.expectedTokens : null;
      const ownTtft = meanTtft(match.recent);
      const ownBaseTtft = match.recent.ttftCount ? match.expectedTtftSumMs / match.recent.ttftCount : null;
      const ownTtftRatio = ratio(ownTtft, ownBaseTtft);
      const speedSlowed = tpsRatio !== null && tpsRatio <= HEALTH_SLOW_TPS_RATIO;
      const ttftSlowed = ownTtftRatio !== null && ttftIncreased(ownTtft, ownBaseTtft);
      if (authIndex !== null && match.recent.decodeCount >= HEALTH_MIN_PEER_ACCOUNT_SAMPLES && tpsRatio !== null) {
        speed.eligible++;
        if (speedSlowed) speed.degraded++;
      }
      if (authIndex !== null && match.recent.ttftCount >= HEALTH_MIN_PEER_ACCOUNT_SAMPLES && ownTtftRatio !== null) {
        ttft.eligible++;
        if (ttftSlowed) ttft.degraded++;
      }
      if (authIndex !== null && speedSlowed && match.recent.decodeCount >= HEALTH_MIN_RECENT_DECODE_SAMPLES) {
        speed.slowAccounts++;
        speed.worstRatio = Math.min(speed.worstRatio, tpsRatio);
      }
      if (authIndex !== null && ttftSlowed && match.recent.ttftCount >= HEALTH_MIN_RECENT_TTFT_SAMPLES) {
        ttft.slowAccounts++;
        ttft.worstRatio = Math.max(ttft.worstRatio, ownTtftRatio);
      }
      return { authIndex, attempts, rateLimited, overloaded, failed, decodeCount, tokPerSec, ttftCount, meanTtftMs, tpsRatio };
    }).sort((a, b) => (b.rateLimited + b.overloaded) - (a.rateLimited + a.overloaded)
      || (a.tokPerSec ?? Infinity) - (b.tokPerSec ?? Infinity) || b.attempts - a.attempts);

    const accountSpeedDrop = baselineDecodeCount >= HEALTH_MIN_BASELINE_DECODE_SAMPLES && speed.slowAccounts > 0;
    const accountTtftSpike = baselineTtftCount >= HEALTH_MIN_BASELINE_TTFT_SAMPLES && ttft.slowAccounts > 0;
    const speedDrop = pooledSpeedDrop || accountSpeedDrop;
    const ttftSpike = pooledTtftSpike || accountTtftSpike;
    const status = rateLimited ? 'rate-limited' : overloaded ? 'overloaded' : speedDrop || ttftSpike ? 'slowdown' : 'ok';
    const reasons: string[] = [];
    if (rateLimited) reasons.push(`${rateLimited} rate limit${rateLimited === 1 ? '' : 's'}`);
    if (overloaded) reasons.push(`${overloaded} overload${overloaded === 1 ? '' : 's'}`);
    if (pooledSpeedDrop) reasons.push(`Speed down ${Math.round((1 - tpsRatio) * 100)}% vs ${HEALTH_BASELINE_DAYS}d baseline`);
    else if (accountSpeedDrop) reasons.push(`${speed.slowAccounts} account${speed.slowAccounts === 1 ? '' : 's'} speed down ${Math.round((1 - speed.worstRatio) * 100)}% vs ${HEALTH_BASELINE_DAYS}d baseline`);
    if (pooledTtftSpike) reasons.push(`First token ${ttftRatio.toFixed(1)}× slower than ${HEALTH_BASELINE_DAYS}d baseline`);
    else if (accountTtftSpike) reasons.push(`${ttft.slowAccounts} account${ttft.slowAccounts === 1 ? '' : 's'} first token ${ttft.worstRatio.toFixed(1)}× slower than ${HEALTH_BASELINE_DAYS}d baseline`);

    const speedAttr = speedDrop ? slowdownAttribution(speed.eligible, speed.degraded) : null;
    const ttftAttr = ttftSpike ? slowdownAttribution(ttft.eligible, ttft.degraded) : null;
    const attribution = speedAttr === 'account' || ttftAttr === 'account' ? 'account'
      : speedAttr === 'fleet' || ttftAttr === 'fleet' ? 'fleet' : speedAttr ?? ttftAttr;
    return { provider, model, status, reasons, attribution, ...group.coverage,
      recentAttempts, rateLimited, overloaded, failed, recentTokPerSec, baselineTokPerSec, tpsRatio,
      recentTtftMs, baselineTtftMs, ttftRatio, recentDecodeCount: speedSamples.decodeCount, baselineDecodeCount, lastEventAt, accounts };
  });
  models.sort((a, b) => statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status)
    || b.recentAttempts - a.recentAttempts || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  const recentExpiryMs = oldestEventAt ? Date.parse(oldestEventAt) + HEALTH_WINDOW_MS : NaN;
  const nextExpiryMs = Math.min(Number.isFinite(recentExpiryMs) ? recentExpiryMs : Infinity, Math.max(baselineExpiryMs, baselinesHeldUntil));
  const nextExpiryAt = Number.isFinite(nextExpiryMs) ? new Date(nextExpiryMs).toISOString() : null;
  return { computedAt: new Date(nowMs).toISOString(), nextExpiryAt, windowMinutes: HEALTH_WINDOW_MINUTES, baselineDays: HEALTH_BASELINE_DAYS, models };
}
