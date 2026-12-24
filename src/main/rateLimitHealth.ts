import { normalizeScope, type ActivityScope } from '@shared/activityScope';
import { normalizeOutputTiming } from '@shared/outputTiming';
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
const successfulStream = `NOT ${failed} AND ${stream}`;
const ttft = `${successfulStream} AND ${positive('ttftMs')}`;
const sampleTokens = 'outputTiming.sampleTokens';
const sampleMs = 'outputTiming.sampleMs';
const decode = `${successfulStream} AND ${positive(sampleTokens)} AND ${positive(sampleMs)}`;
type AttemptRow = Omit<HealthAttemptInput, 'stream' | 'failed' | 'outputTiming'> & { stream: number; failed: number | null; outputTiming: string | null };
type BaselineRow = {
  provider: string;
  model: string;
  authIndex: string | null;
  cohort: string;
  decodeTokens: number | null;
  decodeMs: number | null;
  ttftMs: number | null;
  atKey: string;
};

/** Holding a seven-day baseline this long moves it by at most 0.05%. */
export const HEALTH_BASELINE_HOLD_MS = 5 * 60_000;
type HeldBaseline = { groups: HealthBaselineInput[]; at: number; oldestId: number | null; newestId: number };

/** Baselines by scope, so live refreshes read only the recent window. Deleted or replaced requests drop them. */
export class HealthBaselines {
  private held = new Map<string, HeldBaseline>();

  get(db: Db, scope: string, nowMs: number, load: () => HealthBaselineInput[]): HeldBaseline {
    const { oldestId, newestId } = db.prepare(`SELECT (SELECT min(rowid) FROM main.requests) AS oldestId,
      (SELECT coalesce(max(rowid), 0) FROM main.requests) AS newestId`).get() as Pick<HeldBaseline, 'oldestId' | 'newestId'>;
    for (const [key, h] of this.held) {
      if (h.oldestId !== oldestId || h.newestId > newestId || nowMs < h.at || nowMs >= h.at + HEALTH_BASELINE_HOLD_MS) this.held.delete(key);
    }
    let baseline = this.held.get(scope);
    if (!baseline) this.held.set(scope, baseline = { groups: load(), at: nowMs, oldestId, newestId });
    return baseline;
  }

  clear(): void { this.held.clear(); }
}

export function queryRateLimitHealth(db: Db, scope: ActivityScope, nowMs = Date.now(), held?: HealthBaselines): RateLimitHealthReport {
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

  const [rows, baselines, heldUntil] = db.transaction(() => {
    const recentFields = ['authIndex', 'statusCode', 'error'].map((name) => `${field(name)} AS ${name}`);
    const timings = ['outputTokens', 'latencyMs', 'ttftMs'].map((name) => `CASE WHEN ${positive(name)} THEN ${field(name)} END AS ${name}`);
    const recent = db.prepare(`SELECT ${at} AS at, ${dimensions}, ${[...recentFields, ...timings].join(', ')},
      CASE WHEN ${fieldType('outputTiming')} IS 'object' THEN ${field('outputTiming')} END AS outputTiming,
      ${cohort} AS cohort, ${stream} AS stream, ${failed} AS failed
      FROM requests WHERE ${where} AND (${atKey}) BETWEEN ? AND ?`)
      .all(recentDays.from, recentDays.to, ...params, recentFromKey, nowKey) as AttemptRow[];
    if (!held) return [recent, readBaselines(), 0] as const;
    const baseline = held.get(db, JSON.stringify([clause?.sql, params]), nowMs, readBaselines);
    return [recent, baseline.groups, baseline.at + HEALTH_BASELINE_HOLD_MS] as const;
  })();

  function readBaselines(): HealthBaselineInput[] {
    // Stream and group in JS: SQLite GROUP BY would sort every baseline row in a temp B-tree.
    const baselineRows = db.prepare(`SELECT ${dimensions}, ${field('authIndex')} AS authIndex, ${cohort} AS cohort,
      CASE WHEN ${decode} THEN ${field(sampleTokens)} END AS decodeTokens,
      CASE WHEN ${decode} THEN ${field(sampleMs)} END AS decodeMs,
      CASE WHEN ${ttft} THEN ${field('ttftMs')} END AS ttftMs,
      ${atKey} AS atKey
      FROM requests WHERE ${where} AND (${atKey}) >= ? AND (${atKey}) < ? AND ((${ttft}) OR (${decode}))`)
      .iterate(baselineDays.from, baselineDays.to, ...params, baselineFromKey, recentFromKey) as Iterable<BaselineRow>;
    const groups = new Map<string, HealthBaselineInput>();
    for (const row of baselineRows) {
      const key = JSON.stringify([row.provider, row.model, row.authIndex, row.cohort]);
      const atZ = `${row.atKey}Z`;
      let group = groups.get(key);
      if (!group) {
        group = {
          provider: row.provider, model: row.model, authIndex: row.authIndex, cohort: row.cohort,
          decodeTokens: 0, decodeMs: 0, decodeCount: 0, ttftSumMs: 0, ttftCount: 0, oldestBaselineAt: atZ,
        };
        groups.set(key, group);
      } else if (atZ < group.oldestBaselineAt!) {
        group.oldestBaselineAt = atZ;
      }
      if (row.decodeTokens !== null && row.decodeMs !== null) {
        group.decodeTokens += row.decodeTokens;
        group.decodeMs += row.decodeMs;
        group.decodeCount += 1;
      }
      if (row.ttftMs !== null) {
        group.ttftSumMs += row.ttftMs;
        group.ttftCount += 1;
      }
    }
    return [...groups.values()];
  }

  const attempts = rows.map(({ outputTiming, ...row }) => ({
    ...row, stream: row.stream === 1, failed: row.failed === null ? null : row.failed === 1,
    outputTiming: outputTiming === null ? null : normalizeOutputTiming(JSON.parse(outputTiming)),
  }));
  return buildRateLimitHealth(nowMs, attempts, baselines, heldUntil);
}
