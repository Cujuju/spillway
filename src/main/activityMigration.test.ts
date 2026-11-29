import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addEvent, emptyCounts, localDay, localHourStart } from '@shared/activityCounts';
import type { ActivityCounts, ActivityEvent } from '@shared/types';
import { importLegacyFiles, openActivityDb, openKeyed, totalKey, type Db } from './activityDb';
import { backfillRetainedDecodeTotals, rebuildRetainedTotals } from './activityMigration';
import { ActivityLog } from './activityStore';
import { addToTotals, dailyTotals, readTotals, storedTotalKey, type ActivityTotal } from './activityTotals';
import { countedUsage, identityEvent, identityKey, reconcileUsage, rememberUsage, type IdentityRow } from './usageLedger';
import { ACTIVITY_FIXTURE_REQUESTS } from './test/activityFixtureSize';

const dir = mkdtempSync(path.join(tmpdir(), 'spillway-migration-'));
const key = 'cd'.repeat(32);
let db: Db;
let sequence = 0;
const event = (at: string, patch: Partial<ActivityEvent> = {}): ActivityEvent => ({
  at, requestId: `r${sequence++}`, selectionId: null, upstreamId: null, source: 'proxy', provider: 'claude', model: 'claude-opus-5-5',
  authIndex: 'a', stream: true, failed: false, statusCode: null, error: null, latencyMs: 10, ttftMs: 1, inputTokens: 100,
  outputTokens: 20, cachedTokens: 10, cacheWriteTokens: 2, sessionId: null, movedFrom: null, userAgent: null, client: 'cli', ...patch,
});
const store = (e: ActivityEvent) => {
  const id = Number(db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, ?, ?)')
    .run(localDay(Date.parse(e.at)), e.failed ? 1 : 0, JSON.stringify(e)).lastInsertRowid);
  rememberUsage(db, e, id, null);
};
/** A legacy whole-day baseline summing `events`. */
const baseline = (events: ActivityEvent[], adjust: (t: ActivityTotal) => void = () => {}) => {
  const [first] = events;
  const t: ActivityTotal = { ...emptyCounts(), day: localDay(Date.parse(first!.at)), provider: first!.provider,
    authIndex: first!.authIndex, model: first!.model, client: first!.client, source: first!.source };
  for (const e of events) addEvent(t, e);
  adjust(t);
  db.prepare('INSERT INTO activity_totals (key, total) VALUES (?, ?)').run(totalKey(t), JSON.stringify(t));
  return t;
};
const rows = () => [...readTotals(db).values()];
const sum = (ts: ActivityCounts[]) => ts.reduce((acc, t) => {
  for (const k of Object.keys(acc) as (keyof ActivityCounts)[]) acc[k] += t[k];
  return acc;
}, emptyCounts());

const DECODE_MARKER = 'decode-totals-backfilled-v1';
const decodeCounts = { decodeCount: 1, decodeMs: 1_000, decodeTokens: 100 };
const stream = (patch: Partial<ActivityEvent> = {}) => event('2026-10-20T12:00:00Z', {
  outputTokens: decodeCounts.decodeTokens, ttftMs: 1_000, latencyMs: 1_000 + decodeCounts.decodeMs, ...patch,
});
const identity = (e: ActivityEvent) => db.prepare('SELECT * FROM usage_identities WHERE key = ?').get(identityKey(e)) as IdentityRow;
const withoutDecode = (json: 'event' | 'total') => `json_remove(${json}, '$.decodeCount', '$.decodeMs', '$.decodeTokens')`;

function storeHours(events: ActivityEvent[], preUpgrade = false): void {
  const totals = new Map<string, ActivityTotal>();
  const pin = db.prepare("UPDATE usage_identities SET event = json_set(event, '$.totalStart', ?) WHERE key = ?");
  const insert = db.prepare('INSERT INTO activity_totals VALUES (?, ?)');
  for (const e of events) {
    store(e);
    pin.run(addToTotals(totals, e).start!, identityKey(e));
    if (preUpgrade) db.prepare(`UPDATE usage_identities SET event = ${withoutDecode('event')} WHERE key = ?`).run(identityKey(e));
  }
  for (const [key, total] of totals) {
    insert.run(key, JSON.stringify(total));
    if (preUpgrade) db.prepare(`UPDATE activity_totals SET total = ${withoutDecode('total')} WHERE key = ?`).run(key);
  }
  if (preUpgrade) db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
}

beforeEach(() => { db = openActivityDb(path.join(dir, `${sequence++}.db`), key); });
afterEach(() => { db.close(); vi.unstubAllEnvs(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('backfills retained decode samples in pre-upgrade hourly totals and their identities', () => {
  const kept = stream();
  const recycled = stream();
  const ignored = [recycled, stream({ stream: false }), stream({ failed: true }), stream({ source: 'client-log' })];
  const accounted = stream({ at: '2026-10-20T14:00:00Z' });
  storeHours([kept, ...ignored], true);
  storeHours([accounted]);
  const stale = identity(recycled);
  db.prepare('DELETE FROM requests WHERE id = ?').run(stale.row_id);
  db.prepare('UPDATE usage_identities SET row_id = ? WHERE key = ?').run(identity(kept).row_id, stale.key);
  const untouched = [...ignored, accounted].map(identity);
  const file = db.name;
  db.close();
  db = openActivityDb(file, key);
  expect(countedUsage(identity(kept))).toMatchObject(decodeCounts);
  expect([...ignored, accounted].map(identity)).toEqual(untouched);
  expect(rows()).toContainEqual(expect.objectContaining({ start: localHourStart(Date.parse(kept.at)), source: 'proxy', ...decodeCounts }));
  expect(sum(rows())).toMatchObject({ decodeCount: 2, decodeMs: 2 * decodeCounts.decodeMs, decodeTokens: 2 * decodeCounts.decodeTokens });
  const once = { rows: rows(), identity: identity(kept) };
  db.transaction(() => backfillRetainedDecodeTotals(db))();
  db.close();
  db = openActivityDb(file, key);
  expect({ rows: rows(), identity: identity(kept) }).toEqual(once);
});

it('rolls back decode totals, identities and the migration marker together', () => {
  const e = stream();
  storeHours([e], true);
  const before = { rows: rows(), identity: identity(e) };
  db.exec(`CREATE TRIGGER reject_decode_marker AFTER INSERT ON meta WHEN NEW.key = '${DECODE_MARKER}'
    BEGIN SELECT RAISE(ABORT, 'injected decode migration failure'); END`);
  const file = db.name;
  db.close();
  expect(() => openActivityDb(file, key).close()).toThrow('injected decode migration failure');
  db = openKeyed(file, key);
  expect({ rows: rows(), identity: identity(e) }).toEqual(before);
  expect(db.prepare('SELECT 1 FROM meta WHERE key = ?').get(DECODE_MARKER)).toBeUndefined();
});

const mergeMetadata = { reasoningEffort: 'high', thinkingTokens: 10, turnKey: 'turn', sessionId: 'claude:session' };
const proxyTotals = () => rows().filter((t) => t.source === 'proxy');
function appendMatchedStream(clientFirst: boolean, addPeers = false): ActivityEvent {
  const retentionDays = 30;
  const log = new ActivityLog({ activityDb: db.name, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays });
  const at = new Date().toISOString();
  const upstreamId = 'matched-stream';
  const proxy = stream({ at, upstreamId });
  const client = stream({ at, upstreamId, source: 'client-log', ...mergeMetadata });
  try {
    if (addPeers) {
      log.append(stream({ at, stream: false }));
      log.append(stream({ at, stream: false, reasoningEffort: mergeMetadata.reasoningEffort }));
    }
    for (const e of clientFirst ? [client, proxy] : [proxy, client]) log.append(e);
    expect(identity(client).row_id).toBe(identity(proxy).row_id);
    const retained = db.prepare("SELECT json_extract(event, '$.reasoningEffort') AS effort FROM requests WHERE id = ?").get(identity(proxy).row_id);
    expect(retained).toEqual({ effort: mergeMetadata.reasoningEffort });
    return proxy;
  } finally { log.close(); }
}

it.each([
  { clientFirst: true, expectedEffort: mergeMetadata.reasoningEffort, missingOwner: false },
  { clientFirst: false, expectedEffort: null, missingOwner: false },
  { clientFirst: true, expectedEffort: null, missingOwner: true },
])('backfills historical merged streams (client first $clientFirst, owner missing $missingOwner)', ({ clientFirst, expectedEffort, missingOwner }) => {
  const proxy = appendMatchedStream(clientFirst, true);
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  if (clientFirst) db.prepare("UPDATE usage_identities SET event = json_remove(event, '$.reasoningEffort') WHERE key = ?").run(identityKey(proxy));
  if (missingOwner) db.prepare('DELETE FROM activity_totals WHERE key = ?').run(storedTotalKey(proxyTotals().find((t) => t.reasoningEffort === mergeMetadata.reasoningEffort)!));
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  db = openActivityDb(file, key);
  const totals = proxyTotals();
  expect(totals).toHaveLength(missingOwner ? 1 : 2);
  for (const total of totals) {
    const owner = !missingOwner && (total.reasoningEffort ?? null) === expectedEffort;
    expect(total).toMatchObject(owner ? decodeCounts : { decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  }
  expect(identityEvent(identity(proxy)).reasoningEffort).toBe(expectedEffort ?? undefined);
  expect(countedUsage(identity(proxy))).toMatchObject(missingOwner ? { decodeCount: 0 } : decodeCounts);
});

it('ignores stale matched client identities on recycled row IDs when inferring merge order', () => {
  const oldAt = '2026-09-01T12:00:00Z';
  const oldClient = stream({ at: oldAt, source: 'client-log', upstreamId: 'pruned-stream', reasoningEffort: mergeMetadata.reasoningEffort });
  // Simulate an older matched client identity whose request row was pruned and whose row_id is later reused.
  rememberUsage(db, oldClient, 1);
  db.prepare('UPDATE usage_identities SET matched = 1 WHERE key = ?').run(identityKey(oldClient));
  const proxy = appendMatchedStream(false, true);
  db.prepare('UPDATE usage_identities SET row_id = ? WHERE key = ?').run(identity(proxy).row_id, identityKey(oldClient));
  db.exec(`UPDATE usage_identities SET event = ${withoutDecode('event')}; UPDATE activity_totals SET total = ${withoutDecode('total')};`);
  db.prepare('DELETE FROM meta WHERE key = ?').run(DECODE_MARKER);
  const file = db.name;
  db.close();
  db = openActivityDb(file, key);
  for (const total of proxyTotals()) {
    const owner = (total.reasoningEffort ?? null) === null;
    expect(total).toMatchObject(owner ? decodeCounts : { decodeCount: 0, decodeMs: 0, decodeTokens: 0 });
  }
  expect(identityEvent(identity(proxy)).reasoningEffort).toBeUndefined();
});

it('stores the merged metadata on live proxy identities and their totals', () => {
  const proxy = appendMatchedStream(true);
  expect(identityEvent(identity(proxy))).toMatchObject(mergeMetadata);
  expect(proxyTotals()).toMatchObject([{ reasoningEffort: mergeMetadata.reasoningEffort, thinkingTokens: mergeMetadata.thinkingTokens, ...decodeCounts }]);
});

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
  const legacy = path.join(dir, `legacy-${sequence++}`);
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
  db = new (db.constructor as new (file: string) => Db)(file);
  db.pragma("cipher='chacha20'");
  db.pragma(`hexkey='${key}'`);
  expect(rows()).toEqual([old]);
  expect(db.prepare("SELECT 1 FROM meta WHERE key = 'retained-hours-rebuilt'").get()).toBeUndefined();
  db.exec('DROP TRIGGER reject_hours');
  db.close();
  db = openActivityDb(file, key);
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
