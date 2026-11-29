import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { EVERY_REQUEST } from '@shared/activityScope';
import { HEALTH_BASELINE_DAYS, HEALTH_WINDOW_MS } from '@shared/rateLimitHealth';
import { queryRateLimitHealth } from './rateLimitHealth';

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

function add(at: string, fields: Record<string, unknown> = {}, count = 1) {
  const event = {
    at, provider: 'claude', model: 'alias-a', effectiveModel: 'opus', authIndex: 'a', client: 'cli',
    stream: true, failed: false, ttftMs: 1_000, latencyMs: 2_000, outputTokens: 100, ...fields,
  };
  const insert = db.prepare('INSERT INTO requests VALUES (?, ?)');
  for (let i = 0; i < count; i++) insert.run(localDay(Date.parse(at)), JSON.stringify(event));
}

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

it('keeps matching account baselines when proxy traffic shifts to a steady slower account', () => {
  add(prior, {}, 15);
  add(prior, { authIndex: 'b', outputTokens: 20 }, 5);
  add(recent, {}, 2);
  add(recent, { authIndex: 'b', outputTokens: 20 }, 8);
  expect(queryRateLimitHealth(db, EVERY_REQUEST, now).models).toMatchObject([
    { status: 'slowdown', baselineTokPerSec: 80, attribution: 'unknown' },
  ]);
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
