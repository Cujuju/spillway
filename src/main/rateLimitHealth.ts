import { normalizeScope, type ActivityScope } from '@shared/activityScope';
import { buildRateLimitHealth, HEALTH_BASELINE_MS, HEALTH_WINDOW_MS, type HealthAttemptInput, type HealthBaselineInput, type RateLimitHealthReport } from '@shared/rateLimitHealth';
import type { Db } from './activityDb';
import { scopeClause } from './activityStore';
import { dayWindow } from './retainedTurns';

const ISO_SECONDS_LENGTH = 19;
const NANOSECOND_DIGITS = 9;
const timestampKey = (ms: number) => new Date(ms).toISOString().slice(0, -1).padEnd(ISO_SECONDS_LENGTH + 1 + NANOSECOND_DIGITS, '0');

const field = (name: string) => `json_extract(event, '$.${name}')`;
const fieldType = (name: string) => `json_type(event, '$.${name}')`;
const dimensions = `${field('provider')} AS provider, coalesce(${field('effectiveModel')}, ${field('model')}) AS model`;
const at = field('at');
// Go emits UTC RFC3339 with variable precision. Pad both sides to compare without rounding.
const atKey = `substr(${at}, 1, ${ISO_SECONDS_LENGTH}) || '.' ||
  substr(rtrim(substr(${at}, ${ISO_SECONDS_LENGTH + 2}), 'Z') || '${'0'.repeat(NANOSECOND_DIGITS)}', 1, ${NANOSECOND_DIGITS})`;
const stream = `${fieldType('stream')} IS 'true'`;
const failed = `CASE ${fieldType('failed')} WHEN 'true' THEN 1 WHEN 'false' THEN 0 END`;
const cohort = `json_array(${['reasoningEffort', 'tier', 'upstreamTransport'].map(field).join(', ')})`;
const observed = `coalesce(${field('source')}, 'proxy') != 'client-log'`;
const positive = (name: string) => `${fieldType(name)} IN ('integer', 'real') AND ${field(name)} > 0 AND ${field(name)} <= ${Number.MAX_VALUE}`;
const ttft = `NOT ${failed} AND ${stream} AND ${positive('ttftMs')}`;
const decode = `${ttft} AND ${positive('outputTokens')} AND ${positive('latencyMs')} AND ${field('latencyMs')} > ${field('ttftMs')}`;
const sum = (value: string, where: string) => `total(${value}) FILTER (WHERE ${where})`;
type AttemptRow = Omit<HealthAttemptInput, 'stream' | 'failed'> & { stream: number; failed: number | null };

export function queryRateLimitHealth(db: Db, scope: ActivityScope, nowMs = Date.now()): RateLimitHealthReport {
  const recentFrom = nowMs - HEALTH_WINDOW_MS;
  const baselineFrom = recentFrom - HEALTH_BASELINE_MS;
  const baselineFromKey = timestampKey(baselineFrom);
  const recentFromKey = timestampKey(recentFrom);
  const nowKey = timestampKey(nowMs);
  const recentDays = dayWindow(recentFrom, nowMs);
  const baselineDays = dayWindow(baselineFrom, recentFrom);
  const clause = scopeClause(normalizeScope(scope));
  const where = `day BETWEEN ? AND ? AND ${observed}${clause ? ` AND ${clause.sql}` : ''}`;
  const params = clause?.params ?? [];

  const [rows, baselines] = db.transaction(() => {
    const recentFields = ['authIndex', 'statusCode', 'error'].map((name) => `${field(name)} AS ${name}`);
    const timings = ['outputTokens', 'latencyMs', 'ttftMs'].map((name) => `CASE WHEN ${positive(name)} THEN ${field(name)} END AS ${name}`);
    const recent = db.prepare(`SELECT ${at} AS at, ${dimensions}, ${[...recentFields, ...timings].join(', ')},
      ${cohort} AS cohort, ${stream} AS stream, ${failed} AS failed
      FROM requests WHERE ${where} AND (${atKey}) BETWEEN ? AND ?`)
      .all(recentDays.from, recentDays.to, ...params, recentFromKey, nowKey) as AttemptRow[];
    const baseline = db.prepare(`SELECT ${dimensions}, ${field('authIndex')} AS authIndex, ${cohort} AS cohort,
      ${sum(field('outputTokens'), decode)} AS decodeTokens,
      ${sum(`${field('latencyMs')} - ${field('ttftMs')}`, decode)} AS decodeMs,
      count(*) FILTER (WHERE ${decode}) AS decodeCount,
      ${sum(field('ttftMs'), ttft)} AS ttftSumMs,
      count(*) FILTER (WHERE ${ttft}) AS ttftCount,
      min(${atKey}) FILTER (WHERE ${ttft}) || 'Z' AS oldestBaselineAt
      FROM requests WHERE ${where} AND (${atKey}) >= ? AND (${atKey}) < ? GROUP BY provider, model, authIndex, cohort`)
      .all(baselineDays.from, baselineDays.to, ...params, baselineFromKey, recentFromKey) as HealthBaselineInput[];
    return [recent, baseline] as const;
  })();
  const attempts = rows.map((row) => ({ ...row, stream: row.stream === 1, failed: row.failed === null ? null : row.failed === 1 }));
  return buildRateLimitHealth(nowMs, attempts, baselines);
}
