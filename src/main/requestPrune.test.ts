import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { EVERY_REQUEST } from '@shared/activityScope';
import type { ActivityEvent } from '@shared/types';
import { openKeyed, type Db } from './activityDb';
import { ActivityLog, oldestKeptDay } from './activityStore';
import { markExpired, oldestRetainedDay, PRUNE_SLICE_ROWS, pruneStep, pruningBefore, requestPrune } from './requestPrune';

const KEY = 'ab'.repeat(32);
const MS_PER_DAY = 86_400_000;
/** Expired rows for several bounded steps. */
const EXPIRED_ROWS = PRUNE_SLICE_ROWS * 4;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function openLog(retentionDays = 30) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spillway-prune-'));
  dirs.push(dir);
  const file = path.join(dir, 'activity.db');
  return { file, log: new ActivityLog({ activityDb: file, legacyActivityDir: path.join(dir, 'legacy'), databaseKey: KEY, retentionDays }) };
}
const event = (daysAgo: number, i: number): ActivityEvent => ({
  at: new Date(Date.now() - daysAgo * MS_PER_DAY).toISOString(), requestId: `r${daysAgo}-${i}`, source: 'client-log', upstreamId: `r${daysAgo}-${i}`,
  sessionId: `s${daysAgo}`, provider: 'claude', model: 'opus', client: 'claude-cli', authIndex: null, selectionId: null, stream: true, failed: false,
  statusCode: 200, error: null, latencyMs: 0, ttftMs: null, inputTokens: 1, outputTokens: 1, cachedTokens: 0, cacheWriteTokens: 0, movedFrom: null, userAgent: null,
});
/** Spreads `count` rows evenly over days 20..23 ago, plus one row today. */
function seed(log: ActivityLog, count = EXPIRED_ROWS) {
  log.importBatch('log', 'state', [...Array.from({ length: count }, (_, i) => event(20 + (i % 4), i)), event(0, 0)]);
}
const rows = (db: Db, before: string) => (db.prepare('SELECT count(*) AS n FROM requests WHERE day < ?').get(before) as { n: number }).n;
const dbOf = (log: ActivityLog) => (log as unknown as { db: Db }).db;

it('returns from a retention drop before deleting, then deletes in steps that yield to queued calls', async () => {
  const { file, log } = openLog();
  const reader = (() => { seed(log); return openKeyed(file, KEY, { readonly: true }); })();
  try {
    const cutoff = oldestKeptDay(Date.now(), 10);
    void log.setRetention(10);
    expect(rows(reader, cutoff)).toBe(EXPIRED_ROWS);
    const seen: number[] = [];
    let done = false;
    const sample = () => { if (done) return; seen.push(rows(reader, cutoff)); setImmediate(sample); };
    setImmediate(sample);
    await requestPrune(dbOf(log));
    done = true;
    expect(rows(reader, cutoff)).toBe(0);
    expect(new Set(seen.filter((n) => n > 0 && n < EXPIRED_ROWS)).size).toBeGreaterThan(1);
  } finally { reader.close(); log.close(); }
});

it('deletes at most one slice per step, oldest day and id first, and clears the mark when done', () => {
  const { log } = openLog();
  try {
    seed(log);
    const db = dbOf(log);
    const cutoff = oldestKeptDay(Date.now(), 10);
    const order = db.prepare('SELECT id FROM requests WHERE day < ? ORDER BY day, id').all(cutoff).map((r) => (r as { id: number }).id);
    expect(markExpired(db, cutoff)).toBe(true);
    expect(pruneStep(db)).toBe(true);
    const left = db.prepare('SELECT id FROM requests WHERE day < ? ORDER BY day, id').all(cutoff).map((r) => (r as { id: number }).id);
    expect(left).toEqual(order.slice(PRUNE_SLICE_ROWS));
    while (pruneStep(db));
    expect(rows(db, cutoff)).toBe(0);
    expect(pruningBefore(db)).toBeNull();
    expect(markExpired(db, cutoff)).toBe(false);
  } finally { log.close(); }
});

it('keeps a started cutoff when retention rises, and clears a mark with nothing left to delete', () => {
  const { log } = openLog();
  try {
    seed(log);
    const db = dbOf(log);
    const cutoff = oldestKeptDay(Date.now(), 10);
    markExpired(db, cutoff);
    pruneStep(db);
    expect(markExpired(db, oldestKeptDay(Date.now(), 30))).toBe(true);
    expect(pruningBefore(db)).toBe(cutoff);
    db.prepare('DELETE FROM requests WHERE day < ?').run(cutoff);
    expect(markExpired(db, oldestKeptDay(Date.now(), 30))).toBe(false);
    expect(pruningBefore(db)).toBeNull();
  } finally { log.close(); }
});

it('hides a partly deleted prune from day lists, retention boundaries, the Agent API and export', () => {
  const { log } = openLog();
  try {
    seed(log);
    const db = dbOf(log);
    const today = oldestKeptDay(Date.now(), 1);
    const exported = [...log.exportEvents()].length;
    const cutoff = oldestKeptDay(Date.now(), 10);
    void log.setRetention(10);
    pruneStep(db);
    expect(rows(db, cutoff)).toBeGreaterThan(0);
    expect(log.days()).toEqual([today]);
    expect(log.daySummaries().map((s) => s.day)).toEqual([today]);
    expect(log.page({ day: null, failedOnly: false, scope: EVERY_REQUEST, before: null }).events.map((e) => e.requestId)).toEqual(['r0-0']);
    const expiredDay = (db.prepare('SELECT max(day) AS day FROM requests WHERE day < ?').get(cutoff) as { day: string }).day;
    expect(log.day(expiredDay)).toEqual([]);
    expect(oldestRetainedDay(db)).toBe(today);
    expect(log.activityOlderBoundaries().requests).toBe(today);
    expect(log.sessionUsage({ sessions: ['s21'] })).toMatchObject({ status: 'expired', total: null, retainedFrom: today });
    // Each request leaves once, as a retained row or as its aged-out identity.
    expect([...log.exportEvents()].length).toBe(exported);
    // Retention rising mid-prune keeps the cutoff, so the hidden days stay remote rather than falling between stores.
    void log.setRetention(30);
    expect(pruningBefore(db)).toBe(cutoff);
    expect(log.activityOlderBoundaries().requests).toBe(today);
  } finally { log.close(); }
});

it('reads pruned days from the remote store after retention rises again', async () => {
  const { log } = openLog();
  try {
    log.importBatch('log', 'state', [1, 5, 9, 15, 25].map((age) => event(age, 0)));
    const oldestIn = (days: number) => log.days().at(-1) === localDay(Date.now() - days * MS_PER_DAY);
    expect(oldestIn(25)).toBe(true);
    await log.setRetention(10);
    expect(oldestIn(9)).toBe(true);
    await log.setRetention(30);
    expect(log.activityOlderBoundaries().requests).toBe(log.days().at(-1));
    log.clear();
    expect(log.activityOlderBoundaries().requests).toBe(oldestKeptDay(Date.now(), 30));
  } finally { log.close(); }
});

it('keeps the mark across a close mid-prune and finishes on the next prune', async () => {
  const { file, log } = openLog(10);
  try {
    log.importBatch('log', 'state', [event(0, 0)]);
    const db = dbOf(log);
    db.transaction(() => { for (let i = 0; i < EXPIRED_ROWS; i++) db.prepare('INSERT INTO requests (day, failed, event) VALUES (?, 0, ?)').run('2000-01-01', '{}'); })();
    void log.prune();
    expect(pruningBefore(db)).toBe(oldestKeptDay(Date.now(), 10));
    log.close();
    const reader = openKeyed(file, KEY, { readonly: true });
    try {
      expect(pruningBefore(reader)).not.toBeNull();
      expect(rows(reader, '2000-01-02')).toBe(EXPIRED_ROWS);
    } finally { reader.close(); }
    await log.prune();
    expect(rows(dbOf(log), '2000-01-02')).toBe(0);
    expect(pruningBefore(dbOf(log))).toBeNull();
  } finally { log.close(); }
});

it('hides expired imported requests at once and deletes them after the import returns', async () => {
  const { log } = openLog(10);
  try {
    log.importBatch('log', 'state', [event(0, 0)]);
    log.importBatch('old', 'state', Array.from({ length: EXPIRED_ROWS }, (_, i) => event(20, i)));
    const db = dbOf(log);
    const cutoff = oldestKeptDay(Date.now(), 10);
    expect(rows(db, cutoff)).toBe(EXPIRED_ROWS);
    expect(log.days()).toHaveLength(1);
    await requestPrune(db);
    expect(rows(db, cutoff)).toBe(0);
  } finally { log.close(); }
});

it('clears a pending mark with the rest of Activity', () => {
  const { log } = openLog();
  try {
    seed(log);
    markExpired(dbOf(log), oldestKeptDay(Date.now(), 10));
    log.clear();
    expect(pruningBefore(dbOf(log))).toBeNull();
  } finally { log.close(); }
});

it('is the only code that deletes expired requests', () => {
  const offenders = globSync('src/main/**/*.ts')
    .filter((file) => !file.endsWith('.test.ts') && path.basename(file) !== 'requestPrune.ts')
    .filter((file) => /DELETE FROM requests WHERE day\b/.test(readFileSync(file, 'utf8')));
  expect(offenders).toEqual([]);
});

it('hides expired turns and drift immediately, including cached reports', async () => {
  const { log } = openLog();
  try {
    log.append({ ...event(5, 1), source: 'proxy', turnKey: 'one', reasoningEffort: 'high', thinkingTokens: 1 });
    const day = log.days()[0]!;
    const turns = () => log.thinking({ from: Date.now() - 6 * MS_PER_DAY, to: Date.now(), scope: EVERY_REQUEST }, [])!.settings;
    const drift = () => log.driftQuery({ from: day, to: day, scope: EVERY_REQUEST }).series;
    expect(turns()).toHaveLength(1);
    expect(drift()).toHaveLength(1);
    const deleting = log.setRetention(1);
    expect(rows(log.db, oldestKeptDay(Date.now(), 1))).toBe(1);
    expect.soft(turns()).toEqual([]);
    expect.soft(drift()).toEqual([]);
    await deleting;
    expect(turns()).toEqual([]);
    expect(drift()).toEqual([]);
  } finally { log.close(); }
});

it('advances the revision once when a new cutoff hides requests', async () => {
  const { log } = openLog();
  try {
    seed(log, 1);
    const revision = log.revision;
    const deleting = log.setRetention(1);
    expect(log.revision).toBe(revision + 1);
    await deleting;
    await log.prune();
    expect(log.revision).toBe(revision + 1);
  } finally { log.close(); }
});

it('accounts for late proxy arrivals without publishing or retaining expired details', async () => {
  const { log } = openLog(1);
  try {
    const late = { ...event(2, 1), source: 'proxy' as const };
    log.append({ ...event(0, 0), source: 'proxy' });
    expect(log.appendForStream(late)).toBeNull();
    expect(log.appendForStream(late)).toBeNull();
    expect(log.days()).toEqual([localDay(Date.now())]);
    await requestPrune(log.db);
    expect(rows(log.db, oldestKeptDay(Date.now(), 1))).toBe(0);
    expect(log.totalsList().map((t) => t.requests)).toEqual([1, 1]);
  } finally { log.close(); }
});
