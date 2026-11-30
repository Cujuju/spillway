import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { addEvent, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import type { ActivityCounts } from '@shared/types';
import { importLegacyFiles, openActivityDb, totalKey, type Db } from './activityDb';
import { rebuildRetainedTotals } from './activityMigration';
import { dailyTotals, storedTotalKey, type ActivityTotal } from './activityTotals';
import { reconcileUsage } from './usageLedger';
import { ACTIVITY_FIXTURE_REQUESTS } from './test/activityFixtureSize';
import { key, db, event, store, baseline, rows, sum, legacyPath, setDb } from './activityMigration.fixture';

it('turns a fully retained day into hourly totals that sum to its baseline', () => {
  const events = [event('2026-10-20T09:05:00Z'), event('2026-10-20T09:40:00Z', { failed: true }), event('2026-10-20T15:10:00Z')];
  events.forEach(store);
  const old = baseline(events);
  rebuildRetainedTotals(db);
  const after = rows();
  expect(after.every((t) => t.start !== undefined)).toBe(true);
  expect(after).toHaveLength(2);
  expect(sum(after)).toEqual(sum([old]));
  const identity = db.prepare('SELECT event FROM usage_identities').all() as { event: string }[];
  expect(identity.map((r) => JSON.parse(r.event).totalStart)).toEqual(events.map((e) => localHourStart(Date.parse(e.at))));
  expect(identity.map((r) => JSON.parse(r.event).latencySumMs)).toEqual(events.map((e) => e.failed ? 0 : e.latencyMs));
});

it('keeps the cost recorded at the time instead of repricing', () => {
  const events = [event('2026-10-20T09:05:00Z'), event('2026-10-20T15:10:00Z', { inputTokens: 300 })];
  events.forEach(store);
  const old = baseline(events, (t) => { t.costUsd *= 2; t.uncachedCostUsd *= 2; });
  rebuildRetainedTotals(db);
  const total = sum(rows());
  expect(total.costUsd).toBeCloseTo(old.costUsd, 12);
  expect(total.uncachedCostUsd).toBeCloseTo(old.uncachedCostUsd, 12);
});

it('keeps baselines for pruned days and for days missing requests', () => {
  const pruned = baseline([event('2026-09-01T09:05:00Z')]);
  const kept = event('2026-10-20T09:05:00Z');
  store(kept);
  const partial = baseline([kept, event('2026-10-20T11:00:00Z')]);
  rebuildRetainedTotals(db);
  expect(rows().map(storedTotalKey).sort()).toEqual([storedTotalKey(pruned), storedTotalKey(partial)].sort());
});

it('merges a day holding both a baseline and newer hourly rows', () => {
  const early = event('2026-10-29T09:05:00Z');
  const late = event('2026-10-29T18:05:00Z');
  [early, late].forEach(store);
  baseline([early]);
  const hour: ActivityTotal = { ...emptyCounts(), day: localDay(Date.parse(late.at)), start: localHourStart(Date.parse(late.at)),
    provider: late.provider, authIndex: late.authIndex, model: late.model, client: late.client, source: late.source };
  addEvent(hour, late);
  db.prepare('INSERT INTO activity_totals (key, total) VALUES (?, ?)').run(storedTotalKey(hour), JSON.stringify(hour));
  rebuildRetainedTotals(db);
  expect(rows().every((t) => t.start !== undefined)).toBe(true);
  expect(sum(rows()).requests).toBe(2);
});

it('is idempotent', () => {
  const events = [event('2026-10-20T09:05:00Z'), event('2026-10-20T15:10:00Z')];
  events.forEach(store);
  baseline(events);
  rebuildRetainedTotals(db);
  const once = rows();
  rebuildRetainedTotals(db);
  expect(rows()).toEqual(once);
});

it('keeps both fall-back hours distinct', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  const events = [event('2026-11-01T01:15:00-07:00'), event('2026-11-01T01:15:00-08:00')];
  events.forEach(store);
  const old = baseline(events);
  rebuildRetainedTotals(db);
  expect(rows().map((t) => [t.start, t.requests])).toEqual([
    [Date.parse('2026-11-01T01:00:00-07:00'), 1], [Date.parse('2026-11-01T01:00:00-08:00'), 1],
  ]);
  expect(dailyTotals(rows())).toEqual([old]);
});

it('rejects a day with misplaced requests even when the remaining requests match', () => {
  const kept = event('2026-10-20T12:00:00Z');
  const misplaced = event('2026-10-21T12:00:00Z');
  store(kept);
  store(misplaced);
  const old = baseline([kept]);
  db.prepare('UPDATE requests SET day = ?').run(old.day);
  rebuildRetainedTotals(db);
  expect(rows()).toEqual([old]);
  const identities = db.prepare('SELECT event FROM usage_identities').all() as { event: string }[];
  expect(identities.every((r) => JSON.parse(r.event).totalStart === null)).toBe(true);
});

it('normalizes legacy files before rebuilding keys and seeding identities', () => {
  const e = event('2026-10-20T12:00:00Z');
  const total = baseline([e]);
  db.exec('DELETE FROM activity_totals');
  const legacy = legacyPath();
  mkdirSync(legacy);
  const { client: _client, source: _source, ...oldEvent } = e;
  const { client: _totalClient, source: _totalSource, ...oldTotal } = total;
  writeFileSync(path.join(legacy, `${total.day}.jsonl`), JSON.stringify(oldEvent));
  writeFileSync(path.join(legacy, 'daily-totals.json'), JSON.stringify([oldTotal]));
  importLegacyFiles(db, legacy);
  expect(rows()).toEqual([expect.objectContaining({ start: localHourStart(Date.parse(e.at)), client: null, source: 'proxy', requests: 1 })]);
  const identity = db.prepare('SELECT event FROM usage_identities').get() as { event: string };
  expect(JSON.parse(identity.event).totalStart).toBe(localHourStart(Date.parse(e.at)));
});

it('rolls back an open migration and its marker on failure', () => {
  const e = event('2026-10-20T12:00:00Z');
  store(e);
  const old = baseline([e]);
  db.prepare("DELETE FROM meta WHERE key = 'retained-hours-rebuilt'").run();
  db.exec("CREATE TRIGGER reject_hours BEFORE INSERT ON activity_totals BEGIN SELECT RAISE(ABORT, 'injected migration failure'); END");
  const file = db.name;
  db.close();
  expect(() => openActivityDb(file, key)).toThrow('injected migration failure');
  // Open without migration to inspect the failed transaction.
  setDb(new (db.constructor as new (file: string) => Db)(file));
  db.pragma("cipher='chacha20'");
  db.pragma(`hexkey='${key}'`);
  expect(rows()).toEqual([old]);
  expect(db.prepare("SELECT 1 FROM meta WHERE key = 'retained-hours-rebuilt'").get()).toBeUndefined();
  db.exec('DROP TRIGGER reject_hours');
  db.close();
  setDb(openActivityDb(file, key));
  expect(rows().every((t) => t.start !== undefined)).toBe(true);
});

it('keeps removal attached to the filed baseline day after a time-zone mismatch', () => {
  const e = event('2026-10-21T12:00:00Z', { source: 'client-log', authIndex: null, upstreamId: 'moved-day' });
  store(e);
  const old = baseline([e], (t) => { t.day = '2026-10-20'; });
  db.prepare('UPDATE requests SET day = ?').run(old.day);
  rebuildRetainedTotals(db);
  const result = reconcileUsage(db, { ...e, source: 'proxy', requestId: 'proxy-moved-day', authIndex: 'a' });
  expect(result.removeKey).toBe(storedTotalKey(old));
  expect(rows()).toEqual([old]);
});

/** Encryption and bulk fixture inserts can exceed Vitest's default timeout. */
const LARGE_MIGRATION_TIMEOUT_MS = 30_000;
it('rebuilds the bulk fixture with one ordered request scan', () => {
  const requestCount = ACTIVITY_FIXTURE_REQUESTS;
  const dayCount = 30;
  const insert = db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)');
  db.transaction(() => {
    for (let day = 1; day <= dayCount; day++) {
      const e = event(new Date(2026, 8, day, 12).toISOString());
      const total = baseline([e]);
      for (const k of Object.keys(emptyCounts()) as (keyof ActivityCounts)[]) total[k] *= requestCount / dayCount;
      db.prepare('UPDATE activity_totals SET total = ? WHERE key = ?').run(JSON.stringify(total), totalKey(total));
      for (let n = 0; n < requestCount / dayCount; n++) insert.run(total.day, JSON.stringify({ ...e, requestId: `bulk-${day}-${n}` }));
    }
  })();
  const prepare = vi.spyOn(db, 'prepare');
  const started = performance.now();
  db.transaction(() => rebuildRetainedTotals(db))();
  console.info(`${requestCount} requests rebuild: ${Math.round(performance.now() - started)} ms`);
  const scans = prepare.mock.calls.filter(([sql]) => /SELECT .*FROM requests/i.test(sql));
  expect(scans).toHaveLength(1);
  prepare.mockRestore();
  expect(sum(rows()).requests).toBe(requestCount);
  expect(rows().every((t) => t.start !== undefined)).toBe(true);
}, LARGE_MIGRATION_TIMEOUT_MS);

it('removes the physical legacy key after normalizing a missing client and source', () => {
  const e = event('2026-10-20T12:00:00Z', { client: null });
  store(e);
  const total = baseline([e]);
  const { client: _client, source: _source, ...legacy } = total;
  db.prepare('UPDATE activity_totals SET key = ?, total = ?').run(`${totalKey(total)}|undefined`, JSON.stringify(legacy));
  rebuildRetainedTotals(db);
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatchObject({ start: localHourStart(Date.parse(e.at)), client: null, source: 'proxy' });
});

it.each(['requests', 'failed', 'inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'unpricedRequests'] as const)(
  'keeps the baseline when %s differs', (field) => {
    const e = event('2026-10-20T12:00:00Z');
    store(e);
    const old = baseline([e], (t) => { t[field] += 1; });
    rebuildRetainedTotals(db);
    expect(rows()).toEqual([old]);
  },
);
