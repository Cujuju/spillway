import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localDay } from '@shared/activityCounts';
import { EVERY_REQUEST } from '@shared/activityScope';
import type { ActivityEvent } from '@shared/types';
import { CHANGE_LOG_LIMIT, CHANGE_LOG_TRIM, ChangeCursor, unloggedDelete } from './activityChanges';
import { ActivityLog } from './activityStore';
import { IDLE_RELEASE_MS, RetainedRequests } from './retainedRequests';

const DAY_MS = 86_400_000;
const now = Date.now();
let dir: string, writer: ActivityLog, reader: ActivityLog, next = 0;

const event = (patch: Partial<ActivityEvent> = {}): ActivityEvent => ({
  at: new Date(now - 60_000 + next).toISOString(), requestId: `r${next++}`, source: 'proxy', upstreamId: null, provider: 'claude', model: 'claude-opus-5-6',
  authIndex: 'a', client: 'cli', sessionId: 's', stream: true, failed: false, statusCode: null, error: null, latencyMs: 2_000, ttftMs: 1_000,
  inputTokens: 1_000, outputTokens: 100, cachedTokens: 0, cacheWriteTokens: 0, clientVersion: '1.0', ...patch,
} as ActivityEvent);
const config = () => ({ activityDb: path.join(dir, 'activity.db'), legacyActivityDir: path.join(dir, 'legacy'), databaseKey: 'ab'.repeat(32), retentionDays: 30 });
const reports = (log: ActivityLog) => {
  const { computedAt: _, ...health } = log.health(EVERY_REQUEST);
  const byKey = <T>(rows: T[]) => rows.map((r) => JSON.stringify(r)).sort();
  return {
    health, drift: log.driftQuery({ from: localDay(now - 3 * DAY_MS), to: localDay(now), scope: EVERY_REQUEST }),
    waste: log.waste({ scope: EVERY_REQUEST, from: null, to: now + DAY_MS }), totals: byKey(log.totalsList()), days: log.daySummaries(),
  };
};
/** The long-lived reader must answer exactly as one that has read nothing yet. */
function expectCurrent(): void {
  const fresh = new ActivityLog({ ...config(), readonly: true });
  try { expect(reports(reader)).toEqual(reports(fresh)); } finally { fresh.close(); }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'spillway-changes-'));
  writer = new ActivityLog(config());
  writer.append(event());
  reader = new ActivityLog({ ...config(), readonly: true });
  reports(reader);
});
afterEach(() => { vi.restoreAllMocks(); reader.close(); writer.close(); rmSync(dir, { recursive: true, force: true }); });

it('follows another connection adding, changing, moving and deleting requests', () => {
  writer.append(event({ failed: true, statusCode: 429 }));
  writer.append(event({ at: new Date(now - DAY_MS).toISOString(), model: 'other' }));
  expectCurrent();
  const { id } = writer.db.prepare('SELECT max(id) AS id FROM requests').get() as { id: number };
  writer.db.prepare("UPDATE requests SET event = json_set(event, '$.outputTokens', 900) WHERE id = ?").run(id);
  expectCurrent();
  writer.db.prepare('UPDATE requests SET day = ? WHERE id = ?').run(localDay(now - 2 * DAY_MS), id);
  expectCurrent();
  writer.db.prepare('DELETE FROM requests WHERE id = ?').run(id);
  writer.db.prepare("DELETE FROM activity_totals WHERE json_extract(total, '$.model') = 'other'").run();
  expectCurrent();
  writer.clear();
  expectCurrent();
});

it('names only the changed requests, each change once', () => {
  const cursor = new ChangeCursor<number>('requests');
  cursor.reset(reader.db);
  const { id } = writer.append(event())!;
  writer.db.prepare("UPDATE requests SET event = json_set(event, '$.outputTokens', 900) WHERE id = ?").run(id);
  expect(cursor.take(reader.db)).toEqual([id]);
  expect(cursor.take(reader.db)).toEqual([]);
});

it('loads everything again after more changes than the log keeps', () => {
  const cursor = new ChangeCursor<number>('requests');
  cursor.reset(reader.db);
  writer.db.transaction(() => { for (let i = 0; i < CHANGE_LOG_LIMIT + CHANGE_LOG_TRIM; i++) writer.append(event()); })();
  const { n } = writer.db.prepare('SELECT count(*) AS n FROM activity_changes').get() as { n: number };
  expect(n).toBeGreaterThanOrEqual(CHANGE_LOG_LIMIT);
  expect(n).toBeLessThan(CHANGE_LOG_LIMIT + CHANGE_LOG_TRIM);
  expect(cursor.take(reader.db)).toBeNull();
  expectCurrent();
});

it('makes readers reload after a delete that logs no rows, then logs deletes again', () => {
  const cursor = new ChangeCursor<number>('requests');
  cursor.reset(reader.db);
  writer.db.transaction(() => unloggedDelete(writer.db, () => writer.db.exec('DELETE FROM requests')))();
  expect(cursor.take(reader.db)).toBeNull();
  cursor.reset(reader.db);
  const { id } = writer.append(event())!;
  writer.db.prepare('DELETE FROM requests WHERE id = ?').run(id);
  expect(cursor.take(reader.db)).toEqual([id]);
  expectCurrent();
});

it('lets go of days no report reads any more, and reads them again when asked', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    writer.append(event({ at: new Date(now - DAY_MS).toISOString() }));
    const requests = new RetainedRequests();
    const today = localDay(now), yesterday = localDay(now - DAY_MS);
    const all = requests.read(reader.db, yesterday, today);
    const earlier = all.find((r) => r.day === yesterday)!;
    vi.advanceTimersByTime(IDLE_RELEASE_MS);
    requests.read(reader.db, today, today);
    expect(requests.read(reader.db, yesterday, today).find((r) => r.day === yesterday)).toBe(earlier);
    vi.advanceTimersByTime(IDLE_RELEASE_MS);
    requests.read(reader.db, today, today);
    vi.advanceTimersByTime(IDLE_RELEASE_MS);
    const again = requests.read(reader.db, yesterday, today);
    expect(again).toEqual(all);
    expect(again.find((r) => r.day === yesterday)).not.toBe(earlier);
    requests.clear();
  } finally { vi.useRealTimers(); }
});

/** Runs `then` once, between the reader learning which rows changed and reading them. */
const afterNextTake = (then: () => void) => {
  const take = ChangeCursor.prototype.take;
  vi.spyOn(ChangeCursor.prototype, 'take').mockImplementationOnce(function (this: ChangeCursor<string>, db) { const keys = take.call(this, db); then(); return keys as string[]; });
};

it('never mixes totals from before and after a commit that lands during a refresh', () => {
  writer.append(event());
  const before = writer.totalsList();
  afterNextTake(() => writer.db.transaction(() => { writer.append(event()); writer.append(event({ model: 'other' })); })());
  expect(reader.totalsList()).toEqual(before);
  expectCurrent();
});

it('reads totals again after a refresh fails part way', () => {
  writer.append(event());
  afterNextTake(() => { throw new Error('disk'); });
  expect(() => reader.totalsList()).toThrow('disk');
  expectCurrent();
});

it('does not read the days between two separate ranges', () => {
  writer.append(event({ at: new Date(now - 5 * DAY_MS).toISOString(), model: 'between' }));
  writer.append(event({ at: new Date(now - 9 * DAY_MS).toISOString() }));
  const requests = new RetainedRequests();
  const today = localDay(now), earlier = localDay(now - 9 * DAY_MS);
  const parse = vi.spyOn(JSON, 'parse');
  requests.read(reader.db, today, today);
  expect(requests.read(reader.db, earlier, earlier)).toHaveLength(1);
  expect(parse.mock.calls.some(([text]) => text.includes('between'))).toBe(false);
  requests.clear();
});
