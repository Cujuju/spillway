import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { EVERY_REQUEST } from '@shared/activityScope';
import { normalizeOutputTiming, OUTPUT_TIMING_VERSION } from '@shared/outputTiming';
import { HEALTH_BASELINE_DAYS, HEALTH_WINDOW_MS } from '@shared/rateLimitHealth';
import { HEALTH_BASELINE_HOLD_MS, HealthBaselines, queryRateLimitHealth } from './rateLimitHealth';

const now = new Date(2026, 10, 29, 0, 30, 0, 100).getTime();
const cutoff = now - HEALTH_WINDOW_MS;
const iso = (ms: number) => new Date(ms).toISOString();
const recent = iso(now - 1_000);
const prior = iso(cutoff - 1_000);
let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  db.exec('CREATE TABLE requests (day TEXT, event TEXT)');
});
afterEach(() => db.close());

const measured = (intervalTokens: number, firstOutputMs = 1_000, lastOutputMs = 2_000) => normalizeOutputTiming({
  version: OUTPUT_TIMING_VERSION, status: 'measured', firstOutputMs, lastOutputMs,
  intervalTokens, intervalTokenBasis: 'cumulative_usage_delta',
});

function add(at: string, fields: Record<string, unknown> = {}, count = 1, day = localDay(Date.parse(at))) {
  const event = {
    at, provider: 'claude', model: 'alias-a', effectiveModel: 'opus', authIndex: 'a', client: 'cli',
    stream: true, failed: false, ttftMs: 1_000, latencyMs: 2_000, outputTokens: 100, ...fields,
  };
  const outputTiming = measured(event.outputTokens, event.ttftMs, event.latencyMs);
  const insert = db.prepare('INSERT INTO requests VALUES (?, ?)');
  for (let i = 0; i < count; i++) insert.run(day, JSON.stringify({ ...event, outputTiming, ...fields }));
}

it.each([false, true])('uses only measured streams on both sides (measured baseline: %s)', (hasMeasuredBaseline) => {
  const DAY_MS = 24 * HEALTH_WINDOW_MS;
  for (let day = 1; day <= HEALTH_BASELINE_DAYS; day++) {
    add(iso(cutoff - day * DAY_MS), { outputTiming: undefined, outputTokens: 200 }, 2);
  }
  if (hasMeasuredBaseline) add(prior, { ttftMs: null, outputTiming: measured(100) }, 10);
  add(recent, { ttftMs: null, outputTiming: measured(50) }, 3);
  add(recent, { outputTiming: undefined, outputTokens: 200 });
  add(recent, { outputTiming: normalizeOutputTiming({ version: OUTPUT_TIMING_VERSION, status: 'single_chunk' }) });
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([{
    status: hasMeasuredBaseline ? 'slowdown' : 'ok', recentTokPerSec: 50, recentDecodeCount: 3,
    baselineTokPerSec: hasMeasuredBaseline ? 100 : null, baselineDecodeCount: hasMeasuredBaseline ? 10 : 0,
    tpsRatio: hasMeasuredBaseline ? 0.5 : null,
    recentStreams: 5, recentEstimatedStreams: 1, recentUnmeasuredStreams: 1,
  }]);
});

it('separates recent and baseline attempts at UTC fractional boundaries across local midnight', () => {
  const boundary = iso(cutoff).slice(0, -5);
  const upper = iso(now).slice(0, -5);
  add(`${boundary}.099999999Z`, {}, 9);
  add(`${boundary}Z`);
  add(`${boundary}.100000001Z`, { outputTokens: 40 });
  add(`${boundary}.1Z`, { outputTokens: 40 });
  add(`${upper}.1Z`, { outputTokens: 40 });
  add(`${upper}.100000001Z`, { failed: true, statusCode: 429 });
  add(`${upper}Z`, { outputTokens: 40 });
  const report = queryRateLimitHealth(db, EVERY_REQUEST, now);
  expect(report.nextExpiryAt).toBe(iso(now));
  expect(report.models).toMatchObject([{
    lastEventAt: `${upper}.1Z`, status: 'slowdown', recentAttempts: 4, rateLimited: 0,
    recentDecodeCount: 4, baselineDecodeCount: 10, recentTokPerSec: 40, baselineTokPerSec: 100,
  }]);
});

it('excludes samples earlier on the local day that starts the baseline', () => {
  const evening = new Date(2026, 10, 29, 18).getTime();
  const baselineStart = evening - HEALTH_WINDOW_MS - HEALTH_BASELINE_DAYS * 24 * HEALTH_WINDOW_MS;
  add(iso(baselineStart - 4 * HEALTH_WINDOW_MS), {}, 10);
  add(iso(evening), { outputTokens: 40 }, 3);
  expect(queryRateLimitHealth(db, EVERY_REQUEST, evening).models).toMatchObject([
    { status: 'ok', baselineDecodeCount: 0, baselineTokPerSec: null, attribution: null },
  ]);
  add(iso(baselineStart), {}, 10);
  expect(queryRateLimitHealth(db, EVERY_REQUEST, evening).models[0]?.baselineDecodeCount).toBe(10);
});

it('schedules the oldest eligible baseline sample before the oldest recent event', () => {
  const MINUTE_MS = 60_000;
  const baselineStart = cutoff - HEALTH_BASELINE_DAYS * 24 * HEALTH_WINDOW_MS;
  const oldestBaseline = baselineStart + MINUTE_MS;
  add(iso(oldestBaseline - 1), { stream: false });
  add(iso(oldestBaseline).replace('.100Z', '.1Z'), { outputTokens: 0 });
  add(iso(oldestBaseline + 1));
  add(iso(now - 10 * MINUTE_MS));
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now)).toMatchObject({ nextExpiryAt: iso(now + MINUTE_MS) });
});

it('holds the baseline between live refreshes while new requests still count', () => {
  const held = new HealthBaselines();
  const read = (at = now) => queryRateLimitHealth(db, EVERY_REQUEST, at, held).models[0];
  add(prior, {}, 10);
  add(recent, { outputTokens: 40 }, 3);
  expect(read()).toMatchObject({ status: 'slowdown', recentAttempts: 3, baselineDecodeCount: 10 });
  add(prior, {}, 10);
  add(recent, { failed: true, statusCode: 429 });
  expect(read(now + HEALTH_BASELINE_HOLD_MS - 1)).toMatchObject({ status: 'rate-limited', recentAttempts: 4, baselineDecodeCount: 10 });
  expect(read(now + HEALTH_BASELINE_HOLD_MS)).toMatchObject({ baselineDecodeCount: 20 });
  expect(queryRateLimitHealth(db, { accounts: ['b'], clients: null }, now, held).models).toEqual([]);
});

it('drops a held baseline once requests are deleted', () => {
  const held = new HealthBaselines();
  const count = () => queryRateLimitHealth(db, EVERY_REQUEST, now, held).models[0]?.baselineDecodeCount;
  add(prior, {}, 12);
  add(recent, {}, 3);
  expect(count()).toBe(12);
  db.exec('DELETE FROM requests WHERE rowid <= 2');
  expect(count()).toBe(10);
  db.exec('DELETE FROM requests');
  add(recent, {}, 3);
  expect(count()).toBe(0);
});

it('does not ask for a refresh before a held baseline is read again', () => {
  const MINUTE_MS = 60_000;
  const held = new HealthBaselines();
  add(iso(cutoff - HEALTH_BASELINE_DAYS * 24 * HEALTH_WINDOW_MS + MINUTE_MS));
  add(iso(now - 10 * MINUTE_MS));
  for (const at of [now, now + 2 * MINUTE_MS]) {
    expect(queryRateLimitHealth(db, EVERY_REQUEST, at, held).nextExpiryAt).toBe(iso(now + HEALTH_BASELINE_HOLD_MS));
  }
});

it('keeps matching account baselines when proxy traffic shifts to a steady slower account', () => {
  add(prior, {}, 15);
  add(prior, { authIndex: 'b', outputTokens: 20 }, 5);
  add(recent, {}, 2);
  add(recent, { authIndex: 'b', outputTokens: 20 }, 8);
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([
    { status: 'ok', baselineTokPerSec: 36, tpsRatio: 1, attribution: null },
  ]);
});

it('keeps unattributed streams and failures visible without comparing unknown accounts', () => {
  add(prior, { authIndex: null }, 10);
  add(recent, { authIndex: null, outputTokens: 20 }, 3);
  add(recent, { authIndex: null, failed: true, statusCode: 503, error: 'rate limit' });
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([{
    status: 'overloaded', overloaded: 1, recentAttempts: 4, recentDecodeCount: 3, recentTokPerSec: 20,
    baselineTokPerSec: null, tpsRatio: null, ttftRatio: null, reasons: ['1 overload'],
  }]);
});

it.each([
  { reasoningEffort: 'high' }, { tier: 'flex' }, { upstreamTransport: 'websocket' },
])('matches a change in workload or route %j within the same account', (cohort) => {
  const slower = { ...cohort, outputTokens: 20, ttftMs: 4_000, latencyMs: 6_000 };
  add(prior, {}, 15);
  add(prior, slower, 5);
  add(recent, {}, 2);
  add(recent, slower, 8);
  add(recent, { ...cohort, tier: 'fast', upstreamTransport: 'http', reasoningEffort: 'medium', outputTokens: 1 }, 20);
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([{
    status: 'ok', recentAttempts: 30, recentDecodeCount: 10, baselineDecodeCount: 20,
    recentTokPerSec: 20, baselineTokPerSec: 20, tpsRatio: 1, ttftRatio: 1, accounts: [{ tpsRatio: 1 }],
  }]);
});

it('requires explicit success and numeric timings on both sides of the comparison', () => {
  for (const at of [prior, recent]) {
    add(at, { failed: undefined }, 10);
    add(at, { failed: null }, 10);
    add(at, { outputTokens: true }, 10);
  }
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([{
    status: 'ok', recentDecodeCount: 0, baselineDecodeCount: 0, recentTokPerSec: null, baselineTokPerSec: null,
  }]);
});

it.each([[1_000, 'account'], [3_000, 'fleet']] as const)('uses per-account TTFT baselines when peer TTFT is %s ms', (peerTtft, attribution) => {
  add(prior, {}, 5);
  add(prior, { authIndex: 'b' }, 5);
  add(recent, { ttftMs: 3_000, latencyMs: 4_000 }, 2);
  add(recent, { authIndex: 'b', ttftMs: peerTtft, latencyMs: peerTtft + 1_000 }, 2);
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([{ status: 'slowdown', tpsRatio: 1, attribution }]);
});

it.each([[100, 'account'], [60, 'fleet']] as const)('uses scoped proxy timings and attributes peers at %s t/s to %s', (peerTokens, attribution) => {
  add(prior, {}, 5);
  add(prior, { authIndex: 'b' }, 5);
  add(prior, { stream: false, ttftMs: 9_000, latencyMs: 10_000 }, 2);
  add(prior, { stream: 1, outputTokens: 1 }, 2);
  add(prior, { source: 'client-log', outputTokens: 1 }, 2);
  add(prior, { client: 'other', outputTokens: 1 });
  add(recent, { outputTokens: 40 }, 3);
  add(recent, { model: 'alias-b', authIndex: 'b', outputTokens: peerTokens }, 2);
  add(recent, { stream: false, ttftMs: 9_000, latencyMs: 10_000 });
  add(recent, { failed: true, statusCode: 429 });
  add(recent, { failed: true, statusCode: 529 });
  add(recent, { source: 'client-log', failed: true, statusCode: 429 });
  add(recent, { authIndex: 'c', failed: true, statusCode: 429 });
  add(recent, { client: 'other', failed: true, statusCode: 429 });
  add(recent, { effectiveModel: null, model: 'sonnet' });
  const models = queryRateLimitHealth(db, { clients: ['cli'], accounts: ['a', 'b'] }, now).models;
  expect(models).toMatchObject([{
    model: 'opus', status: 'rate-limited', recentAttempts: 8, failed: 2, rateLimited: 1, overloaded: 1,
    recentDecodeCount: 5, baselineDecodeCount: 10, attribution, recentTtftMs: 1_000, baselineTtftMs: 1_000,
    accounts: [{ authIndex: 'a', ttftCount: 3, tpsRatio: 0.4 }, { authIndex: 'b', tokPerSec: peerTokens }],
  }, { model: 'sonnet', status: 'ok', recentAttempts: 1 }]);
});

it('includes recent and baseline rows whose stored day was recorded in another time zone', () => {
  const HOUR_MS = 3_600_000;
  const MINUTE_MS = 60_000;
  const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const noon = new Date(2026, 10, 29, 12, 30, 0).getTime();
  const recentCutoff = noon - HEALTH_WINDOW_MS;
  const baselineStart = recentCutoff - HEALTH_BASELINE_DAYS * 24 * HEALTH_WINDOW_MS;
  const recentAt = noon - 10 * MINUTE_MS;
  const otherZoneDay = (ms: number) => {
    const west = utcDay(ms - 12 * HOUR_MS);
    return west !== localDay(ms) ? west : utcDay(ms + 14 * HOUR_MS);
  };
  const baselineWest = utcDay(baselineStart + 10 * MINUTE_MS - 12 * HOUR_MS);
  const [baselineAt, baselineDay] = baselineWest < localDay(baselineStart)
    ? [baselineStart + 10 * MINUTE_MS, baselineWest]
    : [recentCutoff - 10 * MINUTE_MS, utcDay(recentCutoff - 10 * MINUTE_MS + 14 * HOUR_MS)];
  add(iso(baselineAt), {}, 10, baselineDay);
  add(iso(recentAt), { outputTokens: 40 }, 3, otherZoneDay(recentAt));
  add(iso(recentAt), { failed: true, statusCode: 429 }, 1, otherZoneDay(recentAt));
  expect(queryRateLimitHealth(db, EVERY_REQUEST, noon).models).toMatchObject([{
    status: 'rate-limited', recentAttempts: 4, rateLimited: 1,
    recentDecodeCount: 3, baselineDecodeCount: 10, recentTokPerSec: 40, baselineTokPerSec: 100,
  }]);
});

it('reads recent and baseline rows without building a temp B-tree', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { openActivityDb } = await import('./activityDb');
  const { queryPlan, traceActivitySql } = await import('./activitySql.fixture');
  const dir = mkdtempSync(path.join(tmpdir(), 'spillway-health-eqp-'));
  const key = 'ab'.repeat(32);
  const full = openActivityDb(path.join(dir, 'activity.db'), key);
  try {
    for (const scope of [EVERY_REQUEST, { accounts: ['a', 'b'], clients: ['cli'] }]) {
      const { reads } = traceActivitySql(full, key, (traced) => { queryRateLimitHealth(traced, scope, now); });
      const requestReads = reads.filter((sql) => /\bFROM requests\b/.test(sql));
      expect(requestReads).toHaveLength(2);
      for (const sql of requestReads) expect(queryPlan(full, sql).join('\n')).not.toContain('TEMP B-TREE');
    }
  } finally {
    full.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
