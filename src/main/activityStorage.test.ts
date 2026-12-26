import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3-multiple-ciphers';
import type { ActivityEvent } from '@shared/types';
import { openActivityDb } from './activityDb';
import { ActivityLog } from './activityStore';
import { EVERY_REQUEST } from '@shared/activityScope';
import { emptyCounts } from '@shared/activityCounts';
import { totalKey } from './activityTotals';

// Fixtures and queries read the clock separately, so keep both on one local day.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 24, 12));
});
afterEach(() => vi.useRealTimers());

const event = (at: Date, requestId: string, source: ActivityEvent['source']): ActivityEvent => ({
  at: at.toISOString(), requestId, source, upstreamId: requestId, sessionId: 'session',
  provider: 'claude', model: 'opus', client: 'claude-cli', authIndex: null,
  selectionId: null, stream: true, failed: false, statusCode: null, error: null,
  latencyMs: 0, ttftMs: null, inputTokens: 10, outputTokens: 5, cachedTokens: 0,
  cacheWriteTokens: 0, movedFrom: null, userAgent: null,
});

it.each([
  "BEFORE INSERT ON requests WHEN json_extract(NEW.event, '$.requestId') = 'fail'",
  "BEFORE INSERT ON client_log_checkpoints WHEN NEW.state = 'after'",
])('rolls back a failed batch, then retries without double counting (%s)', (failure) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-statement-rollback-'));
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  const log = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    log.importBatch('log', 'before', [event(new Date(), 'original', 'client-log')]);
    const before = log.bucketSnapshot(null);
    const db = openActivityDb(file, key);
    try { db.exec(`CREATE TRIGGER fail_batch ${failure} BEGIN SELECT RAISE(ABORT, 'batch failed'); END`); }
    finally { db.close(); }
    const batch = [event(new Date(), 'first', 'client-log'), event(new Date(), 'fail', 'client-log')];
    expect(() => log.importBatch('log', 'after', batch)).toThrow('batch failed');
    expect(log.checkpoint('log')).toBe('before');
    expect(log.bucketSnapshot(null)).toEqual(before);
    const retryDb = openActivityDb(file, key);
    try { retryDb.exec('DROP TRIGGER fail_batch'); } finally { retryDb.close(); }
    log.importBatch('log', 'after', batch);
    expect(log.importBatch('log', 'replayed', batch)).toBe(false);
    expect(log.bucketSnapshot(null).watermark).toBe(before.watermark + batch.length);
    expect(log.checkpoint('log')).toBe('replayed');
    expect(log.daySummaries().reduce((sum, d) => sum + d.requests, 0)).toBe(3);
    expect(log.totalsList().reduce((sum, t) => sum + t.requests, 0)).toBe(3);
    log.close();
    expect(log.checkpoint('log')).toBe('replayed');
    expect(log.totalsList().reduce((sum, t) => sum + t.requests, 0)).toBe(3);
  } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('flushes batched totals in last-touch order for fresh readers', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-batch-order-'));
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  const at = new Date('2026-11-10T12:00:00Z');
  const log = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  const reader = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30, readonly: true });
  try {
    const req = (id: string, model: string) => ({ ...event(at, id, 'client-log'), model, reasoningEffort: 'high', costUsd: 1, uncachedCostUsd: 1 });
    log.importBatch('log', 'done', [req('1', 'model-a'), req('2', 'model-b'), req('3', 'model-b'), req('4', 'model-a')]);
    const report = reader.compare({ from: at.getTime() - 3_600_000, to: at.getTime() + 3_600_000, scope: { accounts: null, clients: null } });
    expect(report?.combos.map((c) => c.model)).toEqual(['model-b', 'model-a']);
  } finally { reader.close(); log.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('reads both bucket ranges with one clock across midnight, DST and legacy daily totals', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-bucket-snapshot-'));
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  const log = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 90 });
  const clock = vi.spyOn(Date, 'now');
  try {
    for (const at of ['2026-08-01T12:00:00-07:00', '2026-10-12T12:00:00-07:00', '2026-10-13T12:00:00-07:00', '2026-11-01T01:15:00-07:00', '2026-11-01T01:15:00-08:00', '2026-11-02T00:00:00-08:00']) {
      log.append(event(new Date(at), at, 'proxy'));
    }
    log.close();
    const db = openActivityDb(file, key);
    const legacy = { day: '2026-10-31', provider: 'claude', authIndex: null, model: 'opus', client: null, source: 'proxy' as const, ...emptyCounts(), requests: 5 };
    try { db.prepare('INSERT INTO activity_totals VALUES (?, ?)').run(totalKey(legacy), JSON.stringify(legacy)); }
    finally { db.close(); }
    log.buckets(null);
    for (const at of ['2026-11-01T23:59:59.999-08:00', '2026-11-02T00:00:00-08:00', '2026-11-01T01:30:00-07:00', '2026-11-01T01:30:00-08:00']) {
      clock.mockReturnValue(Date.parse(at));
      for (const days of [31, 90, null]) {
        clock.mockClear();
        const result = log.bucketSnapshot(days);
        expect(clock).toHaveBeenCalledOnce();
        expect(result).toEqual({ held: log.buckets(days), forecast: log.buckets(21), watermark: 6 });
        expect(log.bucketSnapshot(days, false)).toEqual({ held: [], forecast: result.forecast, watermark: 6 });
        expect(result.forecast.filter((b) => b.start === Date.parse('2026-11-01T01:00:00-07:00') || b.start === Date.parse('2026-11-01T01:00:00-08:00'))).toHaveLength(2);
        expect(result.forecast.some((b) => b.wholeDay && b.requests === 5)).toBe(true);
      }
    }
  } finally { clock.mockRestore(); log.close(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
});

it('keeps bucket watermarks strictly monotonic even when pruning deletes the highest request id and SQLite reuses it', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-watermark-'));
  const log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 7 });
  try {
    const oldAt = new Date(Date.now() - 20 * 86_400_000);
    const first = log.append(event(oldAt, 'old-req', 'proxy'))!;
    const firstWatermark = log.lastAppendWatermark;
    expect(firstWatermark).toBeGreaterThan(0);
    // Pruning deletes the sole (highest) row; SQLite reuses id = first.id on the next append.
    await log.prune();
    expect(log.bucketSnapshot(31).watermark).toBe(firstWatermark);
    const second = log.append(event(new Date(), 'new-req', 'proxy'))!;
    expect(second.id).toBe(first.id);
    expect(log.lastAppendWatermark).toBeGreaterThan(firstWatermark);
    expect(log.bucketSnapshot(31).watermark).toBe(log.lastAppendWatermark);
  } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('keeps the database usable and retries maintenance next open after VACUUM fails', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-vacuum-'));
  const exec = Database.prototype.exec;
  const failure = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql: string) {
    if (sql === 'VACUUM') throw new Error('disk full');
    return exec.call(this, sql);
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const db = openActivityDb(path.join(dir, 'activity.db'), 'ab'.repeat(32));
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'incremental-vacuum-enabled'").get()).toBeUndefined();
    db.exec("INSERT INTO meta VALUES ('usable', '1')");
    expect(error).toHaveBeenCalledTimes(1);
    db.close();
    failure.mockRestore();
    const reopened = openActivityDb(path.join(dir, 'activity.db'), 'ab'.repeat(32));
    expect(reopened.prepare("SELECT 1 FROM meta WHERE key = 'incremental-vacuum-enabled'").get()).toBeDefined();
    reopened.close();
  } finally { failure.mockRestore(); error.mockRestore(); rmSync(dir, { recursive: true, force: true }); }
});

it('prunes every imported batch after the daily prune while preserving accounting and checkpoints', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-storage-'));
  const log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 1 });
  try {
    log.append(event(new Date(), 'today', 'proxy'));
    const old = new Date();
    old.setDate(old.getDate() - 2);
    log.importBatch('log', 'checkpoint', [event(old, 'expired', 'client-log')]);
    expect(log.days()).toHaveLength(1);
    expect(log.totalsList().reduce((sum, t) => sum + t.requests, 0)).toBe(2);
    expect(log.checkpoint('log')).toBe('checkpoint');
    log.importBatch('log', 'checkpoint2', [event(old, 'expired', 'client-log')]);
    expect(log.totalsList().reduce((sum, t) => sum + t.requests, 0)).toBe(2);
  } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('compacts old identities without losing cross-restart matching or recorded totals', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-compact-'));
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  const log = new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: key, retentionDays: 30 });
  try {
    const imported = event(new Date(), 'imported', 'client-log');
    log.append(imported);
    log.close();
    let db = openActivityDb(file, key);
    db.prepare("UPDATE usage_identities SET event = json_set(event, '$.at', ?, '$.source', ?, '$.provider', ?, '$.client', ?, '$.upstreamId', ?)")
      .run(imported.at, imported.source, imported.provider, imported.client, imported.upstreamId);
    db.exec("DELETE FROM meta WHERE key IN ('compact-usage-identities', 'incremental-vacuum-enabled')");
    db.close();
    db = openActivityDb(file, key);
    expect(db.pragma('auto_vacuum', { simple: true })).toBe(2);
    const row = db.prepare('SELECT event FROM usage_identities').get() as { event: string };
    expect(JSON.parse(row.event)).not.toHaveProperty('at');
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    db.close();
    log.append({ ...imported, requestId: 'proxy', source: 'proxy' });
    expect(log.totalsList().reduce((sum, t) => sum + t.requests, 0)).toBe(1);
    expect(log.coverage().clients).toEqual([{ provider: 'claude', client: 'claude-cli', requests: 1, viaProxy: 1 }]);
  } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
});


it('backfills missing request source once and skips rescanning requests on later opens', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-source-backfill-'));
  const file = path.join(dir, 'activity.db');
  const key = 'ab'.repeat(32);
  try {
    let db = openActivityDb(file, key);
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'request-source-backfilled-v1'").get()).toBeDefined();
    // Simulate a legacy pre-backfill row and verify one open fixes it and records the guard.
    db.exec("DELETE FROM meta WHERE key = 'request-source-backfilled-v1'");
    db.prepare("INSERT INTO requests(day, failed, event) VALUES('2026-01-01', 0, ?)").run(JSON.stringify({ requestId: 'legacy-1', at: '2026-01-01T00:00:00.000Z' }));
    db.close();

    db = openActivityDb(file, key);
    const first = JSON.parse((db.prepare('SELECT event FROM requests').get() as { event: string }).event) as Record<string, unknown>;
    expect(first.source).toBe('proxy');
    expect(first.upstreamId).toBeNull();
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'request-source-backfilled-v1'").get()).toBeDefined();

    // A subsequent open must skip the full-table UPDATE when the guard is already present.
    db.prepare("INSERT INTO requests(day, failed, event) VALUES('2026-01-02', 0, ?)").run(JSON.stringify({ requestId: 'sentinel', at: '2026-01-02T00:00:00.000Z' }));
    db.close();

    db = openActivityDb(file, key);
    const sentinel = JSON.parse((db.prepare("SELECT event FROM requests WHERE day = '2026-01-02'").get() as { event: string }).event) as Record<string, unknown>;
    expect(sentinel.source).toBeUndefined();
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('stores observed billing fields across reopening and counts the tier and lifetime split', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-billing-'));
  const log = new ActivityLog({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
  try {
    const e = { ...event(new Date(), 'billing', 'proxy'), model: 'claude-opus-5-5',
      inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000,
      cacheWrite1hTokens: 500_000, cacheWriteLongTokens: null, tier: 'fast' as const };
    log.append(e);
    log.close();
    expect(log.page({ day: null, failedOnly: false, scope: EVERY_REQUEST, before: null }).events[0]).toMatchObject(e);
    expect(log.totalsList()[0]!.costUsd).toBeCloseTo(0.5 * 10 + 0.5 * 16);
  } finally { log.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('keeps at most WAL_SIZE_LIMIT_BYTES of WAL after a reset on writer and reader connections', async () => {
  const { openKeyed, WAL_SIZE_LIMIT_BYTES } = await import('./activityDb');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-wal-limit-'));
  const file = path.join(dir, 'activity.db'), key = 'ab'.repeat(32);
  const db = openActivityDb(file, key), reader = openKeyed(file, key, { readonly: true });
  try {
    for (const connection of [db, reader]) expect(connection.pragma('journal_size_limit', { simple: true })).toBe(WAL_SIZE_LIMIT_BYTES);
  } finally { reader.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
